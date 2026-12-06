use std::collections::{BTreeMap, HashMap, HashSet};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

use fd_groups::{MountIdentity, parse_mount_info};
use rustix::fs::statvfs;
use serde::Serialize;

use crate::collate::collate;

/// One mount, as `GET /api/mounts` lists it. The field order is the one of the TypeScript agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Mount {
    pub device: String,
    pub mountpoint: String,
    pub fstype: String,
    /// NFS, SMB/CIFS, other network filesystems and every FUSE mount
    pub network: bool,
    #[serde(rename = "netKind", skip_serializing_if = "Option::is_none")]
    pub net_kind: Option<String>,
    pub total: u64,
    pub free: u64,
    pub used: u64,
    /// A network mount that did not answer in time; the sizes are 0
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unreachable: Option<bool>,
    /// The agent refuses changes under this mount point
    #[serde(rename = "readOnly", skip_serializing_if = "Option::is_none")]
    pub read_only: Option<bool>,
    /// A mount under a container runtime folder, included on request.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sampled: Option<bool>,
    #[serde(skip)]
    pub identity: Option<(u64, u64)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Raw {
    device: String,
    mountpoint: String,
    fstype: String,
}

const NET_FS: &[(&str, &str)] = &[
    ("nfs", "NFS"),
    ("nfs4", "NFS"),
    ("cifs", "SMB/CIFS"),
    ("smb3", "SMB/CIFS"),
    ("smbfs", "SMB/CIFS"),
    ("afs", "AFS"),
    ("ceph", "CephFS"),
    ("glusterfs", "GlusterFS"),
    ("lustre", "Lustre"),
    ("9p", "9P"),
    ("ncpfs", "NCP"),
    ("ocfs2", "OCFS2"),
    ("gfs2", "GFS2"),
];
const FUSE_KIND: &[(&str, &str)] = &[
    ("sshfs", "SSHFS"),
    ("rclone", "rclone"),
    ("s3fs", "S3 (s3fs)"),
    ("davfs2", "WebDAV"),
    ("gcsfuse", "GCS"),
    ("goofys", "S3 (goofys)"),
    ("curlftpfs", "FTP"),
    ("glusterfs", "GlusterFS"),
    ("cephfs", "CephFS"),
    ("ceph-fuse", "CephFS"),
    ("nfs", "NFS"),
    ("smb", "SMB/CIFS"),
];

fn find(table: &[(&str, &str)], key: &str) -> Option<String> {
    table
        .iter()
        .find(|(k, _)| *k == key)
        .map(|(_, v)| (*v).to_owned())
}

/// Classify a mount as a network drive. `None` for a local filesystem.
fn network_kind(fstype: &str) -> Option<String> {
    if let Some(k) = find(NET_FS, fstype) {
        return Some(k);
    }
    if fstype == "fuse" || fstype.starts_with("fuse.") {
        let sub = fstype.get(5..).unwrap_or("");
        return Some(find(FUSE_KIND, sub).unwrap_or_else(|| "FUSE".to_owned()));
    }
    None
}

const PSEUDO: &[&str] = &[
    "proc",
    "sysfs",
    "devtmpfs",
    "devpts",
    "cgroup",
    "cgroup2",
    "securityfs",
    "debugfs",
    "tracefs",
    "configfs",
    "fusectl",
    "pstore",
    "bpf",
    "autofs",
    "mqueue",
    "hugetlbfs",
    "binfmt_misc",
    "efivarfs",
    "overlay",
    "squashfs",
    "nsfs",
    "ramfs",
    "rpc_pipefs",
    "selinuxfs",
    // macOS
    "devfs",
    "map",
];
const HIDDEN_PREFIXES: &[&str] = &[
    "/proc",
    "/sys",
    "/dev",
    "/run/user",
    "/run/k3s",
    "/run/netns",
    "/var/lib/kubelet",
    "/var/lib/rancher",
    "/var/lib/containerd",
    "/var/lib/docker",
    "/snap",
    // macOS volumes that hold no user files
    "/System/Volumes/VM",
    "/System/Volumes/Preboot",
    "/System/Volumes/Update",
    "/System/Volumes/xarts",
    "/System/Volumes/iSCPreboot",
    "/System/Volumes/Hardware",
];

fn under(path: &str, prefix: &str) -> bool {
    path == prefix
        || (prefix == "/" && path.starts_with('/'))
        || path
            .strip_prefix(prefix)
            .is_some_and(|r| r.starts_with('/'))
}

/// `\040` style escapes of `/proc/mounts`.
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
            // The TypeScript agent maps the value to one UTF-16 unit; a value above 255 is not a byte.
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

/// Parse a table in `/proc/mounts` format. Mounts stacked on one mount point: the last covers the others and is kept,
/// at the place of the first. Pseudo filesystems and runtime mounts are left out.
fn parse_table(text: &str) -> Vec<Raw> {
    let mut order: Vec<Raw> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    for line in text.split('\n') {
        let f: Vec<&str> = line.split(' ').collect();
        if f.len() < 3 {
            continue;
        }
        let raw = Raw {
            device: unescape(f[0]),
            mountpoint: unescape(f[1]),
            fstype: f[2].to_owned(),
        };
        match at.get(&raw.mountpoint) {
            Some(i) => order[*i] = raw,
            None => {
                at.insert(raw.mountpoint.clone(), order.len());
                order.push(raw);
            }
        }
    }
    order
}

fn normally_visible(m: &Raw) -> bool {
    if PSEUDO.contains(&m.fstype.as_str()) {
        return false;
    }
    if m.fstype == "tmpfs" && !m.mountpoint.starts_with("/tmp") && m.mountpoint != "/dev/shm" {
        return false;
    }
    !HIDDEN_PREFIXES.iter().any(|p| under(&m.mountpoint, p))
}

fn visible(raws: Vec<Raw>) -> Vec<Raw> {
    raws.into_iter().filter(normally_visible).collect()
}

/// The mounts of a table in `/proc/mounts` format, as `GET /api/mounts` sees them: `(device, mount point, type)`.
pub fn parse_mounts(text: &str) -> Vec<(String, String, String)> {
    visible(parse_table(text))
        .into_iter()
        .map(|m| (m.device, m.mountpoint, m.fstype))
        .collect()
}

/// The output of the macOS `mount` command: `device on /mount/point (type, option, ...)`.
pub fn parse_mac_mount(text: &str) -> Vec<(String, String, String)> {
    let mut out = Vec::new();
    for line in text.lines() {
        let Some((device, rest)) = line.split_once(" on ") else {
            continue;
        };
        let Some(open) = rest.rfind(" (") else {
            continue;
        };
        let mountpoint = &rest[..open];
        let fstype = rest[open + 2..]
            .trim_end_matches(')')
            .split(',')
            .next()
            .unwrap_or("")
            .trim();
        out.push((device.to_owned(), mountpoint.to_owned(), fstype.to_owned()));
    }
    out
}

/// Where the mount table comes from.
#[derive(Debug, Clone)]
pub struct MountSource {
    /// `FILEDECK_PROC_MOUNTS`. `None` reads the system's own table.
    pub table: Option<PathBuf>,
}

fn rebase(raws: Vec<Raw>, root: &str) -> Vec<Raw> {
    if root == "/" {
        return raws;
    }
    raws.into_iter()
        .filter(|m| under(&m.mountpoint, root))
        .map(|mut m| {
            m.mountpoint = match &m.mountpoint[root.len()..] {
                "" => "/".to_owned(),
                rest => rest.to_owned(),
            };
            m
        })
        .collect()
}

#[cfg(target_os = "macos")]
fn system_table(_root: &str) -> Vec<Raw> {
    let out = std::process::Command::new("/sbin/mount").output();
    let text = out
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    parse_mac_mount(&text)
        .into_iter()
        .map(|(device, mountpoint, fstype)| Raw {
            device,
            mountpoint,
            fstype,
        })
        .collect()
}

#[cfg(not(target_os = "macos"))]
fn system_table(root: &str) -> Vec<Raw> {
    let default = default_table(root);
    read_table(root, &default)
}

#[cfg(not(target_os = "macos"))]
fn default_table(root: &str) -> PathBuf {
    if root == "/" {
        PathBuf::from("/proc/mounts")
    } else {
        PathBuf::from(format!("{root}/proc/1/mounts"))
    }
}

/// Read the table file. When the default `<root>/proc/1/mounts` cannot be read, fall back to `<root>/proc/mounts`
/// rebased on the root. A table that cannot be read gives no mounts.
fn read_table(root: &str, table: &Path) -> Vec<Raw> {
    if let Ok(text) = std::fs::read_to_string(table) {
        return parse_table(&text);
    }
    if root == "/" || table != Path::new(&format!("{root}/proc/1/mounts")) {
        return Vec::new();
    }
    std::fs::read_to_string(format!("{root}/proc/mounts"))
        .map(|t| rebase(parse_table(&t), root))
        .unwrap_or_default()
}

/// Whether a change under `mountpoint` is refused by the read-only prefixes.
pub fn is_read_only(prefixes: &[String], mountpoint: &str) -> bool {
    prefixes.iter().any(|p| p == "/" || under(mountpoint, p))
}

struct Space {
    total: u64,
    free: u64,
    used: u64,
    identity: Option<(u64, u64)>,
}

fn sizes(path: &Path, network: bool, identity: bool) -> Option<Result<Space, ()>> {
    let probe = move |p: PathBuf| {
        statvfs(&p).ok().map(|s| {
            let unit = if s.f_frsize == 0 {
                s.f_bsize
            } else {
                s.f_frsize
            };
            let total = s.f_blocks.saturating_mul(unit);
            let identity = identity
                .then(|| std::fs::metadata(&p).ok().map(|m| (m.dev(), m.ino())))
                .flatten();
            Space {
                total,
                free: s.f_bavail.saturating_mul(unit),
                used: total.saturating_sub(s.f_bfree.saturating_mul(unit)),
                identity,
            }
        })
    };
    if !network {
        return probe(path.to_path_buf()).map(Ok);
    }
    // A dead server can hang statvfs for minutes: ask on another thread and give up after 3 seconds.
    let (tx, rx) = mpsc::channel();
    let p = path.to_path_buf();
    std::thread::spawn(move || {
        let _ = tx.send(probe(p));
    });
    match rx.recv_timeout(Duration::from_secs(3)) {
        Ok(v) => v.map(Ok),
        Err(_) => Some(Err(())),
    }
}

/// Capacity and used bytes of the file system under `path`, as `statvfs` counts them. `None` when it cannot be read.
pub fn space_of(path: &Path) -> Option<(u64, u64)> {
    sizes(path, false, false)
        .and_then(Result::ok)
        .map(|s| (s.total, s.used))
}

/// Whether a file system type is a network or FUSE one.
pub fn is_network_fs(fstype: &str) -> bool {
    network_kind(fstype).is_some()
}

/// One mount of the system table, with no sizes: what a change watcher needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MountEntry {
    pub device: String,
    pub mountpoint: String,
    pub fstype: String,
    /// NFS, SMB/CIFS, other network filesystems and every FUSE mount
    pub network: bool,
}

/// The visible mounts under `root`, as the system's table lists them (no size is read, so a dead network mount cannot stall this call).
pub fn mount_entries(root: &str, source: &MountSource) -> Vec<MountEntry> {
    let raws = match &source.table {
        Some(t) => read_table(root, t),
        None => system_table(root),
    };
    visible(raws)
        .into_iter()
        .map(|m| MountEntry {
            network: network_kind(&m.fstype).is_some(),
            device: m.device,
            mountpoint: m.mountpoint,
            fstype: m.fstype,
        })
        .collect()
}

const PUBLIC_RUNTIME_PREFIXES: &[&str] = &[
    "/var/lib/kubelet",
    "/var/lib/rancher",
    "/var/lib/containerd",
    "/opt/containerd",
    "/var/lib/docker",
    "/run/k3s",
    "/run/containerd",
    "/run/docker",
];

fn is_runtime(mountpoint: &str, kubelet_dir: &str) -> bool {
    let parts = mountpoint.split('/');
    (!kubelet_dir.is_empty() && under(mountpoint, kubelet_dir))
        || PUBLIC_RUNTIME_PREFIXES.iter().any(|p| under(mountpoint, p))
        || parts.clone().zip(parts.skip(1)).any(|(parent, child)| {
            child == "pods" && (parent == "kubelet" || parent.ends_with("-kubelet"))
        })
        || mountpoint.split("/k3s/").skip(1).any(|p| {
            let path = p.strip_prefix("agent/").unwrap_or(p);
            under(path, "containerd") || under(path, "kubelet")
        })
}

const GROUP_SAMPLE_LIMIT: usize = 64;

/// Find the shared folder above per-container or per-pod IDs.
fn runtime_parent<'a>(mountpoint: &'a str, pods: &'a str) -> Option<&'a str> {
    if !pods.is_empty() && under(mountpoint, pods) {
        return Some(pods);
    }
    let mut containerd = false;
    let mut previous: &str = "";
    let mut end = 0;
    let mut parts = mountpoint.split('/').skip(1);
    while let Some(part) = parts.next() {
        end += part.len() + 1;
        containerd |= part == "containerd" || part.starts_with("io.containerd.");
        if part == "io.containerd.runtime.v2.task" {
            end += parts.next().map_or(0, |namespace| namespace.len() + 1);
            return Some(&mountpoint[..end]);
        }
        if (part == "pods"
            && (previous == "kubelet"
                || previous
                    .strip_suffix("-kubelet")
                    .is_some_and(|name| !name.is_empty())))
            || (containerd
                && matches!(
                    part,
                    "sandbox" | "sandboxes" | "image-volumes" | "snapshots"
                ))
        {
            return Some(&mountpoint[..end]);
        }
        previous = part;
    }
    None
}

fn is_storage(m: &Raw) -> bool {
    is_network_fs(&m.fstype)
        || m.device.starts_with("/dev/")
        || matches!(
            m.fstype.as_str(),
            "ext2" | "ext3" | "ext4" | "xfs" | "btrfs" | "zfs" | "apfs" | "hfsplus" | "bcachefs"
        )
}

fn mount_path(root: &str, mountpoint: &str) -> PathBuf {
    if root == "/" {
        PathBuf::from(mountpoint)
    } else {
        PathBuf::from(format!("{root}{mountpoint}"))
    }
}

fn read_mount_info(root: &str, table: &Path) -> Vec<MountIdentity> {
    if table.file_name().and_then(|n| n.to_str()) != Some("mounts") {
        return Vec::new();
    }
    if let Ok(text) = std::fs::read_to_string(table.with_file_name("mountinfo")) {
        return parse_mount_info(&text, "/");
    }
    if root == "/" || table != Path::new(&format!("{root}/proc/1/mounts")) {
        return Vec::new();
    }
    std::fs::read_to_string(format!("{root}/proc/self/mountinfo"))
        .map(|text| parse_mount_info(&text, root))
        .unwrap_or_default()
}

fn system_mount_info(root: &str, source: &MountSource) -> Vec<MountIdentity> {
    if let Some(table) = &source.table {
        return read_mount_info(root, table);
    }
    #[cfg(not(target_os = "macos"))]
    return read_mount_info(root, &default_table(root));
    #[cfg(target_os = "macos")]
    Vec::new()
}

/// Resolve bind aliases in the same mount namespace. A symlink is resolved by the caller.
pub fn scan_aliases(root: &str, source: &MountSource) -> impl Fn(&str) -> Vec<String> + use<> {
    let table = system_mount_info(root, source);
    move |p| aliases_for(&table, p)
}

fn aliases_for(table: &[MountIdentity], p: &str) -> Vec<String> {
    fn mounted<'a>(table: &'a [MountIdentity], p: &Path) -> Option<&'a MountIdentity> {
        table
            .iter()
            .filter(|m| p.starts_with(&m.mountpoint))
            .max_by_key(|m| m.mountpoint.len())
    }
    fn coordinate(m: &MountIdentity, p: &Path) -> PathBuf {
        Path::new(&m.root).join(p.strip_prefix(&m.mountpoint).unwrap_or(p))
    }
    {
        let path = Path::new(p);
        let mut aliases = vec![p.to_owned()];
        let Some(from) = mounted(table, path) else {
            return aliases;
        };
        let at = coordinate(from, path);
        for m in table
            .iter()
            .filter(|m| m.dev == from.dev && m.id != from.id)
        {
            let Ok(suffix) = at.strip_prefix(&m.root) else {
                continue;
            };
            let alias = Path::new(&m.mountpoint).join(suffix);
            if mounted(table, &alias)
                .is_some_and(|v| v.dev == from.dev && coordinate(v, &alias) == at)
                && let Some(p) = alias.to_str()
            {
                let p = p.trim_end_matches('/');
                let p = if p.is_empty() { "/" } else { p };
                if !aliases.iter().any(|a| a == p) {
                    aliases.push(p.to_owned());
                }
            }
        }
        aliases
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FillMount {
    pub mountpoint: String,
    device: String,
    fstype: String,
    identity: Option<MountIdentity>,
    eligible: bool,
}

impl FillMount {
    pub fn dev(&self) -> Option<u64> {
        let (major, minor) = self.identity.as_ref()?.dev.split_once(':')?;
        let major: u64 = major.parse().ok()?;
        let minor: u64 = minor.parse().ok()?;
        Some(
            ((major & 0xfff) << 8)
                | ((major & !0xfff) << 32)
                | (minor & 0xff)
                | ((minor & !0xff) << 12),
        )
    }
}

/// A mount snapshot for automatic scans. Keep excluded mounts so the walker can avoid probing them.
#[derive(Debug)]
pub struct FillMountPolicy {
    mounts: BTreeMap<String, FillMount>,
    pods: String,
    source: MountSource,
}

impl FillMountPolicy {
    pub fn read(root: &str, source: &MountSource, pods: &str) -> Self {
        let info = system_mount_info(root, source);
        let pods = pods.trim_end_matches('/').to_owned();
        let raws = if info.is_empty() {
            match &source.table {
                Some(t) => read_table(root, t),
                #[cfg(target_os = "macos")]
                None => rebase(system_table(root), root),
                #[cfg(not(target_os = "macos"))]
                None => system_table(root),
            }
        } else {
            info.iter()
                .map(|m| Raw {
                    device: m.device.clone(),
                    mountpoint: m.mountpoint.clone(),
                    fstype: m.fstype.clone(),
                })
                .collect()
        };
        let identities: HashMap<_, _> = info.iter().map(|m| (m.mountpoint.as_str(), m)).collect();
        let runtime = |p: &str| is_runtime(p, &pods) || runtime_parent(p, &pods).is_some();
        let outside_runtime: HashSet<_> = info
            .iter()
            .filter(|m| !runtime(&m.mountpoint))
            .map(|m| m.dev.as_str())
            .collect();
        let mounts = raws
            .into_iter()
            .map(|m| {
                let identity = identities.get(m.mountpoint.as_str()).map(|m| (*m).clone());
                let runtime = runtime(&m.mountpoint);
                let whole_runtime = runtime
                    && identity.as_ref().is_some_and(|m| {
                        m.root == "/" && !outside_runtime.contains(m.dev.as_str())
                    });
                let eligible = is_storage(&m)
                    && !is_network_fs(&m.fstype)
                    && !PSEUDO.contains(&m.fstype.as_str())
                    && !matches!(m.fstype.as_str(), "tmpfs" | "shm")
                    && !fill_system_path(&m.mountpoint)
                    && (!runtime || whole_runtime)
                    && (!HIDDEN_PREFIXES.iter().any(|p| under(&m.mountpoint, p)) || whole_runtime);
                (
                    m.mountpoint.clone(),
                    FillMount {
                        mountpoint: m.mountpoint,
                        device: m.device,
                        fstype: m.fstype,
                        identity,
                        eligible,
                    },
                )
            })
            .collect();
        Self {
            mounts,
            pods,
            source: source.clone(),
        }
    }

    /// Return a fresh snapshot only when the table could be read.
    pub fn refresh(&self, root: &str) -> Option<Self> {
        let next = Self::read(root, &self.source, &self.pods);
        (!next.mounts.is_empty()).then_some(next)
    }

    /// The mounts that can change what a walk of `root` reads: the mounts at or above it, and those it can reach.
    /// An automatic walk never enters a rejected path or a nested mount. A foreground walk never enters a nested
    /// mount on another device. A mount below such a path cannot change the walk, so it is not in the layout.
    pub fn layout(&self, root: &str, automatic: bool) -> Vec<FillMount> {
        self.mounts
            .values()
            .filter(|m| under(root, &m.mountpoint) || self.reachable(root, m, automatic))
            .cloned()
            .collect()
    }

    fn reachable(&self, root: &str, m: &FillMount, automatic: bool) -> bool {
        if !under(&m.mountpoint, root) {
            return false;
        }
        if !automatic && !m.eligible && self.rejected_path(&m.mountpoint) {
            return false;
        }
        let mut dir = Path::new(&m.mountpoint).parent();
        while let Some(parent) = dir.and_then(Path::to_str) {
            if parent == root || !under(parent, root) {
                break;
            }
            let blocked = if automatic {
                self.boundary(parent)
            } else {
                self.mounts.get(parent).is_some_and(|nested| {
                    self.mount(&parent_path(parent))
                        .and_then(FillMount::dev)
                        .zip(nested.dev())
                        .is_some_and(|(outer, inner)| outer != inner)
                        && !self.same_subvolume_mount(&parent_path(parent), parent)
                })
            };
            if blocked {
                return false;
            }
            dir = Path::new(parent).parent();
        }
        true
    }

    /// A path that automatic walks never enter, whatever its mount.
    fn rejected_path(&self, p: &str) -> bool {
        self.runtime(p) || fill_system_path(p) || HIDDEN_PREFIXES.iter().any(|q| under(p, q))
    }

    pub fn data_mounts(&self) -> impl Iterator<Item = &FillMount> {
        self.mounts.values().filter(|m| m.eligible)
    }

    pub fn mount(&self, p: &str) -> Option<&FillMount> {
        Path::new(p)
            .ancestors()
            .filter_map(Path::to_str)
            .find_map(|p| self.mounts.get(p))
    }

    /// Btrfs subvolumes can report a different device from their parent directory.
    pub fn same_subvolume_mount(&self, parent: &str, child: &str) -> bool {
        self.mount(child).is_some_and(|m| {
            m.fstype == "btrfs"
                && m.identity.as_ref().is_some_and(|identity| {
                    self.mount(parent)
                        .and_then(|p| p.identity.as_ref())
                        .is_some_and(|p| p.id == identity.id)
                })
        })
    }

    fn excluded_mount(&self, p: &str) -> bool {
        self.mount(p)
            .is_some_and(|m| !(m.eligible || (m.mountpoint == "/" && m.fstype == "overlay")))
    }

    fn runtime(&self, p: &str) -> bool {
        is_runtime(p, &self.pods) || runtime_parent(p, &self.pods).is_some()
    }

    pub fn eligible(&self, p: &str) -> bool {
        if self.excluded_mount(p) || fill_system_path(p) {
            return false;
        }
        if self.runtime(p) {
            return self.mount(p).is_some_and(|m| self.runtime(&m.mountpoint));
        }
        !HIDDEN_PREFIXES.iter().any(|q| under(p, q))
    }

    pub fn is_mountpoint(&self, p: &str) -> bool {
        self.mounts.contains_key(p)
    }

    pub fn boundary(&self, p: &str) -> bool {
        self.is_mountpoint(p) || !self.eligible(p)
    }

    /// Probe each component without following a symlink or entering an excluded mount.
    pub fn directory(&self, root: &str, p: &str) -> std::io::Result<Option<std::fs::Metadata>> {
        if !self.eligible(p) {
            return Ok(None);
        }
        let mut stat = None;
        let mut point = PathBuf::from("/");
        let mut read = |point: &Path| -> std::io::Result<bool> {
            let Some(point) = point.to_str() else {
                return Ok(false);
            };
            if self.excluded_mount(point) {
                return Ok(false);
            }
            match std::fs::symlink_metadata(mount_path(root, point)) {
                Ok(m) if m.is_dir() => {
                    stat = Some(m);
                    Ok(true)
                }
                Ok(_) => Ok(false),
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                    ) =>
                {
                    Ok(false)
                }
                Err(e) => Err(e),
            }
        };
        for part in Path::new(p).components() {
            if let std::path::Component::Normal(part) = part {
                point.push(part);
                if !read(&point)? {
                    return Ok(None);
                }
            } else if part != std::path::Component::RootDir {
                return Ok(None);
            }
        }
        if p == "/" && !read(&point)? {
            return Ok(None);
        }
        Ok(stat)
    }
}

fn parent_path(p: &str) -> String {
    Path::new(p)
        .parent()
        .and_then(Path::to_str)
        .map_or_else(|| "/".to_owned(), str::to_owned)
}

fn fill_system_path(p: &str) -> bool {
    under(p, "/private/var/run/com.apple.security.cryptexd")
        || under(p, "/private/var/vm")
        || HIDDEN_PREFIXES
            .iter()
            .any(|q| q.starts_with("/System/Volumes/") && under(p, q))
}

/// Mount paths for `du`, including binds and runtime mounts.
pub fn du_mount_points(root: &str, source: &MountSource) -> std::collections::HashSet<String> {
    let info = system_mount_info(root, source);
    if !info.is_empty() {
        return info.into_iter().map(|m| m.mountpoint).collect();
    }
    let raw = match &source.table {
        Some(table) => read_table(root, table),
        #[cfg(target_os = "macos")]
        None => rebase(system_table(root), root),
        #[cfg(not(target_os = "macos"))]
        None => system_table(root),
    };
    raw.into_iter().map(|m| m.mountpoint).collect()
}

/// Include one mount per filesystem. Without mountinfo, use the existing table, including APFS volumes on macOS.
pub fn list_mounts(
    root: &str,
    source: &MountSource,
    read_only: &[String],
    all: bool,
    kubelet_pods_dir: &str,
) -> Vec<Mount> {
    let info = system_mount_info(root, source);
    let pods = kubelet_pods_dir.trim_end_matches('/');
    let kubelet_dir = pods
        .strip_suffix("/pods")
        .filter(|p| !p.is_empty())
        .unwrap_or(pods);
    let mut groups: HashMap<(String, String), Vec<Raw>> = HashMap::new();
    let mut select = |m: Raw| {
        let parent = all.then(|| runtime_parent(&m.mountpoint, pods)).flatten();
        let runtime = parent.is_some() || is_runtime(&m.mountpoint, kubelet_dir);
        let visible = if runtime { all } else { normally_visible(&m) };
        if !visible {
            return None;
        }
        if runtime
            && (PSEUDO.contains(&m.fstype.as_str())
                || matches!(m.fstype.as_str(), "tmpfs" | "shm")
                || (parent.is_some() && !is_storage(&m)))
        {
            let folder = parent.unwrap_or_else(|| {
                if !kubelet_dir.is_empty() && under(&m.mountpoint, kubelet_dir) {
                    return kubelet_dir;
                }
                PUBLIC_RUNTIME_PREFIXES
                    .iter()
                    .copied()
                    .find(|p| under(&m.mountpoint, p))
                    .unwrap_or_else(|| m.mountpoint.rsplit_once('/').map_or("/", |(p, _)| p))
            });
            groups
                .entry((folder.to_owned(), m.fstype.clone()))
                .or_default()
                .push(m);
            return None;
        }
        Some((m, runtime))
    };
    let mut selected: Vec<(Raw, bool)> = Vec::new();
    if info.is_empty() {
        let raws = match &source.table {
            Some(t) => read_table(root, t),
            None => system_table(root),
        };
        selected.extend(raws.into_iter().filter_map(&mut select));
    } else {
        let mut indices = HashMap::new();
        for entry in &info {
            let m = Raw {
                device: entry.device.clone(),
                mountpoint: entry.mountpoint.clone(),
                fstype: entry.fstype.clone(),
            };
            let Some((m, runtime)) = select(m) else {
                continue;
            };
            let remote =
                network_kind(&entry.fstype).map(|_| (entry.fstype.as_str(), entry.device.as_str()));
            let whole = entry.root == "/";
            match indices.entry((entry.dev.as_str(), remote)) {
                std::collections::hash_map::Entry::Vacant(slot) => {
                    slot.insert((selected.len(), whole));
                    selected.push((m, runtime));
                }
                std::collections::hash_map::Entry::Occupied(mut slot) => {
                    let (i, kept_whole) = slot.get_mut();
                    if !*kept_whole
                        && (whole
                            || m.mountpoint.encode_utf16().count()
                                < selected[*i].0.mountpoint.encode_utf16().count())
                    {
                        selected[*i] = (m, runtime);
                        *kept_whole = whole;
                    }
                }
            }
        }
    }

    let mut out = Vec::new();
    for ((parent, fstype), mut members) in groups {
        if members.len() == 1 {
            selected.extend(members.into_iter().map(|m| (m, true)));
            continue;
        }
        members.sort_by(|a, b| a.mountpoint.encode_utf16().cmp(b.mountpoint.encode_utf16()));
        let mut group = Mount {
            device: fstype.clone(),
            read_only: is_read_only(read_only, &parent).then_some(true),
            mountpoint: parent,
            fstype,
            network: false,
            net_kind: None,
            total: 0,
            free: 0,
            used: 0,
            unreachable: None,
            runtime: Some(true),
            group: Some(true),
            count: Some(members.len()),
            sampled: (members.len() > GROUP_SAMPLE_LIMIT).then_some(true),
            identity: None,
        };
        for m in members.into_iter().take(GROUP_SAMPLE_LIMIT) {
            if let Some(Ok(s)) = sizes(&mount_path(root, &m.mountpoint), false, false) {
                group.total = group.total.saturating_add(s.total);
                group.free = group.free.saturating_add(s.free);
                group.used = group.used.saturating_add(s.used);
            }
        }
        out.push(group);
    }
    let has_groups = !out.is_empty();
    for (m, runtime) in selected {
        let kind = network_kind(&m.fstype);
        let identifiable = !PSEUDO.contains(&m.fstype.as_str());
        let real = mount_path(root, &m.mountpoint);
        let base = Mount {
            device: m.device,
            mountpoint: m.mountpoint.clone(),
            fstype: m.fstype,
            network: kind.is_some(),
            net_kind: kind.clone(),
            total: 0,
            free: 0,
            used: 0,
            unreachable: None,
            read_only: is_read_only(read_only, &m.mountpoint).then_some(true),
            runtime: runtime.then_some(true),
            group: None,
            count: None,
            sampled: None,
            identity: None,
        };
        match sizes(&real, kind.is_some(), identifiable) {
            Some(Ok(s)) => out.push(Mount {
                total: s.total,
                free: s.free,
                used: s.used,
                identity: s.identity,
                ..base
            }),
            Some(Err(())) => out.push(Mount {
                unreachable: Some(true),
                ..base
            }),
            // Unreadable local mounts (permission) are skipped; so is a network mount that failed fast.
            None => {}
        }
    }
    out.sort_by(|a, b| {
        collate(&a.mountpoint, &b.mountpoint, false).then_with(|| {
            if has_groups {
                collate(&a.fstype, &b.fstype, false).then_with(|| a.group.cmp(&b.group))
            } else {
                std::cmp::Ordering::Equal
            }
        })
    });
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[allow(clippy::unwrap_used)]
    fn root_layout_includes_nested_mount_changes() {
        let dir = tempfile::tempdir().unwrap();
        let source = MountSource {
            table: Some(dir.path().join("mounts")),
        };
        let table = dir.path().join("mountinfo");
        let root = "1 0 8:1 / / rw - ext4 /dev/data rw\n";
        std::fs::write(&table, root).unwrap();
        let before = FillMountPolicy::read("/", &source, "");
        std::fs::write(
            &table,
            format!("{root}2 1 8:2 / /data/child rw - ext4 /dev/child rw\n"),
        )
        .unwrap();
        let after = before.refresh("/").unwrap();
        assert_ne!(before.layout("/", true), after.layout("/", true));
        assert_eq!(before.layout("/other", true), after.layout("/other", true));
    }

    const HOST: &str =
        "/dev/nvme0n1p2 / ext4 rw 0 0\n/dev/nvme0n1p3 /home ext4 rw 0 0\nproc /proc proc rw 0 0\n";
    const CONTAINER: &str = "overlay / overlay rw 0 0\n/dev/nvme0n1p2 /host ext4 rw 0 0\n/dev/nvme0n1p3 /host/home ext4 rw 0 0\n/dev/nvme0n1p2 /tmp ext4 rw 0 0\n/dev/nvme0n1p2 /var/lib/filedeck ext4 rw 0 0\n";

    fn points(v: &[(String, String, String)]) -> Vec<&str> {
        v.iter().map(|m| m.1.as_str()).collect()
    }

    #[test]
    fn fill_excludes_a_whole_runtime_bind_but_allows_a_separate_data_disk() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        std::fs::write(
            dir.path().join("mountinfo"),
            concat!(
                "1 0 8:1 / / rw - ext4 /dev/a rw\n",
                "2 1 8:1 / /var/lib/docker/alias rw - ext4 /dev/a rw\n",
                "3 1 8:2 / /var/lib/docker/disk rw - ext4 /dev/b rw\n",
            ),
        )?;
        let source = MountSource {
            table: Some(dir.path().join("mounts")),
        };
        let policy = FillMountPolicy::read("/", &source, "");
        assert!(!policy.eligible("/var/lib/docker/alias/child"));
        assert!(policy.eligible("/var/lib/docker/disk/child"));
        assert_eq!(
            policy
                .data_mounts()
                .map(|m| m.mountpoint.as_str())
                .collect::<Vec<_>>(),
            ["/", "/var/lib/docker/disk"]
        );
        Ok(())
    }

    #[test]
    fn host_table() {
        assert_eq!(points(&parse_mounts(HOST)), ["/", "/home"]);
    }

    #[test]
    fn container_table_is_rebased() {
        let m = visible(rebase(parse_table(CONTAINER), "/host"));
        let got: Vec<_> = m
            .iter()
            .map(|x| (x.device.as_str(), x.mountpoint.as_str()))
            .collect();
        assert_eq!(got, [("/dev/nvme0n1p2", "/"), ("/dev/nvme0n1p3", "/home")]);
    }

    #[test]
    fn stacked_mounts_keep_the_last_at_the_first_place() {
        let t = "/dev/a / ext4 rw 0 0\n/dev/b /srv ext4 rw 0 0\n/dev/c /srv xfs rw 0 0\n/dev/a /alias ext4 rw 0 0\n";
        let m = parse_mounts(t);
        assert_eq!(
            m.iter()
                .map(|x| (x.1.as_str(), x.0.as_str(), x.2.as_str()))
                .collect::<Vec<_>>(),
            [
                ("/", "/dev/a", "ext4"),
                ("/srv", "/dev/c", "xfs"),
                ("/alias", "/dev/a", "ext4")
            ]
        );
        assert!(parse_mounts("/dev/a /x ext4 rw 0 0\nproc /x proc rw 0 0\n").is_empty());
    }

    #[test]
    fn public_mounts_choose_one_representative_and_mark_runtime_mounts() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().to_string_lossy();
        let mut info = String::new();
        let mut add = |dev: &str, fs_root: &str, point: &str, fstype: &str, source: &str| {
            std::fs::create_dir_all(dir.path().join(point.trim_start_matches('/')))?;
            let id = info.lines().count() + 100;
            info.push_str(&format!(
                "{id} 1 {dev} {fs_root} {point} rw shared:2 - {fstype} {source} rw\n"
            ));
            Ok::<_, std::io::Error>(())
        };
        add("259:1", "/", "/", "xfs", "/dev/root")?;
        for i in 0..40 {
            add(
                "259:2",
                &format!("/repo-{i}"),
                &format!("/srv/projects/bind-{i}"),
                "xfs",
                "/dev/alias",
            )?;
        }
        add("259:2", "/", "/srv/projects", "xfs", "/dev/projects")?;
        add("259:3", "/sub", "/data/long", "ext4", "/dev/root")?;
        add("259:3", "/sub", "/data", "ext4", "/dev/root")?;
        add("259:4", "/sub", "/alone", "ext4", "/dev/root")?;
        add("0:44", "/", "/a", "fuse.sshfs", "user@a:/")?;
        add("0:44", "/", "/b", "fuse.sshfs", "user@b:/")?;
        add(
            "259:2",
            "/pod",
            "/srv/k3s/kubelet/pods/a/volume",
            "xfs",
            "/dev/projects",
        )?;
        add(
            "259:5",
            "/",
            "/var/lib/containerd/images",
            "ext4",
            "/dev/images",
        )?;
        add(
            "0:45",
            "/",
            "/srv/k3s/kubelet/pods/a/secret",
            "tmpfs",
            "tmpfs",
        )?;
        std::fs::write(dir.path().join("mountinfo"), info)?;
        let source = MountSource {
            table: Some(dir.path().join("mounts")),
        };
        let default = list_mounts(&root, &source, &[], false, "/var/lib/kubelet/pods");
        assert_eq!(
            default
                .iter()
                .map(|m| (m.mountpoint.as_str(), m.runtime))
                .collect::<Vec<_>>(),
            [
                ("/", None),
                ("/a", None),
                ("/alone", None),
                ("/b", None),
                ("/data", None),
                ("/srv/projects", None)
            ]
        );
        let all = list_mounts(&root, &source, &[], true, "/var/lib/kubelet/pods");
        assert_eq!(
            all.iter()
                .filter(|m| m.runtime == Some(true))
                .map(|m| m.mountpoint.as_str())
                .collect::<Vec<_>>(),
            [
                "/srv/k3s/kubelet/pods/a/secret",
                "/var/lib/containerd/images"
            ]
        );
        assert_eq!(all.len(), default.len() + 2);
        Ok(())
    }

    #[test]
    fn runtime_groups_count_all_members_and_sum_only_the_ordered_sample() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().to_string_lossy();
        let pods = "/var/lib/kubelet/pods";
        let table = dir.path().join("mounts");
        let mut lines = Vec::new();
        for i in (0..1000).rev() {
            let point = format!("{pods}/{i:04}/secret");
            lines.push(format!("tmpfs {point} tmpfs rw 0 0"));
            if (1..=64).contains(&i) {
                std::fs::create_dir_all(mount_path(&root, &point))?;
            }
        }
        std::fs::write(&table, lines.join("\n"))?;
        let source = MountSource { table: Some(table) };
        assert!(list_mounts(&root, &source, &[], false, pods).is_empty());
        let start = std::time::Instant::now();
        let mounts = list_mounts(&root, &source, &[], true, pods);
        assert!(start.elapsed() < Duration::from_secs(2));
        let expected = statvfs(dir.path())?;
        let unit = if expected.f_frsize == 0 {
            expected.f_bsize
        } else {
            expected.f_frsize
        };
        assert_eq!(mounts.len(), 1);
        let group = &mounts[0];
        assert_eq!(group.mountpoint, pods);
        assert_eq!(group.device, "tmpfs");
        assert_eq!(group.runtime, Some(true));
        assert_eq!(group.group, Some(true));
        assert_eq!(group.count, Some(1000));
        assert_eq!(group.sampled, Some(true));
        assert_eq!(group.identity, None);
        assert_eq!(group.total, 63 * expected.f_blocks * unit);
        Ok(())
    }

    #[test]
    fn escapes_and_kinds() {
        assert_eq!(
            parse_mounts("/dev/a /my\\040disk ext4 rw 0 0\n")[0].1,
            "/my disk"
        );
        assert_eq!(network_kind("nfs4").as_deref(), Some("NFS"));
        assert_eq!(network_kind("fuse.sshfs").as_deref(), Some("SSHFS"));
        assert_eq!(network_kind("fuse.other").as_deref(), Some("FUSE"));
        assert_eq!(network_kind("fuse").as_deref(), Some("FUSE"));
        assert_eq!(network_kind("ext4"), None);
    }

    #[test]
    fn mac_mount_output() {
        let t = "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)\n\
                 devfs on /dev (devfs, local, nobrowse)\n\
                 /dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)\n\
                 //user@nas on /Volumes/My Share (smbfs, nodev, nosuid, mounted by user)\n";
        let m = parse_mac_mount(t);
        assert_eq!(m.len(), 4);
        assert_eq!(
            m[3],
            (
                "//user@nas".into(),
                "/Volumes/My Share".into(),
                "smbfs".into()
            )
        );
        let v = visible(
            m.into_iter()
                .map(|(device, mountpoint, fstype)| Raw {
                    device,
                    mountpoint,
                    fstype,
                })
                .collect(),
        );
        assert_eq!(v.len(), 3);
    }

    #[test]
    fn read_only_prefixes() {
        let p = vec!["/ro".to_owned()];
        assert!(is_read_only(&p, "/ro"));
        assert!(is_read_only(&p, "/ro/x"));
        assert!(!is_read_only(&p, "/rw"));
        assert!(!is_read_only(&p, "/rock"));
        assert!(is_read_only(&["/".to_owned()], "/anything"));
    }
}
