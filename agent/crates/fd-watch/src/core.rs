//! The watcher's logic, with no system call that cannot be replaced: raw events of a volume in, what the agent must do out.
//! The platform (`macos.rs`) starts the streams and calls `handle` for each callback; the tests call it with made-up events.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Arc, Mutex, MutexGuard};

use fd_events::{Kind, NewEvent, Scope, Window, now_ms};
use fd_fs::MountEntry;
use fd_store::{SavedId, WatchView};

use crate::flags::{Item, RawEvent, flag, item_of};
use crate::model::{
    Coverage, Delivery, Folder, Lifecycle, Sink, Stale, WatchConfig, WatchKind, WatchStatus,
};
use crate::paths::{PathMap, SizeExclude};
use crate::resume::{Decision, Saved, VolumeNow, decide};

/// Mounts that hold no user files: never watched.
const SKIP_PREFIXES: &[&str] = &[
    "/dev",
    "/System/Volumes/VM",
    "/System/Volumes/Preboot",
    "/System/Volumes/Update",
    "/System/Volumes/xarts",
    "/System/Volumes/iSCPreboot",
    "/System/Volumes/Hardware",
    "/private/var/vm",
];

/// The flags that say something about one entry (everything above the stream flags).
const ITEM_FLAGS: u32 = 0xFFFF_FF00;

/// A saved event id older than this is not trusted: the system's event log does not keep more.
pub const REPLAY_WINDOW_MS: i64 = 3 * 24 * 3_600_000;

/// One stream to start.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StreamSpec {
    /// the real path the stream watches (also the key of its saved event id)
    pub path: String,
    /// where that is in the agent's tree
    pub vpath: String,
}

/// What a change of the mount table means for the streams.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Plan {
    pub add: Vec<StreamSpec>,
    /// keys (real paths) of streams to stop
    pub remove: Vec<String>,
}

/// A volume as the platform found it when it started its stream.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VolumeCtx {
    pub key: String,
    pub uuid: Option<String>,
    pub current_id: u64,
    /// the system's event log still reaches back to the time the saved id was written
    pub log_reaches: bool,
}

#[derive(Debug, Clone)]
struct Vol {
    vpath: String,
    uuid: Option<String>,
    replaying: bool,
    last_id: u64,
}

struct State {
    vols: HashMap<String, Vol>,
    /// every mount under the root (virtual path), watched or not
    all: BTreeSet<String>,
    started: bool,
    ready: bool,
    since: i64,
    min_epoch: i64,
    continued: bool,
    lost_events: u64,
    excluded: usize,
    /// folders being handed to the store: not quiet until they are written
    inflight: Vec<String>,
    /// failed to start (the volume is not watched)
    failed: BTreeSet<String>,
}

pub struct Core {
    map: PathMap,
    cfg: WatchConfig,
    exclude: SizeExclude,
    sink: Arc<dyn Sink>,
    exists: Box<dyn Fn(&str) -> bool + Send + Sync>,
    epoch: i64,
    st: Mutex<State>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn under(p: &str, dir: &str) -> bool {
    dir == "/" || p == dir || p.strip_prefix(dir).is_some_and(|r| r.starts_with('/'))
}

fn parent(p: &str) -> String {
    match p.rfind('/') {
        Some(0) | None => "/".to_owned(),
        Some(i) => p[..i].to_owned(),
    }
}

fn real_exists(p: &str) -> bool {
    match std::fs::symlink_metadata(p) {
        Ok(_) => true,
        Err(e) => !matches!(e.kind(), std::io::ErrorKind::NotFound) && e.raw_os_error() != Some(20), // ENOTDIR
    }
}

fn skipped(mountpoint: &str) -> bool {
    SKIP_PREFIXES.iter().any(|p| under(mountpoint, p))
}

impl Core {
    /// `root_real` is the agent's root with symbolic links resolved. `epoch` is the writer epoch of the size store.
    pub fn new(cfg: WatchConfig, root_real: &str, epoch: i64, sink: Arc<dyn Sink>) -> Arc<Self> {
        Self::with_exists(cfg, root_real, epoch, sink, Box::new(real_exists))
    }

    pub fn with_exists(
        cfg: WatchConfig,
        root_real: &str,
        epoch: i64,
        sink: Arc<dyn Sink>,
        exists: Box<dyn Fn(&str) -> bool + Send + Sync>,
    ) -> Arc<Self> {
        let exclude = SizeExclude::new(&cfg.exclude);
        let continued = cfg.saved_since.is_some();
        Arc::new(Self {
            map: PathMap::new(root_real),
            exclude,
            sink,
            exists,
            epoch,
            st: Mutex::new(State {
                vols: HashMap::new(),
                all: BTreeSet::new(),
                started: false,
                ready: false,
                since: cfg.saved_since.unwrap_or(i64::MAX),
                min_epoch: cfg.saved_min_epoch.unwrap_or(epoch),
                continued,
                lost_events: 0,
                excluded: 0,
                inflight: Vec::new(),
                failed: BTreeSet::new(),
            }),
            cfg,
        })
    }

    pub fn map(&self) -> &PathMap {
        &self.map
    }

    pub fn config(&self) -> &WatchConfig {
        &self.cfg
    }

    /// The saved event id of a stream, when there is one.
    pub fn saved_for(&self, key: &str) -> Option<&Saved> {
        self.cfg.saved.iter().find(|s| s.volume == key)
    }

    // ---- mounts and streams ----

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    pub(crate) fn mount_changed(&self) {
        self.sink.deliver(Delivery {
            mount_changed: true,
            ..Delivery::default()
        });
    }

    /// The streams the mount table asks for, and the ones to stop. Local mounts under the root get one stream at their mount point; the
    /// volume that holds the root gets one at the root. Network mounts and the volumes that hold no user files are not watched.
    pub fn plan(&self, mounts: &[MountEntry]) -> Plan {
        let root = self.map.root();
        let local: Vec<&MountEntry> = mounts
            .iter()
            .filter(|m| !m.network && !skipped(&m.mountpoint))
            .collect();
        let mut want: Vec<StreamSpec> = Vec::new();
        let mut all: BTreeSet<String> = BTreeSet::new();
        for m in mounts.iter().filter(|m| !skipped(&m.mountpoint)) {
            if let Some(v) = self.map.virtual_of(&m.mountpoint) {
                all.insert(v);
            }
        }
        let mut excluded = mounts.len() - local.len();
        if root == "/" {
            for m in &local {
                if let Some(v) = self.map.virtual_of(&m.mountpoint) {
                    want.push(StreamSpec {
                        path: m.mountpoint.clone(),
                        vpath: v,
                    });
                }
            }
        } else {
            // the volume that holds the root: the longest mount point above (or at) the root
            let home = mounts
                .iter()
                .filter(|m| under(root, &m.mountpoint) && !skipped(&m.mountpoint))
                .max_by_key(|m| m.mountpoint.len());
            all.insert("/".to_owned());
            match home {
                Some(h) if !h.network => want.push(StreamSpec {
                    path: root.to_owned(),
                    vpath: "/".to_owned(),
                }),
                Some(_) => {}
                // no table entry holds the root: it is still on some local volume
                None => want.push(StreamSpec {
                    path: root.to_owned(),
                    vpath: "/".to_owned(),
                }),
            }
            for m in &local {
                if m.mountpoint != root
                    && under(&m.mountpoint, root)
                    && let Some(v) = self.map.virtual_of(&m.mountpoint)
                {
                    want.push(StreamSpec {
                        path: m.mountpoint.clone(),
                        vpath: v,
                    });
                }
            }
            excluded = mounts
                .iter()
                .filter(|m| m.network || skipped(&m.mountpoint))
                .count();
        }
        want.sort_by(|a, b| a.path.cmp(&b.path));
        want.dedup_by(|a, b| a.path == b.path);
        let mut s = lock(&self.st);
        s.all = all;
        s.excluded = excluded;
        let have: BTreeSet<&String> = s.vols.keys().collect();
        let wanted: BTreeSet<&String> = want.iter().map(|w| &w.path).collect();
        let remove: Vec<String> = have.difference(&wanted).map(|k| (*k).clone()).collect();
        let add: Vec<StreamSpec> = want
            .iter()
            .filter(|w| !s.vols.contains_key(&w.path))
            .cloned()
            .collect();
        Plan { add, remove }
    }

    /// A stream is about to start for `spec`. Decides from the saved id whether it replays, and says what that means.
    /// The platform starts the stream at the returned id (`None` = from now).
    pub fn volume_starting(&self, spec: &StreamSpec, now: &VolumeCtx) -> Option<u64> {
        let saved = self.saved_for(&spec.path);
        let age_ok = saved.is_none_or(|s| s.at == 0 || now_ms() - s.at < REPLAY_WINDOW_MS);
        let vn = VolumeNow {
            uuid: now.uuid.clone(),
            current_id: now.current_id,
            id_before_saved: u64::from(age_ok && now.log_reaches),
        };
        let decision = decide(saved, &vn);
        let (since, replaying, d) = match (&decision, saved) {
            (Decision::Replay(id), _) => (Some(*id), true, Delivery::default()),
            (Decision::Reset(why), _) => (None, false, self.reset_delivery(spec, why, true)),
            (Decision::Fresh, _) => {
                // a volume with no saved id while earlier runs exist (a new volume): nothing is known about what is below it
                let d = if self.cfg.saved_since.is_some() {
                    Delivery {
                        stale: vec![Stale {
                            path: spec.vpath.clone(),
                            reason: "a volume the last run did not watch".into(),
                        }],
                        ..Delivery::default()
                    }
                } else {
                    Delivery::default()
                };
                (None, false, d)
            }
        };
        {
            let mut s = lock(&self.st);
            s.failed.remove(&spec.vpath);
            s.vols.insert(
                spec.path.clone(),
                Vol {
                    vpath: spec.vpath.clone(),
                    uuid: now.uuid.clone(),
                    replaying,
                    last_id: since.unwrap_or(0),
                },
            );
        }
        if !d.stale.is_empty() || !d.events.is_empty() {
            self.sink.deliver(d);
        }
        since
    }

    /// The stream of a volume could not be started: the volume is not watched.
    pub fn volume_failed(&self, spec: &StreamSpec, why: &str) {
        let mut s = lock(&self.st);
        s.failed.insert(spec.vpath.clone());
        s.vols.remove(&spec.path);
        drop(s);
        let mut d = self.reset_delivery(spec, why, false);
        d.events.iter_mut().for_each(|e| {
            e.window = Some(Window {
                from: now_ms(),
                to: None,
            })
        });
        self.sink.deliver(d);
    }

    fn reset_delivery(&self, spec: &StreamSpec, why: &str, returning: bool) -> Delivery {
        let now = now_ms();
        let mut ev = NewEvent::control(Kind::Reset, Scope::Filesystem);
        ev.path = Some(spec.vpath.clone());
        ev.window = Some(Window {
            from: now,
            to: returning.then_some(now),
        });
        ev.reason = Some(why.to_owned());
        Delivery {
            events: vec![ev],
            stale: vec![Stale {
                path: spec.vpath.clone(),
                reason: why.to_owned(),
            }],
            ids: Vec::new(),
            ..Delivery::default()
        }
    }

    /// A stream ended (an unmount, or the volume went away): its subtree is not watched and not current.
    pub fn volume_gone(&self, key: &str, why: &str) {
        let vol = lock(&self.st).vols.remove(key);
        if let Some(v) = vol {
            let spec = StreamSpec {
                path: key.to_owned(),
                vpath: v.vpath.clone(),
            };
            lock(&self.st).failed.insert(v.vpath);
            let mut d = self.reset_delivery(&spec, why, false);
            d.ids = Vec::new();
            self.sink.deliver(d);
        }
        self.check_ready();
    }

    /// Every stream that should run was started (or failed): the watcher is ready when no replay is still going.
    pub fn started(&self) {
        lock(&self.st).started = true;
        self.check_ready();
    }

    fn check_ready(&self) {
        let (changed, unwatched) = {
            let mut s = lock(&self.st);
            let now_ready =
                s.started && s.vols.values().all(|v| !v.replaying) && !s.vols.is_empty();
            let changed = now_ready != s.ready;
            s.ready = now_ready;
            if now_ready && s.since == i64::MAX {
                s.since = now_ms();
                s.min_epoch = self.epoch;
            }
            let unwatched: Vec<String> = s
                .all
                .iter()
                .filter(|p| !Self::home_watched(&s, p))
                .cloned()
                .collect();
            (changed, unwatched)
        };
        if changed {
            let ready = lock(&self.st).ready;
            self.sink.deliver(Delivery {
                lifecycle: Some(if ready {
                    Lifecycle::Ready { unwatched }
                } else {
                    Lifecycle::NotReady
                }),
                ..Delivery::default()
            });
        }
    }

    /// The watcher is going away.
    pub fn stop(&self) {
        let was = {
            let mut s = lock(&self.st);
            let was = s.ready;
            s.ready = false;
            s.started = false;
            s.vols.clear();
            was
        };
        if was {
            self.sink.deliver(Delivery {
                lifecycle: Some(Lifecycle::NotReady),
                ..Delivery::default()
            });
        }
    }

    /// What to remember about the chain of watching (`since`, the first writer epoch), once the watcher is ready.
    pub fn chain(&self) -> Option<(i64, i64)> {
        let s = lock(&self.st);
        (s.since != i64::MAX).then_some((s.since, s.min_epoch))
    }

    // ---- events ----

    /// One callback of a stream: its events, in order. Delivered to the sink in one call.
    /// Returns `true` when the mount table may have changed (a mount, an unmount or a moved root): the platform looks at it again.
    pub fn handle(&self, key: &str, events: &[RawEvent]) -> bool {
        let mut d = Delivery::default();
        let mut remount = false;
        let mut history_done = false;
        let mut folders: Vec<Folder> = Vec::new();
        let (vpath_of_vol, uuid, last_in_batch) = {
            let s = lock(&self.st);
            let Some(v) = s.vols.get(key) else {
                return false;
            };
            (
                v.vpath.clone(),
                v.uuid.clone(),
                events.iter().map(|e| e.id).max().unwrap_or(0),
            )
        };
        let mut i = 0;
        while i < events.len() {
            let e = &events[i];
            let f = e.flags;
            if f & flag::HISTORY_DONE != 0 {
                history_done = true;
            }
            if f & (flag::MOUNT | flag::UNMOUNT | flag::ROOT_CHANGED) != 0 {
                remount = true;
            }
            if f & (flag::MUST_SCAN_SUBDIRS
                | flag::USER_DROPPED
                | flag::KERNEL_DROPPED
                | flag::EVENT_IDS_WRAPPED)
                != 0
            {
                // events may be missing under this path (a dropped event names no path: the whole volume)
                let v = if e.path.is_empty()
                    || f & (flag::USER_DROPPED | flag::KERNEL_DROPPED | flag::EVENT_IDS_WRAPPED)
                        != 0
                {
                    vpath_of_vol.clone()
                } else {
                    self.map
                        .virtual_of(&e.path)
                        .unwrap_or_else(|| vpath_of_vol.clone())
                };
                let why = if f & flag::EVENT_IDS_WRAPPED != 0 {
                    "the event ids wrapped"
                } else if f & flag::KERNEL_DROPPED != 0 {
                    "the kernel dropped events"
                } else if f & flag::USER_DROPPED != 0 {
                    "events were dropped before the agent read them"
                } else {
                    "the system asks for a scan of this folder and below"
                };
                let now = now_ms();
                let mut ev = NewEvent::control(Kind::Overflow, Scope::Filesystem);
                ev.path = Some(v.clone());
                ev.window = Some(Window {
                    from: now,
                    to: Some(now),
                });
                ev.reason = Some(why.to_owned());
                d.events.push(ev);
                d.stale.push(Stale {
                    path: v,
                    reason: why.to_owned(),
                });
                lock(&self.st).lost_events += 1;
            }
            if f & ITEM_FLAGS == 0 {
                // a stream flag only: nothing about an entry
                i += 1;
                continue;
            }
            match item_of(f) {
                Item::None => {}
                Item::Renamed => {
                    // two renamed events with consecutive ids name the old and the new path of one move
                    let pair = events.get(i + 1).filter(|n| {
                        item_of(n.flags) == Item::Renamed
                            && n.id == e.id.wrapping_add(1)
                            && n.flags & flag::ITEM_IS_DIR == f & flag::ITEM_IS_DIR
                    });
                    match pair {
                        Some(n) if (self.exists)(&e.path) != (self.exists)(&n.path) => {
                            let (gone, there) = if (self.exists)(&e.path) {
                                (n, e)
                            } else {
                                (e, n)
                            };
                            self.push_entry(
                                &mut d,
                                &mut folders,
                                Kind::Move,
                                there.flags,
                                &there.path,
                                Some(&gone.path),
                            );
                            i += 2;
                            continue;
                        }
                        _ => {
                            // a lone rename: the entry exists now (created) or it does not (deleted)
                            let kind = if (self.exists)(&e.path) {
                                Kind::Create
                            } else {
                                Kind::Delete
                            };
                            self.push_entry(&mut d, &mut folders, kind, f, &e.path, None);
                        }
                    }
                }
                Item::Removed => {
                    // removed, and a new entry of that name is there (or removed and created within one callback): what is there now decides
                    let kind = if (self.exists)(&e.path) {
                        Kind::Create
                    } else {
                        Kind::Delete
                    };
                    self.push_entry(&mut d, &mut folders, kind, f, &e.path, None);
                }
                Item::Created => {
                    self.push_entry(&mut d, &mut folders, Kind::Create, f, &e.path, None)
                }
                Item::Modified => {
                    self.push_entry(&mut d, &mut folders, Kind::Modify, f, &e.path, None)
                }
                Item::Attrib => {
                    self.push_entry(&mut d, &mut folders, Kind::Attrib, f, &e.path, None)
                }
            }
            i += 1;
        }
        // the folders to re-read, one entry for each, a settle event wins over a modify event
        let mut merged: Vec<Folder> = Vec::new();
        for f in folders {
            match merged.iter_mut().find(|m| m.path == f.path) {
                Some(m) => m.modify = m.modify && f.modify,
                None => merged.push(f),
            }
        }
        d.folders = merged;
        {
            let mut s = lock(&self.st);
            if let Some(v) = s.vols.get_mut(key) {
                v.last_id = v.last_id.max(last_in_batch);
                if history_done {
                    v.replaying = false;
                }
            }
        }
        if !d.events.is_empty() || !d.folders.is_empty() || !d.stale.is_empty() {
            // the id is saved with real work only: the agent's own writes (journal, store) are ignored events, and saving after each of them would never stop
            d.ids = vec![SavedId {
                volume: key.to_owned(),
                uuid: uuid.unwrap_or_default(),
                event_id: last_in_batch,
                at: 0,
            }];
            let paths: Vec<String> = d.folders.iter().map(|f| f.path.clone()).collect();
            lock(&self.st).inflight.extend(paths.iter().cloned());
            self.sink.deliver(d);
            let mut s = lock(&self.st);
            for p in &paths {
                if let Some(i) = s.inflight.iter().position(|x| x == p) {
                    s.inflight.swap_remove(i);
                }
            }
        }
        if history_done {
            self.check_ready();
        }
        remount
    }

    fn push_entry(
        &self,
        d: &mut Delivery,
        folders: &mut Vec<Folder>,
        kind: Kind,
        flags: u32,
        real: &str,
        from: Option<&str>,
    ) {
        let Some(v) = self.map.virtual_of(real) else {
            return;
        };
        if (self.cfg.ignore)(&v) {
            return;
        }
        let fv = match from {
            Some(f) => match self.map.virtual_of(f) {
                Some(x) if !(self.cfg.ignore)(&x) => Some(x),
                _ => None,
            },
            None => None,
        };
        let dir = flags & flag::ITEM_IS_DIR != 0;
        let mut ev = NewEvent::entry(kind, dir, v.clone());
        ev.from = fv.clone();
        d.events.push(ev);
        if kind == Kind::Attrib {
            return;
        }
        let modify = kind == Kind::Modify;
        for p in std::iter::once(&v).chain(fv.iter()) {
            if self.exclude.excludes(p) {
                continue;
            }
            folders.push(Folder {
                path: parent(p),
                modify,
            });
        }
    }

    // ---- status and the store's view ----

    fn home_watched(s: &State, vpath: &str) -> bool {
        // the deepest mount that holds the path, and every stream that maps to it must be up
        let home = s
            .all
            .iter()
            .filter(|m| under(vpath, m))
            .max_by_key(|m| m.len())
            .map_or("/", String::as_str);
        if s.failed.contains(home) {
            return false;
        }
        let streams: Vec<&Vol> = s.vols.values().filter(|v| v.vpath == home).collect();
        !streams.is_empty() && streams.iter().all(|v| !v.replaying)
    }

    pub fn status(&self) -> WatchStatus {
        let s = lock(&self.st);
        let mut paths: BTreeSet<String> = s.all.clone();
        paths.insert("/".to_owned());
        let coverage: Vec<Coverage> = paths
            .iter()
            .map(|p| Coverage {
                path: p.clone(),
                watched: s.ready && Self::home_watched(&s, p),
            })
            .collect();
        let watched = coverage.iter().filter(|c| c.watched).count();
        WatchStatus {
            kind: WatchKind::Native,
            running: !s.vols.is_empty(),
            ready: s.ready && coverage.iter().all(|c| c.watched),
            mounts: s.all.len().max(1),
            watched,
            covered: watched,
            unsupported: 0,
            aliases: 0,
            unwatched: coverage.len() - watched,
            excluded: s.excluded,
            lost_events: s.lost_events,
            coverage,
            since: if s.ready { s.since } else { i64::MAX },
            continued: s.continued,
        }
    }
}

impl WatchView for Core {
    fn covers(&self, virtual_path: &str) -> bool {
        let s = lock(&self.st);
        s.ready && Self::home_watched(&s, virtual_path)
    }

    fn quiet(&self, virtual_path: &str) -> bool {
        let s = lock(&self.st);
        if s.vols.values().any(|v| v.replaying) {
            return false;
        }
        !s.inflight
            .iter()
            .any(|p| under(p, virtual_path) || under(virtual_path, p))
    }

    fn watched_since(&self) -> i64 {
        let s = lock(&self.st);
        if s.ready { s.since } else { i64::MAX }
    }

    fn chain_min(&self) -> Option<i64> {
        let s = lock(&self.st);
        Some(s.min_epoch)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fd_fs::MountSource;

    #[derive(Default)]
    struct Collect(Mutex<Vec<Delivery>>);
    impl Sink for Collect {
        fn deliver(&self, d: Delivery) {
            lock(&self.0).push(d);
        }
    }

    fn cfg(saved: Vec<SavedId>, since: Option<i64>) -> WatchConfig {
        WatchConfig {
            root: "/".into(),
            mounts: MountSource { table: None },
            kubelet_pods_dir: String::new(),
            exclude: vec!["node_modules".into()],
            ignore: Arc::new(|p: &str| p.starts_with("/state")),
            saved,
            saved_since: since,
            saved_min_epoch: since.map(|_| 3),
            inotify: false,
        }
    }

    fn mnt(p: &str, network: bool) -> MountEntry {
        MountEntry {
            device: "d".into(),
            mountpoint: p.into(),
            fstype: if network { "nfs".into() } else { "apfs".into() },
            network,
        }
    }

    fn ev(path: &str, flags: u32, id: u64) -> RawEvent {
        RawEvent {
            path: path.into(),
            flags,
            id,
        }
    }

    fn core_with(
        root: &str,
        saved: Vec<SavedId>,
        since: Option<i64>,
        gone: &'static [&'static str],
    ) -> (Arc<Core>, Arc<Collect>) {
        let sink = Arc::new(Collect::default());
        let mut c = cfg(saved, since);
        c.root = root.into();
        let core = Core::with_exists(
            c,
            root,
            7,
            sink.clone(),
            Box::new(move |p| !gone.contains(&p)),
        );
        (core, sink)
    }

    fn start(core: &Core, root: &str) {
        let plan = core.plan(&[mnt(root, false)]);
        for s in &plan.add {
            core.volume_starting(
                s,
                &VolumeCtx {
                    key: s.path.clone(),
                    uuid: Some("U".into()),
                    current_id: 100,
                    log_reaches: true,
                },
            );
        }
        core.started();
    }

    #[test]
    fn a_root_of_slash_watches_every_local_mount_and_nothing_else() {
        let (core, _) = core_with("/", vec![], None, &[]);
        let plan = core.plan(&[
            mnt("/", false),
            mnt("/System/Volumes/Data", false),
            mnt("/System/Volumes/VM", false),
            mnt("/dev", false),
            mnt("/Volumes/nas", true),
            mnt("/Volumes/usb", false),
        ]);
        let paths: Vec<_> = plan
            .add
            .iter()
            .map(|s| (s.path.as_str(), s.vpath.as_str()))
            .collect();
        assert_eq!(
            paths,
            [
                ("/", "/"),
                ("/System/Volumes/Data", "/"),
                ("/Volumes/usb", "/Volumes/usb")
            ]
        );
        assert!(plan.remove.is_empty());
    }

    #[test]
    fn a_root_inside_a_volume_gets_a_stream_at_the_root_and_one_for_each_mount_below_it() {
        let (core, _) = core_with("/private/tmp/r", vec![], None, &[]);
        let plan = core.plan(&[
            mnt("/", false),
            mnt("/System/Volumes/Data", false),
            mnt("/private/tmp/r/vol", false),
            mnt("/private/tmp/r/nas", true),
            mnt("/Volumes/other", false),
        ]);
        let paths: Vec<_> = plan
            .add
            .iter()
            .map(|s| (s.path.as_str(), s.vpath.as_str()))
            .collect();
        assert_eq!(
            paths,
            [("/private/tmp/r", "/"), ("/private/tmp/r/vol", "/vol")]
        );
        // the table changes: the volume goes away
        for s in &plan.add {
            core.volume_starting(
                s,
                &VolumeCtx {
                    key: s.path.clone(),
                    uuid: Some("U".into()),
                    current_id: 1,
                    log_reaches: true,
                },
            );
        }
        let again = core.plan(&[mnt("/", false)]);
        assert_eq!(again.remove, ["/private/tmp/r/vol"]);
        assert!(again.add.is_empty());
    }

    #[test]
    fn events_become_bus_events_and_the_parent_folders_to_re_read() {
        let (core, sink) = core_with("/", vec![], None, &["/b/old.txt"]);
        start(&core, "/");
        let fl = flag::ITEM_IS_FILE;
        core.handle(
            "/",
            &[
                ev("/a/new.txt", flag::ITEM_CREATED | fl, 101),
                ev("/a/new.txt", flag::ITEM_MODIFIED | fl, 102),
                ev("/a/d", flag::ITEM_CREATED | flag::ITEM_IS_DIR, 103),
                ev("/b/old.txt", flag::ITEM_REMOVED | fl, 104),
                ev("/a/x", flag::ITEM_XATTR_MOD | fl, 105),
                ev("/state/sizes-t.db-wal", flag::ITEM_MODIFIED | fl, 106),
                ev("/c/node_modules/p/f", flag::ITEM_CREATED | fl, 107),
            ],
        );
        let got = lock(&sink.0);
        let d = got.last().unwrap();
        let kinds: Vec<_> = d
            .events
            .iter()
            .map(|e| (e.kind, e.dir, e.path.clone().unwrap()))
            .collect();
        assert_eq!(
            kinds,
            [
                (Kind::Create, false, "/a/new.txt".to_owned()),
                (Kind::Modify, false, "/a/new.txt".to_owned()),
                (Kind::Create, true, "/a/d".to_owned()),
                (Kind::Delete, false, "/b/old.txt".to_owned()),
                (Kind::Attrib, false, "/a/x".to_owned()),
                (Kind::Create, false, "/c/node_modules/p/f".to_owned()),
            ]
        );
        // a create wins over a modify of the same folder: not held back; node_modules is excluded from the store; an attrib reads nothing
        let f: Vec<_> = d
            .folders
            .iter()
            .map(|f| (f.path.as_str(), f.modify))
            .collect();
        assert_eq!(f, [("/a", false), ("/b", false)]);
        assert_eq!(d.ids.len(), 1);
        assert_eq!(d.ids[0].event_id, 107);
        assert_eq!(d.ids[0].uuid, "U");
    }

    #[test]
    fn a_batch_of_only_ignored_events_delivers_nothing() {
        let (core, sink) = core_with("/", vec![], None, &[]);
        start(&core, "/");
        let n = lock(&sink.0).len();
        core.handle(
            "/",
            &[ev(
                "/state/changes-n/seg-1.jsonl",
                flag::ITEM_MODIFIED | flag::ITEM_IS_FILE,
                200,
            )],
        );
        assert_eq!(lock(&sink.0).len(), n);
    }

    #[test]
    fn two_renamed_events_with_consecutive_ids_are_one_move_a_lone_one_is_a_create_or_a_delete() {
        let (core, sink) = core_with("/", vec![], None, &["/a/old.txt", "/a/lost.txt"]);
        start(&core, "/");
        let f = flag::ITEM_RENAMED | flag::ITEM_IS_FILE;
        core.handle(
            "/",
            &[
                ev("/a/old.txt", f, 300),
                ev("/b/new.txt", f, 301),
                ev("/a/lost.txt", f, 310),
                ev("/a/arrived.txt", f, 320),
            ],
        );
        let got = lock(&sink.0);
        let d = got.last().unwrap();
        assert_eq!(d.events[0].kind, Kind::Move);
        assert_eq!(d.events[0].path.as_deref(), Some("/b/new.txt"));
        assert_eq!(d.events[0].from.as_deref(), Some("/a/old.txt"));
        assert_eq!(d.events[1].kind, Kind::Delete);
        assert_eq!(d.events[2].kind, Kind::Create);
        // a move re-reads both parents
        let f: Vec<_> = d.folders.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(f, ["/b", "/a"]);
    }

    #[test]
    fn the_old_name_of_a_file_that_was_just_made_is_a_delete_or_half_of_a_move() {
        let (core, sink) = core_with("/", vec![], None, &["/a/old.txt", "/a/tmp.txt"]);
        start(&core, "/");
        let f = flag::ITEM_IS_FILE;
        core.handle(
            "/",
            &[
                ev(
                    "/a/old.txt",
                    flag::ITEM_CREATED | flag::ITEM_RENAMED | f,
                    600,
                ),
                ev("/a/new.txt", flag::ITEM_RENAMED | f, 601),
                ev(
                    "/a/tmp.txt",
                    flag::ITEM_CREATED | flag::ITEM_RENAMED | f,
                    610,
                ),
            ],
        );
        let got = lock(&sink.0);
        let d = got.last().unwrap();
        assert_eq!(d.events[0].kind, Kind::Move);
        assert_eq!(d.events[0].from.as_deref(), Some("/a/old.txt"));
        assert_eq!(d.events[1].kind, Kind::Delete);
        assert_eq!(d.events[1].path.as_deref(), Some("/a/tmp.txt"));
    }

    #[test]
    fn dropped_events_mark_only_what_they_name_stale_and_the_chain_stays() {
        let (core, sink) = core_with("/", vec![], Some(1000), &[]);
        start(&core, "/");
        core.handle("/", &[ev("/Users/x/deep", flag::MUST_SCAN_SUBDIRS, 400)]);
        core.handle("/", &[ev("", flag::KERNEL_DROPPED, 401)]);
        let got = lock(&sink.0);
        let d = &got[got.len() - 2];
        assert_eq!(d.events[0].kind, Kind::Overflow);
        assert_eq!(d.events[0].scope, Some(Scope::Filesystem));
        assert_eq!(d.events[0].path.as_deref(), Some("/Users/x/deep"));
        assert_eq!(d.stale[0].path, "/Users/x/deep");
        let all = got.last().unwrap();
        assert_eq!(
            all.stale[0].path, "/",
            "a dropped event names no folder: the whole volume"
        );
        assert_eq!(core.status().lost_events, 2);
        assert_eq!(
            core.chain(),
            Some((1000, 3)),
            "the chain of the earlier run goes on"
        );
    }

    #[test]
    fn a_saved_id_is_replayed_and_the_watcher_is_ready_when_the_history_is_done() {
        let saved = vec![SavedId {
            volume: "/".into(),
            uuid: "U".into(),
            event_id: 50,
            at: now_ms() - 1000,
        }];
        let (core, sink) = core_with("/", saved, Some(500), &[]);
        let plan = core.plan(&[mnt("/", false)]);
        let since = core.volume_starting(
            &plan.add[0],
            &VolumeCtx {
                key: "/".into(),
                uuid: Some("U".into()),
                current_id: 90,
                log_reaches: true,
            },
        );
        assert_eq!(since, Some(50));
        core.started();
        assert!(!WatchView::covers(&*core, "/x"), "the replay is not done");
        assert!(!core.quiet("/x"));
        assert!(lock(&sink.0).is_empty(), "a replay is no reset");
        core.handle(
            "/",
            &[
                ev("/x/f", flag::ITEM_CREATED | flag::ITEM_IS_FILE, 60),
                ev("", flag::HISTORY_DONE, 61),
            ],
        );
        assert!(WatchView::covers(&*core, "/x"));
        assert!(core.quiet("/x"));
        assert_eq!(
            core.watched_since(),
            500,
            "the validation of the last run still counts"
        );
        assert_eq!(core.chain_min(), Some(3));
        let got = lock(&sink.0);
        assert!(
            got.iter()
                .any(|d| matches!(d.lifecycle, Some(Lifecycle::Ready { .. })))
        );
        assert!(
            got.iter()
                .any(|d| d.events.iter().any(|e| e.path.as_deref() == Some("/x/f")))
        );
    }

    #[test]
    fn a_changed_uuid_or_an_old_id_resets_the_volume_and_a_new_volume_is_marked_stale() {
        let old = vec![SavedId {
            volume: "/".into(),
            uuid: "OLD".into(),
            event_id: 50,
            at: now_ms(),
        }];
        let (core, sink) = core_with("/", old, Some(500), &[]);
        let plan = core.plan(&[mnt("/", false)]);
        let since = core.volume_starting(
            &plan.add[0],
            &VolumeCtx {
                key: "/".into(),
                uuid: Some("NEW".into()),
                current_id: 90,
                log_reaches: true,
            },
        );
        assert_eq!(since, None);
        {
            let got = lock(&sink.0);
            assert_eq!(got[0].events[0].kind, Kind::Reset);
            assert_eq!(got[0].events[0].scope, Some(Scope::Filesystem));
            assert!(got[0].events[0].reason.as_deref().unwrap().contains("UUID"));
            assert_eq!(got[0].stale[0].path, "/");
        }
        let stale_age = vec![SavedId {
            volume: "/".into(),
            uuid: "U".into(),
            event_id: 50,
            at: now_ms() - REPLAY_WINDOW_MS - 1,
        }];
        let (core2, sink2) = core_with("/", stale_age, Some(500), &[]);
        let plan = core2.plan(&[mnt("/", false)]);
        assert_eq!(
            core2.volume_starting(
                &plan.add[0],
                &VolumeCtx {
                    key: "/".into(),
                    uuid: Some("U".into()),
                    current_id: 90,
                    log_reaches: true
                }
            ),
            None
        );
        assert!(
            lock(&sink2.0)[0].events[0]
                .reason
                .as_deref()
                .unwrap()
                .contains("log")
        );
        // a volume with no saved id, in a run that continues earlier ones
        let (core3, sink3) = core_with("/", vec![], Some(500), &[]);
        let plan = core3.plan(&[mnt("/", false)]);
        core3.volume_starting(
            &plan.add[0],
            &VolumeCtx {
                key: "/".into(),
                uuid: Some("U".into()),
                current_id: 1,
                log_reaches: true,
            },
        );
        let got = lock(&sink3.0);
        assert!(got[0].events.is_empty());
        assert_eq!(got[0].stale[0].path, "/");
    }

    #[test]
    fn the_first_ever_run_starts_a_new_chain_when_it_is_ready() {
        let (core, sink) = core_with("/", vec![], None, &[]);
        assert_eq!(core.chain(), None);
        start(&core, "/");
        let (since, min) = core.chain().unwrap();
        assert!(since > 0 && since <= now_ms());
        assert_eq!(min, 7);
        assert!(core.covers("/anything"));
        assert!(
            lock(&sink.0)
                .iter()
                .any(|d| matches!(d.lifecycle, Some(Lifecycle::Ready { .. })))
        );
    }

    #[test]
    fn an_unmount_resets_the_filesystem_and_uncovers_it_and_a_network_mount_is_never_covered() {
        let (core, sink) = core_with("/", vec![], None, &[]);
        let plan = core.plan(&[
            mnt("/", false),
            mnt("/Volumes/usb", false),
            mnt("/Volumes/nas", true),
        ]);
        for s in &plan.add {
            core.volume_starting(
                s,
                &VolumeCtx {
                    key: s.path.clone(),
                    uuid: Some("U".into()),
                    current_id: 1,
                    log_reaches: true,
                },
            );
        }
        core.started();
        assert!(core.covers("/Users/x"));
        assert!(core.covers("/Volumes/usb/f"));
        assert!(
            !core.covers("/Volumes/nas/f"),
            "a network mount is not watched"
        );
        let st = core.status();
        assert!(
            st.coverage
                .iter()
                .any(|c| c.path == "/Volumes/nas" && !c.watched)
        );
        core.volume_gone("/Volumes/usb", "the volume was unmounted");
        assert!(!core.covers("/Volumes/usb/f"));
        assert!(
            core.covers("/Users/x"),
            "the other volumes are not affected"
        );
        let got = lock(&sink.0);
        let reset = got
            .iter()
            .flat_map(|d| d.events.iter())
            .find(|e| e.kind == Kind::Reset)
            .unwrap();
        assert_eq!(reset.path.as_deref(), Some("/Volumes/usb"));
        assert_eq!(reset.window.unwrap().to, None, "the watcher is away");
    }

    #[test]
    fn a_stream_that_cannot_start_leaves_the_volume_uncovered() {
        let (core, sink) = core_with("/", vec![], None, &[]);
        let plan = core.plan(&[mnt("/", false), mnt("/Volumes/usb", false)]);
        core.volume_starting(
            &plan.add[0],
            &VolumeCtx {
                key: "/".into(),
                uuid: None,
                current_id: 1,
                log_reaches: true,
            },
        );
        core.volume_failed(&plan.add[1], "FSEventStreamStart failed");
        core.started();
        assert!(core.covers("/a"));
        assert!(!core.covers("/Volumes/usb/b"));
        assert!(
            lock(&sink.0)
                .iter()
                .any(|d| d.stale.iter().any(|s| s.path == "/Volumes/usb"))
        );
    }

    #[test]
    fn mount_flags_ask_the_platform_to_look_at_the_table_again() {
        let (core, _) = core_with("/", vec![], None, &[]);
        start(&core, "/");
        assert!(core.handle("/", &[ev("/Volumes", flag::MOUNT, 500)]));
        assert!(core.handle("/", &[ev("/Volumes/x", flag::UNMOUNT, 501)]));
        assert!(!core.handle(
            "/",
            &[ev("/a", flag::ITEM_MODIFIED | flag::ITEM_IS_FILE, 502)]
        ));
    }
}
