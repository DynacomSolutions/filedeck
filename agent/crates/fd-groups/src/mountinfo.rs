//! Linux mounts with their drives. Port of `parseMountInfo`, `mountInfoForRoot` and `DriveMap` of `group-mounts.ts`.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use crate::posix::{contains_path, join, relative};
use crate::types::{BlockDrive, GroupMount};

/// A line of `/proc/<pid>/mountinfo`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MountIdentity {
    pub id: u64,
    pub dev: String,
    pub root: String,
    pub mountpoint: String,
    pub device: String,
    pub fstype: String,
}

/// `\040` style escapes of the mount table.
fn unescape(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'\\'
            && i + 3 < b.len()
            && b[i + 1..=i + 3].iter().all(|c| (b'0'..=b'7').contains(c))
        {
            let v = u32::from(b[i + 1] - b'0') * 64
                + u32::from(b[i + 2] - b'0') * 8
                + u32::from(b[i + 3] - b'0');
            if let Ok(byte) = u8::try_from(v) {
                out.push(byte);
                i += 4;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn is_dev_number(s: &str) -> bool {
    s.split_once(':').is_some_and(|(a, b)| {
        !a.is_empty()
            && !b.is_empty()
            && a.bytes().all(|c| c.is_ascii_digit())
            && b.bytes().all(|c| c.is_ascii_digit())
    })
}

/// The mounts under `root` of a mountinfo text, with their mount points as seen from `root`. The last mount of a mount point wins.
pub fn parse_mount_info(text: &str, root: &str) -> Vec<MountIdentity> {
    let mut order: Vec<String> = Vec::new();
    let mut mounts: HashMap<String, MountIdentity> = HashMap::new();
    for line in text.split('\n') {
        let Some((before, after)) = line.split_once(" - ") else {
            continue;
        };
        let f: Vec<&str> = before.split(' ').collect();
        let g: Vec<&str> = after.split(' ').collect();
        let (Some(id), Some(dev), Some(fs_root), Some(mountpoint)) =
            (f.first(), f.get(2), f.get(3), f.get(4))
        else {
            continue;
        };
        let (Some(fstype), Some(device)) = (g.first(), g.get(1)) else {
            continue;
        };
        if id.is_empty()
            || !is_dev_number(dev)
            || fs_root.is_empty()
            || mountpoint.is_empty()
            || fstype.is_empty()
            || device.is_empty()
        {
            continue;
        }
        let full = unescape(mountpoint);
        if !contains_path(root, &full) {
            continue;
        }
        let visible = if root == "/" {
            full
        } else {
            match &full[root.len()..] {
                "" => "/".to_owned(),
                rest => rest.to_owned(),
            }
        };
        let Ok(id) = id.parse::<u64>() else { continue };
        if !mounts.contains_key(&visible) {
            order.push(visible.clone());
        }
        mounts.insert(
            visible.clone(),
            MountIdentity {
                id,
                dev: (*dev).to_owned(),
                root: unescape(fs_root),
                mountpoint: visible,
                fstype: (*fstype).to_owned(),
                device: unescape(device),
            },
        );
    }
    order
        .into_iter()
        .filter_map(|k| mounts.remove(&k))
        .collect()
}

/// The mounts as seen from a root that is below the table's own root (an agent in a pod sees the host at `/host`).
pub fn mount_info_for_root(mounts: &[MountIdentity], root: &str) -> Vec<MountIdentity> {
    if root == "/" {
        return mounts.to_vec();
    }
    let parent = mounts
        .iter()
        .filter(|m| contains_path(&m.mountpoint, root))
        .max_by_key(|m| m.mountpoint.len());
    let mut out = Vec::new();
    if let Some(p) = parent.filter(|p| p.mountpoint != root) {
        out.push(MountIdentity {
            mountpoint: "/".to_owned(),
            root: join(&[&p.root, &relative(&p.mountpoint, root)]),
            ..p.clone()
        });
    }
    for m in mounts.iter().filter(|m| contains_path(root, &m.mountpoint)) {
        out.push(MountIdentity {
            mountpoint: match &m.mountpoint[root.len()..] {
                "" => "/".to_owned(),
                rest => rest.to_owned(),
            },
            ..m.clone()
        });
    }
    out
}

fn names_in(dir: &Path) -> Vec<String> {
    fs::read_dir(dir)
        .map(|rd| {
            rd.filter_map(|e| e.ok()?.file_name().into_string().ok())
                .collect()
        })
        .unwrap_or_default()
}

fn read_text(file: &Path) -> String {
    fs::read_to_string(file)
        .map(|s| s.trim().to_owned())
        .unwrap_or_default()
}

fn block_name_ok(name: &str) -> bool {
    let mut c = name.chars();
    c.next().is_some_and(|f| f.is_ascii_alphanumeric())
        && c.all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '!' | '-'))
}

/// Maps a mount to the physical drives under it, through `sysfs` (device mapper, RAID and partitions are followed).
pub struct DriveMap {
    sys: PathBuf,
    dev_dir: PathBuf,
    blocks: HashMap<String, Vec<BlockDrive>>,
    btrfs: Option<Vec<Vec<String>>>,
}

pub struct Described {
    pub fs_key: String,
    pub metric_device: Option<String>,
    pub drives: Vec<BlockDrive>,
}

impl DriveMap {
    pub fn new(sys: impl Into<PathBuf>, dev_dir: impl Into<PathBuf>) -> Self {
        Self {
            sys: sys.into(),
            dev_dir: dev_dir.into(),
            blocks: HashMap::new(),
            btrfs: None,
        }
    }

    fn leaves(&self, name: &str, seen: &mut HashSet<String>) -> Vec<BlockDrive> {
        if !block_name_ok(name) || !seen.insert(name.to_owned()) {
            return Vec::new();
        }
        let entry = self.sys.join("class/block").join(name);
        let Ok(target) = fs::canonicalize(&entry) else {
            return Vec::new();
        };
        let slaves = names_in(&entry.join("slaves"));
        if !slaves.is_empty() {
            return slaves.iter().flat_map(|s| self.leaves(s, seen)).collect();
        }
        if !read_text(&entry.join("partition")).is_empty() {
            let parent = target
                .parent()
                .and_then(Path::file_name)
                .and_then(|n| n.to_str())
                .unwrap_or_default()
                .to_owned();
            return self.leaves(&parent, seen);
        }
        let model = read_text(&entry.join("device/model"));
        vec![BlockDrive {
            name: name.to_owned(),
            model: (!model.is_empty()).then_some(model),
        }]
    }

    /// The identity of the file system under a mount and its drives.
    pub fn describe(&mut self, mount: &MountIdentity) -> Described {
        let by_number = fs::canonicalize(self.sys.join("dev/block").join(&mount.dev))
            .ok()
            .and_then(|p| p.file_name().and_then(|n| n.to_str()).map(str::to_owned))
            .unwrap_or_default();
        let by_source = mount
            .device
            .strip_prefix("/dev/")
            .map(|d| self.dev_dir.join(d))
            .map(|s| {
                fs::canonicalize(&s)
                    .ok()
                    .unwrap_or(s)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .map(str::to_owned)
                    .unwrap_or_default()
            })
            .unwrap_or_default();
        let name = if by_number.is_empty() {
            by_source
        } else {
            by_number
        };
        let mut devices: Vec<String> = if name.is_empty() {
            Vec::new()
        } else {
            vec![name.clone()]
        };
        let mut fs_key = format!("{}:{}", mount.fstype, mount.dev);
        if mount.fstype == "btrfs" && !name.is_empty() {
            let sys = self.sys.clone();
            let groups = self.btrfs.get_or_insert_with(|| {
                names_in(&sys.join("fs/btrfs"))
                    .iter()
                    .map(|id| names_in(&sys.join("fs/btrfs").join(id).join("devices")))
                    .collect()
            });
            if let Some(members) = groups.iter().find(|m| m.contains(&name)) {
                let mut m = members.clone();
                m.sort();
                devices = m;
            }
            fs_key = format!("btrfs:{}", devices.join(","));
        }
        let mut drives: Vec<BlockDrive> = Vec::new();
        for device in &devices {
            if !self.blocks.contains_key(device) {
                let found = self.leaves(device, &mut HashSet::new());
                self.blocks.insert(device.clone(), found);
            }
            for d in self.blocks.get(device).into_iter().flatten() {
                if !drives.iter().any(|x| x.name == d.name) {
                    drives.push(d.clone());
                }
            }
        }
        drives.sort_by(|a, b| a.name.cmp(&b.name));
        Described {
            fs_key,
            metric_device: (!name.is_empty()).then_some(name),
            drives,
        }
    }
}

/// A mount of the Linux table, with its file system key and drives.
pub fn group_mount(m: &MountIdentity, d: Described) -> GroupMount {
    GroupMount {
        id: m.id,
        dev: m.dev.clone(),
        root: m.root.clone(),
        mountpoint: m.mountpoint.clone(),
        device: m.device.clone(),
        fstype: m.fstype.clone(),
        fs_key: d.fs_key,
        metric_device: d.metric_device,
        drives: d.drives,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const TABLE: &str = "\
36 1 8:1 / / rw - ext4 /dev/sda1 rw
40 36 8:1 /data /copy rw - ext4 /dev/sda1 rw
41 36 8:2 / /mnt/with\\040space rw - xfs /dev/sdb rw
42 36 0:25 / /proc rw - proc proc rw
bad line
43 36 8:3 / /mnt/two rw - ext4 /dev/sdc rw
44 36 8:3 / /mnt/two rw - ext4 /dev/sdd rw
";

    #[test]
    fn parses_unescapes_and_keeps_the_last_mount_of_a_point() {
        let m = parse_mount_info(TABLE, "/");
        let points: Vec<&str> = m.iter().map(|x| x.mountpoint.as_str()).collect();
        assert_eq!(
            points,
            ["/", "/copy", "/mnt/with space", "/proc", "/mnt/two"]
        );
        assert_eq!(m[1].root, "/data");
        assert_eq!(m[1].dev, "8:1");
        assert_eq!(m[4].device, "/dev/sdd");
    }

    #[test]
    fn a_root_below_the_table_root() {
        let m = parse_mount_info(TABLE, "/");
        let host = mount_info_for_root(&m, "/mnt");
        let points: Vec<&str> = host.iter().map(|x| x.mountpoint.as_str()).collect();
        assert_eq!(points, ["/", "/with space", "/two"]);
        assert_eq!(
            host[0].root, "/mnt",
            "the parent's own folder is the root of the view"
        );
        assert_eq!(mount_info_for_root(&m, "/").len(), m.len());
        let scoped = parse_mount_info(TABLE, "/mnt");
        assert_eq!(scoped.len(), 2);
    }

    fn block(sys: &Path, name: &str, disk: Option<&str>, model: Option<&str>) {
        // /sys/devices/x/<disk>[/<name>] and the class/block link
        let dir = match disk {
            Some(d) => sys.join("devices/x").join(d).join(name),
            None => sys.join("devices/x").join(name),
        };
        fs::create_dir_all(&dir).unwrap();
        fs::create_dir_all(sys.join("class/block")).unwrap();
        std::os::unix::fs::symlink(&dir, sys.join("class/block").join(name)).unwrap();
        if disk.is_some() {
            fs::write(dir.join("partition"), "1\n").unwrap();
        }
        if let Some(m) = model {
            fs::create_dir_all(dir.join("device")).unwrap();
            fs::write(dir.join("device/model"), format!("{m}\n")).unwrap();
        }
    }

    #[test]
    fn a_partition_maps_to_its_whole_drive() {
        let t = tempfile::tempdir().unwrap();
        let sys = t.path();
        block(sys, "nvme0n1", None, Some("Fast SSD"));
        block(sys, "nvme0n1p2", Some("nvme0n1"), None);
        fs::create_dir_all(sys.join("dev/block")).unwrap();
        std::os::unix::fs::symlink(
            sys.join("class/block/nvme0n1p2"),
            sys.join("dev/block/259:2"),
        )
        .unwrap();
        let mut map = DriveMap::new(sys, "/nonexistent-dev");
        let m = MountIdentity {
            id: 1,
            dev: "259:2".to_owned(),
            root: "/".to_owned(),
            mountpoint: "/".to_owned(),
            device: "/dev/nvme0n1p2".to_owned(),
            fstype: "ext4".to_owned(),
        };
        let d = map.describe(&m);
        assert_eq!(d.fs_key, "ext4:259:2");
        assert_eq!(d.metric_device.as_deref(), Some("nvme0n1p2"));
        assert_eq!(
            d.drives,
            [BlockDrive {
                name: "nvme0n1".to_owned(),
                model: Some("Fast SSD".to_owned())
            }]
        );
    }

    #[test]
    fn block_names_are_checked() {
        assert!(block_name_ok("nvme0n1p2"));
        assert!(block_name_ok("dm-0"));
        assert!(!block_name_ok("../etc"));
        assert!(!block_name_ok(""));
    }
}
