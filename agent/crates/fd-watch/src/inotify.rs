//! The interim Linux watcher: one inotify watch for each folder under the root. It exists so the agent can be run and tested on Linux until
//! the fanotify watcher is ported; it is limited by `fs.inotify.max_user_watches`, and a tree that does not fit is not watched at all
//! (the start fails and says so). Its events are given to `Core` in the shape of FSEvents flags, so everything after this is shared.

use std::collections::HashMap;
use std::fs;
use std::mem::MaybeUninit;
use std::os::fd::OwnedFd;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use fd_fs::{FillMount, FillMountPolicy, MountEntry, MountSource};
use rustix::event::{PollFd, PollFlags, poll};
use rustix::fs::inotify::{self, CreateFlags, ReadFlags, WatchFlags};
use rustix::io::Errno;

use crate::core::{Core, StreamSpec, VolumeCtx};
use crate::flags::{RawEvent, flag};

pub(crate) struct Inotify {
    stop: OwnedFd,
    join: Option<JoinHandle<()>>,
}

impl Inotify {
    pub(crate) fn stop(mut self) {
        let _ = rustix::io::write(&self.stop, &[1]);
        if let Some(j) = self.join.take() {
            let _ = j.join();
        }
    }
}

struct Dirs {
    ino: OwnedFd,
    wds: HashMap<i32, String>,
    dev: u64,
}

impl Dirs {
    /// Watch `dir` and every folder below it on the same device. Folders are never entered through a link.
    fn add_tree(&mut self, dir: &Path) -> Result<(), String> {
        let md = fs::symlink_metadata(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
        if !md.is_dir() || md.dev() != self.dev {
            return Ok(());
        }
        let flags = WatchFlags::CREATE
            | WatchFlags::DELETE
            | WatchFlags::MODIFY
            | WatchFlags::ATTRIB
            | WatchFlags::MOVED_FROM
            | WatchFlags::MOVED_TO
            | WatchFlags::ONLYDIR
            | WatchFlags::DONT_FOLLOW;
        match inotify::add_watch(&self.ino, dir, flags) {
            Ok(wd) => {
                self.wds.insert(wd, dir.to_string_lossy().into_owned());
            }
            Err(Errno::NOSPC) => {
                return Err(
                    "the inotify watch limit is reached (fs.inotify.max_user_watches)".into(),
                );
            }
            // gone since it was listed, or not allowed: not watched, and the walk goes on
            Err(_) => return Ok(()),
        }
        let Ok(rd) = fs::read_dir(dir) else {
            return Ok(());
        };
        for e in rd.flatten() {
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                self.add_tree(&e.path())?;
            }
        }
        Ok(())
    }

    fn forget(&mut self, dir: &str) {
        let pre = format!("{dir}/");
        self.wds.retain(|_, p| p != dir && !p.starts_with(&pre));
    }
}

struct Ids(u64);

impl Ids {
    fn next(&mut self) -> u64 {
        self.0 += 1;
        self.0
    }
}

fn child(dir: &str, name: &str) -> String {
    if dir == "/" {
        format!("/{name}")
    } else {
        format!("{dir}/{name}")
    }
}

pub(crate) fn start(
    core: &Arc<Core>,
    root_real: &str,
    root: &str,
    source: MountSource,
) -> Result<Inotify, String> {
    let ino = inotify::init(CreateFlags::CLOEXEC).map_err(|e| format!("inotify_init: {e}"))?;
    let dev = fs::metadata(root_real)
        .map_err(|e| format!("{root_real}: {e}"))?
        .dev();
    let mut dirs = Dirs {
        ino,
        wds: HashMap::new(),
        dev,
    };
    // the mount table is not read: the root is one volume, and other devices below it are mount points the watcher does not enter
    let spec = StreamSpec {
        path: root_real.to_owned(),
        vpath: "/".to_owned(),
    };
    core.plan(&[MountEntry {
        device: "root".into(),
        mountpoint: root_real.to_owned(),
        fstype: "local".into(),
        network: false,
    }]);
    if let Err(e) = dirs.add_tree(Path::new(root_real)) {
        core.volume_failed(&spec, &e);
        core.started();
        return Err(e);
    }
    core.volume_starting(
        &spec,
        &VolumeCtx {
            key: spec.path.clone(),
            uuid: None,
            current_id: 0,
            log_reaches: false,
        },
    );
    core.started();
    let (stop_r, stop_w) = rustix::pipe::pipe().map_err(|e| format!("pipe: {e}"))?;
    let core = Arc::clone(core);
    let key = spec.path;
    let mounts = MountMonitor::new(
        root.to_owned(),
        source,
        core.config().kubelet_pods_dir.clone(),
    );
    let join = std::thread::Builder::new()
        .name("fd-watch-inotify".into())
        .spawn(move || run(&core, &key, dirs, &stop_r, mounts))
        .map_err(|e| e.to_string())?;
    Ok(Inotify {
        stop: stop_w,
        join: Some(join),
    })
}

const MOUNT_CHECK: Duration = Duration::from_secs(5);

struct MountMonitor {
    root: String,
    source: MountSource,
    pods: String,
    current: Vec<FillMount>,
    next: Instant,
}

impl MountMonitor {
    fn new(root: String, source: MountSource, pods: String) -> Self {
        let current = Self::snapshot(&root, &source, &pods);
        Self {
            root,
            source,
            pods,
            current,
            next: Instant::now() + MOUNT_CHECK,
        }
    }

    fn snapshot(root: &str, source: &MountSource, pods: &str) -> Vec<FillMount> {
        FillMountPolicy::read(root, source, pods)
            .data_mounts()
            .cloned()
            .collect()
    }

    fn refresh(&mut self, now: Instant) -> bool {
        if now < self.next {
            return false;
        }
        self.next = now + MOUNT_CHECK;
        let next = Self::snapshot(&self.root, &self.source, &self.pods);
        if next == self.current {
            return false;
        }
        self.current = next;
        true
    }
}

fn run(core: &Arc<Core>, key: &str, mut dirs: Dirs, stop: &OwnedFd, mut mounts: MountMonitor) {
    let mut ids = Ids(0);
    loop {
        let mut fds = [
            PollFd::new(&dirs.ino, PollFlags::IN),
            PollFd::new(stop, PollFlags::IN),
        ];
        let until_mount_check = rustix::event::Timespec {
            tv_sec: 1,
            tv_nsec: 0,
        };
        match poll(&mut fds, Some(&until_mount_check)) {
            Ok(_) => {}
            Err(Errno::INTR) => continue,
            Err(_) => break,
        }
        if !fds[1].revents().is_empty() {
            break;
        }
        if mounts.refresh(Instant::now()) {
            core.mount_changed();
        }
        if fds[0].revents().is_empty() {
            continue;
        }
        let mut evs: Vec<RawEvent> = Vec::new();
        drain(&mut dirs, &mut ids, &mut evs);
        if !evs.is_empty() {
            core.handle(key, &evs);
        }
    }
    core.stop();
}

/// Read what is waiting: no more reads than the descriptor has bytes for (the descriptor is blocking, so `poll` said it can be read).
fn drain(dirs: &mut Dirs, ids: &mut Ids, out: &mut Vec<RawEvent>) {
    let mut buf = [MaybeUninit::<u8>::uninit(); 64 * 1024];
    let ino = rustix::io::dup(&dirs.ino).ok();
    let Some(fd) = ino else {
        return;
    };
    let mut reader = inotify::Reader::new(&fd, &mut buf);
    // one read: the kernel gives whole events, and `next` reads again only when its buffer is empty
    let mut seen: Vec<(i32, ReadFlags, u32, Option<String>)> = Vec::new();
    while let Ok(e) = reader.next() {
        let name = e.file_name().map(|c| c.to_string_lossy().into_owned());
        seen.push((e.wd(), e.events(), e.cookie(), name));
        if reader.is_buffer_empty() {
            break;
        }
    }
    let mut pending: Option<(u32, RawEvent)> = None;
    let flush_lone = |p: &mut Option<(u32, RawEvent)>, out: &mut Vec<RawEvent>, ids: &mut Ids| {
        if let Some((_, mut e)) = p.take() {
            e.id = ids.next();
            ids.0 += 1; // a gap: a lone rename is never taken for half of a pair
            out.push(e);
        }
    };
    for (wd, mask, cookie, name) in seen {
        if mask.contains(ReadFlags::QUEUE_OVERFLOW) {
            flush_lone(&mut pending, out, ids);
            out.push(RawEvent {
                path: String::new(),
                flags: flag::KERNEL_DROPPED,
                id: ids.next(),
            });
            continue;
        }
        if mask.contains(ReadFlags::IGNORED) {
            dirs.wds.remove(&wd);
            continue;
        }
        let (Some(dir), Some(name)) = (dirs.wds.get(&wd).cloned(), name) else {
            continue;
        };
        let path = child(&dir, &name);
        let kind = if mask.contains(ReadFlags::ISDIR) {
            flag::ITEM_IS_DIR
        } else {
            flag::ITEM_IS_FILE
        };
        if mask.contains(ReadFlags::MOVED_FROM) {
            flush_lone(&mut pending, out, ids);
            if kind == flag::ITEM_IS_DIR {
                dirs.forget(&path);
            }
            pending = Some((
                cookie,
                RawEvent {
                    path,
                    flags: flag::ITEM_RENAMED | kind,
                    id: 0,
                },
            ));
            continue;
        }
        if mask.contains(ReadFlags::MOVED_TO) {
            if kind == flag::ITEM_IS_DIR {
                let _ = dirs.add_tree(Path::new(&path));
            }
            let to = RawEvent {
                path,
                flags: flag::ITEM_RENAMED | kind,
                id: 0,
            };
            match pending.take() {
                Some((c, mut from)) if c == cookie => {
                    from.id = ids.next();
                    let mut to = to;
                    to.id = ids.next();
                    ids.0 += 1;
                    out.push(from);
                    out.push(to);
                }
                other => {
                    pending = other;
                    flush_lone(&mut pending, out, ids);
                    let mut to = to;
                    to.id = ids.next();
                    ids.0 += 1;
                    out.push(to);
                }
            }
            continue;
        }
        flush_lone(&mut pending, out, ids);
        if mask.contains(ReadFlags::CREATE) {
            out.push(RawEvent {
                path: path.clone(),
                flags: flag::ITEM_CREATED | kind,
                id: ids.next(),
            });
            if kind == flag::ITEM_IS_DIR {
                // what was made in it before its watch existed is told as created
                let _ = dirs.add_tree(Path::new(&path));
                announce(&path, ids, out);
            }
        } else if mask.contains(ReadFlags::DELETE) {
            if kind == flag::ITEM_IS_DIR {
                dirs.forget(&path);
            }
            out.push(RawEvent {
                path,
                flags: flag::ITEM_REMOVED | kind,
                id: ids.next(),
            });
        } else if mask.contains(ReadFlags::MODIFY) {
            out.push(RawEvent {
                path,
                flags: flag::ITEM_MODIFIED | kind,
                id: ids.next(),
            });
        } else if mask.contains(ReadFlags::ATTRIB) {
            out.push(RawEvent {
                path,
                flags: flag::ITEM_INODE_META_MOD | kind,
                id: ids.next(),
            });
        }
    }
    flush_lone(&mut pending, out, ids);
}

fn announce(dir: &str, ids: &mut Ids, out: &mut Vec<RawEvent>) {
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    for e in rd.flatten() {
        let Ok(t) = e.file_type() else {
            continue;
        };
        let p = e.path().to_string_lossy().into_owned();
        let kind = if t.is_dir() {
            flag::ITEM_IS_DIR
        } else {
            flag::ITEM_IS_FILE
        };
        out.push(RawEvent {
            path: p.clone(),
            flags: flag::ITEM_CREATED | kind,
            id: ids.next(),
        });
        if t.is_dir() {
            announce(&p, ids, out);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[allow(clippy::unwrap_used)]
    fn mount_monitor_applies_the_configured_kubelet_path() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(
            dir.path().join("mountinfo"),
            "1 0 8:1 /data /custom/pods/alias rw - ext4 /dev/data rw\n",
        )
        .unwrap();
        let source = MountSource {
            table: Some(dir.path().join("mounts")),
        };
        assert_eq!(MountMonitor::snapshot("/", &source, "").len(), 1);
        assert!(MountMonitor::snapshot("/", &source, "/custom/pods").is_empty());
    }

    #[test]
    #[allow(clippy::unwrap_used)]
    fn mount_monitor_reports_only_changed_tables() {
        let dir = tempfile::tempdir().unwrap();
        let table = dir.path().join("mounts");
        fs::write(&table, "/dev/a /a ext4 rw 0 0\n").unwrap();
        let mut monitor = MountMonitor::new(
            "/".to_owned(),
            MountSource {
                table: Some(table.clone()),
            },
            String::new(),
        );
        assert!(!monitor.refresh(monitor.next));
        fs::write(table, "/dev/a /a ext4 rw 0 0\n/dev/b /b ext4 rw 0 0\n").unwrap();
        assert!(monitor.refresh(monitor.next));
        assert!(!monitor.refresh(monitor.next));
    }
}
