//! `GET /api/du`, `POST /api/jobs/size` and the job routes.
//!
//! The answers are those of the TypeScript agent (`props.ts`, `archive-routes.ts`). A folder that the change watcher keeps current and
//! that a clean walk has validated is "vouched for": its `du` is answered from the stored rows at once. Without a watcher, a `du` is
//! answered by a job unless the stored rows are asked for (`cachedOnly`, `refresh=auto`).

use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::fs;
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::body::{Body, Bytes};
use axum::extract::{Path as AxPath, RawQuery, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use fd_store::{
    DuCursor, DuEntry, EntryType, PartialView, Row, StoreError, TreePageOptions, clean_virtual,
    now_ms, resolve_read,
};
use serde_json::{Map, Value, json};
use tokio::sync::mpsc;
use tokio::time::Instant;
use tokio_stream::wrappers::ReceiverStream;

use crate::jobs::{JobSnapshot, Origin, State as JobState};
use crate::json_error;
use crate::sizes::{DuOut, DuRun, Sizes, lock};
use crate::state::AppState;
use crate::watching::Watching;

/// A failure with its status.
pub(crate) struct ApiError(u16, String);

impl ApiError {
    fn bad(m: impl Into<String>) -> Self {
        Self(400, m.into())
    }
}

impl From<StoreError> for ApiError {
    fn from(e: StoreError) -> Self {
        Self(e.status_code(), e.client_message())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        json_error(
            StatusCode::from_u16(self.0).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR),
            &self.1,
        )
    }
}

fn leaving() -> ApiError {
    ApiError(503, "this process is shutting down; try again".into())
}

fn unavailable() -> ApiError {
    ApiError(503, "the size store is not available".into())
}

fn sizes_of(state: &AppState) -> Result<Arc<Sizes>, ApiError> {
    state.inner.sizes.clone().ok_or_else(unavailable)
}

/// The first value of each query key, URL-decoded as `URLSearchParams` does.
fn query_map(raw: Option<&str>) -> HashMap<String, String> {
    let mut m = HashMap::new();
    for (k, v) in form_urlencoded::parse(raw.unwrap_or("").as_bytes()) {
        m.entry(k.into_owned()).or_insert_with(|| v.into_owned());
    }
    m
}

/// `Number(text)` as JavaScript reads it, when it is a whole number.
fn js_whole(s: &str) -> Option<i64> {
    let t = s.trim();
    if t.is_empty() {
        return Some(0);
    }
    let f: f64 = t.parse().ok()?;
    #[allow(clippy::cast_possible_truncation)]
    (f.is_finite() && f.fract() == 0.0 && f.abs() < 1e15).then_some(f as i64)
}

fn flag(v: Option<&String>) -> bool {
    v.is_some_and(|s| s == "1")
}

fn top_consumers(
    sizes: &Sizes,
    root: &fd_fs::Root,
    virtual_path: &str,
    stat: &fs::Metadata,
) -> Result<Value, StoreError> {
    let dev = stat.dev() as f64;
    let root_stored = sizes
        .store
        .get(virtual_path)?
        .is_some_and(|row| row.scanned_at > 0 && row.dev == dev && row.ino == stat.ino() as f64);
    const PASSWD_LIMIT: usize = 1024 * 1024;
    let mut passwd = String::new();
    if let Ok(fd) = fd_fs::resolve_read(root, "/etc/passwd").and_then(|r| r.open_read()) {
        let file = fs::File::from(fd);
        if file
            .metadata()
            .is_ok_and(|m| m.is_file() && m.len() <= PASSWD_LIMIT as u64)
            && !file
                .take(PASSWD_LIMIT as u64 + 1)
                .read_to_string(&mut passwd)
                .is_ok_and(|bytes| bytes <= PASSWD_LIMIT)
        {
            passwd.clear();
        }
    }
    let mut names = HashMap::new();
    for (name, uid) in passwd.lines().filter_map(|line| {
        let mut fields = line.split(':');
        let name = fields.next()?;
        let uid = fields.nth(1)?.parse::<u32>().ok()?;
        (!name.starts_with('#')).then_some((name, uid))
    }) {
        names.entry(uid).or_insert(name);
    }
    let to_entry = |row: Row| {
        let stat = fd_fs::resolve_read(root, &row.path)
            .ok()
            .filter(|r| r.virtual_path == row.path)
            .and_then(|r| r.open_dir().ok())
            .and_then(|fd| fs::File::from(fd).metadata().ok());
        let same = stat
            .as_ref()
            .filter(|m| m.dev() as f64 == row.dev && m.ino() as f64 == row.ino);
        let owner = same.map(|m| json!({"uid": m.uid(), "name": names.get(&m.uid())}));
        let stale = same.is_none_or(|m| {
            m.mtime() as f64 * 1000.0 + m.mtime_nsec() as f64 / 1e6 != row.mtime_ms
        }) || !sizes.vouches(&row.path);
        Some(json!({
            "path": row.path, "bytes": row.tot.disk, "scannedAt": row.scanned_at,
            "mtime": row.mtime_ms, "owner": owner, "stale": stale,
        }))
    };
    let (children, truncated) = sizes
        .store
        .largest_stored_children(virtual_path, dev, to_entry)?;
    let (nested, nested_truncated) = match children.first().and_then(|child| child["path"].as_str())
    {
        Some(path) => sizes.store.largest_stored_children(path, dev, to_entry)?,
        None => (Vec::new(), false),
    };
    Ok(json!({
        "state": if root_stored || !children.is_empty() || truncated { "stored" } else { "not stored yet" },
        "children": children, "largestChildChildren": nested, "truncated": truncated || nested_truncated,
    }))
}

fn json_response(status: StatusCode, v: &Value) -> Response {
    (
        status,
        [(header::CONTENT_TYPE, "application/json")],
        v.to_string(),
    )
        .into_response()
}

/// The head of a streamed `du` answer.
struct Head {
    cached: bool,
    watched: bool,
    stale: bool,
    age_ms: Option<i64>,
    refresh_job_id: Option<String>,
    partial: Option<(f64, HashMap<String, String>)>,
    cache_repair: Option<Arc<Watching>>,
}

struct DuView {
    depth: u32,
    all: bool,
    one_file_system: bool,
    mount_source: fd_fs::MountSource,
    page: Option<TreePageOptions>,
}

fn encode_cursor(c: &DuCursor) -> String {
    let bytes = serde_json::to_vec(c).unwrap_or_default();
    URL_SAFE_NO_PAD.encode(bytes)
}

fn decode_cursor(raw: &str, virtual_path: &str, depth: u32) -> Option<DuCursor> {
    if raw.is_empty() || raw.len() > 4096 {
        return None;
    }
    let bytes = URL_SAFE_NO_PAD.decode(raw).ok()?;
    let c: DuCursor = serde_json::from_slice(&bytes).ok()?;
    (c.v == virtual_path && c.d == depth).then_some(c)
}

fn mount_of<'a>(points: &HashSet<String>, virtual_path: &'a str) -> &'a str {
    Path::new(virtual_path)
        .ancestors()
        .filter_map(Path::to_str)
        .find(|p| points.contains(*p))
        .unwrap_or("/")
}

#[derive(serde::Serialize)]
struct MountedEntry<'a> {
    #[serde(flatten)]
    entry: &'a DuEntry,
    mount: &'a str,
}

fn age_of(top: &Row) -> Option<i64> {
    (!top.partial && top.scanned_at != 0).then(|| (now_ms() - top.scanned_at).max(0))
}

type After = Box<dyn FnOnce() -> bool + Send>;

fn missing(e: &std::io::Error) -> bool {
    matches!(
        e.kind(),
        std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
    )
}

/// The answer, streamed from the store as it is read: the agent never holds a whole answer, whatever its size.
/// `{path, cached, watched, entries: [...], truncated, partial?, stale?, error?}`. `recheck` runs after the last entry
/// (stale when it says no). An error after the first byte cannot change the status: it ends the answer with `error`.
fn answer_tree(
    sizes: &Arc<Sizes>,
    virtual_path: String,
    view: DuView,
    head: Head,
    recheck: Option<After>,
) -> Response {
    let (tx, rx) = mpsc::channel::<Result<Bytes, Infallible>>(4);
    let sizes = Arc::clone(sizes);
    tokio::task::spawn_blocking(move || {
        let points = fd_fs::du_mount_points(&sizes.root, &view.mount_source);
        let mut buf = String::new();
        buf.push_str(&format!(
            "{{\"path\":{},\"cached\":{},\"watched\":{},",
            Value::String(virtual_path.clone()),
            head.cached,
            head.watched
        ));
        if let Some(a) = head.age_ms {
            buf.push_str(&format!("\"ageMs\":{a},"));
        }
        if let Some(j) = &head.refresh_job_id {
            buf.push_str(&format!("\"refreshJobId\":{},", Value::String(j.clone())));
        }
        buf.push_str("\"entries\":[");
        let mut first = true;
        let mut gone = false;
        let mut put = |e: DuEntry, buf: &mut String| -> Result<(), StoreError> {
            if !first {
                buf.push(',');
            }
            first = false;
            let mount = if e.kind == EntryType::Mount {
                &e.path
            } else {
                mount_of(&points, &e.path)
            };
            let entry = MountedEntry { entry: &e, mount };
            buf.push_str(&serde_json::to_string(&entry).unwrap_or_default());
            if buf.len() >= 64 * 1024 {
                let b = std::mem::take(buf);
                if tx.blocking_send(Ok(Bytes::from(b))).is_err() {
                    gone = true;
                    return Err(StoreError::Canceled);
                }
            }
            Ok(())
        };
        let mut found = false;
        let mut repairs = HashMap::new();
        let mut probes = 0;
        let policy = sizes.fill_policy();
        let r = {
            let mut sink = buf.clone();
            buf.clear();
            let probe_cap = if view.page.as_ref().is_some_and(|p| p.cursor.is_some()) {
                0
            } else if view.page.is_some() {
                64
            } else {
                1024
            };
            let mut collect = |e: DuEntry| {
                found = true;
                if head.cache_repair.is_some()
                    && probes < probe_cap
                    && !e.partial
                    && matches!(e.kind, EntryType::Dir | EntryType::Mount)
                    && let Some(scanned_at) = e.scanned_at
                {
                    probes += 1;
                    let evidence = fd_store::RepairEvidence {
                        path: e.path.clone(),
                        scanned_at,
                        mount: policy.mount(&e.path).cloned(),
                    };
                    if let Ok(Some(p)) = sizes.store.repair_target(&policy, &evidence) {
                        repairs.insert(p, evidence);
                    }
                }
                put(e, &mut sink)
            };
            let out = if let Some((dev, walks)) = &head.partial {
                sizes.store.partial_tree_each(
                    &virtual_path,
                    PartialView {
                        depth: view.depth,
                        all: view.all,
                        one_file_system: view.one_file_system,
                        dev: *dev,
                        walks,
                    },
                    &mut collect,
                )
            } else {
                sizes.store.tree_each_paged(
                    &virtual_path,
                    view.depth,
                    view.all,
                    view.one_file_system,
                    Some(&policy),
                    view.page.as_ref(),
                    &mut collect,
                )
            };
            buf = sink;
            out
        };
        if gone {
            return;
        }
        let tail: Value = match r {
            Ok(end) if found || view.page.as_ref().is_some_and(|p| p.cursor.is_some()) => {
                let stale = head.stale || !repairs.is_empty() || recheck.is_some_and(|f| !f());
                let mut m = Map::new();
                m.insert("truncated".into(), json!(end.truncated));
                if end.partial {
                    m.insert("partial".into(), json!(true));
                }
                if stale {
                    m.insert("stale".into(), json!(true));
                }
                if let Some((_, walks)) = &head.partial {
                    let mut paths: Vec<_> = walks.keys().collect();
                    paths.sort();
                    m.insert("blockedBy".into(), json!(paths));
                }
                if let Some(c) = end.next_cursor {
                    m.insert("nextCursor".into(), json!(encode_cursor(&c)));
                }
                Value::Object(m)
            }
            Ok(_) => {
                json!({"truncated": true, "error": "the sizes of this folder were removed while the answer was read; ask again"})
            }
            Err(e) => json!({"truncated": true, "error": e.client_message()}),
        };
        let text = tail.to_string();
        buf.push_str("],");
        buf.push_str(&text[1..]);
        let _ = tx.blocking_send(Ok(Bytes::from(buf)));
        if let Some(w) = head.cache_repair
            && !repairs.is_empty()
        {
            w.repair_cached_sizes(repairs);
        }
    });
    let mut res = Response::new(Body::from_stream(ReceiverStream::new(rx)));
    res.headers_mut().insert(
        header::CONTENT_TYPE,
        header::HeaderValue::from_static("application/json; charset=UTF-8"),
    );
    res
}

/// What a finished `du` job's result holds: `{res, read, untrusted}` or, for a joined size job, the result itself.
fn job_result(j: &JobSnapshot) -> (Value, Option<u64>, bool) {
    let r = j.result.clone().unwrap_or(Value::Null);
    let res = r.get("res").cloned().unwrap_or_else(|| r.clone());
    let read = r.get("read").and_then(Value::as_u64);
    let untrusted = r.get("untrusted").and_then(Value::as_bool).unwrap_or(false);
    (res, read, untrusted)
}

/// Removes a `du` request's entry when the request ends (also when the client goes away).
struct RunGuard {
    sizes: Arc<Sizes>,
    key: String,
    run: Arc<DuRun>,
    replay: bool,
    keep: bool,
}

impl Drop for RunGuard {
    fn drop(&mut self) {
        if self.keep {
            return;
        }
        let detached = self.run.detached.load(std::sync::atomic::Ordering::SeqCst);
        if !detached || self.replay {
            let mut runs = lock(&self.sizes.runs);
            if runs
                .get(&self.key)
                .is_some_and(|r| Arc::ptr_eq(r, &self.run))
            {
                runs.remove(&self.key);
            }
        }
    }
}

pub(crate) async fn du(State(state): State<AppState>, RawQuery(raw): RawQuery) -> Response {
    match du_inner(&state, raw.as_deref()).await {
        Ok(r) => r,
        Err(e) => e.into_response(),
    }
}

async fn du_inner(state: &AppState, raw: Option<&str>) -> Result<Response, ApiError> {
    let arrived = Instant::now();
    let sizes = sizes_of(state)?;
    let q = query_map(raw);
    let depth = match q.get("depth") {
        None => 1,
        Some(d) => js_whole(d)
            .filter(|n| (0..=64).contains(n))
            .ok_or_else(|| ApiError::bad("depth must be an integer between 0 and 64"))?,
    };
    let depth = u32::try_from(depth).unwrap_or(1);
    for k in [
        "all",
        "fresh",
        "cachedOnly",
        "children",
        "oneFileSystem",
        "topConsumers",
    ] {
        if let Some(v) = q.get(k)
            && v != "0"
            && v != "1"
        {
            return Err(ApiError::bad(format!("{k} must be 0 or 1")));
        }
    }
    let r = resolve_read(&sizes.root, q.get("path").map_or("/", String::as_str))?;
    let cached_only = flag(q.get("cachedOnly"));
    let stat = match fs::metadata(&r.real) {
        Ok(stat) => Some(stat),
        Err(e) if missing(&e) && cached_only && !flag(q.get("children")) => None,
        Err(e) => return Err(StoreError::from(e).into()),
    };
    if stat.as_ref().is_some_and(|s| !s.is_dir()) {
        return Err(ApiError::bad("not a directory"));
    }
    let all = flag(q.get("all"));
    let fresh = flag(q.get("fresh"));
    let one_file_system = flag(q.get("oneFileSystem"));
    let mut limit = match q.get("limit") {
        None => None,
        Some(l) => {
            let n = js_whole(l)
                .filter(|n| (1..=10_000).contains(n))
                .ok_or_else(|| ApiError::bad("limit must be an integer between 1 and 10000"))?;
            Some(usize::try_from(n).unwrap_or(500))
        }
    };
    let cursor = match q.get("cursor") {
        None => None,
        Some(raw) => {
            let c = decode_cursor(raw, &r.virtual_path, depth)
                .ok_or_else(|| ApiError::bad("invalid cursor"))?;
            if limit.is_none() {
                limit = Some(500);
            }
            Some(c)
        }
    };
    let page = (limit.is_some() || cursor.is_some()).then_some(TreePageOptions { limit, cursor });
    if page.is_some() && (flag(q.get("topConsumers")) || flag(q.get("children"))) {
        return Err(ApiError::bad(
            "limit and cursor cannot be combined with topConsumers or children",
        ));
    }
    let view = DuView {
        depth,
        all,
        one_file_system,
        mount_source: state.inner.mounts.clone(),
        page,
    };
    if let Some(v) = q.get("refresh")
        && v != "auto"
    {
        return Err(ApiError::bad("refresh must be auto"));
    }
    let auto = q.contains_key("refresh");
    if auto && (fresh || flag(q.get("cachedOnly"))) {
        return Err(ApiError::bad(
            "refresh=auto conflicts with fresh and cachedOnly",
        ));
    }
    let virtual_path = r.virtual_path;
    let persistent = sizes.store.persistent();
    let Some(stat) = stat else {
        let Some(top) = sizes.store.tree_top(&virtual_path)? else {
            return Err(ApiError(404, "no such file or directory".into()));
        };
        return Ok(answer_tree(
            &sizes,
            virtual_path,
            view,
            Head {
                cached: persistent,
                watched: false,
                stale: true,
                age_ms: age_of(&top),
                refresh_job_id: None,
                partial: None,
                cache_repair: Some(Arc::clone(&state.inner.watching)),
            },
            None,
        ));
    };

    if flag(q.get("topConsumers")) {
        if !flag(q.get("cachedOnly")) || fresh || all || flag(q.get("children")) {
            return Err(ApiError::bad(
                "topConsumers requires cachedOnly=1 without fresh, all or children",
            ));
        }
        let root = state.inner.fs_root.clone();
        let answer = tokio::task::spawn_blocking(move || {
            if !sizes.store.damaged()
                && let Ok(answer) = top_consumers(&sizes, &root, &virtual_path, &stat)
            {
                return answer;
            }
            json!({"state": "unavailable", "children": [], "largestChildChildren": [], "truncated": false})
        })
        .await
        .map_err(|_| ApiError(500, "internal error".into()))?;
        return Ok(json_response(StatusCode::OK, &answer));
    }

    if flag(q.get("children")) {
        if !flag(q.get("cachedOnly")) || fresh || all {
            return Err(ApiError::bad(
                "children requires cachedOnly=1 without fresh or all",
            ));
        }
        if one_file_system {
            return Err(ApiError::bad("children conflicts with oneFileSystem"));
        }
        let parent = virtual_path.clone();
        let root = state.inner.fs_root.clone();
        let cached = tokio::task::spawn_blocking(move || {
            // The bearer has the agent process's filesystem permissions.
            sizes.store.cached_children(&parent, |child| {
                fd_fs::resolve_read(&root, child)
                    .and_then(|r| r.open_dir())
                    .is_ok()
            })
        })
        .await
        .map_err(|_| ApiError(500, "internal error".into()))??;
        let entries: Vec<_> = cached.entries.into_iter()
            .map(|(path, bytes, scanned_at)| json!({ "path": path, "bytes": bytes, "scannedAt": scanned_at }))
            .collect();
        let mut answer = json!({ "path": virtual_path, "entries": entries });
        if cached.truncated {
            answer["truncated"] = json!(true);
        }
        return Ok(json_response(StatusCode::OK, &answer));
    }
    if one_file_system
        && !fresh
        && let Some(top) = sizes.store.tree_top(&virtual_path)?
        && (top.dev == 0.0 || top.dev != stat.dev() as f64)
    {
        return Err(ApiError(
            409,
            "stored size has no matching device ID; use --fresh to rescan".into(),
        ));
    }

    let running = sizes.jobs.running_scan_paths(cached_only);
    if !running.is_empty() {
        let aliases = fd_fs::scan_aliases(&sizes.root, &view.mount_source);
        let prefix = if virtual_path == "/" {
            "/".to_owned()
        } else {
            format!("{virtual_path}/")
        };
        let walks: HashMap<_, _> = running
            .into_iter()
            .filter(|p| p != &virtual_path)
            .filter_map(|p| {
                aliases(&p)
                    .into_iter()
                    .find(|a| a != &virtual_path && a.starts_with(&prefix))
                    .map(|a| (a, p))
            })
            .collect();
        if !walks.is_empty() {
            let watched = sizes.store.covers(&virtual_path);
            return Ok(answer_tree(
                &sizes,
                virtual_path,
                view,
                Head {
                    cached: persistent,
                    watched,
                    stale: true,
                    age_ms: None,
                    refresh_job_id: None,
                    partial: Some((stat.dev() as f64, walks)),
                    cache_repair: None,
                },
                None,
            ));
        }
    }

    // cachedOnly=1 reads stored rows without a walk lock. It reports stale rows to the idle fill.
    if cached_only {
        let Some(top) = sizes.store.tree_top(&virtual_path)? else {
            return Ok(StatusCode::NO_CONTENT.into_response());
        };
        // `stale: true` unless the store can vouch for the rows (the same test as the fast path below)
        let vouched = !all && sizes.vouches(&virtual_path);
        let covered = sizes.store.covers(&virtual_path);
        let recheck: Option<After> = vouched.then(|| {
            let s2 = Arc::clone(&sizes);
            let vp = virtual_path.clone();
            Box::new(move || s2.vouches(&vp)) as After
        });
        return Ok(answer_tree(
            &sizes,
            virtual_path,
            view,
            Head {
                cached: persistent,
                watched: covered,
                stale: !vouched,
                age_ms: age_of(&top),
                refresh_job_id: None,
                partial: None,
                cache_repair: Some(Arc::clone(&state.inner.watching)),
            },
            recheck,
        ));
    }
    if !fresh {
        let stored = sizes.store.tree_top(&virtual_path)?;
        // Watched, validated by a clean walk since the watcher became ready, and nothing pending or dirty on the folder, below it or above it:
        // answer from the store at once, no job. Checked again after the last entry: a change that arrived meanwhile makes the answer `stale`.
        if !all
            && let Some(top) = &stored
            && sizes.vouches(&virtual_path)
        {
            let s2 = Arc::clone(&sizes);
            let vp = virtual_path.clone();
            return Ok(answer_tree(
                &sizes,
                virtual_path,
                view,
                Head {
                    cached: persistent,
                    watched: true,
                    stale: false,
                    age_ms: age_of(top),
                    refresh_job_id: None,
                    partial: None,
                    cache_repair: None,
                },
                Some(Box::new(move || s2.vouches(&vp))),
            ));
        }
        // refresh=auto and the folder is stored: the stored rows go out now, flagged `stale`. One low-priority scan of this
        // folder is joined or started, and its id is in the answer.
        if auto && let Some(stored) = &stored {
            let mut refresh_job_id = sizes.live_scan(&virtual_path, false).map(|j| j.id);
            if refresh_job_id.is_none()
                && !sizes.stopping()
                && sizes.may_scan()
                && !sizes.live_overlap(&virtual_path)
            {
                sizes.note_refresh_ended();
                if lock(&sizes.refreshing).len() < sizes.refresh_max {
                    let (v, started) =
                        sizes.join_or_start("du", &virtual_path, false, Origin::Cli, None, None);
                    let id = v["id"].as_str().unwrap_or_default().to_owned();
                    if started {
                        lock(&sizes.refreshing).insert(id.clone());
                    }
                    refresh_job_id = Some(id);
                }
            }
            if let Some(id) = &refresh_job_id {
                sizes.jobs.touch(id);
            }
            let watched = sizes.store.covers(&virtual_path);
            return Ok(answer_tree(
                &sizes,
                virtual_path,
                view,
                Head {
                    cached: persistent,
                    watched,
                    stale: true,
                    age_ms: age_of(stored),
                    refresh_job_id,
                    partial: None,
                    cache_repair: None,
                },
                None,
            ));
        }
        // Not vouched for, and this process cannot walk or a scan of another overlapping folder is live (a job here would queue
        // behind it): answer from the stored rows, flagged `stale: true`, and start nothing.
        if (!sizes.may_scan() || sizes.live_overlap(&virtual_path)) && stored.is_some() {
            let watched = sizes.store.covers(&virtual_path);
            return Ok(answer_tree(
                &sizes,
                virtual_path,
                view,
                Head {
                    cached: persistent,
                    watched,
                    stale: true,
                    age_ms: None,
                    refresh_job_id: None,
                    partial: None,
                    cache_repair: None,
                },
                None,
            ));
        }
    }
    let key = [
        virtual_path.as_str(),
        &depth.to_string(),
        &all.to_string(),
        &fresh.to_string(),
    ]
    .join("\0");
    sizes.forget_stale_runs();
    // an identical request joins the scan already running (or the one that got 202 within the last minute)
    let existing = lock(&sizes.runs).get(&key).cloned();
    let snap = existing.as_ref().and_then(|r| sizes.jobs.snapshot(&r.id));
    let replay = existing
        .as_ref()
        .is_some_and(|r| r.detached.load(std::sync::atomic::Ordering::SeqCst))
        && snap.as_ref().is_some_and(|j| j.state == JobState::Done);
    let run: Arc<DuRun> = match (&existing, &snap) {
        (Some(r), Some(j)) if j.state.live() || replay => Arc::clone(r),
        _ => {
            let out: DuOut = Arc::default();
            if sizes.stopping() && sizes.live_scan(&virtual_path, fresh).is_none() {
                return Err(leaving());
            }
            let (v, _) = sizes.join_or_start(
                "du",
                &virtual_path,
                fresh,
                Origin::Cli,
                Some(Arc::clone(&out)),
                None,
            );
            let id = v["id"].as_str().unwrap_or_default().to_owned();
            let r = Arc::new(DuRun {
                id,
                detached: std::sync::atomic::AtomicBool::new(false),
                out,
            });
            lock(&sizes.runs).insert(key.clone(), Arc::clone(&r));
            r
        }
    };
    let mut guard = RunGuard {
        sizes: Arc::clone(&sizes),
        key,
        run: Arc::clone(&run),
        replay,
        keep: false,
    };
    let id = run.id.clone();
    sizes.jobs.touch(&id);
    let deadline = arrived + Duration::from_millis(sizes.du_wait_ms);
    let mut v = loop {
        let Some(j) = sizes.jobs.until_ended(&id, deadline).await else {
            return Err(ApiError(500, "job lost".into()));
        };
        sizes.jobs.touch(&id);
        if !j.state.live() || Instant::now() >= deadline {
            break j;
        }
    };
    if v.state.live() {
        // keep the entry for the repeat request; the job goes on whether or not this client is still there
        run.detached
            .store(true, std::sync::atomic::Ordering::SeqCst);
        return Ok(json_response(
            StatusCode::ACCEPTED,
            &json!({"jobId": id, "state": if v.state == JobState::Running { "running" } else { "queued" }}),
        ));
    }
    // the job may have changed again between the wake and the read
    if let Some(j) = sizes.jobs.snapshot(&id) {
        v = j;
    }
    match v.state {
        JobState::Canceled => {
            return Err(if sizes.stopping() {
                leaving()
            } else {
                ApiError(409, "canceled".into())
            });
        }
        JobState::Failed => {
            let (s, m) = v.error.clone().unwrap_or((500, "failed".into()));
            return Err(ApiError(s, m));
        }
        _ => {}
    }
    let (res, read, untrusted) = job_result(&v);
    let _ = res;
    let mark = sizes.locks.mark();
    let t0 = now_ms();
    if sizes.store.tree_top(&virtual_path)?.is_none() {
        return Err(ApiError(404, "not found".into()));
    }
    let covered = sizes.store.covers(&virtual_path);
    let stale = run
        .out
        .lock()
        .map(|o| o.is_some_and(|(_, u)| u))
        .unwrap_or(false)
        || untrusted
        || (replay
            && ((covered && sizes.store.changes_waiting(&virtual_path))
                || sizes
                    .store
                    .marked_since(&virtual_path, v.started_at.unwrap_or(v.created_at))));
    let read_now = run
        .out
        .lock()
        .ok()
        .and_then(|o| *o)
        .map(|(r, _)| r)
        .or(read);
    let cached = (replay || read_now == Some(0)) && persistent;
    let s2 = Arc::clone(&sizes);
    let vp = virtual_path.clone();
    let response = answer_tree(
        &sizes,
        virtual_path,
        view,
        Head {
            cached,
            watched: covered,
            stale,
            age_ms: None,
            refresh_job_id: None,
            partial: None,
            cache_repair: None,
        },
        Some(Box::new(move || {
            !s2.locks.busy_since(&vp, mark) && !s2.store.marked_since(&vp, t0)
        })),
    );
    guard.keep = false;
    drop(guard);
    Ok(response)
}

pub(crate) async fn size_job(State(state): State<AppState>, body: Body) -> Response {
    match size_job_inner(&state, body).await {
        Ok(r) => r,
        Err(e) => e.into_response(),
    }
}

async fn size_job_inner(state: &AppState, body: Body) -> Result<Response, ApiError> {
    let sizes = sizes_of(state)?;
    let bytes = axum::body::to_bytes(body, 1 << 20)
        .await
        .map_err(|_| ApiError::bad("invalid JSON body"))?;
    let b: Value =
        serde_json::from_slice(&bytes).map_err(|_| ApiError::bad("invalid JSON body"))?;
    let path = b
        .get("path")
        .and_then(Value::as_str)
        .ok_or_else(|| ApiError::bad("path must be a string"))?;
    let asked = format!("/{}", clean_virtual(path)?.join("/"));
    let fresh = b.get("fresh").and_then(Value::as_bool) == Some(true);
    let r = resolve_read(&sizes.root, path)?;
    fs::metadata(&r.real).map_err(StoreError::from)?;
    if sizes.stopping() {
        return Err(leaving());
    }
    // one live size job per path: a second request attaches to it
    let (v, _) = sizes.join_or_start(
        "size",
        &r.virtual_path,
        fresh,
        Origin::Ui,
        None,
        Some(&asked),
    );
    Ok(json_response(StatusCode::ACCEPTED, &v))
}

pub(crate) async fn jobs_list(State(state): State<AppState>) -> Response {
    let jobs = state
        .inner
        .sizes
        .as_ref()
        .map(|s| s.jobs.list())
        .unwrap_or_default();
    json_response(StatusCode::OK, &json!({ "jobs": jobs }))
}

/// `?wait=<seconds>`: a whole number from 0 to 30.
fn job_wait(v: Option<&String>) -> Result<u64, ApiError> {
    let Some(v) = v else { return Ok(0) };
    let bad = || ApiError::bad("wait must be a whole number of seconds from 0 to 30");
    if v.is_empty() || !v.bytes().all(|c| c.is_ascii_digit()) {
        return Err(bad());
    }
    v.parse::<u64>().ok().filter(|n| *n <= 30).ok_or_else(bad)
}

pub(crate) async fn job_get(
    State(state): State<AppState>,
    AxPath(id): AxPath<String>,
    RawQuery(raw): RawQuery,
) -> Response {
    let q = query_map(raw.as_deref());
    let wait = match job_wait(q.get("wait")) {
        Ok(w) => w,
        Err(e) => return e.into_response(),
    };
    let Some(sizes) = state.inner.sizes.clone() else {
        return json_error(StatusCode::NOT_FOUND, "not found");
    };
    sizes.jobs.touch(&id);
    // a client polling a CLI du job keeps it alive; `?wait=<seconds>` holds the answer until the job has ended (a long poll)
    if wait > 0 {
        let deadline = Instant::now() + Duration::from_secs(wait);
        loop {
            let Some(j) = sizes.jobs.until_ended(&id, deadline).await else {
                break;
            };
            sizes.jobs.touch(&id);
            if !j.state.live() || Instant::now() >= deadline {
                break;
            }
        }
    }
    match sizes.jobs.get(&id) {
        Some(v) => json_response(StatusCode::OK, &v),
        None => json_error(StatusCode::NOT_FOUND, "not found"),
    }
}

pub(crate) async fn job_cancel(
    State(state): State<AppState>,
    AxPath(id): AxPath<String>,
) -> Response {
    match state.inner.sizes.as_ref().and_then(|s| s.jobs.cancel(&id)) {
        Some(v) => json_response(StatusCode::OK, &v),
        None => json_error(StatusCode::NOT_FOUND, "not found"),
    }
}

pub(crate) async fn job_dismiss(
    State(state): State<AppState>,
    AxPath(id): AxPath<String>,
) -> Response {
    if state
        .inner
        .sizes
        .as_ref()
        .is_some_and(|s| s.jobs.dismiss(&id))
    {
        json_response(StatusCode::OK, &json!({"ok": true}))
    } else {
        json_error(StatusCode::NOT_FOUND, "not found or still active")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fd_core::Config;

    #[tokio::test]
    #[allow(clippy::unwrap_used)]
    async fn explicit_du_queues_while_an_automatic_ancestor_waits() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().canonicalize().unwrap();
        fs::create_dir_all(path.join("data/child")).unwrap();
        let config = Config::load(
            &|k| match k {
                "FILEDECK_ROOT" => Some(path.to_string_lossy().into_owned()),
                "FILEDECK_INDEX_DIR" => Some(path.join("index").to_string_lossy().into_owned()),
                "FILEDECK_AGENT_TOKEN" => Some("test-agent-token".to_owned()),
                "FILEDECK_DU_WAIT_MS" => Some("0".to_owned()),
                _ => None,
            },
            None,
        )
        .unwrap();
        let state = AppState::new(&config, crate::state::Ready::default());
        let sizes = state.inner.sizes.as_ref().unwrap();
        sizes
            .store
            .scan_read("/data/child", &fd_store::Ctl::default(), true, 0)
            .unwrap();
        let mut held = sizes.locks.request("/data");
        held.ready().await;
        let fill = sizes.start_fill_scan("/data", None, None, None, Arc::default());
        let id = fill["id"].as_str().unwrap();
        assert_eq!(sizes.jobs.snapshot(id).unwrap().state, JobState::Queued);
        let answer = du(
            State(state.clone()),
            RawQuery(Some("path=/data/child".to_owned())),
        )
        .await;
        assert_eq!(answer.status(), StatusCode::ACCEPTED);
        assert_eq!(sizes.jobs.snapshot(id).unwrap().state, JobState::Canceled);
        assert!(sizes.live_scan("/data/child", false).is_some());
    }
}
