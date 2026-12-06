//! The change watcher glued to the agent: what the watcher reports goes to the event bus and to the size store, the folders that changed
//! are read again once they settle, and the folders that may have missed events are checked again.
//!
//! No timer runs on its own. The applier waits for a signal (a folder was noted) or for one deadline, the due time of the earliest folder.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::Duration;

use fd_core::Config;
use fd_events::{
    Bus, BusOptions, EventSocket, JournalOptions, Kind, LabelRules, Matchable, NewEvent, OwnState,
    Scope, SocketOptions, now_ms,
};
use fd_store::{Ctl, PendingItem, parent_of};
use fd_watch::{Core, Delivery, Lifecycle, Sink, WatchConfig, WatchKind, WatchStatus, Watcher};
use tokio::runtime::Handle;
use tokio::sync::Notify;

use crate::sizes::Sizes;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// The folder that holds an entry (`/` for the top level and for `/` itself).
fn parent_dir(p: &str) -> String {
    match parent_of(p).as_str() {
        "" => "/".to_owned(),
        d => d.to_owned(),
    }
}

fn under(p: &str, dir: &str) -> bool {
    dir == "/" || p == dir || p.strip_prefix(dir).is_some_and(|r| r.starts_with('/'))
}

type Listeners = Vec<(u64, Arc<Notify>)>;

/// Folders of the live feed (`/api/events`): a callback is told when an entry of its folder changes.
#[derive(Default)]
pub struct DirFeed {
    map: Mutex<HashMap<String, Listeners>>,
    next: AtomicU64,
}

impl DirFeed {
    fn fire(&self, dir: &str) {
        if let Some(v) = lock(&self.map).get(dir) {
            for (_, n) in v {
                n.notify_one();
            }
        }
    }

    fn fire_all(&self) {
        for v in lock(&self.map).values() {
            for (_, n) in v {
                n.notify_one();
            }
        }
    }

    fn event(&self, m: &Matchable) {
        if m.kind.is_some_and(Kind::is_control) {
            if m.kind != Some(Kind::Ready) {
                self.fire_all();
            }
            return;
        }
        if let Some(p) = &m.path {
            self.fire(&parent_dir(p));
        }
        if let Some(p) = &m.from {
            self.fire(&parent_dir(p));
        }
    }

    /// Be told about a folder. Dropping the handle ends it.
    pub fn watch(self: &Arc<Self>, dir: &str, n: Arc<Notify>) -> FeedHandle {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        lock(&self.map)
            .entry(dir.to_owned())
            .or_default()
            .push((id, n));
        FeedHandle {
            feed: Arc::clone(self),
            dir: dir.to_owned(),
            id,
        }
    }
}

pub struct FeedHandle {
    feed: Arc<DirFeed>,
    dir: String,
    id: u64,
}

impl Drop for FeedHandle {
    fn drop(&mut self) {
        let mut m = lock(&self.feed.map);
        if let Some(v) = m.get_mut(&self.dir) {
            v.retain(|(i, _)| *i != self.id);
            if v.is_empty() {
                m.remove(&self.dir);
            }
        }
    }
}

#[derive(Default)]
struct Counters {
    commits: AtomicU64,
    dirty_total: AtomicU64,
    dirty_last: AtomicU64,
    commit_micros: AtomicU64,
}

pub struct Watching {
    pub bus: Arc<Bus>,
    pub feed: Arc<DirFeed>,
    sizes: Option<Arc<Sizes>>,
    cfg: Config,
    handle: Option<Handle>,
    notify: Notify,
    pub(crate) mount_changed: Notify,
    pub(crate) mount_reload: AtomicBool,
    pub(crate) repair_changed: Notify,
    pub(crate) cache_repairs: Mutex<crate::groups::CacheRepairs>,
    stopping: AtomicBool,
    verify: Mutex<HashSet<String>>,
    core: Mutex<Option<Arc<Core>>>,
    watcher: Mutex<Option<Watcher>>,
    socket: Mutex<Option<EventSocket>>,
    own_journal: Option<std::path::PathBuf>,
    counters: Counters,
    me: Weak<Watching>,
}

struct SinkImpl(Weak<Watching>);

impl Sink for SinkImpl {
    fn deliver(&self, d: Delivery) {
        if let Some(w) = self.0.upgrade() {
            w.deliver(d);
        }
    }
}

impl Watching {
    pub fn new(cfg: &Config, sizes: Option<Arc<Sizes>>) -> Arc<Self> {
        let writer = sizes.as_ref().is_some_and(|s| s.store.is_writer());
        let wanted = cfg.events_journal_bytes > 0 && cfg.events_journal_hours > 0 && writer;
        let own_journal = (wanted && cfg.index_dir.is_none()).then(|| {
            std::env::temp_dir().join(format!(
                "filedeck-changes-{}-{}-{}",
                cfg.node,
                std::process::id(),
                fd_store::random_uuid()
            ))
        });
        let dir = if wanted {
            own_journal.clone().or_else(|| {
                cfg.index_dir
                    .as_ref()
                    .map(|d| d.join(format!("changes-{}", cfg.node)))
            })
        } else {
            None
        };
        let labels = match LabelRules::new(&cfg.events_labels) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("FILEDECK_EVENTS_LABELS ignored: {e}");
                LabelRules::default()
            }
        };
        let jo = JournalOptions::new(cfg.node.clone(), dir).with_limits(
            cfg.events_journal_bytes.max(1),
            i64::try_from(cfg.events_journal_hours.saturating_mul(3_600_000)).unwrap_or(i64::MAX),
        );
        let mut bo = BusOptions::new(cfg.node.clone(), jo);
        bo.labels = labels;
        let bus = Bus::new(bo);
        let feed = Arc::new(DirFeed::default());
        {
            let f = Arc::clone(&feed);
            bus.listen(Arc::new(move |m| f.event(m)));
            let f = Arc::clone(&feed);
            bus.on_stopped(Arc::new(move || f.fire_all()));
        }
        Arc::new_cyclic(|me| Self {
            bus,
            feed,
            sizes,
            cfg: cfg.clone(),
            handle: Handle::try_current().ok(),
            notify: Notify::new(),
            mount_changed: Notify::new(),
            mount_reload: AtomicBool::new(false),
            repair_changed: Notify::new(),
            cache_repairs: Mutex::new(crate::groups::CacheRepairs::default()),
            stopping: AtomicBool::new(false),
            verify: Mutex::new(HashSet::new()),
            core: Mutex::new(None),
            watcher: Mutex::new(None),
            socket: Mutex::new(None),
            own_journal,
            counters: Counters::default(),
            me: me.clone(),
        })
    }

    pub fn core(&self) -> Option<Arc<Core>> {
        lock(&self.core).clone()
    }

    pub fn status(&self) -> Option<WatchStatus> {
        self.core().map(|c| c.status())
    }

    /// Start the change watcher, the applier and the event socket. A platform with no watcher says so and goes on without one.
    pub async fn start(self: &Arc<Self>) {
        if let Err(e) = self.start_socket().await {
            eprintln!("filedeckd: the event socket is not started: {e}");
        }
        let Some(sizes) = self.sizes.clone() else {
            return;
        };
        if self.cfg.watch == "off" || !sizes.store.is_writer() {
            return;
        }
        let me = Arc::clone(self);
        let root = self.cfg.root.clone();
        let started = tokio::task::spawn_blocking(move || me.start_watcher(&sizes, &root)).await;
        match started {
            Ok(Ok(())) => {}
            Ok(Err(e)) => eprintln!("filedeckd: no change watcher: {e}"),
            Err(_) => eprintln!("filedeckd: the change watcher did not start"),
        }
    }

    fn start_watcher(self: &Arc<Self>, sizes: &Arc<Sizes>, root: &str) -> Result<(), String> {
        let store = &sizes.store;
        if let Err(e) = store.recover() {
            eprintln!("filedeckd: the size store could not recover its marks: {e}");
        }
        let root_real = std::fs::canonicalize(root)
            .map_err(|e| format!("the root cannot be read: {e}"))?
            .to_string_lossy()
            .into_owned();
        let own = OwnState::new(
            &self.cfg.node,
            root,
            self.bus_journal_dir().as_deref(),
            self.cfg.index_dir.as_deref(),
            &std::env::temp_dir(),
        );
        let wc = WatchConfig {
            root: root.to_owned(),
            mounts: fd_fs::MountSource {
                table: self.cfg.proc_mounts.clone(),
            },
            kubelet_pods_dir: self.cfg.kubelet_pods_dir.clone(),
            exclude: fd_watch::parse_exclude(&self.cfg.size_exclude),
            ignore: Arc::new(move |p: &str| own.is_own(p)),
            saved: store.saved_ids().unwrap_or_default(),
            saved_since: store.meta("watch_since").ok().flatten(),
            saved_min_epoch: store.meta("watch_min_epoch").ok().flatten(),
            inotify: self.cfg.watch == "inotify",
        };
        let (watcher, core) = Watcher::start(wc, &root_real, store.epoch(), self.sink())?;
        *lock(&self.watcher) = Some(watcher);
        self.attach(core);
        Ok(())
    }

    /// Where a watcher reports to.
    pub fn sink(&self) -> Arc<dyn Sink> {
        Arc::new(SinkImpl(self.me.clone()))
    }

    /// A watcher is running: the store asks it what it covers, and the applier reads the folders that it notes. Needs the tokio runtime.
    pub fn attach(self: &Arc<Self>, core: Arc<Core>) {
        let Some(sizes) = &self.sizes else {
            return;
        };
        sizes.store.set_watch(core.clone());
        if let Some((since, min_epoch)) = core.chain() {
            let _ = sizes.store.set_meta("watch_since", since);
            let _ = sizes.store.set_meta("watch_min_epoch", min_epoch);
        }
        *lock(&self.core) = Some(core);
        tokio::spawn(Arc::clone(self).applier());
        self.notify.notify_one();
    }

    fn bus_journal_dir(&self) -> Option<std::path::PathBuf> {
        self.bus.journal_dir()
    }

    async fn start_socket(self: &Arc<Self>) -> Result<(), String> {
        if self.cfg.events_socket.is_empty() {
            return Ok(());
        }
        let mut o = SocketOptions::new(&self.cfg.events_socket);
        if !self.cfg.events_socket_group.is_empty() {
            o.group = Some(self.cfg.events_socket_group.clone());
        }
        let s = fd_events::start_event_socket(Arc::clone(&self.bus), o).await?;
        *lock(&self.socket) = Some(s);
        Ok(())
    }

    // ---- what the watcher reports ----

    fn deliver(&self, d: Delivery) {
        if self.stopping.load(Ordering::SeqCst) {
            return;
        }
        let ready_flip = d.lifecycle.clone();
        let notify_fill = d.mount_changed || matches!(ready_flip, Some(Lifecycle::Ready { .. }));
        if !d.events.is_empty() {
            self.bus.publish_batch(d.events);
        }
        let Some(sizes) = &self.sizes else {
            return;
        };
        let store = &sizes.store;
        for s in &d.stale {
            // only the subtree that may have missed events is not current; the next walk that reaches it reads it again
            store.mark_stale(&s.path, None);
        }
        if !d.folders.is_empty() || !d.ids.is_empty() {
            let due = now_ms() + i64::try_from(self.cfg.watch_settle_ms).unwrap_or(1000);
            let items: Vec<PendingItem> = d
                .folders
                .iter()
                .map(|f| PendingItem {
                    path: f.path.clone(),
                    due_at: due,
                    modify: f.modify,
                })
                .collect();
            let t0 = std::time::Instant::now();
            match store.note_pending(
                &items,
                i64::try_from(self.cfg.watch_modify_ms).unwrap_or(30_000),
                &d.ids,
            ) {
                Ok(()) => {
                    self.counters.commits.fetch_add(1, Ordering::Relaxed);
                    self.counters
                        .dirty_total
                        .fetch_add(items.len() as u64, Ordering::Relaxed);
                    self.counters
                        .dirty_last
                        .store(items.len() as u64, Ordering::Relaxed);
                    self.counters.commit_micros.fetch_add(
                        u64::try_from(t0.elapsed().as_micros()).unwrap_or(0),
                        Ordering::Relaxed,
                    );
                }
                Err(e) => {
                    // the change cannot be kept: the whole volume is not current
                    eprintln!("filedeckd: pending folders could not be saved: {e}");
                    store.mark_stale("/", None);
                }
            }
            if !items.is_empty() {
                self.notify.notify_one();
            }
        }
        for s in &d.stale {
            self.reverify(&s.path);
        }
        match ready_flip {
            Some(Lifecycle::Ready { unwatched }) => {
                if let Some(c) = self.core()
                    && let Some((since, min_epoch)) = c.chain()
                {
                    let _ = store.set_meta("watch_since", since);
                    let _ = store.set_meta("watch_min_epoch", min_epoch);
                }
                let mut ev = NewEvent::control(Kind::Ready, Scope::Node);
                if !unwatched.is_empty() {
                    ev.unwatched = Some(unwatched);
                }
                self.bus.publish(ev);
                self.bus.set_ready(true);
            }
            Some(Lifecycle::NotReady) => self.bus.set_ready(false),
            None => {}
        }
        if notify_fill {
            self.notify_mount_change();
        }
    }

    pub(crate) fn notify_mount_change(&self) {
        self.mount_reload.store(true, Ordering::Release);
        self.mount_changed.notify_one();
    }

    pub(crate) fn repair_cached_sizes(&self, paths: HashMap<String, fd_store::RepairEvidence>) {
        if lock(&self.cache_repairs).enqueue(paths) {
            self.repair_changed.notify_one();
        }
    }

    /// Check a subtree that may have missed events: one targeted read, never a walk of everything.
    fn reverify(&self, path: &str) {
        let (Some(h), Some(sizes), Some(me)) =
            (&self.handle, self.sizes.clone(), self.me.upgrade())
        else {
            return;
        };
        // a folder that was never stored holds nothing that could be wrong
        if !sizes.store.get(path).ok().flatten().is_some() {
            return;
        }
        {
            let mut set = lock(&self.verify);
            if set.iter().any(|p| under(path, p)) {
                return;
            }
            set.retain(|p| !under(p, path));
            set.insert(path.to_owned());
        }
        let path = path.to_owned();
        h.spawn(async move {
            let mut guard = sizes.locks.request(&path);
            guard.ready().await;
            if !me.stopping.load(Ordering::SeqCst) && !sizes.stopping() {
                let store = Arc::clone(&sizes.store);
                let p = path.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    store.scan_read(&p, &Ctl::default(), false, now_ms())
                })
                .await;
            }
            drop(guard);
            lock(&me.verify).remove(&path);
        });
    }

    // ---- the applier ----

    async fn applier(self: Arc<Self>) {
        let Some(sizes) = self.sizes.clone() else {
            return;
        };
        let settle = i64::try_from(self.cfg.watch_settle_ms).unwrap_or(1000);
        let modify = i64::try_from(self.cfg.watch_modify_ms).unwrap_or(30_000);
        loop {
            if self.stopping.load(Ordering::SeqCst) || sizes.stopping() {
                return;
            }
            let store = Arc::clone(&sizes.store);
            let due = tokio::task::spawn_blocking(move || store.next_due())
                .await
                .ok()
                .and_then(Result::ok)
                .flatten();
            let now = now_ms();
            match due {
                None => self.notify.notified().await,
                Some(d) if d > now => {
                    // one deadline, armed only while a folder waits; a newer folder wakes it
                    let wait = Duration::from_millis(u64::try_from(d - now).unwrap_or(0));
                    let _ = tokio::time::timeout(wait, self.notify.notified()).await;
                }
                Some(_) => {
                    let s = Arc::clone(&sizes);
                    let me = Arc::clone(&self);
                    let r = tokio::task::spawn_blocking(move || me.apply_batch(&s, settle, modify))
                        .await;
                    if r.is_err() {
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }
                }
            }
        }
    }

    fn apply_batch(&self, sizes: &Arc<Sizes>, settle: i64, modify: i64) {
        let store = &sizes.store;
        let Ok(Some(got)) = store.take_due(now_ms(), 100, modify, settle) else {
            return;
        };
        let mut busy: Vec<String> = Vec::new();
        for p in &got {
            if self.stopping.load(Ordering::SeqCst) || sizes.stopping() {
                busy.push(p.clone());
                continue;
            }
            if !self.apply_one(sizes, p) {
                busy.push(p.clone());
            }
        }
        if !busy.is_empty() && store.mark_dirty(&busy).is_err() {
            for p in &busy {
                store.mark_stale(p, None);
            }
        }
        let ended = now_ms();
        let runs: Vec<(String, i64, bool)> =
            got.iter().map(|p| (p.clone(), ended, false)).collect();
        if store.note_ran(&runs, modify).is_err() {
            for p in &got {
                store.mark_stale(p, None);
            }
        }
    }

    /// Read one changed folder again. False when a scan holds its place: the change is recorded as dirty and the next walk reads it.
    fn apply_one(&self, sizes: &Arc<Sizes>, path: &str) -> bool {
        let store = &sizes.store;
        let lock_of = |v: &str| sizes.locks.try_request(&parent_dir(v));
        let Some(mut guard) = lock_of(path) else {
            return false;
        };
        let target = match store.apply_target(path) {
            Ok(Some(t)) => t,
            Ok(None) => return true,
            Err(_) => {
                store.mark_stale(path, None);
                return true;
            }
        };
        let ctl = Ctl::default();
        let mut cur = target;
        loop {
            match store.apply_step(&cur, &ctl) {
                Ok(None) => return true,
                Ok(Some(up)) => {
                    // the folder is gone: climb one level at a time, taking the lock of the level we climb to
                    drop(guard);
                    cur = up;
                    match lock_of(&cur) {
                        Some(g) => guard = g,
                        None => {
                            if store.mark_dirty(std::slice::from_ref(&cur)).is_err() {
                                store.mark_stale(&cur, None);
                            }
                            return true;
                        }
                    }
                }
                Err(_) => {
                    store.mark_stale(&cur, None);
                    return true;
                }
            }
        }
    }

    // ---- stop ----

    /// Stop the watcher, the socket and the bus. The journal is closed clean.
    pub async fn stop(self: &Arc<Self>) {
        self.stopping.store(true, Ordering::SeqCst);
        self.notify.notify_one();
        let w = lock(&self.watcher).take();
        if let Some(w) = w {
            let _ = tokio::task::spawn_blocking(move || w.stop()).await;
        }
        let s = lock(&self.socket).take();
        if let Some(s) = s {
            s.close().await;
        }
        self.bus.close(self.own_journal.is_some());
    }

    // ---- numbers for /metrics ----

    pub fn metrics_text(&self) -> String {
        let st = self.status();
        let b = |v: bool| i32::from(v);
        let (
            running,
            ready,
            mounts,
            watched,
            covered,
            unsupported,
            aliases,
            unwatched,
            excluded,
            lost,
        ) = st
            .as_ref()
            .map_or((false, false, 0, 0, 0, 0, 0, 0, 0, 0), |s| {
                (
                    s.running,
                    s.ready,
                    s.mounts,
                    s.watched,
                    s.covered,
                    s.unsupported,
                    s.aliases,
                    s.unwatched,
                    s.excluded,
                    s.lost_events,
                )
            });
        let backlog = self.sizes.as_ref().map_or(0, |s| s.store.pending_count());
        let c = &self.counters;
        let mut o = String::new();
        let mut g = |kind: &str, name: &str, help: &str, v: String| {
            o.push_str(&format!(
                "# HELP {name} {help}\n# TYPE {name} {kind}\n{name} {v}\n"
            ));
        };
        g(
            "gauge",
            "filedeck_watcher_running",
            "1 when the native watcher is running",
            b(running).to_string(),
        );
        g(
            "gauge",
            "filedeck_watcher_ready",
            "1 when all current watcher marks are installed",
            b(ready).to_string(),
        );
        g(
            "gauge",
            "filedeck_watcher_mounts_total",
            "Current non-pseudo mounts visible to the agent",
            mounts.to_string(),
        );
        g(
            "gauge",
            "filedeck_watcher_mounts_watched",
            "Current mounts with native event coverage",
            watched.to_string(),
        );
        g(
            "gauge",
            "filedeck_watcher_mounts_covered",
            "Current local mount paths covered by native events, including parent-filesystem coverage",
            covered.to_string(),
        );
        g(
            "gauge",
            "filedeck_watcher_mounts_unsupported",
            "Current local mount paths without a direct helper mark, such as file bind mounts",
            unsupported.to_string(),
        );
        g(
            "gauge",
            "filedeck_watcher_mount_aliases",
            "Current extra local mount paths sharing a device and filesystem identity",
            aliases.to_string(),
        );
        g(
            "gauge",
            "filedeck_watcher_mounts_unwatched",
            "Current mounts without native event coverage",
            unwatched.to_string(),
        );
        g(
            "gauge",
            "filedeck_watcher_mounts_excluded",
            "Current virtual or hidden mount-table entries excluded from file metadata coverage",
            excluded.to_string(),
        );
        g(
            "gauge",
            "filedeck_watcher_backlog",
            "Folders waiting for durable or in-memory reconciliation",
            backlog.to_string(),
        );
        g(
            "counter",
            "filedeck_watcher_lost_events_total",
            "Native events lost to overflow",
            lost.to_string(),
        );
        g(
            "counter",
            "filedeck_size_commits_total",
            "Commits of changed folders to the size store",
            c.commits.load(Ordering::Relaxed).to_string(),
        );
        g(
            "counter",
            "filedeck_size_commit_dirty_paths_total",
            "Changed folders written to the size store",
            c.dirty_total.load(Ordering::Relaxed).to_string(),
        );
        g(
            "gauge",
            "filedeck_size_commit_dirty_paths_last",
            "Changed folders in the last commit",
            c.dirty_last.load(Ordering::Relaxed).to_string(),
        );
        g(
            "counter",
            "filedeck_size_commit_collapsed_total",
            "Folders replaced by one stale mark of their subtree",
            "0".into(),
        );
        g(
            "counter",
            "filedeck_size_excluded_events_total",
            "Change events kept away from the size store by FILEDECK_SIZE_EXCLUDE (the event stream still has them)",
            "0".into(),
        );
        o.push_str(&format!(
            "# HELP filedeck_size_commit_duration_seconds Time of the commits of changed folders\n# TYPE filedeck_size_commit_duration_seconds summary\nfiledeck_size_commit_duration_seconds_sum {:.6}\nfiledeck_size_commit_duration_seconds_count {}\n",
            c.commit_micros.load(Ordering::Relaxed) as f64 / 1e6,
            c.commits.load(Ordering::Relaxed)
        ));
        o.push_str(&fd_events::event_metrics(&self.bus));
        o
    }

    pub fn kind(&self) -> WatchKind {
        if cfg!(target_os = "macos") {
            WatchKind::Native
        } else {
            WatchKind::Fanotify
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    struct ReadyWatch(i64);

    impl fd_store::WatchView for ReadyWatch {
        fn covers(&self, _: &str) -> bool {
            true
        }

        fn quiet(&self, _: &str) -> bool {
            true
        }

        fn watched_since(&self) -> i64 {
            self.0
        }

        fn chain_min(&self) -> Option<i64> {
            None
        }
    }

    #[tokio::test]
    async fn watcher_readiness_rechecks_an_unchanged_mount_with_an_older_row() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("root");
        std::fs::create_dir_all(root.join("data/child")).unwrap();
        let file = root.join("data/child/file");
        std::fs::write(&file, b"before").unwrap();
        std::fs::write(
            dir.path().join("mountinfo"),
            "1 0 0:1 / / rw - overlay overlay rw\n2 1 8:1 / /data rw - ext4 /dev/data rw\n",
        )
        .unwrap();
        let mounts = dir.path().join("mounts");
        let config = Config::load(
            &|key| match key {
                "FILEDECK_AGENT_TOKEN" => Some("test-token-xxxxxxxxxxxxxxxxxxxxxxxx".into()),
                "FILEDECK_NODE" => Some("test".into()),
                "FILEDECK_ROOT" => Some(root.to_str().unwrap().into()),
                "FILEDECK_PROC_MOUNTS" => Some(mounts.to_str().unwrap().into()),
                "FILEDECK_MOUNT_FILL" => Some("on".into()),
                "FILEDECK_WATCH" => Some("off".into()),
                _ => None,
            },
            None,
        )
        .unwrap();
        let state = crate::AppState::new(&config, crate::Ready::default());
        let sizes = state.inner.sizes.as_ref().unwrap();
        sizes
            .store
            .scan_read("/data", &fd_store::Ctl::default(), true, 0)
            .unwrap();
        let old = sizes.store.get("/data").unwrap().unwrap();
        assert_eq!(old.tot.bytes, 6);
        let wait_for_fills = |count| async move {
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                loop {
                    let changed = sizes.jobs.changed().notified();
                    tokio::pin!(changed);
                    changed.as_mut().enable();
                    let done = sizes
                        .jobs
                        .list()
                        .into_iter()
                        .filter(|j| j["path"] == "/data" && j["state"] == "done")
                        .count();
                    if done == count {
                        break;
                    }
                    changed.await;
                }
            })
            .await
            .unwrap();
        };
        crate::groups::start_fill(&state);
        wait_for_fills(1).await;
        assert_eq!(
            sizes.store.get("/data").unwrap().unwrap().scanned_at,
            old.scanned_at
        );

        std::fs::write(file, b"before grew").unwrap();
        sizes
            .store
            .set_watch(Arc::new(ReadyWatch(old.scanned_at + 1)));
        state.watching().deliver(Delivery {
            lifecycle: Some(Lifecycle::Ready {
                unwatched: Vec::new(),
            }),
            ..Delivery::default()
        });
        wait_for_fills(2).await;
        assert_eq!(sizes.store.get("/data").unwrap().unwrap().tot.bytes, 11);
        state.begin_shutdown();
        state.drain().await;
    }
}
