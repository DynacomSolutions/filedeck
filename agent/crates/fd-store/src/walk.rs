//! The walker: `du` of one folder through the store.
//!
//! One row per folder, never per file. A stored folder is reused while its inode, device and mtime match a fresh
//! `lstat`, it was read less than `ttl_ms` ago, and nothing marks it stale. A re-read folder replaces its row and drops the
//! stored child folders that this walk did not see. Symbolic links are counted, never followed. Mount points count in
//! `mounts`. Btrfs subvolumes on the same mount count in the tree. Hard links count once per link.

use std::collections::{BTreeSet, HashSet, VecDeque};
use std::fs::{self, Metadata, ReadDir};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use fd_fs::{FillMount, FillMountPolicy};

use rusqlite::types::Value;
use serde::Serialize;

use crate::error::StoreError;
use crate::rows::Row;
use crate::store::{Commit, Item, Last, Store, now_ms};
use crate::sums::Sums;
use crate::vpath::{
    base_name, clean_virtual, is_reserved_name, parent_of, resolve_read, virtual_join,
};

/// Deepest folder a walk enters (one open directory per level); deeper folders count as an error.
const DU_MAX_DEPTH: usize = 256;
/// Stored child rows (with their stats) kept from the reuse check for the walk that follows it.
const CACHED: usize = 1024;
const PAGE: i64 = 256;
/// Mount points remembered per folder.
const MOUNTS_PER_DIR: usize = 256;
/// Dirty folders one walk remembers to clear when it ends.
const DIRTY_SEEN_MAX: usize = 50_000;
/// A job resumed within this time of its start keeps the rows it had written, whatever their age.
const RESUME_MAX_MS: i64 = 24 * 3_600_000;

/// How a walk treats the stored rows.
#[derive(Clone, Copy)]
pub(crate) struct Mode<'a> {
    /// re-read every folder (`du --fresh`)
    pub fresh: bool,
    /// when the scan's job began: rows written since are its own (0 = unknown)
    pub since: i64,
    /// the start folder is read again whatever its stored row says (the re-read of one changed folder)
    pub force: bool,
    /// the watcher's re-read of one changed folder: stored child folders are trusted, and the walk validates nothing
    pub trust: bool,
    automatic: Option<FillWalk<'a>>,
}

/// Completed rows from attempts in one automatic fill.
#[derive(Default)]
pub struct FillResume {
    stamps: Vec<i64>,
    layout: Vec<FillMount>,
    mount_retry: bool,
}

impl FillResume {
    pub fn set_mount_retry(&mut self, retry: bool) {
        self.mount_retry = retry;
    }

    pub fn take_mount_retry(&mut self) -> bool {
        std::mem::take(&mut self.mount_retry)
    }
}

pub struct FillScan<'a> {
    pub policy: &'a FillMountPolicy,
    pub expected: Option<&'a FillMount>,
    pub coverage_start: Option<i64>,
    pub repair: Option<&'a RepairEvidence>,
    pub foreground_running: &'a dyn Fn() -> bool,
    pub resume: &'a mut FillResume,
}

#[derive(Clone, Copy)]
struct FillWalk<'a> {
    foreground_running: &'a dyn Fn() -> bool,
    resume_stamps: &'a [i64],
}

struct MountRefresh {
    started: Instant,
    last: Option<Instant>,
    current: Option<FillMountPolicy>,
    changed: bool,
    devices: HashSet<u64>,
    retry_boundaries: BTreeSet<String>,
}

impl MountRefresh {
    fn policy<'a>(&'a self, initial: &'a FillMountPolicy) -> &'a FillMountPolicy {
        self.current.as_ref().unwrap_or(initial)
    }

    fn new() -> Self {
        Self {
            started: Instant::now(),
            last: None,
            current: None,
            changed: false,
            devices: HashSet::new(),
            retry_boundaries: BTreeSet::new(),
        }
    }
}

fn mount_boundary(
    policy: &FillMountPolicy,
    retry_boundaries: &BTreeSet<String>,
    automatic: bool,
    path: &str,
) -> bool {
    if automatic {
        return policy.boundary(path);
    }
    // Foreground scans keep established same-device binds outside Btrfs.
    if !policy.is_mountpoint(path) {
        return false;
    }
    let parent = parent_of(path);
    retry_boundaries.contains(path)
        || policy.same_subvolume_mount(path, path)
        || policy.same_subvolume_mount(&parent, &parent)
}

#[derive(Clone, Copy)]
enum MountCheck {
    Periodic,
    NewDevice,
    Finish,
}

impl Mode<'_> {
    pub(crate) fn scan(fresh: bool, since: i64) -> Self {
        Self {
            fresh,
            since,
            force: false,
            trust: false,
            automatic: None,
        }
    }

    pub(crate) fn reread() -> Self {
        Self {
            fresh: false,
            since: 0,
            force: true,
            trust: true,
            automatic: None,
        }
    }

    /// a walk of a whole tree, not the watcher's re-read of one changed folder
    fn whole(self) -> bool {
        !self.trust && !self.force
    }
}

/// What a running scan reports: bytes and entries so far, the expected totals and the folder it is in.
#[derive(Debug, Default)]
pub struct Progress {
    pub bytes: AtomicU64,
    pub total_bytes: AtomicU64,
    pub entries: AtomicU64,
    pub total_entries: AtomicU64,
    pub current: std::sync::Mutex<String>,
}

/// The handles a scan gets: a cancel flag and the progress it fills.
#[derive(Debug, Clone, Default)]
pub struct Ctl {
    pub cancel: Arc<AtomicBool>,
    pub progress: Arc<Progress>,
    #[cfg(test)]
    timeout_at: Option<String>,
    #[cfg(test)]
    device_at: Option<fn(&str, u64) -> u64>,
}

impl Ctl {
    fn device_id(&self, _path: &str, md: &Metadata) -> u64 {
        let dev = md.dev();
        #[cfg(test)]
        let dev = self.device_at.map_or(dev, |device| device(_path, dev));
        dev
    }

    fn device(&self, path: &str, md: &Metadata) -> f64 {
        num(self.device_id(path, md))
    }
}

/// The totals of one folder, as the size job reports them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SizeResult {
    pub path: String,
    pub files: i64,
    pub dirs: i64,
    pub symlinks: i64,
    pub other: i64,
    pub bytes: i64,
    pub disk_bytes: i64,
    pub truncated: bool,
    pub mounts_skipped: i64,
    pub errors: i64,
}

/// A finished scan.
#[derive(Debug, Clone)]
pub struct ScanOut {
    pub res: SizeResult,
    /// folders read from disk (0 = answered from the store, only validated)
    pub read: u64,
    /// rows were reused on their age while a watcher ran (never without one)
    pub untrusted: bool,
}

struct Node {
    row: Row,
    reused: bool,
    /// the folder had stored child rows: its commit drops the ones this walk did not see
    purge: bool,
    /// only `seen_at` is refreshed
    touch: bool,
    /// `tot` already holds `own`
    own_in: bool,
    mnts: Vec<(String, f64)>,
}

struct Child {
    virtual_path: String,
    real: PathBuf,
    md: Metadata,
    stored: Option<Row>,
}

struct FrameNode {
    node: Node,
    vpath: String,
}

enum Cursor {
    Read { dir: ReadDir, rpath: PathBuf },
    Stored(StoredCur),
    Empty,
}

struct StoredCur {
    rpath: PathBuf,
    buf: VecDeque<(Row, Option<Metadata>)>,
    after: String,
    done: bool,
    want: i64,
    handed: i64,
}

fn mtime_ms(m: &Metadata) -> f64 {
    #[allow(clippy::cast_precision_loss)]
    let v = m.mtime() as f64 * 1000.0 + m.mtime_nsec() as f64 / 1e6;
    v
}

#[allow(clippy::cast_precision_loss)]
fn num(v: u64) -> f64 {
    v as f64
}

fn disk_of(m: &Metadata) -> i64 {
    i64::try_from(m.blocks().saturating_mul(512)).unwrap_or(i64::MAX)
}

fn size_of(m: &Metadata) -> i64 {
    i64::try_from(m.size()).unwrap_or(i64::MAX)
}

fn result(n: &Row) -> SizeResult {
    let t = &n.tot;
    SizeResult {
        path: n.path.clone(),
        files: t.files,
        dirs: t.dirs,
        symlinks: t.symlinks,
        other: t.other,
        bytes: t.bytes,
        disk_bytes: t.disk,
        truncated: false,
        mounts_skipped: t.mounts,
        errors: t.errors,
    }
}

#[derive(Debug, Clone)]
pub struct RepairEvidence {
    pub path: String,
    pub scanned_at: i64,
    pub mount: Option<FillMount>,
}

impl Store {
    /// `du` of one folder through the store. A single file is answered directly and not stored.
    /// `fresh` re-reads every folder; `since` is when the scan's job began (rows written since are its own).
    pub fn scan_read(
        &self,
        virtual_path: &str,
        ctl: &Ctl,
        fresh: bool,
        since: i64,
    ) -> Result<ScanOut, StoreError> {
        if !self.is_writer() {
            return Err(StoreError::status(
                503,
                "another process holds the size store writer lease",
            ));
        }
        let r = resolve_read(&self.opts.root, virtual_path)?;
        let st = fs::metadata(&r.real)?;
        if !st.is_dir() {
            return Ok(ScanOut {
                res: SizeResult {
                    path: r.virtual_path,
                    files: 1,
                    dirs: 0,
                    symlinks: 0,
                    other: 0,
                    bytes: size_of(&st),
                    disk_bytes: disk_of(&st),
                    truncated: false,
                    mounts_skipped: 0,
                    errors: 0,
                },
                read: 0,
                untrusted: false,
            });
        }
        // The previous scan is the expected total (progress and ETA).
        if let Some(prev) = self.get(&r.virtual_path)?
            && ctl.progress.total_entries.load(Ordering::Relaxed) == 0
        {
            let t = &prev.tot;
            let n = t.files + t.dirs + t.symlinks + t.other;
            ctl.progress
                .total_entries
                .store(u64::try_from(n).unwrap_or(0), Ordering::Relaxed);
            ctl.progress
                .total_bytes
                .store(u64::try_from(t.bytes).unwrap_or(0), Ordering::Relaxed);
        }
        let (root, w) =
            self.walk_folder_out(&r.virtual_path, &r.real, &st, ctl, Mode::scan(fresh, since))?;
        Ok(ScanOut {
            res: result(&root),
            read: w.read,
            untrusted: w.untrusted && self.covers(&r.virtual_path),
        })
    }

    pub fn repair_target(
        &self,
        policy: &FillMountPolicy,
        evidence: &RepairEvidence,
    ) -> Result<Option<String>, StoreError> {
        let p = &evidence.path;
        if !policy.eligible(p) || policy.mount(p) != evidence.mount.as_ref() {
            return Ok(None);
        }
        let Some(row) = self
            .get(p)?
            .filter(|r| !r.partial && r.scanned_at == evidence.scanned_at)
        else {
            return Ok(None);
        };
        if policy.directory(&self.opts.root, p)?.is_none() {
            let mut parent = parent_of(p);
            while !parent.is_empty() {
                if policy.directory(&self.opts.root, &parent)?.is_some() {
                    return Ok(Some(parent));
                }
                parent = parent_of(&parent);
            }
            return Ok(None);
        }
        if self.missed_coverage(p, row.scanned_at) || self.marked_since(p, row.scanned_at) {
            return Ok(Some(p.clone()));
        }
        let t = row.tot;
        if t.bytes != 0 || t.disk != 0 || t.files != 0 || t.dirs != 0 {
            let real = Path::new(&self.opts.root).join(p.trim_start_matches('/'));
            if fs::read_dir(real)?.next().transpose()?.is_none() {
                return Ok(Some(p.clone()));
            }
        }
        Ok(None)
    }

    /// The caller holds the scan lock. Check the mount and the queued evidence before writing.
    pub fn scan_fill(
        &self,
        p: &str,
        ctl: &Ctl,
        scan: FillScan<'_>,
    ) -> Result<Option<ScanOut>, StoreError> {
        let FillScan {
            policy,
            expected,
            coverage_start,
            repair,
            foreground_running,
            resume,
        } = scan;
        resume.mount_retry = false;
        if !self.is_writer() {
            return Err(StoreError::status(
                503,
                "another process holds the size store writer lease",
            ));
        }
        if clean_virtual(p)?.into_iter().any(is_reserved_name) {
            return Ok(None);
        }
        if expected.is_some_and(|m| policy.mount(p) != Some(m)) {
            return Ok(None);
        }
        if let Some(evidence) = repair
            && self.repair_target(policy, evidence)?.as_deref() != Some(p)
        {
            return Ok(None);
        }
        let Some(st) = policy.directory(&self.opts.root, p)? else {
            return Ok(None);
        };
        if repair.is_none()
            && self.get(p)?.is_some_and(|r| {
                !r.partial
                    && r.scanned_at != 0
                    && r.dirty.is_none()
                    && r.dev == num(st.dev())
                    && r.ino == num(st.ino())
                    && r.mtime_ms == mtime_ms(&st)
                    && coverage_start.is_none_or(|since| r.scanned_at >= since)
                    && !self.missed_coverage(p, r.scanned_at)
                    && !self.marked_since(p, r.scanned_at)
            })
        {
            return Ok(None);
        }
        let real = Path::new(&self.opts.root).join(p.trim_start_matches('/'));
        let layout = policy.layout(p, true);
        if layout != resume.layout {
            resume.stamps.clear();
            resume.layout = layout;
        }
        let mode = Mode {
            automatic: Some(FillWalk {
                foreground_running,
                resume_stamps: &resume.stamps,
            }),
            ..Mode::scan(false, 0)
        };
        let _active = self.begin_walk(p);
        let mut walker = Walker::new(self, ctl, p, mode, policy);
        match walker.run(&real, &st) {
            Ok(root) => {
                let read = walker.read;
                let untrusted = walker.untrusted && self.covers(p);
                resume.stamps.clear();
                Ok(Some(ScanOut {
                    res: result(&root),
                    read,
                    untrusted,
                }))
            }
            Err(e) => {
                resume.mount_retry = matches!(e, StoreError::MountChanged);
                let stamp = walker.now;
                if let Some(policy) = walker.mounts.current.as_ref()
                    && resume.mount_retry
                    && !walker.dirty
                {
                    resume.layout = policy.layout(p, true);
                    if walker.written {
                        resume.stamps.push(stamp);
                    }
                } else if e.status_code() == 504
                    && walker.written
                    && !walker.dirty
                    && !walker.mounts.changed
                {
                    resume.stamps.push(stamp);
                } else {
                    resume.stamps.clear();
                }
                Err(e)
            }
        }
    }

    /// Walk one folder under `mode` and give the number of folders read.
    pub(crate) fn walk_folder(
        &self,
        virtual_path: &str,
        real: &std::path::Path,
        st: &Metadata,
        ctl: &Ctl,
        mode: Mode<'_>,
    ) -> Result<u64, StoreError> {
        Ok(self
            .walk_folder_out(virtual_path, real, st, ctl, mode)?
            .1
            .read)
    }

    fn walk_folder_out(
        &self,
        virtual_path: &str,
        real: &std::path::Path,
        st: &Metadata,
        ctl: &Ctl,
        mode: Mode<'_>,
    ) -> Result<(Row, Done), StoreError> {
        // busy until it ends: a folder that is being read is never vouched for
        let _active = self.begin_walk(virtual_path);
        let mut policy = FillMountPolicy::read(&self.opts.root, &self.opts.mounts, "");
        let mut w = Walker::new(self, ctl, virtual_path, mode, &policy);
        let root = match w.run(real, st) {
            Err(StoreError::MountChanged) if w.mounts.current.is_some() => {
                let retry_boundaries = std::mem::take(&mut w.mounts.retry_boundaries);
                policy = w.mounts.current.take().ok_or(StoreError::MountChanged)?;
                w = Walker::new(self, ctl, virtual_path, mode, &policy);
                w.mounts.retry_boundaries = retry_boundaries;
                w.run(real, &fs::symlink_metadata(real)?)?
            }
            result => result?,
        };
        Ok((
            root,
            Done {
                read: w.read,
                untrusted: w.untrusted,
            },
        ))
    }
}

/// What a finished walk tells.
struct Done {
    read: u64,
    untrusted: bool,
}

fn keep_overlapping_marks(marks: &mut Vec<(String, i64)>, skipped: &str) {
    marks.retain(|(p, _)| !crate::vpath::overlaps(p, skipped));
}

struct Walker<'a> {
    s: &'a Store,
    ctl: &'a Ctl,
    virtual_path: String,
    fresh: bool,
    /// when the scan began, unless it began too long ago to trust its own rows
    since: Option<i64>,
    now: i64,
    stamp: i64,
    epoch: i64,
    frames: Vec<FrameNode>,
    cursors: Vec<Cursor>,
    buf: Vec<Node>,
    root: Option<Row>,
    seen: u64,
    bytes: u64,
    read: u64,
    last_flush: Instant,
    walk_started: bool,
    walk_closed: bool,
    written: bool,
    /// a stored child could not be read: the subtree is marked stale at the end
    dirty: bool,
    seen_dirty: Vec<(String, i64)>,
    too_deep: bool,
    incomplete: bool,
    started: Instant,
    paused: Duration,
    start_marks: Vec<(String, i64)>,
    mode: Mode<'a>,
    policy: &'a FillMountPolicy,
    mounts: MountRefresh,
    batch: (usize, Instant),
    /// the time the watcher became ready when the walk began (`i64::MAX` without a watcher)
    ready0: i64,
    /// a stored folder was reused on the age rule alone, not because the watcher kept it current: the walk cannot vouch for the tree
    untrusted: bool,
}

impl<'a> Walker<'a> {
    fn new(
        s: &'a Store,
        ctl: &'a Ctl,
        virtual_path: &str,
        mode: Mode<'a>,
        policy: &'a FillMountPolicy,
    ) -> Self {
        let (fresh, since) = (mode.fresh, mode.since);
        let real_now = now_ms();
        let since = (since > 0 && real_now - since < RESUME_MAX_MS).then_some(since);
        let now = s.next_at();
        let stamp = s.next_stamp(now);
        let start_marks = if !mode.whole() {
            Vec::new()
        } else {
            let m = s
                .marks
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            m.map.iter().map(|(k, v)| (k.clone(), *v)).collect()
        };
        Self {
            s,
            ctl,
            virtual_path: virtual_path.to_owned(),
            fresh,
            since,
            now,
            stamp,
            epoch: s.epoch(),
            frames: Vec::new(),
            cursors: Vec::new(),
            buf: Vec::new(),
            root: None,
            seen: 0,
            bytes: 0,
            read: 0,
            last_flush: Instant::now(),
            walk_started: false,
            walk_closed: false,
            written: false,
            dirty: false,
            seen_dirty: Vec::new(),
            too_deep: false,
            incomplete: false,
            started: Instant::now(),
            paused: Duration::ZERO,
            start_marks,
            mode,
            policy,
            mounts: MountRefresh::new(),
            batch: (0, Instant::now()),
            ready0: s.ready_at(),
            untrusted: false,
        }
    }

    fn canceled(&self) -> Result<(), StoreError> {
        if self.ctl.cancel.load(Ordering::Relaxed) {
            return Err(StoreError::Canceled);
        }
        let elapsed = self.started.elapsed().saturating_sub(self.paused);
        #[cfg(test)]
        let elapsed = if self.ctl.timeout_at.as_ref().is_some_and(|path| {
            self.ctl
                .progress
                .current
                .lock()
                .is_ok_and(|current| *current == *path)
        }) {
            Duration::MAX
        } else {
            elapsed
        };
        if elapsed >= self.s.opts.walk_timeout {
            return Err(StoreError::status(
                504,
                "size scan exceeded its time limit. Try again.",
            ));
        }
        Ok(())
    }

    fn checkpoint(&mut self) -> Result<(), StoreError> {
        self.canceled()?;
        if let Some(fill) = self.mode.automatic {
            self.batch.0 += 1;
            if self.batch.0 >= 128 || self.batch.1.elapsed() >= Duration::from_millis(20) {
                let pause = Instant::now();
                std::thread::sleep(Duration::from_millis(25));
                self.paused += pause.elapsed();
                self.canceled()?;
                while (fill.foreground_running)() {
                    let pause = Instant::now();
                    std::thread::sleep(Duration::from_millis(100));
                    self.paused += pause.elapsed();
                    self.canceled()?;
                }
                self.batch = (0, Instant::now());
            }
        }
        self.check_mounts(MountCheck::Periodic)
    }

    /// Use one refresh limit for this whole walk. Check again before publishing the root.
    fn check_mounts(&mut self, reason: MountCheck) -> Result<(), StoreError> {
        const REFRESH_INTERVAL: Duration = Duration::from_secs(1);
        let resume_stamps = self
            .mode
            .automatic
            .map_or(&[][..], |fill| fill.resume_stamps);
        let last = match reason {
            MountCheck::Periodic => Some(self.mounts.last.unwrap_or(self.mounts.started)),
            MountCheck::NewDevice => self.mounts.last,
            MountCheck::Finish => None,
        };
        if last.is_some_and(|at| at.elapsed() < REFRESH_INTERVAL) {
            return Ok(());
        }
        let before = self.mounts.current.as_ref().unwrap_or(self.policy);
        let after = before.refresh(&self.s.opts.root);
        self.mounts.last = Some(Instant::now());
        let automatic = self.mode.automatic.is_some();
        let Some(after) = after else {
            if before.layout(&self.virtual_path, automatic).is_empty() {
                return Ok(());
            }
            self.mounts.changed = true;
            self.mounts.current = None;
            return Err(StoreError::MountChanged);
        };
        let old = before.layout(&self.virtual_path, automatic);
        let new = after.layout(&self.virtual_path, automatic);
        if old != new {
            self.mounts.changed = true;
            // A changed layout can affect completed rows, the current prefix and queued children.
            for path in old
                .iter()
                .chain(&new)
                .map(|m| &m.mountpoint)
                .collect::<BTreeSet<_>>()
            {
                if before.mount(path) == after.mount(path) {
                    continue;
                }
                if after.is_mountpoint(path) {
                    self.mounts.retry_boundaries.insert(path.clone());
                }
                let affected = if crate::vpath::at_or_below(path, &self.virtual_path) {
                    path.as_str()
                } else {
                    self.virtual_path.as_str()
                };
                self.s
                    .discard_walk_rows(&self.virtual_path, affected, self.now, resume_stamps)?;
            }
            self.mounts.current = Some(after);
            return Err(StoreError::MountChanged);
        }
        self.mounts.current = Some(after);
        Ok(())
    }

    fn run(&mut self, real: &std::path::Path, st: &Metadata) -> Result<Row, StoreError> {
        match self.walk(real, st) {
            Ok(root) => {
                self.finish_walk()?;
                Ok(root)
            }
            Err(mut e) => {
                // A rescan keeps the folders it finished (rows stamped since it began are final); everything older is stale.
                if e.status_code() == 504
                    && let Err(mount_error) = self.check_mounts(MountCheck::Finish)
                {
                    e = mount_error;
                }
                let resumable = self
                    .mode
                    .automatic
                    .filter(|_| e.status_code() == 504 && !self.dirty && !self.mounts.changed);
                if resumable.is_some()
                    && self.root.is_none()
                    && !self.buf.is_empty()
                    && self.flush(false).is_err()
                {
                    self.dirty = true;
                }
                if self.written || matches!(e, StoreError::MountChanged) {
                    let reusable = resumable.is_some()
                        || (matches!(e, StoreError::MountChanged) && self.mounts.current.is_some());
                    let at = if let Some(fill) =
                        self.mode.automatic.filter(|_| reusable && !self.dirty)
                    {
                        fill.resume_stamps.first().copied().unwrap_or(self.now) - 1
                    } else {
                        self.since.map_or_else(|| now_ms().max(self.now), |s| s - 1)
                    };
                    self.s.mark_stale(&self.virtual_path, Some(at));
                }
                let _ = self.s.cleanup_walk(&self.virtual_path);
                Err(e)
            }
        }
    }

    fn walk(&mut self, real: &std::path::Path, st: &Metadata) -> Result<Row, StoreError> {
        self.canceled()?;
        let root = Child {
            virtual_path: self.virtual_path.clone(),
            real: real.to_owned(),
            md: st.clone(),
            stored: None,
        };
        self.open_in(root, true)?;
        while !self.frames.is_empty() {
            self.checkpoint()?;
            match self.next_child()? {
                Some(c) => {
                    if self.frames.len() >= DU_MAX_DEPTH {
                        // too deep to enter: counted, not walked
                        if let Some(top) = self.frames.last_mut() {
                            if !top.node.reused {
                                top.node.row.own.errors += 1;
                            }
                            top.node.row.tot.errors += 1;
                        }
                        self.too_deep = true;
                        continue;
                    }
                    self.open_in(c, false)?;
                }
                None => {
                    if let Some(f) = self.frames.pop() {
                        self.cursors.pop();
                        self.finish(f.node)?;
                    }
                }
            }
        }
        self.root
            .clone()
            .ok_or_else(|| StoreError::status(500, "internal error"))
    }

    /// `n` has all its children: its totals are final. Store it and roll it into its parent.
    fn finish(&mut self, n: Node) -> Result<(), StoreError> {
        self.canceled()?;
        let tot = n.row.tot;
        let is_root = self.frames.is_empty();
        if is_root {
            self.check_mounts(MountCheck::Finish)?;
        }
        if let Some(up) = self.frames.last_mut() {
            up.node.row.tot.add(&tot, 1);
        } else {
            self.root = Some(n.row.clone());
        }
        self.buf.push(n);
        if is_root || self.due() {
            self.flush(is_root)?;
        }
        Ok(())
    }

    fn due(&self) -> bool {
        self.buf.len() >= self.s.opts.commit_chunk
            || self.last_flush.elapsed().as_millis()
                >= u128::try_from(self.s.opts.flush_ms).unwrap_or(5000)
    }

    /// The folders the walk is in, with what they have counted so far (rows of `partial`).
    fn spine(&self, root_done: bool) -> Vec<Vec<Value>> {
        if root_done {
            return Vec::new();
        }
        let at = now_ms();
        self.frames
            .iter()
            .map(|f| {
                let mut t = f.node.row.tot;
                if !f.node.own_in {
                    t.add(&f.node.row.own, 1);
                }
                let mut v = vec![
                    Value::Text(f.node.row.path.clone()),
                    Value::Text(f.node.row.parent.clone()),
                    Value::Real(f.node.row.dev),
                    Value::Text(self.virtual_path.clone()),
                    Value::Integer(at),
                ];
                v.extend(t.to_array().map(Value::Integer));
                v
            })
            .collect()
    }

    fn flush(&mut self, root_done: bool) -> Result<(), StoreError> {
        let part = std::mem::take(&mut self.buf);
        self.last_flush = Instant::now();
        let items: Vec<Item> = part
            .iter()
            .map(|n| {
                if n.touch {
                    Item {
                        path: n.row.path.clone(),
                        dev: None,
                        touch: Some(n.row.seen_at),
                        purge: None,
                        mounts: None,
                        row: None,
                    }
                } else {
                    Item {
                        path: n.row.path.clone(),
                        dev: (self.mode.automatic.is_none()
                            && !self.policy.same_subvolume_mount(&n.row.path, &n.row.path))
                        .then_some(n.row.dev),
                        touch: None,
                        purge: n.purge.then_some(n.row.seen_at),
                        mounts: (!n.reused).then(|| n.mnts.clone()),
                        row: Some(n.row.clone()),
                    }
                }
            })
            .collect();
        let last = if root_done {
            self.root.as_ref().map(|r| Last {
                path: r.path.clone(),
                dev: r.dev,
                tot: r.tot,
                policy: self.mounts.policy(self.policy),
            })
        } else {
            None
        };
        let first = !self.walk_started;
        self.walk_started = true;
        self.s.commit(Commit {
            items: &items,
            last: last.as_ref(),
            walk_start: first.then(|| (self.virtual_path.clone(), self.now)),
            walk_end: root_done.then(|| self.virtual_path.clone()),
            spine: self.spine(root_done),
        })?;
        self.written = true;
        if root_done {
            self.walk_closed = true;
        }
        Ok(())
    }

    /// The walk ended cleanly: what it re-read is no longer dirty, and the marks it knew about and that are older than it are spent.
    fn finish_walk(&mut self) -> Result<(), StoreError> {
        if self.dirty {
            let at = self.s.next_at().max(self.now);
            self.s.mark_stale(&self.virtual_path, Some(at));
            return Ok(());
        }
        let (lo, hi) = crate::vpath::below(&self.virtual_path);
        let mut parts: Vec<(&str, Vec<Vec<Value>>)> = Vec::new();
        if !self.seen_dirty.is_empty() {
            parts.push((
                "DELETE FROM dirty WHERE path = ? AND at = ?",
                self.seen_dirty
                    .iter()
                    .map(|(p, at)| vec![Value::Text(p.clone()), Value::Integer(*at)])
                    .collect(),
            ));
        }
        let spent: Vec<(String, i64)> = if self.too_deep {
            Vec::new()
        } else {
            let m = self
                .s
                .marks
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            self.start_marks
                .iter()
                .filter(|(p, at)| {
                    (*p == self.virtual_path
                        || (p.as_str() > lo.as_str() && p.as_str() < hi.as_str()))
                        && *at < self.now
                        && m.map.get(p) == Some(at)
                })
                .cloned()
                .collect()
        };
        if !spent.is_empty() {
            parts.push((
                "DELETE FROM stale_trees WHERE path = ? AND at = ?",
                spent
                    .iter()
                    .map(|(p, at)| vec![Value::Text(p.clone()), Value::Integer(*at)])
                    .collect(),
            ));
        }
        let whole = self.mode.whole();
        if whole {
            // dirty marks of folders that are no longer stored point at nothing
            parts.push((
                "DELETE FROM dirty WHERE NOT EXISTS (SELECT 1 FROM sizes WHERE sizes.path = dirty.path)",
                vec![vec![]],
            ));
        }
        // if the watcher kept the whole tree current throughout, it is vouched for
        let vouch = whole
            && !self.untrusted
            && !self.too_deep
            && !self.incomplete
            && self.ready0 <= self.now
            && self.s.ready_at() == self.ready0
            && self.s.covers(&self.virtual_path)
            && self.s.epoch() == self.epoch;
        if vouch {
            {
                let mut m = self
                    .s
                    .marks
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                m.max_validated = m.max_validated.max(self.now);
            }
            parts.push((
                "DELETE FROM validated WHERE path > ? AND path < ? AND started < ?",
                vec![vec![
                    Value::Text(lo.clone()),
                    Value::Text(hi.clone()),
                    Value::Integer(self.now),
                ]],
            ));
            parts.push((
                "INSERT INTO validated (path, started, epoch) VALUES (?1, ?2, ?3) ON CONFLICT(path) DO UPDATE SET epoch = CASE WHEN ?2 >= started THEN ?3 ELSE epoch END, started = MAX(started, ?2)",
                vec![vec![
                    Value::Text(self.virtual_path.clone()),
                    Value::Integer(self.now),
                    Value::Integer(self.epoch),
                ]],
            ));
        }
        self.s.exec_all(&parts)?;
        let mut m = self
            .s
            .marks
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for (p, at) in &spent {
            if m.map.get(p) == Some(at) {
                m.map.remove(p);
            }
        }
        Ok(())
    }

    /// Decide reuse or re-read for one folder and push its frame.
    fn open_in(&mut self, c: Child, is_root: bool) -> Result<(), StoreError> {
        self.canceled()?;
        if let Ok(mut cur) = self.ctl.progress.current.lock() {
            cur.clone_from(&c.virtual_path);
        }
        let ino = num(c.md.ino());
        let device = self.ctl.device_id(&c.virtual_path, &c.md);
        let dev = num(device);
        let stored = match c.stored {
            Some(s) => Some(s),
            None => self.s.get_with_kids(&c.virtual_path)?,
        };
        let stored_kids = stored.as_ref().and_then(|s| s.kids).unwrap_or(0);
        let marked = self.s.mark_at(&c.virtual_path);
        if let Some(d) = stored.as_ref().and_then(|s| s.dirty)
            && self.seen_dirty.len() < DIRTY_SEEN_MAX
        {
            self.seen_dirty.push((c.virtual_path.clone(), d));
        }
        let since = self.since.unwrap_or(i64::MAX);
        // The watcher keeps a folder current only if its row was written by this lease after the watcher was ready. Others are reused on
        // their age as before (a plain du stays cheap), but a walk that reused one cannot vouch for the tree when it ends.
        let watched_trust = stored
            .as_ref()
            .is_some_and(|s| s.ver > 0 && s.scanned_at >= self.s.ready_at())
            && self.s.covers(&c.virtual_path);
        if let Some(fill) = self.mode.automatic
            && let Some(row) = &stored
            && !is_root
            && !self.mounts.changed
            && fill.resume_stamps.contains(&row.scanned_at)
            && row.ver == self.epoch
            && row.dirty.is_none()
            && row.tot.errors == 0
            && row.tot.mounts == 0
            && (row.ino - ino).abs() < f64::EPSILON
            && (row.dev - dev).abs() < f64::EPSILON
            && (row.mtime_ms - mtime_ms(&c.md)).abs() < f64::EPSILON
            && !self.s.marked_since(&c.virtual_path, row.scanned_at)
        {
            let (lo, hi) = crate::vpath::below(&c.virtual_path);
            let dirty = self.s.read(|db| {
                db.prepare_cached(
                    "SELECT EXISTS (SELECT 1 FROM dirty WHERE path > ? AND path < ?)",
                )?
                .query_row(rusqlite::params![lo, hi], |r| r.get::<_, bool>(0))
            })?;
            if !dirty {
                let mut row = row.clone();
                row.seen_at = self.stamp;
                self.untrusted |= !watched_trust;
                self.seen +=
                    u64::try_from(row.tot.files + row.tot.dirs + row.tot.symlinks + row.tot.other)
                        .unwrap_or_default();
                self.bytes += u64::try_from(row.tot.bytes).unwrap_or_default();
                self.progress();
                return self.finish(Node {
                    row,
                    reused: true,
                    purge: false,
                    touch: true,
                    own_in: true,
                    mnts: Vec::new(),
                });
            }
        }
        let mut reusable = self.mode.automatic.is_none()
            && stored.as_ref().is_some_and(|s| {
                (!self.fresh || s.scanned_at >= since)
                    && !(is_root && self.mode.force)
                    && (s.ino - ino).abs() < f64::EPSILON
                    && (s.dev - dev).abs() < f64::EPSILON
                    && (s.mtime_ms - mtime_ms(&c.md)).abs() < f64::EPSILON
                    && (!self.mode.whole() || s.own.mounts == 0 && s.own.errors == 0)
                    && s.scanned_at > 0
                    && s.dirty.is_none()
                    && s.scanned_at > marked
                    && (watched_trust
                        || self.now - s.scanned_at < self.s.opts.ttl_ms
                        || s.scanned_at >= since)
                    && stored_kids == s.own.dirs - s.own.mounts
            });
        let mut first: VecDeque<(Row, Option<Metadata>)> = VecDeque::new();
        let mut first_complete = false;
        if reusable && let Some(st) = &stored {
            // every stored child folder must still be a folder on this device, otherwise this folder's counts are stale
            let mut total = 0i64;
            let mut after = String::new();
            let mut more = st.own.dirs - st.own.mounts > 0;
            while reusable && more {
                self.canceled()?;
                let page = self.s.kid_page(&c.virtual_path, dev, &after, PAGE)?;
                more = i64::try_from(page.len()).unwrap_or(0) == PAGE;
                if let Some(l) = page.last() {
                    after.clone_from(&l.path);
                }
                let stats: Vec<Option<Metadata>> = page
                    .iter()
                    .map(|k| {
                        (!mount_boundary(
                            self.mounts.policy(self.policy),
                            &self.mounts.retry_boundaries,
                            false,
                            &k.path,
                        ))
                        .then(|| fs::symlink_metadata(c.real.join(base_name(&k.path))).ok())
                        .flatten()
                    })
                    .collect();
                reusable = page.iter().zip(&stats).all(|(k, m)| {
                    m.as_ref().is_some_and(|m| {
                        m.is_dir() && (self.ctl.device(&k.path, m) - dev).abs() < f64::EPSILON
                    })
                });
                let n = i64::try_from(page.len()).unwrap_or(0);
                if first.len() < CACHED {
                    first.extend(page.into_iter().zip(stats));
                }
                first_complete = !more && i64::try_from(first.len()).unwrap_or(-1) == total + n;
                total += n;
            }
            reusable = reusable && total == stored_kids;
        }
        if reusable && let Some(st) = stored {
            if !watched_trust {
                self.untrusted = true;
            }
            let mut row = st;
            row.tot = row.own;
            row.seen_at = self.stamp;
            row.kids = None;
            row.dirty = None;
            let want = row.own.dirs - row.own.mounts;
            self.seen +=
                u64::try_from(row.own.files + row.own.symlinks + row.own.other + row.own.dirs)
                    .unwrap_or(0);
            self.bytes += u64::try_from(row.own.bytes).unwrap_or(0);
            self.progress();
            let after = first
                .back()
                .map(|(r, _)| r.path.clone())
                .unwrap_or_default();
            let node = Node {
                row,
                reused: true,
                purge: false,
                touch: false,
                own_in: true,
                mnts: Vec::new(),
            };
            self.frames.push(FrameNode {
                node,
                vpath: c.virtual_path.clone(),
            });
            self.cursors.push(Cursor::Stored(StoredCur {
                rpath: c.real,
                done: want == 0 || first_complete,
                buf: first,
                after,
                want,
                handed: 0,
            }));
            return Ok(());
        }
        // Reuse stored branches before checking a device for the first time.
        if self.mounts.devices.insert(device)
            && !is_root
            && self
                .mounts
                .policy(self.policy)
                .mount(&c.virtual_path)
                .and_then(FillMount::dev)
                != Some(device)
        {
            self.check_mounts(MountCheck::NewDevice)?;
        }
        self.read += 1;
        let mut row = Row {
            path: c.virtual_path.clone(),
            parent: parent_of(&c.virtual_path),
            ino,
            dev,
            mtime_ms: mtime_ms(&c.md),
            scanned_at: self.now,
            seen_at: self.stamp,
            ver: self.epoch,
            own: Sums::default(),
            tot: Sums::default(),
            kids: None,
            dirty: None,
            partial: false,
        };
        let purge = self.mode.automatic.is_some()
            || self
                .policy
                .same_subvolume_mount(&c.virtual_path, &c.virtual_path)
            || stored_kids > 0
            || stored
                .as_ref()
                .is_none_or(|s| (s.dev - dev).abs() > f64::EPSILON);
        let dir = match fs::read_dir(&c.real) {
            Ok(d) => d,
            Err(e) => {
                self.incomplete = true;
                keep_overlapping_marks(&mut self.start_marks, &c.virtual_path);
                if self.mode.automatic.is_some() {
                    return Err(e.into());
                }
                row.own.errors += 1;
                row.tot = row.own;
                // the folder is finished at once: roll it into its parent
                let n = Node {
                    row,
                    reused: false,
                    purge: false,
                    touch: false,
                    own_in: true,
                    mnts: Vec::new(),
                };
                self.finish(n)?;
                return Ok(());
            }
        };
        let _ = is_root;
        self.frames.push(FrameNode {
            node: Node {
                row,
                reused: false,
                purge,
                touch: false,
                own_in: false,
                mnts: Vec::new(),
            },
            vpath: c.virtual_path,
        });
        self.cursors.push(Cursor::Read { dir, rpath: c.real });
        Ok(())
    }

    fn progress(&self) {
        self.ctl
            .progress
            .entries
            .store(self.seen, Ordering::Relaxed);
        self.ctl.progress.bytes.store(self.bytes, Ordering::Relaxed);
    }

    /// The next child folder of the folder on top, tallying its files on the way.
    fn next_child(&mut self) -> Result<Option<Child>, StoreError> {
        let Some(slot) = self.cursors.last_mut() else {
            return Ok(None);
        };
        let mut cur = std::mem::replace(slot, Cursor::Empty);
        let r = self.advance(&mut cur);
        if let Some(slot) = self.cursors.last_mut() {
            *slot = cur;
        }
        r
    }

    fn advance(&mut self, cur: &mut Cursor) -> Result<Option<Child>, StoreError> {
        match cur {
            Cursor::Read { dir, rpath } => loop {
                self.checkpoint()?;
                let at_root = self.frames.len() == 1;
                let Some(top) = self.frames.last_mut() else {
                    return Ok(None);
                };
                let ent = match dir.next() {
                    None => {
                        top.node.row.tot.add(&top.node.row.own, 1);
                        top.node.own_in = true;
                        return Ok(None);
                    }
                    Some(Err(e)) => {
                        if self.mode.automatic.is_some() {
                            return Err(e.into());
                        }
                        self.incomplete = true;
                        keep_overlapping_marks(&mut self.start_marks, &top.vpath);
                        top.node.purge = false;
                        top.node.row.own.errors += 1;
                        top.node.row.tot.add(&top.node.row.own, 1);
                        top.node.own_in = true;
                        return Ok(None);
                    }
                    Some(Ok(e)) => e,
                };
                let name = ent.file_name().to_string_lossy().into_owned();
                let v = virtual_join(&top.vpath, &name);
                if is_reserved_name(&name) {
                    keep_overlapping_marks(&mut self.start_marks, &v);
                    continue;
                }
                let policy = self.mounts.policy(self.policy);
                if mount_boundary(
                    policy,
                    &self.mounts.retry_boundaries,
                    self.mode.automatic.is_some(),
                    &v,
                ) {
                    self.incomplete = true;
                    keep_overlapping_marks(&mut self.start_marks, &v);
                    let dev = policy.mount(&v).and_then(FillMount::dev).map_or(0.0, num);
                    top.node.row.own.dirs += 1;
                    top.node.row.own.mounts += 1;
                    if top.node.mnts.len() < MOUNTS_PER_DIR
                        && policy.mount(&v).is_some_and(|m| m.mountpoint == v)
                    {
                        top.node.mnts.push((v.clone(), dev));
                    }
                    if let Some(mut row) = self.s.get(&v)? {
                        row.seen_at = self.stamp;
                        self.buf.push(Node {
                            row,
                            reused: true,
                            purge: false,
                            touch: true,
                            own_in: true,
                            mnts: Vec::new(),
                        });
                    }
                    if self.due() && !self.buf.is_empty() {
                        self.flush(false)?;
                    }
                    continue;
                }
                let md = match ent.metadata() {
                    Ok(md) => md,
                    Err(e) => {
                        if self.mode.automatic.is_some() && e.kind() != std::io::ErrorKind::NotFound
                        {
                            return Err(e.into());
                        }
                        self.incomplete = true;
                        keep_overlapping_marks(&mut self.start_marks, &v);
                        top.node.purge = false;
                        top.node.row.own.errors += 1;
                        continue;
                    }
                };
                self.seen += 1;
                let disk = disk_of(&md);
                let own = &mut top.node.row.own;
                let ft = md.file_type();
                if ft.is_dir() {
                    own.dirs += 1;
                    let dev = self.ctl.device(&v, &md);
                    let cross_device = (dev - top.node.row.dev).abs() > f64::EPSILON;
                    let enter = !cross_device || policy.same_subvolume_mount(&top.vpath, &v);
                    if !enter {
                        self.incomplete = true;
                        keep_overlapping_marks(&mut self.start_marks, &v);
                        // another filesystem: like du -x, neither entered nor counted
                        own.mounts += 1;
                        if top.node.mnts.len() < MOUNTS_PER_DIR {
                            top.node.mnts.push((virtual_join(&top.vpath, &name), dev));
                        }
                    } else {
                        own.disk += disk;
                        // the watcher's re-read of one folder trusts the stored rows of its child folders: a folder deleted and recreated
                        // under the same name is not the stored one, even with the same inode number, and its mtime tells
                        if self.mode.trust
                            && at_root
                            && let Ok(Some(prior)) = self.s.get(&v)
                            && prior.dirty.is_none()
                            && prior.parent == top.vpath
                            && (prior.ino - num(md.ino())).abs() < f64::EPSILON
                            && (prior.dev - dev).abs() < f64::EPSILON
                            && (prior.mtime_ms - mtime_ms(&md)).abs() < f64::EPSILON
                        {
                            top.node.row.tot.add(&prior.tot, 1);
                            let mut row = prior;
                            row.seen_at = self.stamp;
                            self.buf.push(Node {
                                row,
                                reused: true,
                                purge: false,
                                touch: true,
                                own_in: true,
                                mnts: Vec::new(),
                            });
                            continue;
                        }
                        let real = rpath.join(ent.file_name());
                        self.progress();
                        return Ok(Some(Child {
                            virtual_path: v,
                            real,
                            md,
                            stored: None,
                        }));
                    }
                } else if ft.is_symlink() {
                    own.symlinks += 1;
                    own.disk += disk;
                } else if ft.is_file() {
                    own.files += 1;
                    own.link_checked += 1;
                    if md.nlink() > 1 {
                        own.links += 1;
                    }
                    own.bytes += size_of(&md);
                    self.bytes += md.size();
                    own.disk += disk;
                } else {
                    own.other += 1;
                }
                if self.seen.is_multiple_of(256) {
                    self.progress();
                }
                if self.due() && !self.buf.is_empty() {
                    self.flush(false)?;
                }
            },
            Cursor::Stored(sc) => loop {
                self.checkpoint()?;
                let Some(top) = self.frames.last() else {
                    return Ok(None);
                };
                let dev = top.node.row.dev;
                if sc.buf.is_empty() {
                    if sc.done {
                        return Ok(self.end_stored(sc));
                    }
                    let page = self.s.kid_page(&top.vpath, dev, &sc.after, PAGE)?;
                    if i64::try_from(page.len()).unwrap_or(0) < PAGE {
                        sc.done = true;
                    }
                    let Some(l) = page.last() else {
                        return Ok(self.end_stored(sc));
                    };
                    sc.after.clone_from(&l.path);
                    for k in page {
                        let m = (!mount_boundary(
                            self.mounts.policy(self.policy),
                            &self.mounts.retry_boundaries,
                            false,
                            &k.path,
                        ))
                        .then(|| fs::symlink_metadata(sc.rpath.join(base_name(&k.path))).ok())
                        .flatten();
                        sc.buf.push_back((k, m));
                    }
                }
                let Some((k, m)) = sc.buf.pop_front() else {
                    continue;
                };
                sc.handed += 1;
                let real = sc.rpath.join(base_name(&k.path));
                if let Some(md) = m
                    && md.is_dir()
                    && (self.ctl.device(&k.path, &md) - dev).abs() < f64::EPSILON
                {
                    return Ok(Some(Child {
                        virtual_path: k.path.clone(),
                        real,
                        md,
                        stored: Some(k),
                    }));
                }
                self.incomplete = true;
                keep_overlapping_marks(&mut self.start_marks, &k.path);
                // gone since the check: counted as an unreadable folder, and the next scan re-reads this one
                if let Some(top) = self.frames.last_mut() {
                    top.node.row.own.errors += 1;
                    top.node.row.tot.errors += 1;
                }
            },
            Cursor::Empty => Ok(None),
        }
    }

    /// The end of the stored children: rows the store did not give are errors, and the subtree is marked stale.
    fn end_stored(&mut self, sc: &StoredCur) -> Option<Child> {
        if sc.handed < sc.want {
            if let Some(top) = self.frames.last_mut() {
                top.node.row.tot.errors += sc.want - sc.handed;
            }
            self.dirty = true;
        }
        None
    }
}

impl Store {
    /// A walk that ended early leaves no `walking` or `partial` rows behind.
    fn cleanup_walk(&self, virtual_path: &str) -> Result<(), StoreError> {
        let (lo, hi) = crate::vpath::below(virtual_path);
        self.exec_all(&[
            (
                "DELETE FROM walking WHERE path = ?",
                vec![vec![Value::Text(virtual_path.to_owned())]],
            ),
            (
                "DELETE FROM partial WHERE path = ? OR (path > ? AND path < ?)",
                vec![vec![
                    Value::Text(virtual_path.to_owned()),
                    Value::Text(lo),
                    Value::Text(hi),
                ]],
            ),
        ])
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Options;

    fn btrfs_tree() -> Result<(tempfile::TempDir, Store, Ctl), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("root");
        fs::create_dir_all(root.join("data/projects/subvol/nested"))?;
        fs::write(root.join("data/projects/subvol/nested/file"), b"abc")?;
        fs::write(
            dir.path().join("mountinfo"),
            "1 0 8:1 / / rw - ext4 /dev/root rw\n2 1 0:42 / /data rw - btrfs /dev/data rw\n",
        )?;
        let root = root.to_str().ok_or("invalid root")?;
        let mut opts = Options::new(root);
        opts.mounts.table = Some(dir.path().join("mounts"));
        let store = Store::open(None, opts)?;
        let ctl = Ctl {
            device_at: Some(|path, dev| {
                if crate::vpath::at_or_below(path, "/data/projects/subvol") {
                    dev + 1
                } else {
                    dev
                }
            }),
            ..Ctl::default()
        };
        Ok((dir, store, ctl))
    }

    #[test]
    fn a_fresh_scan_preserves_btrfs_subvolume_totals() -> Result<(), Box<dyn std::error::Error>> {
        let (_dir, store, ctl) = btrfs_tree()?;
        let policy = FillMountPolicy::read(&store.opts.root, &store.opts.mounts, "");
        let fill = store
            .scan_fill(
                "/data",
                &ctl,
                FillScan {
                    policy: &policy,
                    expected: policy.mount("/data"),
                    coverage_start: None,
                    repair: None,
                    foreground_running: &|| false,
                    resume: &mut FillResume::default(),
                },
            )?
            .ok_or("missing fill")?;
        let fresh = store.scan_read("/data", &ctl, true, 0)?;
        assert_eq!(fill.res.bytes, 3);
        assert_eq!(fill.res, fresh.res);
        Ok(())
    }

    #[test]
    fn a_foreground_scan_keeps_an_established_same_device_bind_outside_btrfs()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("root");
        fs::create_dir_all(root.join("disks/bind"))?;
        fs::write(root.join("disks/bind/file"), b"abc")?;
        fs::write(
            dir.path().join("mountinfo"),
            "1 0 8:1 / / rw - ext4 /dev/root rw\n2 1 8:1 /subtree /disks/bind rw - ext4 /dev/root rw\n3 1 8:2 / /disks/foreign rw - ext4 /dev/foreign rw\n",
        )?;
        let mut opts = Options::new(root.to_str().ok_or("invalid root")?);
        opts.mounts.table = Some(dir.path().join("mounts"));
        let store = Store::open(None, opts)?;
        let scan = store.scan_read("/disks", &Ctl::default(), true, 0)?;
        assert_eq!(scan.res.bytes, 3);
        assert_eq!(
            store.get("/disks/bind")?.ok_or("missing bind")?.tot.bytes,
            3
        );
        Ok(())
    }

    #[test]
    fn a_subvolume_rescan_updates_ancestors_through_the_mount_root()
    -> Result<(), Box<dyn std::error::Error>> {
        let (dir, store, ctl) = btrfs_tree()?;
        store.scan_read("/", &ctl, true, 0)?;
        store.scan_read("/data", &ctl, true, 0)?;
        fs::write(
            dir.path().join("root/data/projects/subvol/nested/file"),
            b"abcdef",
        )?;
        store.scan_read("/data/projects/subvol/nested", &ctl, true, 0)?;
        for path in ["/data/projects/subvol", "/data/projects", "/data"] {
            assert_eq!(store.get(path)?.ok_or("missing ancestor")?.tot.bytes, 6);
        }
        assert_eq!(store.get("/")?.ok_or("missing root")?.tot.bytes, 0);
        Ok(())
    }

    #[test]
    fn two_thousand_subvolumes_fit_in_one_walk_budget() -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("root");
        fs::create_dir_all(root.join("data"))?;
        for n in 0..2000 {
            fs::create_dir(root.join("data").join(n.to_string()))?;
        }
        fs::write(
            dir.path().join("mountinfo"),
            "1 0 8:1 / / rw - ext4 /dev/root rw\n2 1 0:42 / /data rw - btrfs /dev/data rw\n",
        )?;
        let root = root.to_str().ok_or("invalid root")?;
        let mut opts = Options::new(root);
        opts.mounts.table = Some(dir.path().join("mounts"));
        opts.walk_timeout = Duration::from_secs(10);
        let policy = FillMountPolicy::read(root, &opts.mounts, "");
        let store = Store::open(None, opts)?;
        let ctl = Ctl {
            device_at: Some(|path, dev| {
                path.strip_prefix("/data/")
                    .and_then(|n| n.parse::<u64>().ok())
                    .map_or(dev, |n| dev + n + 1)
            }),
            ..Ctl::default()
        };
        let fill = store
            .scan_fill(
                "/data",
                &ctl,
                FillScan {
                    policy: &policy,
                    expected: policy.mount("/data"),
                    coverage_start: None,
                    repair: None,
                    foreground_running: &|| false,
                    resume: &mut FillResume::default(),
                },
            )?
            .ok_or("missing fill")?;
        assert_eq!(fill.read, 2001);
        assert_eq!(fill.res.mounts_skipped, 0);
        Ok(())
    }

    #[test]
    fn a_same_device_bind_discovered_during_the_walk_is_never_opened()
    -> Result<(), Box<dyn std::error::Error>> {
        for table_available in [true, false] {
            let dir = tempfile::tempdir()?;
            let root = dir.path().join("root");
            fs::create_dir_all(root.join("ordinary/new/child"))?;
            let root = root.to_str().ok_or("invalid root")?;
            let source = fd_fs::MountSource {
                table: Some(dir.path().join("mounts")),
            };
            let table = dir.path().join("mountinfo");
            let original = "1 0 8:1 / / rw - btrfs /dev/data rw\n";
            fs::write(&table, original)?;
            let policy = FillMountPolicy::read(root, &source, "");
            let store = Store::open(None, Options::new(root))?;
            let ctl = Ctl::default();
            let real = Path::new(root).join("ordinary");
            let md = fs::metadata(&real)?;
            let mode = Mode {
                automatic: Some(FillWalk {
                    foreground_running: &|| false,
                    resume_stamps: &[],
                }),
                ..Mode::scan(false, 0)
            };
            let mut walker = Walker::new(&store, &ctl, "/ordinary", mode, &policy);
            walker.open_in(
                Child {
                    virtual_path: "/ordinary".into(),
                    real,
                    md,
                    stored: None,
                },
                true,
            )?;
            walker.mounts.started -= Duration::from_secs(1);
            if table_available {
                fs::write(
                    &table,
                    format!("{original}2 1 8:1 /source /ordinary/new rw - btrfs /dev/data rw\n"),
                )?;
            } else {
                fs::remove_file(&table)?;
            }
            assert!(matches!(walker.next_child(), Err(StoreError::MountChanged)));
            assert_eq!(walker.mounts.current.is_some(), table_available);
        }
        Ok(())
    }
    #[test]
    fn the_final_mount_check_discards_rows_from_a_late_bind()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("root");
        fs::create_dir_all(root.join("tree/bind/child"))?;
        fs::write(root.join("tree/file"), b"kept")?;
        fs::write(root.join("tree/bind/child/file"), b"excluded")?;
        let root = root.to_str().ok_or("invalid root")?;
        let source = fd_fs::MountSource {
            table: Some(dir.path().join("mounts")),
        };
        let table = dir.path().join("mountinfo");
        let original = "1 0 8:1 / / rw - ext4 /dev/data rw\n";
        fs::write(&table, original)?;
        let policy = FillMountPolicy::read(root, &source, "");
        let mut opts = Options::new(root);
        opts.commit_chunk = 1;
        let store = Store::open(None, opts)?;
        let ctl = Ctl::default();
        let mode = Mode {
            automatic: Some(FillWalk {
                foreground_running: &|| false,
                resume_stamps: &[],
            }),
            ..Mode::scan(false, 0)
        };
        let mut walker = Walker::new(&store, &ctl, "/tree", mode, &policy);
        let real = Path::new(root).join("tree");
        walker.open_in(
            Child {
                virtual_path: "/tree".into(),
                md: fs::metadata(&real)?,
                real,
                stored: None,
            },
            true,
        )?;
        while walker.frames.len() > 1 || store.get("/tree/bind")?.is_none() {
            if let Some(child) = walker.next_child()? {
                walker.open_in(child, false)?;
            } else {
                let frame = walker.frames.pop().ok_or("missing frame")?;
                walker.cursors.pop();
                walker.finish(frame.node)?;
            }
        }
        fs::write(
            &table,
            format!("{original}2 1 8:1 /elsewhere /tree/bind rw - ext4 /dev/data rw\n"),
        )?;
        assert!(walker.next_child()?.is_none());
        let frame = walker.frames.pop().ok_or("missing root frame")?;
        assert!(matches!(
            walker.finish(frame.node),
            Err(StoreError::MountChanged)
        ));
        assert!(store.get("/tree")?.is_none());
        assert!(store.get("/tree/bind")?.is_none());
        assert!(store.get("/tree/bind/child")?.is_none());

        let policy = policy.refresh(root).ok_or("missing updated mount table")?;
        let result = store
            .scan_fill(
                "/tree",
                &ctl,
                FillScan {
                    policy: &policy,
                    expected: None,
                    coverage_start: None,
                    repair: None,
                    foreground_running: &|| false,
                    resume: &mut FillResume::default(),
                },
            )?
            .ok_or("missing retried scan")?;
        assert_eq!(result.res.bytes, 4);
        assert_eq!(result.res.mounts_skipped, 1);
        Ok(())
    }

    #[test]
    fn a_timed_out_fill_keeps_completed_branches_for_its_retry()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        for p in ["tree/a/child", "tree/b/child"] {
            fs::create_dir_all(root.join(p))?;
            fs::write(root.join(p).join("file"), b"abc")?;
        }
        let order: Vec<_> = fs::read_dir(root.join("tree"))?.collect::<Result<_, _>>()?;
        let first = format!("/tree/{}", order[0].file_name().to_string_lossy());
        let next = format!("/tree/{}", order[1].file_name().to_string_lossy());
        let root = root.to_str().ok_or("invalid root")?;
        let source = fd_fs::MountSource {
            table: Some(dir.path().join("mounts")),
        };
        fs::write(
            dir.path().join("mountinfo"),
            "1 0 8:1 / / rw - ext4 /dev/data rw\n",
        )?;
        let policy = FillMountPolicy::read(root, &source, "");
        let store = Store::open(None, Options::new(root))?;
        let mut resume = FillResume::default();
        let mut scan = |ctl: &Ctl| {
            store.scan_fill(
                "/tree",
                ctl,
                FillScan {
                    policy: &policy,
                    expected: None,
                    coverage_start: None,
                    repair: None,
                    foreground_running: &|| false,
                    resume: &mut resume,
                },
            )
        };
        let ctl = Ctl {
            timeout_at: Some(next.clone()),
            ..Ctl::default()
        };
        let err = scan(&ctl).err().ok_or("the first scan did not time out")?;
        assert_eq!(err.status_code(), 504);
        let done = store
            .get(&first)?
            .ok_or("the completed branch was not stored")?;
        assert!(store.get(&next)?.is_none());
        assert!(store.tree_top("/tree")?.is_none());

        let result = scan(&Ctl::default())?.ok_or("the second scan did not run")?;
        assert_eq!(
            result.read, 3,
            "only the root and the unfinished branch were read"
        );
        assert_eq!(result.res.bytes, 6);
        assert_eq!(
            store
                .get(&first)?
                .ok_or("missing completed branch")?
                .scanned_at,
            done.scanned_at
        );
        Ok(())
    }
    #[test]
    fn a_foreground_pause_does_not_spend_the_walk_budget() -> Result<(), Box<dyn std::error::Error>>
    {
        let dir = tempfile::tempdir()?;
        let root = dir.path().to_str().ok_or("invalid root")?;
        let store = Store::open(None, Options::new(root))?;
        let policy = FillMountPolicy::read(root, &fd_fs::MountSource { table: None }, "");
        let foreground = AtomicBool::new(true);
        let foreground_running = || foreground.swap(false, Ordering::Relaxed);
        let mode = Mode {
            automatic: Some(FillWalk {
                foreground_running: &foreground_running,
                resume_stamps: &[],
            }),
            ..Mode::scan(false, 0)
        };
        let ctl = Ctl::default();
        let mut walker = Walker::new(&store, &ctl, "/", mode, &policy);
        walker.batch.0 = 128;
        walker.checkpoint()?;
        assert!(!foreground.load(Ordering::Relaxed));
        walker.started = Instant::now() - (store.opts.walk_timeout + walker.paused / 2);
        assert!(walker.canceled().is_ok());
        Ok(())
    }

    /// Check the mount table of a walk of `/` after `added` lines joined it.
    fn mount_check_after(
        automatic: bool,
        base: &str,
        added: &str,
    ) -> Result<(Result<(), StoreError>, bool), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("root");
        fs::create_dir_all(&root)?;
        let root = root.to_str().ok_or("invalid root")?;
        let source = fd_fs::MountSource {
            table: Some(dir.path().join("mounts")),
        };
        let table = dir.path().join("mountinfo");
        let root_line = "1 0 8:1 / / rw - ext4 /dev/data rw\n";
        fs::write(&table, format!("{root_line}{base}"))?;
        let policy = FillMountPolicy::read(root, &source, "");
        let store = Store::open(None, Options::new(root))?;
        let ctl = Ctl::default();
        let mode = Mode {
            automatic: automatic.then_some(FillWalk {
                foreground_running: &|| false,
                resume_stamps: &[],
            }),
            ..Mode::scan(false, 0)
        };
        let mut walker = Walker::new(&store, &ctl, "/", mode, &policy);
        walker.mounts.started -= Duration::from_secs(1);
        fs::write(&table, format!("{root_line}{base}{added}"))?;
        let result = walker.check_mounts(MountCheck::Periodic);
        Ok((result, walker.mounts.changed))
    }

    #[test]
    fn a_mount_under_a_hidden_prefix_does_not_stop_a_walk_of_the_root()
    -> Result<(), Box<dyn std::error::Error>> {
        let pod = "2 1 0:30 / /var/lib/kubelet/pods/x rw - tmpfs tmpfs rw\n";
        let snap = "3 1 8:9 / /snap/core/1 rw - squashfs /dev/loop1 ro\n";
        for automatic in [true, false] {
            for added in [pod, snap] {
                let (result, changed) = mount_check_after(automatic, "", added)?;
                assert!(result.is_ok(), "automatic {automatic}");
                assert!(!changed);
            }
        }
        Ok(())
    }

    #[test]
    fn a_mount_inside_a_nested_mount_that_is_not_entered_does_not_stop_a_walk()
    -> Result<(), Box<dyn std::error::Error>> {
        let nested = "2 1 8:2 / /data rw - ext4 /dev/other rw\n";
        let inner = "3 2 8:3 / /data/inner/x rw - ext4 /dev/inner rw\n";
        for automatic in [true, false] {
            let (result, changed) = mount_check_after(automatic, nested, inner)?;
            assert!(result.is_ok(), "automatic {automatic}");
            assert!(!changed);
        }
        Ok(())
    }

    #[test]
    fn a_mount_in_a_reachable_path_still_stops_a_walk() -> Result<(), Box<dyn std::error::Error>> {
        let data = "2 1 8:2 / /data/disk rw - ext4 /dev/other rw\n";
        for automatic in [true, false] {
            let (result, changed) = mount_check_after(automatic, "", data)?;
            assert!(
                matches!(result, Err(StoreError::MountChanged)),
                "automatic {automatic}"
            );
            assert!(changed);
        }
        Ok(())
    }
}
