use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use fd_core::{BuildInfo, Config};

use crate::sizes::Sizes;
use crate::watching::Watching;
use sha2::{Digest, Sha256};

/// A flag that says whether the agent takes work. The binary sets it when the listener is up
/// and clears it on SIGTERM, so `/healthz?ready=1` can fail readiness first.
#[derive(Debug, Clone, Default)]
pub struct Ready(Arc<AtomicBool>);

impl Ready {
    pub fn set(&self, ready: bool) {
        self.0.store(ready, Ordering::SeqCst);
    }

    pub fn get(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// What every route may read. Cheap to clone.
#[derive(Clone)]
pub struct AppState {
    pub(crate) inner: Arc<Inner>,
    pub ready: Ready,
}

pub(crate) struct Inner {
    pub node: String,
    pub root: String,
    pub read_only: Vec<String>,
    pub fs_root: fd_fs::Root,
    pub max_edit: u64,
    pub mounts: fd_fs::MountSource,
    pub kubelet_pods_dir: String,
    pub token_digest: [u8; 32],
    pub(crate) cleanup_auth: crate::cleanup_auth::CleanupAuth,
    pub build: BuildInfo,
    pub started_at: u64,
    pub sizes: Option<Arc<Sizes>>,
    pub watching: Arc<Watching>,
    pub(crate) groups: Arc<crate::groups::Groups>,
    pub(crate) snapshot: crate::status::Snapshot,
}

impl AppState {
    /// Shutdown, step one: no new job starts and the running ones stop at their next step.
    pub fn begin_shutdown(&self) {
        if let Some(s) = &self.inner.sizes {
            s.begin_shutdown();
        }
    }

    /// Shutdown, step two: wait until no job runs, then give the store's writer lease back.
    pub async fn drain(&self) {
        if let Some(s) = &self.inner.sizes {
            s.drain().await;
        }
    }

    /// The change watcher's side of the agent (the event bus, the applier, the event socket).
    pub fn watching(&self) -> &Arc<Watching> {
        &self.inner.watching
    }

    /// Start the change watcher, the applier and the event socket. Call it once the listener is up.
    /// Then queue the size scans that the group rules need (one at a time, only when no other job runs).
    pub async fn start_watching(&self) {
        self.inner.watching.start().await;
        crate::groups::start_fill(self);
    }

    /// Stop the watcher, the event socket and the bus (the journal is closed clean). Call it after `drain`.
    pub async fn stop_watching(&self) {
        self.inner.watching.stop().await;
    }

    /// The state for a loaded configuration. The token is kept only as a SHA-256 digest.
    pub fn new(config: &Config, ready: Ready) -> Self {
        let started_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let sizes = Sizes::open(config);
        let watching = Watching::new(config, sizes.clone());
        let groups = Arc::new(crate::groups::Groups::new(config, sizes.clone()));
        Self {
            inner: Arc::new(Inner {
                node: config.node.clone(),
                root: config.root.clone(),
                read_only: config.read_only.clone(),
                fs_root: fd_fs::Root::new(&config.root),
                max_edit: config.max_edit,
                mounts: fd_fs::MountSource {
                    table: config.proc_mounts.clone(),
                },
                kubelet_pods_dir: config.kubelet_pods_dir.clone(),
                token_digest: Sha256::digest(config.token.expose().as_bytes()).into(),
                cleanup_auth: crate::cleanup_auth::CleanupAuth::new(
                    config.token.expose(),
                    config.index_dir.clone(),
                ),
                build: BuildInfo::current(),
                started_at,
                sizes,
                watching,
                groups,
                snapshot: crate::status::Snapshot::default(),
            }),
            ready,
        }
    }
}
