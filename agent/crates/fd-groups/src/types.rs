//! The answer of `GET /api/groups` of an agent, and the mount that the engine reads. Field names match `group-types.ts`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum HardLinks {
    Heavy,
    Normal,
    Unknown,
}

/// One group of a drive.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    pub name: String,
    pub bytes: i64,
    pub scanned_at: Option<i64>,
    pub stale: bool,
    pub not_stored: bool,
    pub errors: i64,
    pub hard_links: HardLinks,
    /// the rest of a drive that no rule owns
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unattributed: Option<bool>,
    /// the rest of a drive that the account may not open: no name of a group, no path
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restricted: Option<bool>,
    /// the folders of the group on its node, only for a group the account may open
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub io_devices: Option<Vec<String>>,
}

impl Group {
    pub(crate) fn is_unattributed(&self) -> bool {
        self.unattributed == Some(true)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlockDrive {
    pub name: String,
    pub model: Option<String>,
}

/// One physical drive (or the part of a node that an account may not open).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Drive {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restricted: Option<bool>,
    pub devices: Vec<BlockDrive>,
    pub mounts: Vec<String>,
    pub used_bytes: Option<i64>,
    pub capacity_bytes: Option<i64>,
    pub overage_bytes: i64,
    pub groups: Vec<Group>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Label {
    pub name: String,
    #[serde(rename = "match")]
    pub matching: BTreeMap<String, String>,
}

/// The whole answer of an agent.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentGroups {
    pub node: String,
    pub drives: Vec<Drive>,
    pub labels: Vec<Label>,
}

/// One mount, with the identity of its file system and the drives under it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GroupMount {
    pub id: u64,
    /// `major:minor` on Linux, the device node on macOS
    pub dev: String,
    pub root: String,
    pub mountpoint: String,
    pub device: String,
    pub fstype: String,
    /// mounts with one key are one file system: its capacity counts once
    pub fs_key: String,
    pub metric_device: Option<String>,
    pub drives: Vec<BlockDrive>,
}
