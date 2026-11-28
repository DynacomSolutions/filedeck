//! `GET /api/node-status`, `GET /api/v1/changes` and `GET /api/events`: what the node watches, the change stream, and the live folder feed.

use std::collections::BTreeSet;
use std::convert::Infallible;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::{Body, Bytes};
use axum::extract::{RawQuery, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use fd_events::{Transport, filter_from_pairs, now_ms};
use fd_store::resolve_read;
use fd_watch::{WatchKind, WatchStatus};
use serde_json::{Value, json};
use tokio::sync::{Notify, mpsc};
use tokio_stream::wrappers::ReceiverStream;

use crate::json_error;
use crate::state::AppState;

const SNAPSHOT_MS: u128 = 10_000;

/// The snapshot that `node-status` answers for up to ten seconds.
#[derive(Default)]
pub(crate) struct Snapshot(Mutex<Option<(Instant, Bytes)>>);

fn read_status(state: &AppState) -> Value {
    let i = &state.inner;
    let entries = fd_fs::mount_entries(&i.root, &i.mounts);
    let mounts: Vec<String> = entries.iter().map(|m| m.mountpoint.clone()).collect();
    let watch: Option<WatchStatus> = i.watching.status();
    let mut paths: BTreeSet<String> = BTreeSet::new();
    paths.insert("/".to_owned());
    paths.extend(mounts.iter().cloned());
    if let Some(w) = &watch {
        paths.extend(w.coverage.iter().map(|c| c.path.clone()));
    }
    let store = i.sizes.as_ref().map(|s| &s.store);
    let available = store.is_some_and(|s| s.persistent());
    let damaged = store.is_some_and(|s| s.damaged());
    let mut roots = Vec::new();
    for p in &paths {
        // Indexed rows only: this request never walks a folder or starts a job.
        let row = store.and_then(|s| s.tree_top(p).ok().flatten());
        let complete = row
            .as_ref()
            .is_some_and(|r| !r.partial && r.scanned_at > 0 && r.tot.errors == 0);
        let scanned = row
            .as_ref()
            .filter(|r| !r.partial && r.scanned_at > 0)
            .map(|r| r.scanned_at);
        let state_name = if row.is_none() {
            if available { "missing" } else { "unknown" }
        } else if !complete {
            "partial"
        } else if store.is_some_and(|s| s.vouches(p)) {
            "current"
        } else {
            "stale"
        };
        roots.push(
            json!({"path": p, "scannedAt": scanned, "fullScan": complete, "state": state_name}),
        );
    }
    let backlog = store.map_or(0, |s| s.pending_count());
    let native = cfg!(target_os = "macos");
    let kind = |k: WatchKind| {
        if k == WatchKind::Native {
            "native"
        } else {
            "fanotify"
        }
    };
    let watcher = match &watch {
        Some(w) => {
            let coverage: Vec<Value> = w
                .coverage
                .iter()
                .map(|c| json!({"path": c.path, "state": if c.watched { "watched" } else { "unwatched" }}))
                .collect();
            json!({
                "kind": kind(w.kind), "running": w.running, "ready": w.ready, "mounts": w.mounts, "watched": w.watched,
                "covered": w.covered, "unsupported": w.unsupported, "aliases": w.aliases, "unwatched": w.unwatched,
                "excluded": w.excluded, "backlog": backlog, "lostEvents": w.lost_events,
                "unresolved": if w.kind == WatchKind::Native { Value::Null } else { json!(0) },
                "unwatchedPaths": if w.running { json!(i.watching.bus.unwatched_paths()) } else { json!([]) },
                "coverage": coverage,
            })
        }
        None => {
            let coverage: Vec<Value> = mounts
                .iter()
                .map(|m| json!({"path": m, "state": "unwatched"}))
                .collect();
            json!({
                "kind": if native { "native" } else { "fanotify" }, "running": false, "ready": false, "mounts": mounts.len(),
                "watched": 0, "covered": 0, "unsupported": 0, "aliases": 0, "unwatched": mounts.len(), "excluded": 0,
                "backlog": backlog, "lostEvents": 0, "unresolved": if native { Value::Null } else { json!(0) },
                "unwatchedPaths": [], "coverage": coverage,
            })
        }
    };
    let j = i.watching.bus.journal_status();
    let sub = i.watching.bus.subscribers();
    json!({
        "sampledAt": now_ms(),
        "sizeStore": {"available": available, "damaged": damaged},
        "roots": roots,
        "watcher": watcher,
        "journal": {
            "serving": j.serving,
            "epoch": j.serving.then_some(j.epoch.clone()),
            "oldestCursor": j.oldest_cursor,
            "newestCursor": j.newest_cursor,
            "oldestAgeMs": j.oldest_age_ms,
            "bytes": j.bytes,
            "subscribers": {"socket": sub[0], "http": sub[1], "internal": sub[2]},
            "lagMs": i.watching.bus.lag_ms(),
            "overflows": i.watching.bus.overflows(),
            "dropped": i.watching.bus.dropped_lagged(),
        },
    })
}

pub(crate) async fn node_status(State(state): State<AppState>) -> Response {
    {
        let c = state
            .inner
            .snapshot
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((at, body)) = c.as_ref()
            && at.elapsed().as_millis() < SNAPSHOT_MS
        {
            return json_ok(body.clone());
        }
    }
    let s = state.clone();
    let Ok(v) = tokio::task::spawn_blocking(move || read_status(&s)).await else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "internal error");
    };
    let body = Bytes::from(v.to_string());
    *state
        .inner
        .snapshot
        .0
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner) = Some((Instant::now(), body.clone()));
    json_ok(body)
}

fn json_ok(body: Bytes) -> Response {
    (
        [
            (header::CONTENT_TYPE, "application/json"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        body,
    )
        .into_response()
}

fn pairs(raw: Option<&str>) -> Vec<(String, String)> {
    form_urlencoded::parse(raw.unwrap_or("").as_bytes())
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect()
}

pub(crate) async fn changes(State(state): State<AppState>, RawQuery(raw): RawQuery) -> Response {
    let q = pairs(raw.as_deref());
    let filter = match filter_from_pairs(&q) {
        Ok(f) => f,
        Err(e) => return json_error(status_of(e.status), &e.message),
    };
    let since = q.iter().find(|(k, _)| k == "since").map(|(_, v)| v.clone());
    let bus = Arc::clone(&state.inner.watching.bus);
    let sub = match bus.subscribe(filter, since.as_deref(), Transport::Http) {
        Ok(s) => s,
        Err(e) => return json_error(status_of(e.status), &e.message),
    };
    let (tx, rx) = mpsc::channel::<Result<Bytes, Infallible>>(4);
    tokio::spawn(async move {
        loop {
            tokio::select! {
                batch = sub.next() => {
                    let Some(batch) = batch else { break };
                    let mut out = Vec::new();
                    for b in &batch {
                        out.extend_from_slice(b);
                    }
                    if tx.send(Ok(Bytes::from(out))).await.is_err() {
                        break;
                    }
                }
                // the client went away
                () = tx.closed() => break,
            }
        }
        sub.close();
    });
    (
        [
            (header::CONTENT_TYPE, "application/x-ndjson"),
            (header::CACHE_CONTROL, "no-store"),
            (header::HeaderName::from_static("x-accel-buffering"), "no"),
        ],
        Body::from_stream(ReceiverStream::new(rx)),
    )
        .into_response()
}

fn status_of(s: u16) -> StatusCode {
    StatusCode::from_u16(s).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR)
}

fn sse(event: &str, data: &str) -> Bytes {
    Bytes::from(format!("event: {event}\ndata: {data}\n\n"))
}

/// `GET /api/events?path=`: one `change` event for each burst of changes in the folder (debounced 250 ms), `ping` after 25 s of silence.
/// The folder is followed through the event bus while the watcher covers it. The stream ends when the watcher stops, so the client asks again.
pub(crate) async fn live_events(
    State(state): State<AppState>,
    RawQuery(raw): RawQuery,
) -> Response {
    let q = pairs(raw.as_deref());
    let path = q
        .iter()
        .find(|(k, _)| k == "path")
        .map_or("/", |(_, v)| v.as_str());
    let dir = match resolve_read(&state.inner.root, path) {
        Ok(d) => d,
        Err(e) => return json_error(status_of(e.status_code()), &e.client_message()),
    };
    let virtual_path = dir.virtual_path;
    let w = Arc::clone(&state.inner.watching);
    let covered = w.bus.ready()
        && w.core()
            .is_some_and(|c| fd_store::WatchView::covers(&*c, &virtual_path));
    let (tx, rx) = mpsc::channel::<Result<Bytes, Infallible>>(4);
    tokio::spawn(async move {
        if !covered {
            let _ = tx
                .send(Ok(sse("error", "no change watcher covers this folder")))
                .await;
            return;
        }
        let n = Arc::new(Notify::new());
        let _handle = w.feed.watch(&virtual_path, Arc::clone(&n));
        if tx.send(Ok(sse("ready", &virtual_path))).await.is_err() {
            return;
        }
        loop {
            tokio::select! {
                () = n.notified() => {
                    if !w.bus.ready() {
                        break;
                    }
                    // one change for the burst
                    tokio::time::sleep(Duration::from_millis(250)).await;
                    let _ = tokio::time::timeout(Duration::ZERO, n.notified()).await;
                    if !w.bus.ready() {
                        break;
                    }
                    if tx.send(Ok(sse("change", &virtual_path))).await.is_err() {
                        break;
                    }
                }
                () = tokio::time::sleep(Duration::from_secs(25)) => {
                    if tx.send(Ok(sse("ping", ""))).await.is_err() {
                        break;
                    }
                }
                () = tx.closed() => break,
            }
        }
    });
    (
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-cache"),
            (header::CONNECTION, "keep-alive"),
        ],
        Body::from_stream(ReceiverStream::new(rx)),
    )
        .into_response()
}
