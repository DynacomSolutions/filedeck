//! The change watcher of the FileDeck agent.
//!
//! macOS: FSEvents with file events, one stream per local volume, the last event id saved per volume UUID and replayed after a restart.
//! A loss (dropped events, `MustScanSubDirs`, a volume that changed its UUID) marks only the affected subtree not current and asks for a
//! targeted re-check of it. Mounts and unmounts come from DiskArbitration and from the FSEvents `Mount` and `Unmount` flags: nothing polls.
//!
//! Linux: no fanotify watcher in this release (the one of the TypeScript agent stays in use there). An interim watcher with one inotify watch
//! for each folder runs when `FILEDECK_WATCH=inotify` is set; it lets the agent be run and tested on Linux.
//!
//! Everything that decides something (the meaning of FSEvents flags, the pairing of renames, the replay rules, the mapping of paths, the
//! coverage) is plain Rust in `core`, `flags`, `paths` and `resume`, tested on every platform. Only `macos.rs` calls the system.

#![deny(unsafe_code)]

mod core;
mod flags;
mod model;
mod paths;
mod resume;

#[cfg(target_os = "linux")]
mod inotify;
#[cfg(any(target_os = "macos", fd_macos_check))]
#[allow(unsafe_code)]
mod macos;
#[cfg(not(any(target_os = "macos", fd_macos_check)))]
mod other;

pub use core::{Core, Plan, REPLAY_WINDOW_MS, StreamSpec, VolumeCtx};
pub use flags::{RawEvent, flag};
pub use model::{
    Coverage, Delivery, Folder, Lifecycle, Sink, Stale, WatchConfig, WatchKind, WatchStatus,
};
pub use paths::{
    DEFAULT_SIZE_EXCLUDE, PathMap, SizeExclude, normalise_event_path, parse_exclude, virtual_mount,
};
pub use resume::{Decision, Saved, VolumeNow, decide};

#[cfg(any(target_os = "macos", fd_macos_check))]
pub use macos::Watcher;
#[cfg(not(any(target_os = "macos", fd_macos_check)))]
pub use other::Watcher;
