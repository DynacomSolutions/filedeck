//! macOS mounts with their drives. The volumes of one APFS container share one pool of space, so they are one file system
//! (`apfs:<container>`) on the physical store(s) of that container. The facts come from `diskutil info -plist`, read only.

use std::collections::HashMap;

use crate::plist::{Plist, parse_plist};
use crate::types::{BlockDrive, GroupMount};

/// Runs `diskutil info -plist <device>` and returns its output. `None` when it fails.
pub type DiskutilInfo<'a> = &'a mut dyn FnMut(&str) -> Option<String>;

struct Cache<'a> {
    run: DiskutilInfo<'a>,
    seen: HashMap<String, Option<Plist>>,
}

impl Cache<'_> {
    fn info(&mut self, device: &str) -> Option<&Plist> {
        if !self.seen.contains_key(device) {
            let parsed = (self.run)(device).and_then(|t| parse_plist(&t));
            self.seen.insert(device.to_owned(), parsed);
        }
        self.seen.get(device).and_then(Option::as_ref)
    }
}

fn strip_slice(identifier: &str) -> &str {
    // disk0s2 -> disk0 (the whole disk of a slice)
    match identifier.rfind('s') {
        Some(i)
            if i > 4
                && identifier[i + 1..].bytes().all(|c| c.is_ascii_digit())
                && i + 1 < identifier.len() =>
        {
            let head = &identifier[..i];
            if head
                .strip_prefix("disk")
                .is_some_and(|d| !d.is_empty() && d.bytes().all(|c| c.is_ascii_digit()))
            {
                head
            } else {
                identifier
            }
        }
        _ => identifier,
    }
}

fn model_of(info: &Plist) -> Option<String> {
    info.get("MediaName")
        .and_then(Plist::as_str)
        .map(|m| m.trim().trim_end_matches(" Media").trim().to_owned())
        .filter(|m| !m.is_empty())
}

fn drive_of(cache: &mut Cache<'_>, info: &Plist, identifier: &str) -> BlockDrive {
    let name = info
        .get("ParentWholeDisk")
        .and_then(Plist::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| strip_slice(identifier))
        .to_owned();
    let mut model = model_of(info);
    if model.is_none()
        && name != identifier
        && let Some(whole) = cache.info(&format!("/dev/{name}"))
    {
        model = model_of(whole);
    }
    BlockDrive { name, model }
}

/// The mounts of the `mount` command (`device`, `mount point`, `type`) with the identity of each file system and its drives.
pub fn describe_apfs(
    mounts: &[(String, String, String)],
    run: DiskutilInfo<'_>,
) -> Vec<GroupMount> {
    let mut cache = Cache {
        run,
        seen: HashMap::new(),
    };
    let mut out = Vec::new();
    for (i, (device, mountpoint, fstype)) in mounts.iter().enumerate() {
        let identifier = device.strip_prefix("/dev/").unwrap_or(device).to_owned();
        let mut fs_key = format!("{fstype}:{device}");
        let mut drives: Vec<BlockDrive> = Vec::new();
        if device.starts_with("/dev/") {
            let own = cache.info(device).cloned();
            if let Some(info) = own {
                let container = info
                    .get("APFSContainerReference")
                    .and_then(Plist::as_str)
                    .filter(|c| !c.is_empty());
                let stores: Vec<String> = info
                    .get("APFSPhysicalStores")
                    .and_then(Plist::as_array)
                    .map(|a| {
                        a.iter()
                            .filter_map(|s| {
                                s.get("APFSPhysicalStore")
                                    .and_then(Plist::as_str)
                                    .map(str::to_owned)
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                if let Some(c) = container {
                    fs_key = format!("apfs:{c}");
                    for store in &stores {
                        if let Some(si) = cache.info(&format!("/dev/{store}")).cloned() {
                            drives.push(drive_of(&mut cache, &si, store));
                        } else {
                            drives.push(BlockDrive {
                                name: strip_slice(store).to_owned(),
                                model: None,
                            });
                        }
                    }
                } else {
                    drives.push(drive_of(&mut cache, &info, &identifier));
                }
            }
        }
        drives.sort_by(|a, b| a.name.cmp(&b.name));
        drives.dedup_by(|a, b| a.name == b.name);
        out.push(GroupMount {
            id: i as u64 + 1,
            dev: device.clone(),
            root: "/".to_owned(),
            mountpoint: mountpoint.clone(),
            device: device.clone(),
            fstype: fstype.clone(),
            fs_key,
            metric_device: device.starts_with("/dev/").then_some(identifier),
            drives,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plist(pairs: &str) -> String {
        format!("<?xml version=\"1.0\"?><plist version=\"1.0\"><dict>{pairs}</dict></plist>")
    }

    fn volume(container: &str, store: &str) -> String {
        plist(&format!(
            "<key>APFSContainerReference</key><string>{container}</string>\
             <key>APFSPhysicalStores</key><array><dict><key>APFSPhysicalStore</key><string>{store}</string></dict></array>"
        ))
    }

    fn diskutil(device: &str) -> Option<String> {
        match device {
            "/dev/disk3s1s1" | "/dev/disk3s5" => Some(volume("disk3", "disk0s2")),
            "/dev/disk13s1" => Some(volume("disk13", "disk12s1")),
            "/dev/disk0s2" => Some(plist(
                "<key>ParentWholeDisk</key><string>disk0</string><key>MediaName</key><string>APPLE SSD AP0512Z Media</string>",
            )),
            "/dev/disk12s1" => Some(plist("<key>ParentWholeDisk</key><string>disk12</string>")),
            "/dev/disk9s1" => Some(plist(
                "<key>ParentWholeDisk</key><string>disk9</string><key>MediaName</key><string>Samsung T7</string>",
            )),
            _ => None,
        }
    }

    fn mounts() -> Vec<(String, String, String)> {
        [
            ("/dev/disk3s1s1", "/", "apfs"),
            ("/dev/disk3s5", "/System/Volumes/Data", "apfs"),
            (
                "/dev/disk13s1",
                "/private/var/run/com.apple.security.cryptexd/mnt/x",
                "apfs",
            ),
            ("/dev/disk9s1", "/Volumes/T7", "exfat"),
            ("/dev/disk99s1", "/Volumes/Gone", "msdos"),
            ("map auto_home", "/System/Volumes/Data/home", "autofs"),
        ]
        .map(|(a, b, c)| (a.to_owned(), b.to_owned(), c.to_owned()))
        .to_vec()
    }

    #[test]
    fn volumes_of_one_container_are_one_file_system_on_one_drive() {
        let mut calls = Vec::new();
        let mut run = |d: &str| {
            calls.push(d.to_owned());
            diskutil(d)
        };
        let m = describe_apfs(&mounts(), &mut run);
        assert_eq!(m[0].fs_key, "apfs:disk3");
        assert_eq!(m[0].fs_key, m[1].fs_key);
        assert_eq!(
            m[0].drives,
            [BlockDrive {
                name: "disk0".to_owned(),
                model: Some("APPLE SSD AP0512Z".to_owned())
            }]
        );
        assert_eq!(m[0].drives, m[1].drives);
        assert_eq!(m[0].dev, "/dev/disk3s1s1");
        assert_eq!(m[1].metric_device.as_deref(), Some("disk3s5"));
        assert_eq!(m[2].fs_key, "apfs:disk13");
        assert_eq!(m[2].drives[0].name, "disk12");
        assert_eq!(m[2].drives[0].model, None);
        // a drive that is not APFS maps to its own whole disk
        assert_eq!(
            (m[3].fs_key.as_str(), m[3].drives[0].name.as_str()),
            ("exfat:/dev/disk9s1", "disk9")
        );
        assert_eq!(m[3].drives[0].model.as_deref(), Some("Samsung T7"));
        // diskutil failed: no drive, a key of its own, and the mount still counts
        assert_eq!(
            (m[4].fs_key.as_str(), m[4].drives.len()),
            ("msdos:/dev/disk99s1", 0)
        );
        // not a device: no diskutil call
        assert!(m[5].metric_device.is_none() && m[5].drives.is_empty());
        assert!(!calls.iter().any(|c| c.contains("auto_home")));
        // each device is asked once
        let mut sorted = calls.clone();
        sorted.sort();
        sorted.dedup();
        assert_eq!(sorted.len(), calls.len());
    }

    #[test]
    fn slices_name_their_whole_disk() {
        assert_eq!(strip_slice("disk0s2"), "disk0");
        assert_eq!(strip_slice("disk12s1"), "disk12");
        assert_eq!(strip_slice("disk3"), "disk3");
        assert_eq!(strip_slice("disk"), "disk");
    }

    #[test]
    fn slice_without_media_name_falls_back_to_parent_whole_disk() {
        let mut run = |d: &str| match d {
            "/dev/disk3s5" => Some(volume("disk3", "disk0s2")),
            "/dev/disk0s2" => Some(plist(
                "<key>ParentWholeDisk</key><string>disk0</string><key>MediaName</key><string></string>",
            )),
            "/dev/disk0" => Some(plist(
                "<key>MediaName</key><string>APPLE SSD AP2048Z Media</string>",
            )),
            _ => None,
        };
        let m = describe_apfs(
            &[(
                "/dev/disk3s5".to_owned(),
                "/System/Volumes/Data".to_owned(),
                "apfs".to_owned(),
            )],
            &mut run,
        );
        assert_eq!(
            m[0].drives,
            [BlockDrive {
                name: "disk0".to_owned(),
                model: Some("APPLE SSD AP2048Z".to_owned()),
            }]
        );
    }
}
