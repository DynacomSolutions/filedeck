//! `GET /api/groups`: the storage groups of this node, as the TypeScript agent answers them (`server/src/group-agent.ts`,
//! `group-access.ts`). The rules come from `FILEDECK_GROUPS_FILE`. The totals come from completed rows of the size store:
//! the route starts no scan. The idle fill scans data mounts and any remaining rule paths without a row.

use std::collections::{BTreeMap, HashMap};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::Json;
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use fd_core::Config;
use fd_groups::{
    AgentGroups, DeviceAt, DriveMap, GroupMount, GroupRule, Label, Source, Space, StoredSize,
    describe_apfs, group_mount, group_storage, mount_info_for_root, parse_mount_info,
    restrict_groups, wanted_paths, with_group_paths,
};
use serde_json::Value;
use tokio::sync::Mutex;

use crate::jobs::Origin;
use crate::json_error;
use crate::sizes::Sizes;
use crate::state::AppState;

/// The header in which the hub names the account behind a call, and what the account may see of the groups.
const USER_HEADER: &str = "x-filedeck-user";
/// A reading is reused for this long, so a page that asks often does not read every mount again.
const REUSE: Duration = Duration::from_secs(10);
/// A disk image of the system (a cryptex) is not storage of the owner.
const HIDDEN_FOR_GROUPS: &[&str] = &["/private/var/run/com.apple.security.cryptexd"];
/// How long `diskutil` may take for one device.
const DISKUTIL_LIMIT: Duration = Duration::from_secs(15);

pub(crate) struct Groups {
    rules: Vec<GroupRule>,
    mount_fill: bool,
    node: String,
    root: String,
    proc_mounts: Option<PathBuf>,
    mounts: fd_fs::MountSource,
    sizes: Option<Arc<Sizes>>,
    previous: Mutex<Option<(Instant, Arc<AgentGroups>)>>,
    requests: AtomicU64,
    errors: AtomicU64,
    last_success_ms: AtomicU64,
}

fn unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(0))
}

impl Groups {
    pub(crate) fn new(config: &Config, sizes: Option<Arc<Sizes>>) -> Self {
        Self {
            rules: config.groups.clone(),
            mount_fill: config.mount_fill,
            node: config.node.clone(),
            root: config.root.clone(),
            proc_mounts: config.proc_mounts.clone(),
            mounts: fd_fs::MountSource {
                table: config.proc_mounts.clone(),
            },
            sizes,
            previous: Mutex::new(None),
            requests: AtomicU64::new(0),
            errors: AtomicU64::new(0),
            last_success_ms: AtomicU64::new(0),
        }
    }

    /// The Prometheus lines of the route: counts and the time of the last good reading only.
    pub(crate) fn metrics_text(&self) -> String {
        format!(
            "# HELP filedeck_groups_requests_total Number of requests\n\
             # TYPE filedeck_groups_requests_total counter\n\
             filedeck_groups_requests_total {}\n\
             # HELP filedeck_groups_errors_total Number of failed or incomplete requests\n\
             # TYPE filedeck_groups_errors_total counter\n\
             filedeck_groups_errors_total {}\n\
             # HELP filedeck_groups_last_success_timestamp_seconds Unix time of the last successful request, or 0\n\
             # TYPE filedeck_groups_last_success_timestamp_seconds gauge\n\
             filedeck_groups_last_success_timestamp_seconds {}\n",
            self.requests.load(Ordering::Relaxed),
            self.errors.load(Ordering::Relaxed),
            self.last_success_ms.load(Ordering::Relaxed) / 1000,
        )
    }

    /// One reading of the node, or the one of the last 10 seconds. Requests that overlap share one reading.
    async fn read(self: &Arc<Self>) -> Result<Arc<AgentGroups>, String> {
        let mut slot = self.previous.lock().await;
        if let Some((_, report)) = slot.as_ref().filter(|(at, _)| at.elapsed() < REUSE) {
            return Ok(Arc::clone(report));
        }
        self.requests.fetch_add(1, Ordering::Relaxed);
        let me = Arc::clone(self);
        let report = tokio::task::spawn_blocking(move || me.collect())
            .await
            .map_err(|_| "the reading stopped".to_owned())
            .and_then(|r| r);
        match report {
            Ok(report) => {
                if report.drives.iter().any(|d| d.used_bytes.is_none()) {
                    self.errors.fetch_add(1, Ordering::Relaxed);
                } else {
                    self.last_success_ms.store(unix_ms(), Ordering::Relaxed);
                }
                let report = Arc::new(report);
                *slot = Some((Instant::now(), Arc::clone(&report)));
                Ok(report)
            }
            Err(e) => {
                self.errors.fetch_add(1, Ordering::Relaxed);
                Err(e)
            }
        }
    }

    fn collect(&self) -> Result<AgentGroups, String> {
        let mounts = self.group_mounts()?;
        let source = StoreSource {
            sizes: self.sizes.as_deref(),
            root: &self.root,
        };
        let drives = group_storage(&mounts, &self.rules, &source, &is_storage);
        let labels = self
            .rules
            .iter()
            .filter(|r| !r.labels.is_empty())
            .map(|r| Label {
                name: r.name.clone(),
                matching: r.labels.clone(),
            })
            .collect();
        Ok(AgentGroups {
            node: self.node.clone(),
            drives,
            labels,
        })
    }

    /// The mounts of this machine with the identity of their file systems and their drives.
    fn group_mounts(&self) -> Result<Vec<GroupMount>, String> {
        if cfg!(target_os = "macos") {
            let triples: Vec<(String, String, String)> =
                fd_fs::mount_entries(&self.root, &self.mounts)
                    .into_iter()
                    .filter(|m| !HIDDEN_FOR_GROUPS.iter().any(|h| under(&m.mountpoint, h)))
                    .map(|m| (m.device, m.mountpoint, m.fstype))
                    .collect();
            return Ok(describe_apfs(&triples, &mut run_diskutil));
        }
        let root = self.root.as_str();
        let mut table = None;
        if let Some(p) = &self.proc_mounts {
            let name = p.to_string_lossy();
            let info = name
                .strip_suffix("/mounts")
                .map_or_else(|| name.to_string(), |d| format!("{d}/mountinfo"));
            let found = parse_mount_info(&std::fs::read_to_string(info).unwrap_or_default(), "/");
            if !found.is_empty() {
                table = Some(mount_info_for_root(&found, "/"));
            }
        }
        let table = match table {
            Some(t) => t,
            None => {
                let text = std::fs::read_to_string("/proc/self/mountinfo").unwrap_or_default();
                mount_info_for_root(&parse_mount_info(&text, "/"), root)
            }
        };
        if table.is_empty() {
            return Err("mount table unavailable".to_owned());
        }
        let host_sys = Path::new(root).join("sys");
        let sys = if host_sys.join("class/block").exists() {
            host_sys
        } else {
            PathBuf::from("/sys")
        };
        let mut map = DriveMap::new(sys, Path::new(root).join("dev"));
        Ok(table
            .iter()
            .map(|m| {
                let described = if storage_device(&m.fstype, &m.device) {
                    map.describe(m)
                } else {
                    fd_groups::Described {
                        fs_key: m.dev.clone(),
                        metric_device: None,
                        drives: Vec::new(),
                    }
                };
                group_mount(m, described)
            })
            .collect())
    }
}

fn under(path: &str, prefix: &str) -> bool {
    path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|r| r.starts_with('/'))
}

const VIRTUAL_TYPES: &[&str] = &[
    "tmpfs", "devtmpfs", "ramfs", "proc", "sysfs", "overlay", "squashfs", "autofs",
];

fn storage_device(fstype: &str, device: &str) -> bool {
    !fd_fs::is_network_fs(fstype) && !VIRTUAL_TYPES.contains(&fstype) && device.starts_with("/dev/")
}

fn is_storage(m: &GroupMount) -> bool {
    storage_device(&m.fstype, &m.device)
}

/// `diskutil info -plist <device>`, read only. A call that fails or takes too long gives `None`.
fn run_diskutil(device: &str) -> Option<String> {
    let mut child = Command::new("/usr/sbin/diskutil")
        .args(["info", "-plist", device])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut out = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        std::io::Read::read_to_string(&mut out, &mut text)
            .ok()
            .map(|_| text)
    });
    let started = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                let text = reader.join().ok().flatten();
                return text.filter(|_| status.success());
            }
            Ok(None) if started.elapsed() < DISKUTIL_LIMIT => {
                std::thread::sleep(Duration::from_millis(20))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// The size store, `statvfs` and `stat` as the engine asks for them.
struct StoreSource<'a> {
    sizes: Option<&'a Sizes>,
    root: &'a str,
}

impl StoreSource<'_> {
    fn real(&self, path: &str) -> PathBuf {
        if self.root == "/" {
            PathBuf::from(path)
        } else {
            PathBuf::from(format!("{}{path}", self.root))
        }
    }
}

#[allow(clippy::cast_precision_loss)]
impl Source for StoreSource<'_> {
    fn stored(&self, path: &str) -> Option<StoredSize> {
        let sizes = self.sizes?;
        let row = sizes.store.tree_top(path).ok()??;
        if row.partial || row.scanned_at == 0 {
            return None;
        }
        Some(StoredSize {
            dev: row.dev,
            bytes: row.tot.disk,
            scanned_at: row.scanned_at,
            stale: row.tot.errors > 0 || !sizes.vouches(path),
            errors: row.tot.errors,
            files: row.tot.files,
            links: row.tot.links,
            link_checked: row.tot.link_checked,
        })
    }

    fn space(&self, mountpoint: &str) -> Option<Space> {
        let (total, used) = fd_fs::space_of(&self.real(mountpoint))?;
        Some(Space {
            used: i64::try_from(used).ok()?,
            capacity: i64::try_from(total).ok()?,
        })
    }

    fn device_at(&self, path: &str) -> DeviceAt {
        match std::fs::metadata(self.real(path)) {
            Ok(m) => DeviceAt::Dev(m.dev() as f64),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => DeviceAt::Missing,
            Err(_) => DeviceAt::Unknown,
        }
    }
}

// ---- the account behind a call ----

fn base64url(text: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0u32);
    for c in text.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            b'=' => break,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(u8::try_from((acc >> bits) & 0xff).ok()?);
        }
    }
    Some(out)
}

/// What the hub says about the account behind a call.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum View {
    /// nobody is named (sign-in is off), or the hub asks for the full view (an administrator, the read-only token)
    Full,
    /// the hub asks for the view of an account (`storageView`)
    Account,
    /// a call that carries a name and no storage claim
    Refused,
}

/// This agent has no sign-in, so it cannot check the signature of a claim or what an account may open. It reads the claim only to
/// know what the hub asks for, and it fails closed: an account view never opens a folder.
pub(crate) fn view_of(headers: &HeaderMap) -> View {
    let Some(value) = headers.get(USER_HEADER) else {
        return View::Full;
    };
    let claim = value
        .to_str()
        .ok()
        .and_then(|v| v.split('.').next())
        .and_then(base64url)
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok());
    match claim {
        Some(c) if c.get("storageGroups") == Some(&Value::Bool(true)) => View::Full,
        Some(c) if c.get("storageView") == Some(&Value::Bool(true)) => View::Account,
        _ => View::Refused,
    }
}

pub(crate) async fn groups(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let view = view_of(&headers);
    if view == View::Refused {
        return json_error(StatusCode::FORBIDDEN, "administrators only");
    }
    let g = Arc::clone(&state.inner.groups);
    let Ok(report) = g.read().await else {
        return json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "storage groups unavailable",
        );
    };
    let answer = match view {
        View::Full => with_group_paths(&report, &g.rules),
        // no account's own rights can be checked here: nothing opens, and every group folds into "No access"
        _ => restrict_groups(&report, &g.rules, &|p| vec![false; p.len()]),
    };
    ([(header::CACHE_CONTROL, "no-store")], Json(answer)).into_response()
}

// ---- the groups fill ----

const MAX_REPAIRS: usize = 1024;
const RETRY_DELAY: Duration = Duration::from_secs(60);
const FILL_PAUSE: Duration = Duration::from_millis(25);

#[derive(Default)]
pub(crate) struct CacheRepairs {
    pending: HashMap<String, fd_store::RepairEvidence>,
    failed: HashMap<String, Instant>,
}

impl CacheRepairs {
    pub(crate) fn enqueue(&mut self, paths: HashMap<String, fd_store::RepairEvidence>) -> bool {
        let now = Instant::now();
        self.failed.retain(|_, until| *until > now);
        let mut added = false;
        for (p, evidence) in paths {
            if self.pending.len() >= MAX_REPAIRS {
                break;
            }
            if !self.failed.contains_key(&p) && !self.pending.contains_key(&p) {
                self.pending.insert(p, evidence);
                added = true;
            }
        }
        added
    }

    fn finish(&mut self, p: &str, state: Option<crate::jobs::State>) {
        use crate::jobs::State;
        if state != Some(State::Canceled) {
            self.pending.remove(p);
        }
        if state == Some(State::Failed) {
            if self.failed.len() >= MAX_REPAIRS
                && let Some(oldest) = self
                    .failed
                    .iter()
                    .min_by_key(|(_, until)| *until)
                    .map(|(p, _)| p.clone())
            {
                self.failed.remove(&oldest);
            }
            self.failed
                .insert(p.to_owned(), Instant::now() + RETRY_DELAY);
        }
    }
}

/// Keep a cursor over the mount table and one active job. The walker discovers children as it reads them.
pub(crate) fn start_fill(state: &AppState) {
    let g = Arc::clone(&state.inner.groups);
    let watching = Arc::clone(&state.inner.watching);
    let Some(sizes) = g.sizes.clone() else { return };
    if !sizes.may_scan() {
        return;
    }
    tokio::spawn(async move {
        let mut rules_pending = !g.rules.is_empty();
        let mut reload = g.mount_fill;
        let mut known = BTreeMap::new();
        let mut pending = BTreeMap::new();
        loop {
            if !wait_for_idle(&sizes).await {
                return;
            }
            tokio::time::sleep(FILL_PAUSE).await;
            if sizes.jobs.live_count() != 0 {
                continue;
            }
            reload |= g.mount_fill && watching.mount_reload.swap(false, Ordering::AcqRel);
            if reload {
                reload = false;
                let me = Arc::clone(&sizes);
                if let Ok(next) = tokio::task::spawn_blocking(move || {
                    me.fill_policy()
                        .data_mounts()
                        .map(|m| (m.mountpoint.clone(), m.clone()))
                        .collect::<BTreeMap<_, _>>()
                })
                .await
                {
                    pending.retain(|p, _| next.contains_key(p));
                    for (p, mount) in &next {
                        if known.get(p) != Some(mount) {
                            pending.insert(p.clone(), mount.clone());
                        }
                    }
                    known = next;
                }
            }
            if sizes.jobs.live_count() != 0 {
                continue;
            }
            let repair = crate::sizes::lock(&watching.cache_repairs)
                .pending
                .iter()
                .next()
                .map(|(p, e)| (p.clone(), e.clone()));
            let target = if let Some((p, e)) = repair.clone() {
                Some((p, None, Some(e)))
            } else {
                pending
                    .first_key_value()
                    .map(|(p, m)| (p.clone(), Some(m.clone()), None))
            };
            if let Some((p, mount, evidence)) = target {
                let job = sizes.start_fill_scan(&p, mount, evidence);
                let mut state = None;
                if let Some(id) = job["id"].as_str() {
                    wait_for_end(&sizes, id).await;
                    state = sizes.jobs.snapshot(id).map(|j| j.state);
                }
                if repair.is_some() {
                    crate::sizes::lock(&watching.cache_repairs).finish(&p, state);
                } else if state != Some(crate::jobs::State::Canceled) {
                    pending.remove(&p);
                }
                continue;
            }
            if rules_pending {
                rules_pending = false;
                let me = Arc::clone(&g);
                if let Ok(wanted) = tokio::task::spawn_blocking(move || {
                    wanted_paths(&me.group_mounts().unwrap_or_default(), &me.rules)
                })
                .await
                {
                    fill(&sizes, &g.root, wanted).await;
                }
            }
            let changed = sizes.jobs.changed().notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if sizes.stopping() {
                return;
            }
            tokio::select! {
                () = watching.mount_changed.notified() => {},
                () = watching.repair_changed.notified() => {},
                () = changed => {},
            }
        }
    });
}

async fn wait_for_idle(sizes: &Sizes) -> bool {
    loop {
        let n = sizes.jobs.changed().notified();
        tokio::pin!(n);
        n.as_mut().enable();
        if sizes.stopping() {
            return false;
        }
        if sizes.jobs.live_count() == 0 {
            return true;
        }
        n.await;
    }
}

async fn wait_for_end(sizes: &Sizes, id: &str) {
    loop {
        let n = sizes.jobs.changed().notified();
        tokio::pin!(n);
        n.as_mut().enable();
        if sizes.stopping() || !sizes.jobs.snapshot(id).is_some_and(|j| j.state.live()) {
            return;
        }
        n.await;
    }
}

fn has_row(sizes: &Sizes, path: &str) -> bool {
    sizes
        .store
        .get(path)
        .ok()
        .flatten()
        .is_some_and(|r| r.scanned_at != 0)
}

async fn fill(sizes: &Arc<Sizes>, root: &str, wanted: Vec<String>) {
    let source = StoreSource { sizes: None, root };
    for path in wanted {
        if !wait_for_idle(sizes).await {
            return;
        }
        if has_row(sizes, &path) || !matches!(source.device_at(&path), DeviceAt::Dev(_)) {
            continue;
        }
        let (job, _) = sizes.join_or_start("size", &path, false, Origin::Groups, None, None);
        let Some(id) = job.get("id").and_then(Value::as_str).map(str::to_owned) else {
            continue;
        };
        wait_for_end(sizes, &id).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    #[test]
    fn cache_repairs_keep_active_keys_and_back_off_after_failure() {
        use crate::jobs::State;
        let mut queue = CacheRepairs::default();
        let evidence = fd_store::RepairEvidence {
            path: "/disk".into(),
            scanned_at: 1,
            mount: None,
        };
        let request = || HashMap::from([("/disk".into(), evidence.clone())]);
        assert!(queue.enqueue(request()));
        assert!(!queue.enqueue(request()));
        queue.finish("/disk", Some(State::Canceled));
        assert!(!queue.enqueue(request()));
        queue.finish("/disk", Some(State::Failed));
        assert!(!queue.enqueue(request()));
        queue.failed.insert("/disk".into(), Instant::now());
        assert!(queue.enqueue(request()));
        queue.finish("/disk", Some(State::Done));
        assert!(queue.pending.is_empty());
    }

    fn claim(json: &str) -> HeaderMap {
        // base64url without padding, as the hub writes it
        const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        let mut s = String::new();
        for chunk in json.as_bytes().chunks(3) {
            let n =
                chunk.iter().fold(0u32, |a, b| (a << 8) | u32::from(*b)) << (8 * (3 - chunk.len()));
            for i in 0..=chunk.len() {
                s.push(A[((n >> (18 - 6 * i)) & 63) as usize] as char);
            }
        }
        let mut h = HeaderMap::new();
        h.insert(
            USER_HEADER,
            HeaderValue::from_str(&format!("{s}.sig")).unwrap(),
        );
        h
    }

    #[test]
    fn base64url_reads_what_the_hub_writes() {
        assert_eq!(base64url("aGk").unwrap(), b"hi");
        assert_eq!(base64url("aGk=").unwrap(), b"hi");
        assert_eq!(base64url("_-8").unwrap(), [0xff, 0xef]);
        assert!(base64url("a b").is_none());
    }

    #[test]
    fn the_claim_decides_the_view() {
        assert_eq!(view_of(&HeaderMap::new()), View::Full);
        assert_eq!(
            view_of(&claim(
                r#"{"kind":"sys","name":"a","epoch":1,"iat":1,"storageGroups":true}"#
            )),
            View::Full
        );
        assert_eq!(
            view_of(&claim(
                r#"{"kind":"virt","name":"a","epoch":1,"iat":1,"storageView":true}"#
            )),
            View::Account
        );
        assert_eq!(
            view_of(&claim(r#"{"kind":"sys","name":"a","epoch":1,"iat":1}"#)),
            View::Refused
        );
        assert_eq!(view_of(&claim(r#"{"storageGroups":"yes"}"#)), View::Refused);
        let mut junk = HeaderMap::new();
        junk.insert(USER_HEADER, HeaderValue::from_static("%%%.x"));
        assert_eq!(view_of(&junk), View::Refused);
    }

    #[test]
    fn hidden_mounts_and_storage_devices() {
        assert!(under(
            "/private/var/run/com.apple.security.cryptexd/mnt/x",
            HIDDEN_FOR_GROUPS[0]
        ));
        assert!(!under(
            "/private/var/run/com.apple.security.cryptexdx",
            HIDDEN_FOR_GROUPS[0]
        ));
        assert!(storage_device("apfs", "/dev/disk3s5"));
        assert!(!storage_device("nfs", "/dev/x"));
        assert!(!storage_device("tmpfs", "/dev/shm"));
        assert!(!storage_device("autofs", "map auto_home"));
    }
}
