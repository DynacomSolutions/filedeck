//! No change watcher on this platform yet: the TypeScript agent's fanotify watcher stays in use on Linux.

use std::sync::Arc;

use crate::core::Core;
use crate::model::{Sink, WatchConfig};

pub struct Watcher;

impl Watcher {
    /// Always an error: there is no watcher here.
    pub fn start(
        _cfg: WatchConfig,
        _root_real: &str,
        _epoch: i64,
        _sink: Arc<dyn Sink>,
    ) -> Result<(Self, Arc<Core>), String> {
        Err("the change watcher of this agent runs on macOS only so far; sizes are answered by jobs".into())
    }

    pub fn stop(self) {}
}
