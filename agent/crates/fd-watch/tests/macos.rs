//! Real FSEvents on a macOS runner: events, a restart with replay, the overflow flags, a changed volume UUID, a mount and an unmount.
#![cfg(target_os = "macos")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use fd_events::{Kind, Scope, now_ms};
use fd_fs::MountSource;
use fd_store::SavedId;
use fd_watch::{Core, Delivery, Lifecycle, Sink, WatchConfig, Watcher, flag};

#[derive(Default)]
struct Collect(Mutex<Vec<Delivery>>);

impl Sink for Collect {
    fn deliver(&self, d: Delivery) {
        self.0.lock().unwrap().push(d);
    }
}

impl Collect {
    fn any(&self, f: impl Fn(&Delivery) -> bool) -> bool {
        self.0.lock().unwrap().iter().any(f)
    }

    fn has_event(&self, kind: Kind, path: &str) -> bool {
        self.any(|d| {
            d.events
                .iter()
                .any(|e| e.kind == kind && e.path.as_deref() == Some(path))
        })
    }

    fn ready(&self) -> bool {
        self.any(|d| matches!(d.lifecycle, Some(Lifecycle::Ready { .. })))
    }

    /// the last event id handled, per the deliveries so far
    fn last_ids(&self) -> Vec<SavedId> {
        let mut out: Vec<SavedId> = Vec::new();
        for d in self.0.lock().unwrap().iter() {
            for i in &d.ids {
                match out.iter_mut().find(|o| o.volume == i.volume) {
                    Some(o) => *o = i.clone(),
                    None => out.push(i.clone()),
                }
            }
        }
        out.iter_mut().for_each(|i| i.at = now_ms());
        out
    }
}

fn wait(what: &str, secs: u64, mut f: impl FnMut() -> bool) {
    let t0 = Instant::now();
    while !f() {
        assert!(
            t0.elapsed() < Duration::from_secs(secs),
            "timed out: {what}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn tmp(name: &str) -> PathBuf {
    let d = fs::canonicalize(std::env::temp_dir())
        .unwrap()
        .join(format!("fd-watch-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

fn config(root: &Path, saved: Vec<SavedId>, since: Option<i64>) -> WatchConfig {
    WatchConfig {
        root: root.to_str().unwrap().to_owned(),
        mounts: MountSource { table: None },
        kubelet_pods_dir: String::new(),
        exclude: vec![],
        ignore: Arc::new(|_| false),
        saved,
        saved_since: since,
        saved_min_epoch: since.map(|_| 1),
        inotify: false,
    }
}

fn start(
    root: &Path,
    saved: Vec<SavedId>,
    since: Option<i64>,
) -> (Watcher, Arc<Core>, Arc<Collect>) {
    let sink = Arc::new(Collect::default());
    let (w, core) = Watcher::start(
        config(root, saved, since),
        root.to_str().unwrap(),
        1,
        sink.clone(),
    )
    .unwrap();
    (w, core, sink)
}

#[test]
fn real_events_become_create_modify_move_and_delete() {
    let root = tmp("events");
    let (w, _core, sink) = start(&root, vec![], None);
    wait("ready", 30, || sink.ready());
    fs::write(root.join("a.txt"), "one").unwrap();
    wait("create", 20, || sink.has_event(Kind::Create, "/a.txt"));
    fs::create_dir(root.join("dir")).unwrap();
    wait("create dir", 20, || {
        sink.any(|d| {
            d.events
                .iter()
                .any(|e| e.kind == Kind::Create && e.dir && e.path.as_deref() == Some("/dir"))
        })
    });
    fs::rename(root.join("a.txt"), root.join("dir/b.txt")).unwrap();
    wait("move or create+delete", 20, || {
        sink.any(|d| {
            d.events.iter().any(|e| {
                e.kind == Kind::Move
                    && e.path.as_deref() == Some("/dir/b.txt")
                    && e.from.as_deref() == Some("/a.txt")
            })
        }) || (sink.has_event(Kind::Create, "/dir/b.txt") && sink.has_event(Kind::Delete, "/a.txt"))
    });
    fs::remove_file(root.join("dir/b.txt")).unwrap();
    wait("delete", 20, || sink.has_event(Kind::Delete, "/dir/b.txt"));
    // the parents are told to be read again
    assert!(sink.any(|d| d.folders.iter().any(|f| f.path == "/dir")));
    // an id is saved with the work
    assert!(!sink.last_ids().is_empty());
    w.stop();
    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn a_restart_replays_what_happened_while_the_agent_was_down() {
    let root = tmp("replay");
    let (w, core, sink) = start(&root, vec![], None);
    wait("ready", 30, || sink.ready());
    fs::write(root.join("before.txt"), "x").unwrap();
    wait("first event", 20, || {
        sink.has_event(Kind::Create, "/before.txt")
    });
    let (since, min) = core.chain().unwrap();
    let saved = sink.last_ids();
    assert_eq!(saved.len(), 1);
    assert!(!saved[0].uuid.is_empty(), "the volume has a UUID");
    // the agent is killed
    w.stop();
    fs::write(root.join("while-down-1.txt"), "x").unwrap();
    fs::create_dir(root.join("while-down-dir")).unwrap();
    fs::write(root.join("while-down-dir/2.txt"), "x").unwrap();
    std::thread::sleep(Duration::from_millis(500));
    let (w2, core2, sink2) = start(&root, saved, Some(since));
    wait("replayed", 30, || {
        sink2.has_event(Kind::Create, "/while-down-1.txt")
            && sink2.has_event(Kind::Create, "/while-down-dir/2.txt")
    });
    wait("ready after the history", 30, || sink2.ready());
    assert!(
        !sink2.any(|d| d.events.iter().any(|e| e.kind == Kind::Reset)),
        "a replay with no gap is no reset"
    );
    assert!(
        !sink2.has_event(Kind::Create, "/before.txt"),
        "what was handled is not repeated"
    );
    assert_eq!(
        core2.chain().map(|c| (c.0, c.1)),
        Some((since, min)),
        "the chain goes on"
    );
    w2.stop();
    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn a_volume_that_changed_its_uuid_is_reset_and_marked_stale() {
    let root = tmp("uuid");
    let (w, _core, sink) = start(&root, vec![], None);
    wait("ready", 30, || sink.ready());
    let real_uuid = {
        fs::write(root.join("x"), "x").unwrap();
        wait("event", 20, || sink.has_event(Kind::Create, "/x"));
        sink.last_ids()[0].clone()
    };
    w.stop();
    let wrong = SavedId {
        uuid: "00000000-0000-0000-0000-000000000000".into(),
        ..real_uuid
    };
    let (w2, core2, sink2) = start(&root, vec![wrong], Some(1000));
    wait("ready", 30, || sink2.ready());
    assert!(sink2.any(|d| d.events.iter().any(|e| e.kind == Kind::Reset
        && e.scope == Some(Scope::Filesystem)
        && e.path.as_deref() == Some("/"))));
    assert!(sink2.any(|d| d.stale.iter().any(|s| s.path == "/")));
    assert!(core2.status().ready);
    // events flow from now on
    fs::write(root.join("after"), "x").unwrap();
    wait("event after the reset", 20, || {
        sink2.has_event(Kind::Create, "/after")
    });
    w2.stop();
    fs::remove_dir_all(&root).unwrap();
}

#[test]
fn the_overflow_flags_mark_the_named_subtree_or_the_whole_volume() {
    let root = tmp("overflow");
    let (w, core, sink) = start(&root, vec![], None);
    wait("ready", 30, || sink.ready());
    let key = root.to_str().unwrap().to_owned();
    // the kernel does not drop events on demand: the flags go through the same path as the system's callback
    core.handle(
        &key,
        &[fd_watch::RawEvent {
            path: root.join("sub/deep").to_str().unwrap().into(),
            flags: flag::MUST_SCAN_SUBDIRS,
            id: u64::MAX - 5,
        }],
    );
    core.handle(
        &key,
        &[fd_watch::RawEvent {
            path: String::new(),
            flags: flag::KERNEL_DROPPED,
            id: u64::MAX - 4,
        }],
    );
    core.handle(
        &key,
        &[fd_watch::RawEvent {
            path: String::new(),
            flags: flag::USER_DROPPED,
            id: u64::MAX - 3,
        }],
    );
    let overflows: Vec<_> = sink
        .0
        .lock()
        .unwrap()
        .iter()
        .flat_map(|d| d.events.clone())
        .filter(|e| e.kind == Kind::Overflow)
        .collect();
    assert_eq!(overflows.len(), 3);
    assert_eq!(overflows[0].path.as_deref(), Some("/sub/deep"));
    assert_eq!(overflows[1].path.as_deref(), Some("/"));
    assert_eq!(core.status().lost_events, 3);
    w.stop();
    fs::remove_dir_all(&root).unwrap();
}

fn hdiutil(args: &[&str]) -> bool {
    Command::new("/usr/bin/hdiutil")
        .args(args)
        .output()
        .is_ok_and(|o| {
            if !o.status.success() {
                eprintln!("hdiutil {args:?}: {}", String::from_utf8_lossy(&o.stderr));
            }
            o.status.success()
        })
}

#[test]
fn a_mount_is_watched_when_it_appears_and_uncovered_when_it_goes() {
    let root = tmp("mount");
    let (w, core, sink) = start(&root, vec![], None);
    wait("ready", 30, || sink.ready());
    let image = root
        .parent()
        .unwrap()
        .join(format!("fd-watch-image-{}.dmg", std::process::id()));
    let mountpoint = root.join("mnt");
    fs::create_dir(&mountpoint).unwrap();
    assert!(
        hdiutil(&[
            "create",
            "-size",
            "20m",
            "-fs",
            "APFS",
            "-volname",
            "FdWatch",
            "-ov",
            image.to_str().unwrap()
        ]),
        "the disk image was not made"
    );
    assert!(
        hdiutil(&[
            "attach",
            image.to_str().unwrap(),
            "-mountpoint",
            mountpoint.to_str().unwrap(),
            "-nobrowse"
        ]),
        "the disk image was not mounted"
    );
    wait("the new mount is covered", 30, || {
        core.status()
            .coverage
            .iter()
            .any(|c| c.path == "/mnt" && c.watched)
    });
    fs::write(mountpoint.join("file.txt"), "x").unwrap();
    wait("an event on the new volume", 20, || {
        sink.has_event(Kind::Create, "/mnt/file.txt")
    });
    assert!(hdiutil(&["detach", mountpoint.to_str().unwrap(), "-force"]));
    wait("the unmount is seen", 30, || {
        !core
            .status()
            .coverage
            .iter()
            .any(|c| c.path == "/mnt" && c.watched)
    });
    wait("the unmount reset is delivered", 30, || {
        sink.any(|d| {
            d.events.iter().any(|e| {
                e.kind == Kind::Reset
                    && e.scope == Some(Scope::Filesystem)
                    && e.path.as_deref() == Some("/mnt")
            })
        })
    });
    assert!(
        core.status().ready
            || core
                .status()
                .coverage
                .iter()
                .any(|c| c.path == "/" && c.watched),
        "the volume that holds the root is still watched"
    );
    w.stop();
    let _ = fs::remove_file(&image);
    fs::remove_dir_all(&root).unwrap();
}
