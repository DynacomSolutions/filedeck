//! The grouped storage data of the hub (`GET /api/groups`), as the web Storage view reads it.
//! The shapes follow `server/src/group-types.ts`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Statistics {
    pub min: f64,
    pub max: f64,
    pub mean: f64,
    pub resting: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct IoPressure {
    #[serde(default)]
    pub read: Option<Statistics>,
    #[serde(default)]
    pub write: Option<Statistics>,
    #[serde(default)]
    pub utilisation: Option<Statistics>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageGroup {
    pub name: String,
    pub bytes: u64,
    #[serde(default)]
    pub scanned_at: Option<u64>,
    #[serde(default)]
    pub stale: bool,
    #[serde(default)]
    pub not_stored: bool,
    #[serde(default)]
    pub errors: u32,
    #[serde(default)]
    pub unattributed: bool,
    #[serde(default)]
    pub restricted: bool,
    #[serde(default)]
    pub paths: Vec<String>,
    #[serde(default)]
    pub io: Option<IoPressure>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct StorageDevice {
    pub name: String,
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageDrive {
    pub id: String,
    #[serde(default)]
    pub restricted: bool,
    #[serde(default)]
    pub devices: Vec<StorageDevice>,
    #[serde(default)]
    pub mounts: Vec<String>,
    #[serde(default)]
    pub used_bytes: Option<u64>,
    #[serde(default)]
    pub capacity_bytes: Option<u64>,
    #[serde(default)]
    pub overage_bytes: u64,
    #[serde(default)]
    pub groups: Vec<StorageGroup>,
    #[serde(default)]
    pub io: Option<IoPressure>,
}

impl StorageDrive {
    /// The sum of the groups of the drive.
    pub fn group_bytes(&self) -> u64 {
        self.groups.iter().map(|g| g.bytes).sum()
    }

    /// The name of the drive: its devices, else its mounts (web `driveLabel`).
    pub fn label(&self) -> String {
        if self.restricted {
            return "No access".to_owned();
        }
        let devices: Vec<&str> = self.devices.iter().map(|d| d.name.as_str()).collect();
        if !devices.is_empty() {
            return devices.join(" + ");
        }
        if !self.mounts.is_empty() {
            return self.mounts.join(", ");
        }
        "Unknown drive".to_owned()
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct StorageNode {
    pub node: String,
    #[serde(default)]
    pub drives: Vec<StorageDrive>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GroupsIo {
    #[serde(default)]
    pub status: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct GroupsResult {
    #[serde(default)]
    pub nodes: Vec<StorageNode>,
    #[serde(default)]
    pub unavailable: Vec<String>,
    #[serde(default)]
    pub io: GroupsIo,
}

impl GroupsResult {
    /// Every byte of every group of every drive.
    pub fn total_bytes(&self) -> u64 {
        self.nodes
            .iter()
            .flat_map(|n| &n.drives)
            .map(StorageDrive::group_bytes)
            .sum()
    }
}
