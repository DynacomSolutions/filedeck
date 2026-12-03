//! This device's own files, read straight from the file system.
//!
//! [`LocalBackend`] is a [`Backend`] with no server and no daemon behind it. Browse, Sizes,
//! Disk and Cleanup of "This Device" use it on every platform, so a fresh install shows real
//! folders at once. It runs on a worker thread: every call can block on a slow disk.

use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use fd_client::{
    Backend, CleanupGroup, CleanupItem, ClientError, DiskPressureSnapshot, DuEntry, FsEntry,
    MountInfo, NodeInfo, TrashJobResponse,
};

/// Name of the folder (in the home folder) that approved cleanup items move into.
pub const TRASH_DIR: &str = ".filedeck-trash";
/// A size walk stops after this many entries, and marks its rows as partial.
const MAX_WALK_ENTRIES: u64 = 8_000_000;
/// A size walk stops after this long, and marks its rows as partial.
const MAX_WALK_TIME: Duration = Duration::from_secs(90);
/// How often a running walk hands its progress to the UI.
const PROGRESS_EVERY: Duration = Duration::from_millis(200);
/// Cleanup scans one folder for at most this long.
const CLEANUP_WALK_TIME: Duration = Duration::from_secs(8);
/// Items below this size are not worth a cleanup row.
const CLEANUP_MIN_BYTES: u64 = 8 << 20;

fn err(path: &Path, e: &std::io::Error) -> ClientError {
    ClientError::Local(format!("{}: {e}", path.display()))
}

pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
}

/// The file system of this device as a backend. One node, named after the device.
#[derive(Debug, Clone)]
pub struct LocalBackend {
    name: String,
    home: PathBuf,
    /// Counts the size walks of this backend. A walk that sees a newer number stops.
    walks: Arc<AtomicU64>,
}

impl LocalBackend {
    pub fn new(name: impl Into<String>) -> Self {
        Self::with_home(name, home_dir().unwrap_or_else(|| PathBuf::from("/")))
    }

    /// A backend whose home folder is `home`. Cleanup scans below it and trash goes into it.
    pub fn with_home(name: impl Into<String>, home: PathBuf) -> Self {
        Self {
            name: name.into(),
            home,
            walks: Arc::new(AtomicU64::new(0)),
        }
    }
}

fn mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
}

fn path_text(p: &Path) -> String {
    p.display().to_string()
}

/// Bytes that a file takes on the disk. Unix counts 512-byte blocks.
fn disk_bytes(meta: &fs::Metadata) -> u64 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.blocks().saturating_mul(512)
    }
    #[cfg(not(unix))]
    {
        meta.len()
    }
}

#[derive(Debug, Default, Clone, Copy)]
struct Counts {
    bytes: u64,
    disk: u64,
    files: u64,
    dirs: u64,
    entries: u64,
    partial: bool,
}

/// What stops a walk: a newer walk, the clock or the entry cap.
struct Limits {
    /// The walk counter and the number this walk started with. None: nothing replaces it.
    token: Option<(Arc<AtomicU64>, u64)>,
    start: Instant,
    budget: Duration,
}

impl Limits {
    fn replaced(&self) -> bool {
        self.token
            .as_ref()
            .is_some_and(|(live, mine)| live.load(Ordering::SeqCst) != *mine)
    }

    fn spent(&self, entries: u64) -> bool {
        entries >= MAX_WALK_ENTRIES || self.start.elapsed() >= self.budget
    }
}

/// Sums one entry: a file, or a folder and everything below it. Symbolic links count as links
/// and are never followed, so a loop cannot trap the walk. `tick` runs now and then and
/// returns false to stop. False is returned when the walk stopped early.
fn walk(root: &Path, c: &mut Counts, lim: &Limits, tick: &mut dyn FnMut(&Counts) -> bool) -> bool {
    let mut stack = vec![root.to_path_buf()];
    let mut stop = |c: &mut Counts| {
        if lim.replaced() || lim.spent(c.entries) || !tick(c) {
            c.partial = lim.spent(c.entries);
            return true;
        }
        false
    };
    while let Some(dir) = stack.pop() {
        if stop(c) {
            return false;
        }
        let Ok(meta) = fs::symlink_metadata(&dir) else {
            continue;
        };
        c.entries += 1;
        if !meta.is_dir() {
            c.files += 1;
            c.bytes += meta.len();
            c.disk += disk_bytes(&meta);
            continue;
        }
        c.dirs += 1;
        c.disk += disk_bytes(&meta);
        let Ok(read) = fs::read_dir(&dir) else {
            continue;
        };
        for item in read.flatten() {
            let Ok(ft) = item.file_type() else {
                continue;
            };
            if ft.is_dir() {
                stack.push(item.path());
                continue;
            }
            c.entries += 1;
            if let Ok(m) = item.metadata() {
                c.files += 1;
                c.bytes += m.len();
                c.disk += disk_bytes(&m);
            }
            if c.entries & 1023 == 0 && stop(c) {
                return false;
            }
        }
    }
    true
}

fn sort_rows(rows: &mut [DuEntry]) {
    rows.sort_by(|a, b| {
        b.disk_bytes
            .max(b.bytes)
            .cmp(&a.disk_bytes.max(a.bytes))
            .then_with(|| a.path.cmp(&b.path))
    });
}

fn row_of(path: &Path, c: &Counts, partial: bool) -> DuEntry {
    DuEntry {
        path: path_text(path),
        bytes: c.bytes,
        disk_bytes: c.disk,
        files: c.files,
        dirs: c.dirs,
        stale: partial || c.partial,
    }
}

impl Backend for LocalBackend {
    fn is_local(&self) -> bool {
        true
    }

    fn cancel_scans(&self) {
        self.walks.fetch_add(1, Ordering::SeqCst);
    }

    fn list_nodes(&self) -> Result<Vec<NodeInfo>, ClientError> {
        Ok(vec![NodeInfo {
            name: self.name.clone(),
            online: true,
            os: Some(std::env::consts::OS.to_owned()),
            version: Some(env!("CARGO_PKG_VERSION").to_owned()),
            watched: None,
        }])
    }

    fn list_dir(&self, _node: &str, path: &str) -> Result<Vec<FsEntry>, ClientError> {
        let dir = Path::new(path);
        let read = fs::read_dir(dir).map_err(|e| err(dir, &e))?;
        let mut out: Vec<FsEntry> = Vec::new();
        for item in read.flatten() {
            let p = item.path();
            // a link to a folder opens as a folder
            let meta = match item.metadata() {
                Ok(m) if m.file_type().is_symlink() => fs::metadata(&p).unwrap_or(m),
                Ok(m) => m,
                Err(_) => continue,
            };
            out.push(FsEntry {
                name: item.file_name().to_string_lossy().into_owned(),
                path: path_text(&p),
                is_dir: meta.is_dir(),
                size: if meta.is_dir() { 0 } else { meta.len() },
                mtime_ms: mtime_ms(&meta),
            });
        }
        out.sort_by(|a, b| {
            b.is_dir
                .cmp(&a.is_dir)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        Ok(out)
    }

    fn du(&self, node: &str, path: &str) -> Result<Vec<DuEntry>, ClientError> {
        let mut last = Vec::new();
        self.du_stream(node, path, &mut |rows, _| last = rows)?;
        Ok(last)
    }

    fn du_stream(
        &self,
        _node: &str,
        path: &str,
        emit: &mut dyn FnMut(Vec<DuEntry>, bool),
    ) -> Result<(), ClientError> {
        let dir = Path::new(path);
        let lim = Limits {
            token: Some((self.walks.clone(), self.walks.load(Ordering::SeqCst))),
            start: Instant::now(),
            budget: MAX_WALK_TIME,
        };
        let children: Vec<PathBuf> = fs::read_dir(dir)
            .map_err(|e| err(dir, &e))?
            .flatten()
            .map(|i| i.path())
            .collect();
        let mut done: Vec<DuEntry> = Vec::new();
        let mut last_emit = Instant::now();
        let mut total = Counts::default();
        for child in children {
            let mut c = Counts {
                entries: total.entries,
                ..Counts::default()
            };
            let finished = {
                let done_ref = &done;
                let mut tick = |now: &Counts| {
                    if last_emit.elapsed() >= PROGRESS_EVERY {
                        let mut rows = done_ref.clone();
                        rows.push(row_of(&child, now, true));
                        sort_rows(&mut rows);
                        emit(rows, false);
                        last_emit = Instant::now();
                    }
                    true
                };
                walk(&child, &mut c, &lim, &mut tick)
            };
            if lim.replaced() {
                return Ok(());
            }
            total.entries = c.entries;
            done.push(row_of(&child, &c, !finished));
            if !finished {
                // out of time: the rest of the folders are not counted
                break;
            }
            if last_emit.elapsed() >= PROGRESS_EVERY {
                let mut rows = done.clone();
                sort_rows(&mut rows);
                emit(rows, false);
                last_emit = Instant::now();
            }
        }
        sort_rows(&mut done);
        emit(done, true);
        Ok(())
    }

    fn disk_pressure(&self, node: &str) -> Result<DiskPressureSnapshot, ClientError> {
        // load figures need a daemon; the mounts list is what a device shows on its own
        Ok(DiskPressureSnapshot {
            node: node.to_owned(),
            state: "ok".to_owned(),
            disks: Vec::new(),
        })
    }

    fn mounts(&self, _node: &str) -> Result<Vec<MountInfo>, ClientError> {
        Ok(read_mounts())
    }

    fn cleanup_candidates(&self, _node: &str) -> Result<Vec<CleanupGroup>, ClientError> {
        Ok(scan_cleanup(&self.home))
    }

    fn approve_trash(
        &self,
        _node: &str,
        paths: &[String],
    ) -> Result<TrashJobResponse, ClientError> {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let dest = self.home.join(TRASH_DIR).join(secs.to_string());
        let mut moved = 0usize;
        for text in paths {
            let src = Path::new(text);
            if !trashable(src, &self.home) {
                return Err(ClientError::Local(format!(
                    "{text}: only items inside your home folder can go to the trash"
                )));
            }
            fs::create_dir_all(&dest).map_err(|e| err(&dest, &e))?;
            let name = src
                .file_name()
                .map_or_else(|| "item".to_owned(), |n| n.to_string_lossy().into_owned());
            let mut target = dest.join(&name);
            let mut n = 1;
            while target.exists() {
                target = dest.join(format!("{name}.{n}"));
                n += 1;
            }
            fs::rename(src, &target).map_err(|e| err(src, &e))?;
            moved += 1;
        }
        Ok(TrashJobResponse {
            id: format!("local-{secs}"),
            state: format!("moved {moved} to {}", dest.display()),
        })
    }
}

/// An item may go to the trash when it is below the home folder and is not the trash itself.
fn trashable(path: &Path, home: &Path) -> bool {
    path.is_absolute()
        && path.starts_with(home)
        && path != home
        && !path.starts_with(home.join(TRASH_DIR))
        && !path.components().any(|c| matches!(c, Component::ParentDir))
}

// ---- mounts ------------------------------------------------------------------------------

/// Mounts that carry real files. Pseudo file systems have no device path and are skipped.
fn real_device(source: &str) -> bool {
    source.starts_with('/') || source.contains(":/") || source.starts_with("\\\\")
}

/// Reads the output of `df -P -k`. `types` maps a mount point to its file system type.
pub fn parse_df(text: &str, types: &HashMap<String, String>) -> Vec<MountInfo> {
    let mut by_device: Vec<(String, MountInfo)> = Vec::new();
    for line in text.lines().skip(1) {
        let f: Vec<&str> = line.split_whitespace().collect();
        if f.len() < 6 || !real_device(f[0]) {
            continue;
        }
        let (Ok(total), Ok(avail)) = (f[1].parse::<u64>(), f[3].parse::<u64>()) else {
            continue;
        };
        if total == 0 {
            continue;
        }
        let mount = f[5..].join(" ");
        let info = MountInfo {
            fs_type: types.get(&mount).cloned(),
            path: mount,
            total_bytes: total.saturating_mul(1024),
            free_bytes: avail.saturating_mul(1024),
        };
        // one device can show up at many mount points: keep the shortest path
        match by_device.iter_mut().find(|(dev, _)| dev == f[0]) {
            Some((_, kept)) if info.path.len() < kept.path.len() => *kept = info,
            Some(_) => {}
            None => by_device.push((f[0].to_owned(), info)),
        }
    }
    let mut out: Vec<MountInfo> = by_device.into_iter().map(|(_, m)| m).collect();
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

fn mount_types() -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Ok(text) = fs::read_to_string("/proc/mounts") {
        for line in text.lines() {
            let f: Vec<&str> = line.split_whitespace().collect();
            if f.len() >= 3 {
                map.insert(f[1].replace("\\040", " "), f[2].to_owned());
            }
        }
    }
    map
}

/// The real disks of this device with their size and free space, from `df`.
pub fn read_mounts() -> Vec<MountInfo> {
    if cfg!(windows) {
        return Vec::new();
    }
    let Ok(out) = Command::new("df").args(["-P", "-k"]).output() else {
        return Vec::new();
    };
    parse_df(&String::from_utf8_lossy(&out.stdout), &mount_types())
}

/// The share of used space of the disk that holds `path`, from 0 to 1.
pub fn usage_of(mounts: &[MountInfo], path: &str) -> Option<f32> {
    let best = mounts
        .iter()
        .filter(|m| Path::new(path).starts_with(&m.path))
        .max_by_key(|m| m.path.len())?;
    if best.total_bytes == 0 {
        return None;
    }
    let used = best.total_bytes.saturating_sub(best.free_bytes);
    Some((used as f64 / best.total_bytes as f64) as f32)
}

// ---- cleanup -----------------------------------------------------------------------------

#[derive(Clone, Copy)]
enum Scan {
    /// Every direct child is one item.
    Children,
    /// Direct children that nobody has changed for this many days are items.
    OlderThan(u64),
}

struct Source {
    id: &'static str,
    category: &'static str,
    reason: &'static str,
    below_home: &'static str,
    scan: Scan,
}

const SOURCES: &[Source] = &[
    Source {
        id: "cache-linux",
        category: "caches",
        reason: "Application caches that programs rebuild when they need them",
        below_home: ".cache",
        scan: Scan::Children,
    },
    Source {
        id: "cache-macos",
        category: "caches",
        reason: "Application caches that programs rebuild when they need them",
        below_home: "Library/Caches",
        scan: Scan::Children,
    },
    Source {
        id: "xcode",
        category: "build-cache",
        reason: "Xcode build output that the next build creates again",
        below_home: "Library/Developer/Xcode/DerivedData",
        scan: Scan::Children,
    },
    Source {
        id: "downloads",
        category: "downloads",
        reason: "Downloads that nobody has changed for ninety days",
        below_home: "Downloads",
        scan: Scan::OlderThan(90),
    },
    Source {
        id: "downloads-android",
        category: "downloads",
        reason: "Downloads that nobody has changed for ninety days",
        below_home: "Download",
        scan: Scan::OlderThan(90),
    },
    Source {
        id: "npm",
        category: "build-cache",
        reason: "Package downloads that the package manager fetches again",
        below_home: ".npm/_cacache",
        scan: Scan::Children,
    },
    Source {
        id: "cargo",
        category: "build-cache",
        reason: "Rust crate downloads that Cargo fetches again",
        below_home: ".cargo/registry/cache",
        scan: Scan::Children,
    },
];

/// Looks for well-known folders that are safe to clear. Missing folders give no group.
pub fn scan_cleanup(home: &Path) -> Vec<CleanupGroup> {
    let mut groups = Vec::new();
    for src in SOURCES {
        let dir = home.join(src.below_home);
        let Ok(read) = fs::read_dir(&dir) else {
            continue;
        };
        let mut items: Vec<CleanupItem> = Vec::new();
        for child in read.flatten() {
            let p = child.path();
            let Ok(meta) = fs::symlink_metadata(&p) else {
                continue;
            };
            if let Scan::OlderThan(days) = src.scan {
                let age = SystemTime::now()
                    .duration_since(meta.modified().unwrap_or(UNIX_EPOCH))
                    .unwrap_or_default();
                if age < Duration::from_secs(days * 86_400) {
                    continue;
                }
            }
            // only the clock stops a cleanup scan
            let lim = Limits {
                token: None,
                start: Instant::now(),
                budget: CLEANUP_WALK_TIME,
            };
            let mut c = Counts::default();
            walk(&p, &mut c, &lim, &mut |_| true);
            let bytes = c.disk.max(c.bytes);
            if bytes >= CLEANUP_MIN_BYTES {
                items.push(CleanupItem {
                    path: path_text(&p),
                    bytes,
                    links: 0,
                });
            }
        }
        if items.is_empty() {
            continue;
        }
        items.sort_by(|a, b| b.bytes.cmp(&a.bytes).then_with(|| a.path.cmp(&b.path)));
        let total_bytes = items.iter().map(|i| i.bytes).sum();
        groups.push(CleanupGroup {
            id: src.id.to_owned(),
            category: src.category.to_owned(),
            reason: src.reason.to_owned(),
            items,
            total_bytes,
        });
    }
    groups
}

// ---- paths -------------------------------------------------------------------------------

/// One part of a breadcrumb trail: its label and the full path it opens.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Crumb {
    pub label: String,
    pub path: String,
}

/// The trail of a path. The first crumb is the root, named `root_label`.
pub fn crumbs(path: &str, root_label: &str) -> Vec<Crumb> {
    let mut out = Vec::new();
    let mut acc = PathBuf::new();
    for comp in Path::new(path).components() {
        match comp {
            Component::RootDir => {
                acc.push(comp.as_os_str());
                if !out.is_empty() {
                    continue;
                }
                out.push(Crumb {
                    label: root_label.to_owned(),
                    path: path_text(&acc),
                });
            }
            Component::Prefix(p) => {
                acc.push(comp.as_os_str());
                out.push(Crumb {
                    label: p.as_os_str().to_string_lossy().into_owned(),
                    path: path_text(&acc),
                });
            }
            Component::Normal(n) => {
                acc.push(n);
                out.push(Crumb {
                    label: n.to_string_lossy().into_owned(),
                    path: path_text(&acc),
                });
            }
            Component::CurDir | Component::ParentDir => {}
        }
    }
    if out.is_empty() {
        out.push(Crumb {
            label: root_label.to_owned(),
            path: "/".to_owned(),
        });
    }
    out
}

/// The folder above `path`, or the root when there is none.
pub fn parent_path(path: &str) -> String {
    match Path::new(path.trim_end_matches(['/', '\\']))
        .parent()
        .map(path_text)
    {
        Some(p) if !p.is_empty() => p,
        _ => "/".to_owned(),
    }
}

/// Folders that a user wants one press away: home, the root, downloads.
pub fn quick_roots(home: &str) -> Vec<(&'static str, String)> {
    let mut out = vec![("Home", home.to_owned())];
    if cfg!(target_os = "android") {
        return out;
    }
    let downloads = Path::new(home).join("Downloads");
    if downloads.is_dir() {
        out.push(("Downloads", path_text(&downloads)));
    }
    out.push(("Root", "/".to_owned()));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("fd-localfs-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let _ = fs::create_dir_all(&dir);
        dir
    }

    fn write(path: &Path, bytes: usize) {
        if let Some(p) = path.parent() {
            let _ = fs::create_dir_all(p);
        }
        let _ = fs::write(path, vec![b'x'; bytes]);
    }

    #[test]
    fn list_dir_reads_real_folders_with_folders_first() {
        let dir = scratch("list");
        write(&dir.join("b.txt"), 10);
        write(&dir.join("A.txt"), 20);
        let _ = fs::create_dir_all(dir.join("zeta"));
        let b = LocalBackend::with_home("dev", dir.clone());
        let rows = b.list_dir("dev", &path_text(&dir)).unwrap_or_default();
        let names: Vec<&str> = rows.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(names, ["zeta", "A.txt", "b.txt"]);
        assert!(rows[0].is_dir);
        assert_eq!(rows[1].size, 20);
        assert!(rows[2].mtime_ms > 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_dir_names_the_path_when_it_cannot_read() {
        let b = LocalBackend::with_home("dev", PathBuf::from("/"));
        let e = b.list_dir("dev", "/definitely/not/here").err();
        assert!(e.is_some_and(|e| e.to_string().contains("/definitely/not/here")));
    }

    #[test]
    fn du_sums_each_child_and_streams_a_final_list() {
        let dir = scratch("du");
        write(&dir.join("big/a.bin"), 5000);
        write(&dir.join("big/deep/b.bin"), 3000);
        write(&dir.join("small.txt"), 100);
        let b = LocalBackend::with_home("dev", dir.clone());
        let mut finals = 0;
        let mut rows = Vec::new();
        let r = b.du_stream("dev", &path_text(&dir), &mut |r, done| {
            if done {
                finals += 1;
                rows = r;
            }
        });
        assert!(r.is_ok());
        assert_eq!(finals, 1);
        assert_eq!(rows.len(), 2);
        assert!(rows[0].path.ends_with("big"));
        assert_eq!(rows[0].bytes, 8000);
        assert_eq!(rows[0].files, 2);
        assert_eq!(rows[1].bytes, 100);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_replaced_walk_stops_before_it_counts_anything() {
        let dir = scratch("cancel");
        write(&dir.join("d/f.bin"), 10);
        let b = LocalBackend::with_home("dev", dir.clone());
        let lim = Limits {
            token: Some((b.walks.clone(), 0)),
            start: Instant::now(),
            budget: Duration::from_secs(5),
        };
        b.cancel_scans();
        let mut c = Counts::default();
        assert!(!walk(&dir, &mut c, &lim, &mut |_| true));
        assert_eq!(c.files, 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn df_output_gives_real_disks_once_each() {
        let text = "Filesystem 1024-blocks Used Available Capacity Mounted on\n\
                    /dev/nvme0n1p2 1000 600 400 60% /\n\
                    /dev/nvme0n1p2 1000 600 400 60% /home\n\
                    tmpfs 500 0 500 0% /run\n\
                    /dev/sdb1 2000 500 1500 25% /mnt/Big Disk\n\
                    server:/export 4000 1000 3000 25% /net\n";
        let mut types = HashMap::new();
        types.insert("/".to_owned(), "ext4".to_owned());
        let m = parse_df(text, &types);
        let paths: Vec<&str> = m.iter().map(|m| m.path.as_str()).collect();
        assert_eq!(paths, ["/", "/mnt/Big Disk", "/net"]);
        assert_eq!(m[0].total_bytes, 1000 * 1024);
        assert_eq!(m[0].free_bytes, 400 * 1024);
        assert_eq!(m[0].fs_type.as_deref(), Some("ext4"));
        assert_eq!(usage_of(&m, "/home/x"), Some(0.6));
    }

    #[test]
    fn cleanup_lists_big_cache_folders_and_the_trash_moves_them() {
        let home = scratch("clean");
        write(&home.join(".cache/huge/a.bin"), 9 << 20);
        write(&home.join(".cache/tiny/a.bin"), 100);
        let b = LocalBackend::with_home("dev", home.clone());
        let groups = b.cleanup_candidates("dev").unwrap_or_default();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].items.len(), 1);
        let item = groups[0].items[0].path.clone();
        assert!(item.ends_with("huge"));
        let r = b.approve_trash("dev", std::slice::from_ref(&item));
        assert!(r.is_ok());
        assert!(!Path::new(&item).exists());
        assert!(home.join(TRASH_DIR).is_dir());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn the_trash_refuses_paths_outside_home() {
        let home = scratch("refuse");
        let b = LocalBackend::with_home("dev", home.clone());
        for bad in [
            "/etc/hosts".to_owned(),
            path_text(&home),
            format!("{}/../x", home.display()),
            "relative".to_owned(),
        ] {
            assert!(
                b.approve_trash("dev", std::slice::from_ref(&bad)).is_err(),
                "{bad}"
            );
        }
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn crumbs_start_at_the_root_label() {
        let c = crumbs("/Users/ann/docs", "This Device");
        let labels: Vec<&str> = c.iter().map(|c| c.label.as_str()).collect();
        assert_eq!(labels, ["This Device", "Users", "ann", "docs"]);
        assert_eq!(c[0].path, "/");
        assert_eq!(c[2].path, "/Users/ann");
        assert_eq!(crumbs("/", "node-a").len(), 1);
    }

    #[test]
    fn parent_path_stops_at_the_root() {
        assert_eq!(parent_path("/a/b"), "/a");
        assert_eq!(parent_path("/a"), "/");
        assert_eq!(parent_path("/"), "/");
        assert_eq!(parent_path("/a/b/"), "/a");
    }
}
