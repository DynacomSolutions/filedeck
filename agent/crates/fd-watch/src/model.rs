use std::sync::Arc;

use fd_events::NewEvent;
use fd_fs::MountSource;
use fd_store::SavedId;

/// A folder to re-read: the parent of a changed entry, and a folder entry itself.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Folder {
    pub path: String,
    /// a write that is still going on: the folder is re-read at most every `modify_ms`
    pub modify: bool,
}

/// A subtree that may have missed events: not current until it is read again. The agent marks it and starts a targeted re-check.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stale {
    pub path: String,
    pub reason: String,
}

/// Changes of the watcher's life that the agent must act on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Lifecycle {
    /// every mark is in place (and every replay is done): `unwatched` are the mounts that no event covers
    Ready { unwatched: Vec<String> },
    /// the watcher stopped or lost its footing: nothing is kept current
    NotReady,
}

/// What one batch of kernel events means for the agent. Delivered in one call, so the pending folders and the saved event ids are written together.
#[derive(Debug, Clone, Default)]
pub struct Delivery {
    /// The native mount watcher received a mount or unmount event.
    pub mount_changed: bool,
    pub events: Vec<NewEvent>,
    pub folders: Vec<Folder>,
    pub stale: Vec<Stale>,
    /// the last event id handled per volume
    pub ids: Vec<SavedId>,
    pub lifecycle: Option<Lifecycle>,
}

/// The agent's side: it publishes `events` on the bus and gives `folders` and `ids` to the size store.
pub trait Sink: Send + Sync {
    fn deliver(&self, d: Delivery);
}

#[derive(Clone)]
pub struct WatchConfig {
    /// the agent's root (`/` on a Mac)
    pub root: String,
    pub mounts: MountSource,
    pub kubelet_pods_dir: String,
    /// folder names or globs (`node_modules`, `.git/objects`) whose changes never reach the size store (events still go to the bus)
    pub exclude: Vec<String>,
    /// the agent's own state (journal, store files): never reported
    pub ignore: Arc<dyn Fn(&str) -> bool + Send + Sync>,
    /// what the last run saved: the event ids per volume
    pub saved: Vec<SavedId>,
    /// when the last run's chain of watching began, and its first writer epoch (see `Store::set_meta`)
    pub saved_since: Option<i64>,
    pub saved_min_epoch: Option<i64>,
    /// Linux: use the interim inotify watcher (there is no other one yet)
    pub inotify: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatchKind {
    Native,
    Fanotify,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Coverage {
    pub path: String,
    pub watched: bool,
}

/// The counters of `NodeStatus.watcher`.
#[derive(Debug, Clone)]
pub struct WatchStatus {
    pub kind: WatchKind,
    pub running: bool,
    pub ready: bool,
    pub mounts: usize,
    pub watched: usize,
    pub covered: usize,
    pub unsupported: usize,
    pub aliases: usize,
    pub unwatched: usize,
    pub excluded: usize,
    pub lost_events: u64,
    pub coverage: Vec<Coverage>,
    /// ms since the epoch: the time from which every change was seen without a gap (`i64::MAX` while not ready)
    pub since: i64,
    /// the run continued the chain of an earlier run through a replay with no gap
    pub continued: bool,
}
