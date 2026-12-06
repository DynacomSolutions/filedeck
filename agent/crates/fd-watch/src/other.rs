//! Platforms without FSEvents. Linux has the interim inotify watcher, when it is asked for (`FILEDECK_WATCH=inotify`): the fanotify watcher
//! of the TypeScript agent stays in use there. Any other platform has none.

use std::sync::Arc;

use crate::core::Core;
use crate::model::{Sink, WatchConfig};

pub struct Watcher {
    #[cfg(target_os = "linux")]
    inner: crate::inotify::Inotify,
}

impl Watcher {
    /// An error says why there is no watcher.
    #[allow(unused_variables)]
    pub fn start(
        cfg: WatchConfig,
        root_real: &str,
        epoch: i64,
        sink: Arc<dyn Sink>,
    ) -> Result<(Self, Arc<Core>), String> {
        #[cfg(target_os = "linux")]
        if cfg.inotify {
            let mount_source = cfg.mounts.clone();
            let root = cfg.root.clone();
            let core = Core::new(cfg, root_real, epoch, sink);
            let inner = crate::inotify::start(&core, root_real, &root, mount_source)?;
            return Ok((Self { inner }, core));
        }
        Err("the change watcher of this agent runs on macOS only so far (FILEDECK_WATCH=inotify is the interim one on Linux); sizes are answered by jobs".into())
    }

    pub fn stop(self) {
        #[cfg(target_os = "linux")]
        self.inner.stop();
    }
}
