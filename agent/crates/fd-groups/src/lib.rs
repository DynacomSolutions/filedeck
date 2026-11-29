//! Grouped storage: the rules, the engine and the access filter of `GET /api/groups`.
//!
//! This crate is a port of `server/src/group-rules.ts`, `group-engine.ts`, `group-mounts.ts` and `group-access.ts`.
//! It does no I/O of its own except the Linux drive map, which reads `sysfs`. The size store, the file system and `diskutil` come in through traits and closures,
//! so every rule is tested with fixtures.

mod access;
mod apfs;
mod engine;
mod mountinfo;
mod plist;
mod posix;
mod rules;
mod types;

pub use access::{restrict_groups, with_group_paths};
pub use apfs::{DiskutilInfo, describe_apfs};
pub use engine::{DeviceAt, Source, Space, StoredSize, group_storage, wanted_paths};
pub use mountinfo::{
    Described, DriveMap, MountIdentity, group_mount, mount_info_for_root, parse_mount_info,
};
pub use plist::{Plist, parse_plist};
pub use posix::{contains_path, dirname, join, normalize, relative};
pub use rules::{GroupRule, RESTRICTED_NAME, parse_group_rules};
pub use types::{AgentGroups, BlockDrive, Drive, Group, GroupMount, HardLinks, Label};
