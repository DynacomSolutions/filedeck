//! The group totals of one node. Port of `group-engine.ts`: the same cuts, the same deductions, the same remainder.

use std::collections::HashMap;

use crate::posix::{contains_path, dirname, join, relative};
use crate::rules::GroupRule;
use crate::types::{Drive, Group, GroupMount, HardLinks};

/// A completed row of the size store.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct StoredSize {
    pub dev: f64,
    pub bytes: i64,
    pub scanned_at: i64,
    pub stale: bool,
    pub errors: i64,
    pub files: i64,
    pub links: i64,
    pub link_checked: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Space {
    pub used: i64,
    pub capacity: i64,
}

/// The device of a path. A missing path is not the same as one that cannot be read.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum DeviceAt {
    Missing,
    Unknown,
    Dev(f64),
}

/// What the engine asks of the outside: the size store, `statfs` and `stat`.
pub trait Source {
    fn stored(&self, path: &str) -> Option<StoredSize>;
    fn space(&self, mountpoint: &str) -> Option<Space>;
    fn device_at(&self, path: &str) -> DeviceAt;
}

#[derive(Clone)]
struct Cut {
    path: String,
    mount: usize,
    rule: Option<usize>,
    mount_boundary: bool,
    remapped: bool,
}

#[derive(Clone)]
struct Total {
    group: Group,
    files: i64,
    links: i64,
    checked: i64,
    io_devices: Vec<String>,
}

fn empty(name: &str) -> Total {
    Total {
        group: Group {
            name: name.to_owned(),
            bytes: 0,
            scanned_at: None,
            stale: false,
            not_stored: false,
            errors: 0,
            hard_links: HardLinks::Unknown,
            unattributed: None,
            restricted: None,
            paths: None,
            io_devices: None,
        },
        files: 0,
        links: 0,
        checked: 0,
        io_devices: Vec::new(),
    }
}

/// Insertion ordered map of totals by group name.
#[derive(Default)]
struct Totals {
    order: Vec<String>,
    by_name: HashMap<String, Total>,
}

impl Totals {
    fn entry(&mut self, name: &str) -> &mut Total {
        if !self.by_name.contains_key(name) {
            self.order.push(name.to_owned());
            self.by_name.insert(name.to_owned(), empty(name));
        }
        self.by_name.get_mut(name).unwrap_or_else(|| unreachable!())
    }
}

enum Read {
    Gone,
    Row(StoredSize),
    None,
}

struct Reader<'a, S: Source> {
    source: &'a S,
    devices: HashMap<String, DeviceAt>,
    reads: HashMap<String, Read>,
}

impl<S: Source> Reader<'_, S> {
    fn device_at(&mut self, path: &str) -> DeviceAt {
        if let Some(d) = self.devices.get(path) {
            return *d;
        }
        let d = self.source.device_at(path);
        self.devices.insert(path.to_owned(), d);
        d
    }

    fn get(&mut self, cut: &Cut) -> ReadView {
        if !self.reads.contains_key(&cut.path) {
            let row = self.source.stored(&cut.path);
            if row.is_none() && cut.mount_boundary {
                return ReadView::None;
            }
            let read = match self.device_at(&cut.path) {
                DeviceAt::Missing => Read::Gone,
                device => match (row, device) {
                    (Some(r), DeviceAt::Dev(d)) if (r.dev - d).abs() < f64::EPSILON => Read::Row(r),
                    _ => Read::None,
                },
            };
            self.reads.insert(cut.path.clone(), read);
        }
        match self.reads.get(&cut.path) {
            Some(Read::Gone) => ReadView::Gone,
            Some(Read::Row(r)) => ReadView::Row(*r),
            _ => ReadView::None,
        }
    }
}

enum ReadView {
    Gone,
    Row(StoredSize),
    None,
}

fn deepest(mounts: &[GroupMount], p: &str) -> Option<usize> {
    mounts.iter().position(|m| contains_path(&m.mountpoint, p))
}

/// A mount that shows a folder of another mount of the same file system (a bind mount): `mountpoint -> source mount`.
fn mount_aliases(
    mounts: &[GroupMount],
    btrfs: &HashMap<usize, Option<u64>>,
) -> HashMap<String, usize> {
    let mut aliases = HashMap::new();
    let mut ordered: Vec<usize> = (0..mounts.len()).collect();
    ordered.sort_by(|&a, &b| {
        let (x, y) = (&mounts[a], &mounts[b]);
        x.root
            .len()
            .cmp(&y.root.len())
            .then(x.id.cmp(&y.id))
            .then_with(|| x.mountpoint.cmp(&y.mountpoint))
    });
    for (i, &mi) in ordered.iter().enumerate() {
        let m = &mounts[mi];
        let source = ordered[..i].iter().copied().find(|&oi| {
            let other = &mounts[oi];
            if other.fs_key != m.fs_key
                || other.dev != m.dev
                || !contains_path(&other.root, &m.root)
            {
                return false;
            }
            if btrfs.get(&oi).copied().flatten() != btrfs.get(&mi).copied().flatten() {
                return false;
            }
            let p = join(&[&other.mountpoint, &relative(&other.root, &m.root)]);
            deepest(mounts, &p) == Some(oi)
        });
        if let Some(s) = source {
            aliases.insert(m.mountpoint.clone(), s);
        }
    }
    aliases
}

/// Cuts in the order they were first set; setting a path again replaces the cut in place, as a JavaScript `Map` does.
#[derive(Default)]
struct CutSet {
    list: Vec<Cut>,
    at: HashMap<String, usize>,
}

impl CutSet {
    fn get(&self, path: &str) -> Option<&Cut> {
        self.at.get(path).map(|&i| &self.list[i])
    }

    fn set(&mut self, cut: Cut) {
        if let Some(&i) = self.at.get(&cut.path) {
            self.list[i] = cut;
        } else {
            self.at.insert(cut.path.clone(), self.list.len());
            self.list.push(cut);
        }
    }
}

struct Request<'a> {
    path: &'a str,
    rule: Option<usize>,
}

fn build_cuts(
    mounts: &[GroupMount],
    aliases: &HashMap<String, usize>,
    rules: &[GroupRule],
) -> Vec<Cut> {
    let mut cuts = CutSet::default();
    let mut requested: Vec<Request> = Vec::new();
    for (ri, rule) in rules.iter().enumerate() {
        requested.extend(rule.paths.iter().map(|p| Request {
            path: p,
            rule: Some(ri),
        }));
        requested.extend(rule.exclude.iter().map(|p| Request {
            path: p,
            rule: None,
        }));
    }
    for (mi, m) in mounts.iter().enumerate() {
        if aliases.contains_key(&m.mountpoint) {
            continue;
        }
        let mut inherited: Vec<&Request> = requested
            .iter()
            .filter(|r| contains_path(r.path, &m.mountpoint))
            .collect();
        inherited.sort_by(|a, b| {
            b.path
                .len()
                .cmp(&a.path.len())
                .then(i32::from(b.rule.is_some()).cmp(&i32::from(a.rule.is_some())))
        });
        if let Some(Request { rule: Some(ri), .. }) = inherited.first() {
            cuts.set(Cut {
                path: m.mountpoint.clone(),
                mount: mi,
                rule: Some(*ri),
                mount_boundary: false,
                remapped: false,
            });
        }
    }
    for r in &requested {
        let Some(mi) = deepest(mounts, r.path) else {
            continue;
        };
        let mount = &mounts[mi];
        let source = aliases.get(&mount.mountpoint).copied();
        let path = match source {
            Some(si) => {
                let s = &mounts[si];
                join(&[
                    &s.mountpoint,
                    &relative(&s.root, &mount.root),
                    &relative(&mount.mountpoint, r.path),
                ])
            }
            None => r.path.to_owned(),
        };
        let prior = cuts.get(&path);
        let replace = match prior {
            None => true,
            Some(p) => {
                (p.remapped && source.is_none())
                    || (source.is_none()
                        && (p.path == mounts[p.mount].mountpoint || r.rule.is_some()))
            }
        };
        if replace {
            cuts.set(Cut {
                path,
                mount: source.unwrap_or(mi),
                rule: r.rule,
                mount_boundary: false,
                remapped: source.is_some(),
            });
        }
    }
    let mut boundaries = Vec::new();
    for (mi, m) in mounts.iter().enumerate() {
        let above = mounts.iter().position(|p| {
            p.mountpoint != m.mountpoint && contains_path(&p.mountpoint, &m.mountpoint)
        });
        if let Some(ai) = above.filter(|&ai| mounts[ai].dev == m.dev) {
            let _ = mi;
            boundaries.push(Cut {
                path: m.mountpoint.clone(),
                mount: ai,
                rule: None,
                mount_boundary: true,
                remapped: false,
            });
        }
    }
    let mut cuts = cuts.list;
    cuts.extend(boundaries);
    cuts.sort_by(|a, b| {
        a.path
            .len()
            .cmp(&b.path.len())
            .then_with(|| locale(&a.path, &b.path))
    });
    cuts
}

/// An approximation of `localeCompare` for the paths of a machine: letters without regard to case first.
fn locale(a: &str, b: &str) -> std::cmp::Ordering {
    a.to_lowercase()
        .cmp(&b.to_lowercase())
        .then_with(|| b.cmp(a))
}

/// The paths a scan must have rows for before every group has a total: the rule paths, the exclusions and the mount points inside a rule.
pub fn wanted_paths(mounts: &[GroupMount], rules: &[GroupRule]) -> Vec<String> {
    let mut sorted = mounts.to_vec();
    sorted.sort_by_key(|m| std::cmp::Reverse(m.mountpoint.len()));
    let aliases = mount_aliases(&sorted, &HashMap::new());
    let mut out: Vec<String> = Vec::new();
    for c in build_cuts(&sorted, &aliases, rules) {
        if !c.mount_boundary && !out.contains(&c.path) {
            out.push(c.path);
        }
    }
    out
}

fn is_btrfs(m: &GroupMount) -> bool {
    m.fstype == "btrfs"
}

struct Volume {
    mount: usize,
    groups: Totals,
    mounts: Vec<String>,
}

/// The drives of a node, with the groups on them. `mount_table` may be in any order.
pub fn group_storage<S: Source>(
    mount_table: &[GroupMount],
    rules: &[GroupRule],
    source: &S,
    is_storage: &dyn Fn(&GroupMount) -> bool,
) -> Vec<Drive> {
    let mut mounts = mount_table.to_vec();
    mounts.sort_by_key(|m| std::cmp::Reverse(m.mountpoint.len()));
    let mut reader = Reader {
        source,
        devices: HashMap::new(),
        reads: HashMap::new(),
    };
    let mut btrfs: HashMap<usize, Option<u64>> = HashMap::new();
    for (i, m) in mounts.iter().enumerate().filter(|(_, m)| is_btrfs(m)) {
        let d = match reader.device_at(&m.mountpoint) {
            DeviceAt::Dev(d) => Some(d.to_bits()),
            _ => None,
        };
        btrfs.insert(i, d);
    }
    let aliases = mount_aliases(&mounts, &btrfs);
    let cuts = build_cuts(&mounts, &aliases, rules);
    let mut children: Vec<Vec<usize>> = vec![Vec::new(); cuts.len()];
    let mut by_mount: HashMap<usize, HashMap<&str, usize>> = HashMap::new();
    for (ci, c) in cuts.iter().enumerate() {
        let indexed = by_mount.entry(c.mount).or_default();
        let mut p = c.path.clone();
        while p != "/" {
            p = dirname(&p);
            if let Some(&parent) = indexed.get(p.as_str()) {
                children[parent].push(ci);
                break;
            }
        }
        indexed.insert(&c.path, ci);
    }
    let mut volume_order: Vec<String> = Vec::new();
    let mut volumes: HashMap<String, Volume> = HashMap::new();
    for (mi, m) in mounts.iter().enumerate().filter(|(_, m)| is_storage(m)) {
        let canonical = aliases.get(&m.mountpoint).copied().unwrap_or(mi);
        if !volumes.contains_key(&m.fs_key) {
            volume_order.push(m.fs_key.clone());
            volumes.insert(
                m.fs_key.clone(),
                Volume {
                    mount: canonical,
                    groups: Totals::default(),
                    mounts: Vec::new(),
                },
            );
        }
        let Some(vol) = volumes.get_mut(&m.fs_key) else {
            continue;
        };
        if mounts[canonical].root.len() < mounts[vol.mount].root.len() {
            vol.mount = canonical;
        }
        if !aliases.contains_key(&m.mountpoint) && !vol.mounts.contains(&m.mountpoint) {
            vol.mounts.push(m.mountpoint.clone());
        }
    }
    for (ci, c) in cuts.iter().enumerate() {
        let Some(ri) = c.rule else { continue };
        let cut_mount = &mounts[c.mount];
        let Some(vol) = volumes.get_mut(&cut_mount.fs_key) else {
            continue;
        };
        if !is_storage(cut_mount) {
            continue;
        }
        let name = &rules[ri].name;
        vol.groups.entry(name);
        let row = match reader.get(c) {
            ReadView::Gone => continue,
            ReadView::None => {
                vol.groups.entry(name).group.not_stored = true;
                continue;
            }
            ReadView::Row(r) => r,
        };
        let mut deductions: Vec<StoredSize> = Vec::new();
        let mut missing_rule = false;
        let mut stale_boundary = false;
        for &child_i in &children[ci] {
            let child = &cuts[child_i];
            let item = match reader.get(child) {
                ReadView::Gone => continue,
                ReadView::Row(r) => Some(r),
                ReadView::None => None,
            };
            if child.mount_boundary && item.is_none_or(|i| (i.dev - row.dev).abs() >= f64::EPSILON)
            {
                continue;
            }
            if child.mount_boundary && item.is_some_and(|i| i.scanned_at > row.scanned_at) {
                stale_boundary = true;
            }
            match item {
                Some(i) => deductions.push(i),
                None => missing_rule = true,
            }
        }
        let t = vol.groups.entry(name);
        t.group.stale |= stale_boundary;
        t.group.not_stored |= missing_rule;
        for s in std::iter::once(&row).chain(deductions.iter()) {
            t.group.stale |= s.stale;
            t.group.scanned_at = Some(
                t.group
                    .scanned_at
                    .map_or(s.scanned_at, |v| v.min(s.scanned_at)),
            );
        }
        if missing_rule {
            continue;
        }
        let sum = |f: fn(&StoredSize) -> i64| deductions.iter().map(f).sum::<i64>();
        let bytes = row.bytes - sum(|d| d.bytes);
        t.group.stale |= bytes < 0;
        t.group.bytes += bytes.max(0);
        t.files += row.files - sum(|d| d.files);
        t.links += row.links - sum(|d| d.links);
        t.checked += row.link_checked - sum(|d| d.link_checked);
        t.group.errors += (row.errors - sum(|d| d.errors)).max(0);
    }
    let mut drive_order: Vec<String> = Vec::new();
    let mut drives: HashMap<String, Drive> = HashMap::new();
    let mut totals_by_drive: HashMap<String, Totals> = HashMap::new();
    for key in &volume_order {
        let Some(vol) = volumes.remove(key) else {
            continue;
        };
        let mount = &mounts[vol.mount];
        let id = if mount.drives.is_empty() {
            mount.fs_key.clone()
        } else {
            serde_json::to_string(
                &mount
                    .drives
                    .iter()
                    .map(|d| d.name.as_str())
                    .collect::<Vec<_>>(),
            )
            .unwrap_or_default()
        };
        if !drives.contains_key(&id) {
            drive_order.push(id.clone());
            drives.insert(
                id.clone(),
                Drive {
                    id: id.clone(),
                    restricted: None,
                    devices: mount.drives.clone(),
                    mounts: Vec::new(),
                    used_bytes: Some(0),
                    capacity_bytes: Some(0),
                    overage_bytes: 0,
                    groups: Vec::new(),
                },
            );
        }
        let Some(drive) = drives.get_mut(&id) else {
            continue;
        };
        drive.mounts.extend(vol.mounts.iter().cloned());
        let mut io_devices: Vec<String> = Vec::new();
        for m in mounts.iter().filter(|m| m.fs_key == mount.fs_key) {
            for d in [Some(&m.device), m.metric_device.as_ref()]
                .into_iter()
                .flatten()
            {
                if !d.is_empty() {
                    io_devices.push(d.clone());
                }
            }
        }
        let space = source.space(&mount.mountpoint);
        drive.used_bytes = match (space, drive.used_bytes) {
            (Some(s), Some(u)) => Some(u + s.used),
            _ => None,
        };
        drive.capacity_bytes = match (space, drive.capacity_bytes) {
            (Some(s), Some(c)) => Some(c + s.capacity),
            _ => None,
        };
        let attributed: i64 = vol.groups.by_name.values().map(|t| t.group.bytes).sum();
        if let Some(s) = space {
            drive.overage_bytes += (attributed - s.used).max(0);
        }
        let totals = totals_by_drive.entry(id.clone()).or_default();
        for name in &vol.groups.order {
            let Some(g) = vol.groups.by_name.get(name) else {
                continue;
            };
            let total = totals.entry(name);
            total.group.bytes += g.group.bytes;
            total.group.errors += g.group.errors;
            total.files += g.files;
            total.links += g.links;
            total.checked += g.checked;
            if let Some(at) = g.group.scanned_at {
                total.group.scanned_at = Some(total.group.scanned_at.map_or(at, |v| v.min(at)));
            }
            total.group.stale |= g.group.stale;
            total.group.not_stored |= g.group.not_stored;
            for d in &io_devices {
                if !total.io_devices.contains(d) {
                    total.io_devices.push(d.clone());
                }
            }
        }
        let remainder = space.map_or(0, |s| (s.used - attributed).max(0));
        if remainder > 0 {
            let previous = drive.groups.first().map_or(0, |g| g.bytes);
            drive.groups = vec![Group {
                name: "Unattributed".to_owned(),
                bytes: previous + remainder,
                scanned_at: None,
                stale: false,
                not_stored: false,
                errors: 0,
                hard_links: HardLinks::Unknown,
                unattributed: Some(true),
                restricted: None,
                paths: None,
                io_devices: None,
            }];
        }
    }
    for id in &drive_order {
        let Some(drive) = drives.get_mut(id) else {
            continue;
        };
        let Some(totals) = totals_by_drive.get(id) else {
            continue;
        };
        for name in &totals.order {
            let Some(t) = totals.by_name.get(name) else {
                continue;
            };
            let mut g = t.group.clone();
            g.hard_links =
                if t.checked > 0 && t.links >= 10 && (t.links as f64) / (t.checked as f64) >= 0.1 {
                    HardLinks::Heavy
                } else if t.checked == t.files && !g.not_stored && t.links >= 0 {
                    HardLinks::Normal
                } else {
                    HardLinks::Unknown
                };
            g.io_devices = Some(t.io_devices.clone());
            drive.groups.insert(0, g);
        }
    }
    let mut out: Vec<Drive> = drive_order
        .into_iter()
        .filter_map(|id| drives.remove(&id))
        .collect();
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}
