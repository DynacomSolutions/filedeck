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
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use fd_client::{
    Backend, CleanupGroup, CleanupItem, ClientError, DiskPressureSnapshot, DuEntry, EntryProps,
    FileRead, FsEntry, GitCommit, GitCounts, GitFileInfo, GitInfo, GitRemote, GitRepoInfo,
    GitSummary, MountInfo, NodeInfo, PermsChange, PermsResult, TrashJobResponse,
};

/// Name of the folder (in the home folder) that approved cleanup items move into. It is not the
/// `.filedeck-trash` of the agent, which has its own layout and rules.
pub const TRASH_DIR: &str = ".filedeck-local-trash";
/// Trashed items older than this are deleted when the cleanup list loads.
pub const TRASH_MAX_AGE: Duration = Duration::from_secs(7 * 86_400);
/// The id of the cleanup group that lists what the local trash holds.
pub const TRASH_GROUP: &str = "local-trash";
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

/// The shared storage of an Android phone. Reading it needs the "All files access" permission.
pub const ANDROID_SHARED: &str = "/storage/emulated/0";
/// The start of the error text for a shared storage that Android does not let the app read.
pub const STORAGE_DENIED: &str = "Storage access is not granted.";

/// The text of the error for a shared storage that the app may not read.
fn storage_denied_text() -> String {
    format!(
        "{STORAGE_DENIED} Allow \"All files access\" for FileDeck in Android Settings, or browse \
         app storage."
    )
}

/// True when `error` says that Android refused the shared storage.
pub fn is_storage_denied(error: &str) -> bool {
    error.contains(STORAGE_DENIED)
}

/// The folder where Android lists its storage volumes.
pub const ANDROID_STORAGE: &str = "/storage";

/// Folders that an app can never scan on Android, with or without "All files access". A size
/// scan that starts at one of them looks at the shared storage volumes instead.
const SYSTEM_ONLY: &[&str] = &["/proc", "/sys", "/dev", "/system", "/storage"];

/// True when `path` is the top of the file system or a system folder that Android keeps from
/// apps. `/storage` itself only lists the volumes, so it counts too.
pub fn is_system_only(path: &Path) -> bool {
    let text = path_text(path);
    let text = text.trim_end_matches('/');
    text.is_empty()
        || text == "/storage/emulated"
        || SYSTEM_ONLY
            .iter()
            .any(|s| text == *s || text.starts_with(&format!("{s}/")) && *s != "/storage")
}

/// True when a name below `/storage` is a volume that people can use: the id of an SD card or a
/// USB drive such as `1234-ABCD`. `emulated` (the primary volume, added on its own) and `self`
/// (a link to it) are not.
fn is_volume_name(name: &str) -> bool {
    !matches!(name, "" | "self" | "emulated")
        && !name.starts_with('.')
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// The storage volumes that a size scan covers on Android: the primary volume first, then each
/// other volume found in the names below `/storage` or in the text of `/proc/mounts`. It never
/// returns `/` or a system folder.
pub fn android_volume_roots(storage_names: &[String], mounts: &str) -> Vec<PathBuf> {
    let mut extra: Vec<String> = storage_names
        .iter()
        .filter(|n| is_volume_name(n))
        .cloned()
        .collect();
    for line in mounts.lines() {
        let Some(point) = line.split_whitespace().nth(1) else {
            continue;
        };
        if let Some(name) = point
            .strip_prefix("/storage/")
            .filter(|n| !n.contains('/') && is_volume_name(n))
        {
            extra.push(name.to_owned());
        }
    }
    extra.sort();
    extra.dedup();
    let mut roots = vec![PathBuf::from(ANDROID_SHARED)];
    roots.extend(
        extra
            .into_iter()
            .map(|n| Path::new(ANDROID_STORAGE).join(n)),
    );
    roots
}

/// The storage volumes of this phone that exist now, from `/storage` and `/proc/mounts`.
pub fn android_shared_roots() -> Vec<PathBuf> {
    let names: Vec<String> = fs::read_dir(ANDROID_STORAGE)
        .map(|r| {
            r.flatten()
                .map(|e| e.file_name().to_string_lossy().into_owned())
                .collect()
        })
        .unwrap_or_default();
    let mounts = fs::read_to_string("/proc/mounts").unwrap_or_default();
    android_volume_roots(&names, &mounts)
}

/// The private folder of the app on Android (`filesDir`): `/data/user/0/<package>/files`. The
/// package is the name of the process. Other systems have no such folder.
pub fn android_app_dir(cmdline: &str) -> Option<PathBuf> {
    let package = cmdline.split('\0').next()?.trim();
    (!package.is_empty() && package.contains('.') && !package.contains('/'))
        .then(|| PathBuf::from("/data/user/0").join(package).join("files"))
}

/// The folder that browsing falls back to when the shared storage is not allowed: the app's own
/// storage on Android, the home folder elsewhere.
pub fn app_storage_dir() -> Option<PathBuf> {
    if cfg!(target_os = "android")
        && let Some(dir) = fs::read_to_string("/proc/self/cmdline")
            .ok()
            .and_then(|c| android_app_dir(&c))
        && dir.is_dir()
    {
        return Some(dir);
    }
    home_dir()
}

/// The file system of this device as a backend. One node, named after the device.
#[derive(Debug, Clone)]
pub struct LocalBackend {
    name: String,
    home: PathBuf,
    /// Counts the size walks of this backend. A walk that sees a newer number stops.
    walks: Arc<AtomicU64>,
    /// True on a phone: size scans start at the storage volumes, never at `/`.
    android: bool,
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
            android: cfg!(target_os = "android"),
        }
    }

    /// Makes the backend scan like an Android phone does, for a test on another system.
    #[cfg(test)]
    fn on_android(mut self) -> Self {
        self.android = true;
        self
    }

    /// The folders that a size scan of `dir` counts, one row each.
    fn scan_children(&self, dir: &Path) -> Result<Vec<PathBuf>, ClientError> {
        let denied = || ClientError::Local(storage_denied_text());
        if self.android && is_system_only(dir) {
            // an app cannot read `/`: the volumes of the phone are the top of its storage
            let roots = android_shared_roots();
            if let Err(e) = fs::read_dir(&roots[0])
                && e.kind() == std::io::ErrorKind::PermissionDenied
            {
                return Err(denied());
            }
            return Ok(roots.into_iter().filter(|r| r.is_dir()).collect());
        }
        let read = fs::read_dir(dir).map_err(|e| {
            if self.android
                && e.kind() == std::io::ErrorKind::PermissionDenied
                && dir.starts_with(ANDROID_STORAGE)
            {
                denied()
            } else {
                err(dir, &e)
            }
        })?;
        Ok(read.flatten().map(|i| i.path()).collect())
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
    /// A folder below refused the read. Android keeps `Android/data` and `Android/obb` of
    /// other apps from every app, so their size is not counted.
    denied: bool,
}

/// What stops a walk: a newer walk, the clock or the entry cap.
struct Limits<'a> {
    /// Set by the tab that asked for the walk when it does not want it any more.
    cancel: Option<&'a AtomicBool>,
    /// The walk counter and the number this walk started with. None: nothing replaces it.
    token: Option<(Arc<AtomicU64>, u64)>,
    start: Instant,
    budget: Duration,
}

impl Limits<'_> {
    fn replaced(&self) -> bool {
        self.cancel.is_some_and(|c| c.load(Ordering::SeqCst))
            || self
                .token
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
        let read = match fs::read_dir(&dir) {
            Ok(read) => read,
            Err(e) => {
                c.denied |= e.kind() == std::io::ErrorKind::PermissionDenied;
                continue;
            }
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
        stale: partial || c.partial || c.denied,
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
        let read = fs::read_dir(dir).map_err(|e| {
            if e.kind() == std::io::ErrorKind::PermissionDenied && dir.starts_with(ANDROID_SHARED) {
                ClientError::Local(storage_denied_text())
            } else {
                err(dir, &e)
            }
        })?;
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
                size_scanned_at: None,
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
        node: &str,
        path: &str,
        emit: &mut dyn FnMut(Vec<DuEntry>, bool),
    ) -> Result<(), ClientError> {
        self.du_stream_with(node, path, &AtomicBool::new(false), emit)
    }

    fn du_stream_with(
        &self,
        _node: &str,
        path: &str,
        cancel: &AtomicBool,
        emit: &mut dyn FnMut(Vec<DuEntry>, bool),
    ) -> Result<(), ClientError> {
        if cancel.load(Ordering::SeqCst) {
            return Ok(());
        }
        let dir = Path::new(path);
        let lim = Limits {
            cancel: Some(cancel),
            token: Some((self.walks.clone(), self.walks.load(Ordering::SeqCst))),
            start: Instant::now(),
            budget: MAX_WALK_TIME,
        };
        let children = self.scan_children(dir)?;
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
        let secs = now_secs();
        let dest = self.home.join(TRASH_DIR).join(secs.to_string());
        let (mut moved, mut deleted) = (0usize, 0usize);
        let mut first_error: Option<ClientError> = None;
        // one item that fails does not stop the others: they move, and the error comes last
        for text in paths {
            let src = Path::new(text);
            let step = if in_trash(src, &self.home) {
                delete_item(src).map(|()| deleted += 1)
            } else if trashable(src, &self.home) {
                move_to(src, &dest).map(|()| moved += 1)
            } else {
                Err(ClientError::Local(format!(
                    "{text}: only items inside your home folder can go to the trash"
                )))
            };
            if let Err(e) = step
                && first_error.is_none()
            {
                first_error = Some(e);
            }
        }
        if let Some(e) = first_error {
            return Err(ClientError::Local(format!(
                "{e} ({} of {} items done)",
                moved + deleted,
                paths.len()
            )));
        }
        let state = if deleted > 0 && moved == 0 {
            format!("deleted {deleted} from the trash")
        } else {
            format!("moved {moved} to {}", dest.display())
        };
        Ok(TrashJobResponse {
            id: format!("local-{secs}"),
            state,
        })
    }

    fn read_file_range(
        &self,
        _node: &str,
        path: &str,
        max_bytes: usize,
    ) -> Result<FileRead, ClientError> {
        use std::io::Read;

        let target = Path::new(path);
        let meta = fs::metadata(target).map_err(|e| err(target, &e))?;
        if !meta.is_file() {
            return Err(ClientError::Local(
                "Only regular files can be previewed.".to_owned(),
            ));
        }
        let mut opts = fs::OpenOptions::new();
        opts.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.custom_flags(libc::O_NONBLOCK);
        }
        let file = opts.open(target).map_err(|e| err(target, &e))?;
        // Re-check the opened file descriptor to prevent TOCTOU swaps to a FIFO or device.
        let open_meta = file.metadata().map_err(|e| err(target, &e))?;
        if !open_meta.is_file() {
            return Err(ClientError::Local(
                "Only regular files can be previewed.".to_owned(),
            ));
        }
        let total_size = open_meta.len();
        let mut bytes = Vec::with_capacity((total_size as usize).min(max_bytes));
        file.take(max_bytes as u64)
            .read_to_end(&mut bytes)
            .map_err(|e| err(target, &e))?;
        let truncated = total_size > bytes.len() as u64;
        Ok(FileRead {
            bytes,
            truncated,
            total_size,
        })
    }

    fn entry_props(&self, _node: &str, path: &str) -> Result<EntryProps, ClientError> {
        local_entry_props(Path::new(path))
    }

    fn set_perms(&self, _node: &str, change: &PermsChange) -> Result<PermsResult, ClientError> {
        local_set_perms(change)
    }

    fn git_info(&self, _node: &str, path: &str) -> Result<GitInfo, ClientError> {
        Ok(local_git_info(Path::new(path)))
    }
}

fn local_entry_props(path: &Path) -> Result<EntryProps, ClientError> {
    let meta = fs::symlink_metadata(path).map_err(|e| err(path, &e))?;
    let file_type = meta.file_type();
    let kind = if file_type.is_symlink() {
        "symlink"
    } else if file_type.is_dir() {
        "dir"
    } else if file_type.is_file() {
        "file"
    } else {
        "other"
    };
    let link_target = if file_type.is_symlink() {
        fs::read_link(path)
            .ok()
            .map(|target| target.to_string_lossy().into_owned())
    } else {
        None
    };
    let link_dir = file_type.is_symlink() && fs::metadata(path).is_ok_and(|m| m.is_dir());
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "/".to_owned());
    let mtime = to_millis(meta.modified());
    let atime = to_millis(meta.accessed());
    let ctime = to_millis(meta.created()).max(mtime);

    #[cfg(unix)]
    let (disk_bytes, mode, uid, gid, nlink, ino) = {
        use std::os::unix::fs::MetadataExt;
        (
            meta.blocks().saturating_mul(512),
            meta.mode(),
            meta.uid(),
            meta.gid(),
            meta.nlink(),
            meta.ino(),
        )
    };
    #[cfg(not(unix))]
    let (disk_bytes, mode, uid, gid, nlink, ino) = (
        meta.len(),
        if file_type.is_dir() { 0o755 } else { 0o644 },
        0,
        0,
        1,
        0,
    );

    Ok(EntryProps {
        name,
        path: path_text(path),
        kind: kind.to_owned(),
        size: meta.len(),
        disk_bytes,
        mtime,
        atime,
        ctime,
        mode,
        uid,
        gid,
        owner: None,
        group: None,
        nlink,
        ino,
        link_target,
        link_dir,
    })
}

fn to_millis(time: std::io::Result<SystemTime>) -> i64 {
    time.ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn local_set_perms(change: &PermsChange) -> Result<PermsResult, ClientError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let path = Path::new(&change.path);
        if let Some(mode) = change.mode {
            fs::set_permissions(path, fs::Permissions::from_mode(mode & 0o7777))
                .map_err(|e| err(path, &e))?;
            return Ok(PermsResult {
                changed: 1,
                skipped: 0,
                errors: 0,
                queued: false,
            });
        }
        Err(ClientError::Local(
            "Only mode changes are supported on local files.".to_owned(),
        ))
    }
    #[cfg(not(unix))]
    {
        let _ = change;
        Err(ClientError::Local(
            "Changing permissions is not supported on this platform.".to_owned(),
        ))
    }
}

/// Strips any userinfo (`user:pass@`) from a URL with a scheme so credentials never display.
pub(crate) fn strip_url_user_info(url: &str) -> String {
    let Some(scheme_end) = url.find("://") else {
        return url.to_owned();
    };
    let scheme = &url[..scheme_end];
    if scheme.is_empty()
        || !scheme.as_bytes()[0].is_ascii_alphabetic()
        || !scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'))
    {
        return url.to_owned();
    }
    let after_scheme = &url[scheme_end + 3..];
    let authority_end = after_scheme
        .find(['/', '?', '#', ' ', '\t', '\r', '\n'])
        .unwrap_or(after_scheme.len());
    let authority = &after_scheme[..authority_end];
    if let Some(at) = authority.rfind('@') {
        format!(
            "{scheme}://{}{}",
            &authority[at + 1..],
            &after_scheme[authority_end..]
        )
    } else {
        url.to_owned()
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod safe_git {
    use std::io::Read;
    use std::path::Path;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    const GIT_TIMEOUT: Duration = Duration::from_secs(5);
    const GIT_MAX_BYTES: usize = 4 * 1024 * 1024;
    const PROBE_MAX_BYTES: usize = 1024 * 1024;

    const NULL_DEVICE: &str = if cfg!(windows) { "NUL" } else { "/dev/null" };

    const BASE_ARGS: &[&str] = &[
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.quotepath=off",
        "-c",
        "core.pager=cat",
        "-c",
        "color.ui=false",
        "-c",
        "gc.auto=0",
        "-c",
        "maintenance.auto=false",
        "-c",
        "core.untrackedCache=false",
        "-c",
        "diff.ignoreSubmodules=dirty",
        "-c",
        "status.submoduleSummary=false",
        "-c",
        "log.showSignature=false",
        "-c",
        "gpg.program=false",
        "-c",
        "gpg.openpgp.program=false",
        "-c",
        "gpg.x509.program=false",
        "-c",
        "gpg.ssh.program=false",
        "-c",
        "gpg.ssh.defaultKeyCommand=false",
        "-c",
        "core.sshCommand=false",
        "-c",
        "core.askPass=false",
        "-c",
        "core.editor=false",
        "-c",
        "sequence.editor=false",
        "-c",
        "core.alternateRefsCommand=false",
        "-c",
        "credential.helper=",
        "-c",
        "uploadpack.packObjectsHook=false",
        "-c",
        "web.browser=false",
        "-c",
        "protocol.allow=never",
        "-c",
        "submodule.recurse=false",
        "-c",
        "fetch.recurseSubmodules=false",
    ];

    fn is_object_only(subcommand: &str) -> bool {
        matches!(
            subcommand,
            "rev-parse"
                | "symbolic-ref"
                | "check-ref-format"
                | "cat-file"
                | "for-each-ref"
                | "rev-list"
                | "merge-base"
                | "log"
                | "show"
                | "stash"
                | "remote"
                | "config"
        )
    }

    fn base_command(dir: &Path, extra_env: &[(String, String)], args: &[&str]) -> Command {
        let mut cmd = Command::new("git");
        cmd.arg("-C")
            .arg(dir)
            .args(BASE_ARGS)
            .args(["-c", &format!("core.hooksPath={NULL_DEVICE}")])
            .args(["-c", &format!("core.excludesFile={NULL_DEVICE}")])
            .args(["-c", &format!("core.attributesFile={NULL_DEVICE}")])
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .env("LC_ALL", "C")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", NULL_DEVICE)
            .env("GIT_ASKPASS", "true")
            .env("GIT_PAGER", "cat")
            .env("GIT_NO_REPLACE_OBJECTS", "1")
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_ALTERNATE_OBJECT_DIRECTORIES", "");
        for (k, v) in extra_env {
            cmd.env(k, v);
        }
        cmd
    }

    fn run_bounded(
        mut cmd: Command,
        timeout: Duration,
        max_bytes: usize,
    ) -> Option<(i32, Vec<u8>)> {
        let mut child = cmd.spawn().ok()?;
        let mut stdout = child.stdout.take()?;
        let reader = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 8192];
            let mut truncated = false;
            loop {
                match stdout.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        let room = max_bytes.saturating_sub(buf.len());
                        if room == 0 {
                            truncated = true;
                            break;
                        }
                        let take = n.min(room);
                        buf.extend_from_slice(&chunk[..take]);
                        if take < n {
                            truncated = true;
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            (buf, truncated)
        });
        let start = Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) => {
                    if start.elapsed() >= timeout {
                        let _ = child.kill();
                        let _ = child.wait();
                        break None;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(_) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
            }
        };
        let (buf, truncated) = reader.join().ok()?;
        if truncated {
            return None;
        }
        let code = status?.code()?;
        Some((code, buf))
    }

    /// Probes the repository's effective config for content filters and returns env overrides
    /// that neutralise every filter driver. Returns `None` if the probe fails or times out,
    /// in which case the caller must refuse to run the git command.
    fn filter_neutralised_env(dir: &Path) -> Option<Vec<(String, String)>> {
        let cmd = base_command(
            dir,
            &[],
            &[
                "config",
                "-z",
                "--get-regexp",
                "^filter\\..*\\.(clean|smudge|process)$",
            ],
        );
        let (code, out) = run_bounded(cmd, GIT_TIMEOUT, PROBE_MAX_BYTES)?;
        if code != 0 {
            // Exit 1 means no matching filter keys; other non-zero codes mean not a repo.
            return Some(Vec::new());
        }
        let mut names = std::collections::BTreeSet::new();
        for rec in out.split(|&b| b == 0) {
            let key_bytes = rec.split(|&b| b == b'\n').next().unwrap_or(&[]);
            let Ok(key) = std::str::from_utf8(key_bytes) else {
                continue;
            };
            let Some(rest) = key.strip_prefix("filter.") else {
                continue;
            };
            let name = rest
                .strip_suffix(".clean")
                .or_else(|| rest.strip_suffix(".smudge"))
                .or_else(|| rest.strip_suffix(".process"));
            if let Some(name) = name
                && !name.is_empty()
            {
                names.insert(name.to_owned());
            }
        }
        if names.is_empty() {
            return Some(Vec::new());
        }
        let mut env = Vec::with_capacity(names.len() * 8 + 1);
        let mut idx = 0usize;
        let mut push = |k: String, v: &str| {
            env.push((format!("GIT_CONFIG_KEY_{idx}"), k));
            env.push((format!("GIT_CONFIG_VALUE_{idx}"), v.to_owned()));
            idx += 1;
        };
        for name in names {
            push(format!("filter.{name}.clean"), "");
            push(format!("filter.{name}.smudge"), "");
            push(format!("filter.{name}.process"), "");
            push(format!("filter.{name}.required"), "false");
        }
        env.push(("GIT_CONFIG_COUNT".to_owned(), idx.to_string()));
        Some(env)
    }

    pub(super) fn run_raw(dir: &Path, args: &[&str]) -> Option<Vec<u8>> {
        let sub = args.first().copied().unwrap_or("");
        let extra_env = if is_object_only(sub) {
            Vec::new()
        } else {
            filter_neutralised_env(dir)?
        };
        let cmd = base_command(dir, &extra_env, args);
        let (code, out) = run_bounded(cmd, GIT_TIMEOUT, GIT_MAX_BYTES)?;
        (code == 0).then_some(out)
    }

    pub(super) fn run_trimmed(dir: &Path, args: &[&str]) -> Option<String> {
        let bytes = run_raw(dir, args)?;
        Some(String::from_utf8_lossy(&bytes).trim().to_owned())
    }
}

fn parse_porcelain_z_counts(raw: &[u8]) -> GitCounts {
    let mut counts = GitCounts::default();
    let mut iter = raw.split(|&b| b == 0);
    while let Some(rec) = iter.next() {
        if rec.len() < 2 {
            continue;
        }
        let (x, y) = (rec[0], rec[1]);
        if matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C') {
            // Rename/copy entries in `-z` porcelain v1 are followed by the original path.
            let _ = iter.next();
        }
        if x == b'?' && y == b'?' {
            counts.untracked += 1;
        } else if x == b'!' && y == b'!' {
            continue;
        } else if x == b'U' || y == b'U' || (x == b'A' && y == b'A') || (x == b'D' && y == b'D') {
            counts.conflicted += 1;
        } else {
            if x != b' ' {
                counts.staged += 1;
            }
            if y != b' ' {
                counts.modified += 1;
            }
        }
    }
    counts
}

fn parse_porcelain_z_file_letters(raw: &[u8]) -> String {
    let mut letters = String::new();
    let Some(first) = raw.split(|&b| b == 0).find(|rec| rec.len() >= 2) else {
        return letters;
    };
    let (x, y) = (first[0], first[1]);
    if x == b'?' && y == b'?' {
        letters.push('U');
    } else if x == b'!' && y == b'!' {
        letters.push('I');
    } else if x == b'U' || y == b'U' || (x == b'A' && y == b'A') || (x == b'D' && y == b'D') {
        letters.push('C');
    } else {
        if x != b' ' {
            letters.push('S');
        }
        if y != b' ' {
            letters.push('M');
        }
    }
    letters
}

fn parse_commit_line(line: &str) -> Option<GitCommit> {
    if line.is_empty() {
        return None;
    }
    let mut parts = line.split('\x1f');
    Some(GitCommit {
        hash: parts.next()?.to_owned(),
        author: parts.next()?.to_owned(),
        email: parts.next()?.to_owned(),
        date: parts.next()?.to_owned(),
        subject: parts.next()?.to_owned(),
    })
}

fn local_git_info(path: &Path) -> GitInfo {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = path;
        GitInfo::default()
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let dir = if path.is_dir() {
            path
        } else {
            path.parent().unwrap_or(path)
        };
        let Some(root) =
            safe_git::run_trimmed(dir, &["rev-parse", "--show-toplevel"]).filter(|r| !r.is_empty())
        else {
            return GitInfo::default();
        };
        let root_path = Path::new(&root);
        let branch = safe_git::run_trimmed(root_path, &["symbolic-ref", "--short", "HEAD"]);
        let head = safe_git::run_trimmed(root_path, &["rev-parse", "--short", "HEAD"]);
        let detached = branch.is_none();
        let status_raw = safe_git::run_raw(
            root_path,
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--ignore-submodules=dirty",
            ],
        )
        .unwrap_or_default();
        let counts = parse_porcelain_z_counts(&status_raw);
        let last_commit = safe_git::run_trimmed(
            root_path,
            &[
                "log",
                "-1",
                "--no-show-signature",
                "--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%s",
            ],
        )
        .and_then(|line| parse_commit_line(&line));
        let remotes = safe_git::run_trimmed(root_path, &["remote", "-v"])
            .unwrap_or_default()
            .lines()
            .filter_map(|line| {
                let mut cols = line.split_whitespace();
                let name = cols.next()?;
                let url = cols.next()?;
                let kind = cols.next().unwrap_or("");
                (kind == "(fetch)").then(|| GitRemote {
                    name: name.to_owned(),
                    url: strip_url_user_info(url),
                })
            })
            .collect();
        let rel = path.strip_prefix(&root).map(path_text).unwrap_or_default();
        let file = (!path.is_dir() && !rel.is_empty()).then(|| {
            let tracked =
                safe_git::run_raw(root_path, &["ls-files", "--error-unmatch", "--", &rel])
                    .is_some();
            let file_status_raw = safe_git::run_raw(
                root_path,
                &[
                    "status",
                    "--porcelain=v1",
                    "-z",
                    "--ignore-submodules=dirty",
                    "--",
                    &rel,
                ],
            )
            .unwrap_or_default();
            let letters = parse_porcelain_z_file_letters(&file_status_raw);
            let file_commit = safe_git::run_trimmed(
                root_path,
                &[
                    "log",
                    "-1",
                    "--no-show-signature",
                    "--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%s",
                    "--",
                    &rel,
                ],
            )
            .and_then(|line| parse_commit_line(&line));
            GitFileInfo {
                tracked,
                letters,
                last_commit: file_commit,
            }
        });
        GitInfo {
            repo: Some(GitRepoInfo {
                root,
                kind: "worktree".to_owned(),
                rel,
                summary: GitSummary {
                    kind: "worktree".to_owned(),
                    branch,
                    detached,
                    head,
                    upstream: None,
                    ahead: 0,
                    behind: 0,
                    staged: counts.staged,
                    modified: counts.modified,
                    untracked: counts.untracked,
                    conflicted: counts.conflicted,
                    pending: false,
                    error: None,
                },
                last_commit,
                stash: 0,
                remotes,
                counts,
                file,
            }),
        }
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn move_to(src: &Path, dest: &Path) -> Result<(), ClientError> {
    fs::create_dir_all(dest).map_err(|e| err(dest, &e))?;
    let name = src
        .file_name()
        .map_or_else(|| "item".to_owned(), |n| n.to_string_lossy().into_owned());
    let mut target = dest.join(&name);
    let mut n = 1;
    while target.exists() {
        target = dest.join(format!("{name}.{n}"));
        n += 1;
    }
    fs::rename(src, &target).map_err(|e| err(src, &e))
}

fn delete_item(path: &Path) -> Result<(), ClientError> {
    let meta = fs::symlink_metadata(path).map_err(|e| err(path, &e))?;
    let r = if meta.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    };
    r.map_err(|e| err(path, &e))
}

/// True for a batch folder or an item inside the trash, which "Empty trash" deletes for good.
fn in_trash(path: &Path, home: &Path) -> bool {
    let root = home.join(TRASH_DIR);
    path.is_absolute()
        && path.starts_with(&root)
        && path != root
        && !path.components().any(|c| matches!(c, Component::ParentDir))
}

/// Deletes the batches of the trash that are older than [`TRASH_MAX_AGE`]. A batch folder is
/// named after the second it was made. Returns the number of batches removed.
pub fn sweep_trash(home: &Path, now: u64) -> usize {
    let Ok(read) = fs::read_dir(home.join(TRASH_DIR)) else {
        return 0;
    };
    let mut removed = 0;
    for batch in read.flatten() {
        let made = batch.file_name().to_string_lossy().parse::<u64>().ok();
        if made.is_some_and(|m| now.saturating_sub(m) > TRASH_MAX_AGE.as_secs())
            && fs::remove_dir_all(batch.path()).is_ok()
        {
            removed += 1;
        }
    }
    removed
}

/// What the trash holds: its batch folders as cleanup items, so "Empty trash" can delete them.
fn trash_group(home: &Path) -> Option<CleanupGroup> {
    let read = fs::read_dir(home.join(TRASH_DIR)).ok()?;
    let mut items: Vec<CleanupItem> = Vec::new();
    for batch in read.flatten() {
        let p = batch.path();
        let lim = Limits {
            cancel: None,
            token: None,
            start: Instant::now(),
            budget: CLEANUP_WALK_TIME,
        };
        let mut c = Counts::default();
        walk(&p, &mut c, &lim, &mut |_| true);
        // the number of entries below the batch is the number of trashed items
        let links = fs::read_dir(&p).map_or(0, |r| r.flatten().count());
        items.push(CleanupItem {
            path: path_text(&p),
            bytes: c.disk.max(c.bytes),
            links: links as u64,
        });
    }
    if items.is_empty() {
        return None;
    }
    items.sort_by(|a, b| a.path.cmp(&b.path));
    let total_bytes = items.iter().map(|i| i.bytes).sum();
    Some(CleanupGroup {
        id: TRASH_GROUP.to_owned(),
        category: "trash".to_owned(),
        reason: "Already moved to the trash. Items are deleted after 7 days.".to_owned(),
        items,
        total_bytes,
    })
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

/// Mounts that are noise in a disk list: snap and loop images, and single files that a
/// container or a sandbox binds in (`/etc/hosts`).
fn mount_noise(source: &str, mount: &str) -> bool {
    source.starts_with("/dev/loop")
        || mount == "/snap"
        || mount.starts_with("/snap/")
        || (mount.starts_with("/etc/") && Path::new(mount).is_file())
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
        if mount_noise(f[0], &mount) {
            continue;
        }
        let info = MountInfo {
            fs_type: types.get(&mount).cloned(),
            path: mount,
            total_bytes: total.saturating_mul(1024),
            free_bytes: avail.saturating_mul(1024),
            used_bytes: None,
            walked_bytes: None,
            walked_at: None,
            unaccounted_bytes: None,
            alert: None,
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
    sweep_trash(home, now_secs());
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
                cancel: None,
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
    groups.extend(trash_group(home));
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

    fn ok<T, E: std::fmt::Debug>(r: Result<T, E>) -> T {
        match r {
            Ok(v) => v,
            Err(e) => panic!("{e:?}"),
        }
    }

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
            cancel: None,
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
    fn a_cancelled_walk_never_starts_and_a_running_one_stops() {
        let dir = scratch("flag");
        write(&dir.join("d/f.bin"), 10);
        let b = LocalBackend::with_home("dev", dir.clone());
        // set before the walk starts, as for a job that waits in the queue
        let flag = AtomicBool::new(true);
        let mut emitted = 0;
        ok(b.du_stream_with("dev", &path_text(&dir), &flag, &mut |_, _| emitted += 1));
        assert_eq!(
            emitted, 0,
            "a queued walk that was cancelled counts nothing"
        );
        let lim = Limits {
            cancel: Some(&flag),
            token: None,
            start: Instant::now(),
            budget: Duration::from_secs(5),
        };
        let mut c = Counts::default();
        assert!(!walk(&dir, &mut c, &lim, &mut |_| true));
        let free = AtomicBool::new(false);
        let mut finals = 0;
        ok(
            b.du_stream_with("dev", &path_text(&dir), &free, &mut |_, done| {
                finals += usize::from(done);
            }),
        );
        assert_eq!(finals, 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn df_skips_loop_images_and_bound_files() {
        let text = "Filesystem 1024-blocks Used Available Capacity Mounted on\n\
                    /dev/nvme0n1p2 1000 600 400 60% /\n\
                    /dev/loop3 100 100 0 100% /snap/core/123\n\
                    /dev/loop4 100 100 0 100% /mnt/image\n\
                    /dev/sdb1 2000 500 1500 25% /snap\n";
        let m = parse_df(text, &HashMap::new());
        let paths: Vec<&str> = m.iter().map(|m| m.path.as_str()).collect();
        assert_eq!(paths, ["/"]);
        // a file that a sandbox binds in is not a disk
        let dir = scratch("bound");
        let file = dir.join("etc/hosts");
        write(&file, 3);
        assert!(!mount_noise("/dev/sda1", &path_text(&dir)));
        assert!(mount_noise("/dev/loop0", "/mnt/x"));
        assert!(mount_noise("/dev/sda1", "/snap/x"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_trash_has_its_own_folder_and_empties_for_good() {
        let home = scratch("empty");
        write(&home.join(".cache/huge/a.bin"), 9 << 20);
        let b = LocalBackend::with_home("dev", home.clone());
        let item = ok(b.cleanup_candidates("dev"))[0].items[0].path.clone();
        ok(b.approve_trash("dev", std::slice::from_ref(&item)));
        assert!(home.join(".filedeck-local-trash").is_dir());
        assert!(!home.join(".filedeck-trash").exists());
        // the trash is its own group, with its size and item count
        let groups = ok(b.cleanup_candidates("dev"));
        let Some(trash) = groups.iter().find(|g| g.id == TRASH_GROUP) else {
            panic!("no trash group");
        };
        assert!(trash.total_bytes >= 9 << 20);
        assert_eq!(trash.items.iter().map(|i| i.links).sum::<u64>(), 1);
        let batches: Vec<String> = trash.items.iter().map(|i| i.path.clone()).collect();
        // "Empty trash" deletes the batches for good
        ok(b.approve_trash("dev", &batches));
        assert!(!Path::new(&batches[0]).exists());
        assert!(
            ok(b.cleanup_candidates("dev"))
                .iter()
                .all(|g| g.id != TRASH_GROUP)
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn old_trash_batches_expire_after_seven_days() {
        let home = scratch("sweep");
        let root = home.join(TRASH_DIR);
        write(&root.join("1000/old.bin"), 10);
        write(&root.join("900000/new.bin"), 10);
        write(&root.join("not-a-time/keep.bin"), 10);
        let now = 1000 + 7 * 86_400 + 1;
        assert_eq!(sweep_trash(&home, now), 1);
        assert!(!root.join("1000").exists());
        assert!(root.join("900000").exists(), "a newer batch stays");
        assert!(root.join("not-a-time").exists(), "an unknown folder stays");
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn one_failed_item_does_not_stop_the_others() {
        let home = scratch("partial");
        write(&home.join("a/x.bin"), 10);
        write(&home.join("c/z.bin"), 10);
        let b = LocalBackend::with_home("dev", home.clone());
        let paths = [
            path_text(&home.join("a")),
            path_text(&home.join("missing")),
            path_text(&home.join("c")),
        ];
        let e = match b.approve_trash("dev", &paths) {
            Ok(_) => panic!("a missing item must fail"),
            Err(e) => e.to_string(),
        };
        assert!(e.contains("2 of 3"), "{e}");
        assert!(!home.join("a").exists() && !home.join("c").exists());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn android_storage_errors_and_the_app_folder() {
        assert!(is_storage_denied(&storage_denied_text()));
        assert!(storage_denied_text().contains("All files access"));
        assert!(!is_storage_denied("/x: Permission denied"));
        assert_eq!(
            android_app_dir("solutions.dynacom.filedeck\0"),
            Some(PathBuf::from(
                "/data/user/0/solutions.dynacom.filedeck/files"
            ))
        );
        assert_eq!(android_app_dir("zygote"), None);
    }

    #[test]
    fn storage_denied_matches_only_the_android_text() {
        let full = format!("Sizes: {}", storage_denied_text());
        assert!(
            is_storage_denied(&full),
            "the footer prefix does not hide it"
        );
        assert!(is_storage_denied(STORAGE_DENIED));
        assert!(!is_storage_denied(""));
        assert!(!is_storage_denied("/: Permission denied (os error 13)"));
        assert!(!is_storage_denied("storage access is not granted."));
    }

    #[test]
    fn android_roots_are_the_primary_volume_then_the_other_volumes() {
        let names = ["emulated", "self", "1234-ABCD", ".hidden", "0A1B-2C3D"]
            .map(String::from)
            .to_vec();
        let mounts = "/dev/fuse /storage/emulated rw 0 0\n\
                      /dev/block/vold/public:179,1 /storage/1234-ABCD rw 0 0\n\
                      /dev/block/vold/public:8,1 /storage/FFFF-0000 rw 0 0\n\
                      /dev/x /storage/FFFF-0000/Android rw 0 0\n\
                      proc /proc proc rw 0 0\n";
        let roots = android_volume_roots(&names, mounts);
        let text: Vec<String> = roots.iter().map(|r| path_text(r)).collect();
        assert_eq!(
            text,
            [
                "/storage/emulated/0",
                "/storage/0A1B-2C3D",
                "/storage/1234-ABCD",
                "/storage/FFFF-0000"
            ]
        );
        assert!(!text.iter().any(|t| t == "/" || t.starts_with("/proc")));
        // with nothing else mounted, the primary volume is the only root
        assert_eq!(
            android_volume_roots(&[], ""),
            vec![PathBuf::from(ANDROID_SHARED)]
        );
    }

    #[test]
    fn system_folders_are_never_scan_roots() {
        for p in [
            "/",
            "",
            "/proc",
            "/proc/1",
            "/sys",
            "/dev",
            "/system/bin",
            "/storage",
            "/storage/emulated",
        ] {
            assert!(is_system_only(Path::new(p)), "{p}");
        }
        for p in [
            "/storage/emulated/0",
            "/storage/1234-ABCD/DCIM",
            "/sdcard",
            "/data/user/0/app",
        ] {
            assert!(!is_system_only(Path::new(p)), "{p}");
        }
    }

    #[test]
    fn an_android_scan_never_starts_at_the_root_of_the_file_system() {
        let b = LocalBackend::with_home("phone", PathBuf::from("/nowhere")).on_android();
        let rows = ok(b.du("phone", "/"));
        assert!(
            rows.iter().all(|r| r.path.starts_with("/storage/")),
            "{rows:?}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_denied_folder_marks_its_row_partial_and_the_scan_goes_on() {
        use std::os::unix::fs::PermissionsExt;
        let home = scratch("restricted");
        write(&home.join("open/a.bin"), 100);
        write(&home.join("Android/data/b.bin"), 100);
        write(&home.join("Android/visible.bin"), 100);
        let locked = home.join("Android/data");
        ok(fs::set_permissions(
            &locked,
            fs::Permissions::from_mode(0o000),
        ));
        let blocked = fs::read_dir(&locked).is_err();
        let b = LocalBackend::with_home("phone", home.clone()).on_android();
        let rows = ok(b.du("phone", &path_text(&home)));
        ok(fs::set_permissions(
            &locked,
            fs::Permissions::from_mode(0o755),
        ));
        let open = rows.iter().find(|r| r.path.ends_with("open"));
        assert!(open.is_some_and(|r| !r.stale && r.bytes == 100), "{rows:?}");
        let android = rows.iter().find(|r| r.path.ends_with("Android"));
        assert!(android.is_some_and(|r| r.bytes >= 100), "{rows:?}");
        if blocked {
            // a user that is not root cannot read the folder: the row says so and stays
            assert!(android.is_some_and(|r| r.stale), "{rows:?}");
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
