//! The Rust engine against the answers of the TypeScript engine (`agent/tests/golden/groups-contract.json`, made by
//! `agent/tests/golden/make-groups-contract.mts`). Each case holds the input and the answer of `server/src/group-engine.ts`.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::HashMap;

use fd_groups::{
    BlockDrive, DeviceAt, GroupMount, GroupRule, Source, Space, StoredSize, group_storage,
};
use serde_json::Value;

struct Fixture {
    rows: HashMap<String, StoredSize>,
    used: i64,
    capacity: i64,
    spaces: HashMap<String, Option<(i64, i64)>>,
    stat_devices: HashMap<String, Option<f64>>,
    device_by_mount: HashMap<String, f64>,
    mounts: Vec<GroupMount>,
}

impl Source for Fixture {
    fn stored(&self, path: &str) -> Option<StoredSize> {
        self.rows.get(path).copied()
    }

    fn space(&self, mountpoint: &str) -> Option<Space> {
        match self.spaces.get(mountpoint) {
            Some(s) => s.map(|(used, capacity)| Space { used, capacity }),
            None => Some(Space {
                used: self.used,
                capacity: self.capacity,
            }),
        }
    }

    fn device_at(&self, path: &str) -> DeviceAt {
        if let Some(s) = self.stat_devices.get(path) {
            return s.map_or(DeviceAt::Missing, DeviceAt::Dev);
        }
        let mut by_length: Vec<&GroupMount> = self.mounts.iter().collect();
        by_length.sort_by_key(|m| std::cmp::Reverse(m.mountpoint.len()));
        let dev = by_length
            .iter()
            .find(|m| {
                m.mountpoint == "/"
                    || path == m.mountpoint
                    || path.starts_with(&format!("{}/", m.mountpoint))
            })
            .map_or("", |m| m.dev.as_str());
        DeviceAt::Dev(self.device_by_mount.get(dev).copied().unwrap_or(2049.0))
    }
}

fn str_of(v: &Value, key: &str) -> String {
    v[key].as_str().unwrap().to_owned()
}

fn mount(v: &Value) -> GroupMount {
    GroupMount {
        id: v["id"].as_u64().unwrap(),
        dev: str_of(v, "dev"),
        root: str_of(v, "root"),
        mountpoint: str_of(v, "mountpoint"),
        device: str_of(v, "device"),
        fstype: str_of(v, "fstype"),
        fs_key: str_of(v, "fsKey"),
        metric_device: v["metricDevice"].as_str().map(str::to_owned),
        drives: v["drives"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| BlockDrive {
                name: str_of(d, "name"),
                model: d["model"].as_str().map(str::to_owned),
            })
            .collect(),
    }
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|a| a.iter().map(|s| s.as_str().unwrap().to_owned()).collect())
        .unwrap_or_default()
}

fn rule(v: &Value) -> GroupRule {
    GroupRule {
        name: str_of(v, "name"),
        paths: strings(&v["paths"]),
        exclude: strings(&v["exclude"]),
        labels: v["labels"]
            .as_object()
            .map(|o| {
                o.iter()
                    .map(|(k, v)| (k.clone(), v.as_str().unwrap().to_owned()))
                    .collect()
            })
            .unwrap_or_default(),
    }
}

fn row(v: &Value) -> StoredSize {
    StoredSize {
        dev: v["dev"].as_f64().unwrap(),
        bytes: v["bytes"].as_i64().unwrap(),
        scanned_at: v["scannedAt"].as_i64().unwrap(),
        stale: v["stale"].as_bool().unwrap(),
        errors: v["errors"].as_i64().unwrap(),
        files: v["files"].as_i64().unwrap(),
        links: v["links"].as_i64().unwrap(),
        link_checked: v["linkChecked"].as_i64().unwrap(),
    }
}

#[test]
fn every_case_matches_the_typescript_engine() {
    let text = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../tests/golden/groups-contract.json"
    ))
    .unwrap();
    let cases: Vec<Value> = serde_json::from_str(&text).unwrap();
    assert!(cases.len() >= 10);
    for case in &cases {
        let name = case["name"].as_str().unwrap();
        let input = &case["input"];
        let mounts: Vec<GroupMount> = input["mounts"]
            .as_array()
            .unwrap()
            .iter()
            .map(mount)
            .collect();
        let rules: Vec<GroupRule> = input["rules"]
            .as_array()
            .unwrap()
            .iter()
            .map(rule)
            .collect();
        let fixture = Fixture {
            rows: input["rows"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), row(v)))
                .collect(),
            used: input["used"].as_i64().unwrap(),
            capacity: input["capacity"].as_i64().unwrap(),
            spaces: input["spaces"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| {
                    (
                        k.clone(),
                        v.as_object().map(|o| {
                            (o["used"].as_i64().unwrap(), o["capacity"].as_i64().unwrap())
                        }),
                    )
                })
                .collect(),
            stat_devices: input["statDevices"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.as_f64()))
                .collect(),
            device_by_mount: input["deviceByMount"]
                .as_object()
                .unwrap()
                .iter()
                .map(|(k, v)| (k.clone(), v.as_f64().unwrap()))
                .collect(),
            mounts: mounts.clone(),
        };
        let drives = group_storage(&mounts, &rules, &fixture, &|_| true);
        let got = serde_json::to_value(&drives).unwrap();
        assert_eq!(
            got,
            case["expected"],
            "case: {name}\n got: {}",
            serde_json::to_string_pretty(&got).unwrap()
        );
    }
}
