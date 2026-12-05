use std::io::{Read, Seek, SeekFrom};
use std::str;

use axum::extract::{RawQuery, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use fd_fs::{Root, open_file};
use serde::Serialize;
use serde_json::Value;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::{AppState, json_error};

const LOGS: [&str; 4] = [
    "/var/lib/agent-cleanup/events.jsonl",
    "/var/lib/agent-cleanup/events.jsonl.1",
    "/var/lib/agent-cleanup/events.jsonl.2",
    "/var/lib/agent-cleanup/events.jsonl.3",
];
const MAC_LOG: &str = "/Library/Application Support/dynacom-mac-node/logs/cache-gc.log";
const TAIL_BYTES: u64 = 4 * 1024 * 1024;
const DAY_MS: i64 = 86_400_000;
const MAX_LIMIT: usize = 500;
const MAX_SAFE_INT: i64 = (1 << 53) - 1;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    ts: String,
    source: String,
    what: String,
    bytes_freed: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Source {
    name: &'static str,
    available: bool,
    oldest_ts: Option<String>,
    note: Option<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    node: String,
    window_start_ms: i64,
    events: Vec<Event>,
    sources: Vec<Source>,
    truncated: bool,
    skipped: usize,
}

fn timestamp(ts: &str) -> Option<i64> {
    // Match the UTC forms and millisecond resolution of the TypeScript reader.
    if !matches!(ts.as_bytes().last(), Some(b'Z' | b'z'))
        && !ts.ends_with("+00:00")
        && !ts.ends_with("-00:00")
    {
        return None;
    }
    if ts.as_bytes().get(17..19) == Some(b"60") {
        return None;
    }
    let at = OffsetDateTime::parse(ts, &Rfc3339).ok()?;
    i64::try_from(at.unix_timestamp_nanos().div_euclid(1_000_000)).ok()
}

fn safe_bytes(bytes: f64) -> Option<i64> {
    (bytes >= 0.0 && bytes <= MAX_SAFE_INT as f64 && bytes.fract() == 0.0).then_some(bytes as i64)
}

fn json_event(line: &str) -> Option<Event> {
    let value: Value = serde_json::from_str(line).ok()?;
    value.get("node")?.as_str()?;
    let source = value.get("source")?.as_str()?;
    if !matches!(
        source,
        "sweep" | "podsweep" | "exit-cleanup" | "gentle-rm" | "journal" | "image-gc"
    ) {
        return None;
    }
    let bytes_freed = match value.get("bytesFreed")? {
        Value::Null => None,
        n => Some(safe_bytes(n.as_f64()?)?),
    };
    Some(Event {
        ts: value.get("ts")?.as_str()?.into(),
        source: source.into(),
        what: value.get("what")?.as_str()?.into(),
        bytes_freed,
    })
}

fn size_bytes(text: &str) -> Option<i64> {
    let (number, unit) = text.split_once(' ')?;
    let (whole, fraction) = number.split_once('.').unwrap_or((number, "0"));
    if !digits(whole) || !digits(fraction) {
        return None;
    }
    let scale = match unit {
        "B" => 1,
        "KiB" => 1024_i64,
        "MiB" => 1024_i64.pow(2),
        "GiB" => 1024_i64.pow(3),
        "TiB" => 1024_i64.pow(4),
        "KB" => 1000_i64,
        "MB" => 1000_i64.pow(2),
        "GB" => 1000_i64.pow(3),
        "TB" => 1000_i64.pow(4),
        _ => return None,
    };
    safe_bytes((number.parse::<f64>().ok()? * scale as f64).round())
}

// None means malformed. Some(None) means a valid line without a deletion.
fn mac_event<'a>(line: &'a str, run: &mut Option<&'a str>) -> Option<Option<Event>> {
    if let Some(header) = line.strip_prefix("== image-cache gc ") {
        *run = None;
        let (mode, rest) = header.split_once(' ')?;
        if !matches!(mode, "apply" | "auto") {
            return None;
        }
        let ts = rest.strip_suffix(" ==")?;
        timestamp(ts)?;
        *run = Some(ts);
        return Some(None);
    }
    if line.starts_with("freed ") {
        *run = None;
    }
    let Some(deletion) = line.strip_prefix("deleted ") else {
        return Some(None);
    };
    let ts = (*run)?;
    let (what, size) = deletion.strip_suffix(')')?.rsplit_once(" (")?;
    if what.is_empty() || size.contains(['(', ')']) {
        return None;
    }
    Some(Some(Event {
        ts: ts.into(),
        source: "mac-cache-gc".into(),
        what: what.into(),
        bytes_freed: size_bytes(size),
    }))
}

// On error, true means that the file is absent.
fn read_tail(root: &Root, path: &str) -> Result<(Vec<u8>, bool), bool> {
    let opened = open_file(root, path).map_err(|error| error.status == 404)?;
    let start = opened.size.saturating_sub(TAIL_BYTES);
    let len = opened.size - start;
    let mut file = opened.file;
    file.seek(SeekFrom::Start(start)).map_err(|_| false)?;
    let mut bytes = Vec::new();
    file.take(len).read_to_end(&mut bytes).map_err(|_| false)?;
    let clipped = start > 0 || bytes.len() as u64 != len;
    if start > 0 {
        // Discard the first line when the tail starts inside the file.
        let first = bytes
            .iter()
            .position(|&b| b == b'\n')
            .map_or(bytes.len(), |i| i + 1);
        bytes.drain(..first);
    }
    Ok((bytes, clipped))
}

fn read_recent(root: &Root, node: String, window_start_ms: i64, limit: usize, mac: bool) -> Report {
    let mut report = Report {
        node,
        window_start_ms,
        events: Vec::new(),
        sources: Vec::new(),
        truncated: false,
        skipped: 0,
    };
    let mut recent = Vec::new();
    for path in LOGS.into_iter().chain(mac.then_some(MAC_LOG)) {
        let is_mac = path == MAC_LOG;
        let name = path.rsplit('/').next().unwrap_or(path);
        let (bytes, clipped) = match read_tail(root, path) {
            Ok(tail) => tail,
            Err(missing) => {
                let note = if missing {
                    "no cleanup record"
                } else {
                    "cleanup record unavailable"
                };
                report.sources.push(Source {
                    name,
                    available: false,
                    oldest_ts: None,
                    note: Some(note),
                });
                report.truncated |= !missing;
                continue;
            }
        };
        report.truncated |= clipped;
        let mut in_window = Vec::new();
        let mut oldest: Option<(i64, String)> = None;
        let mut run = None;
        for raw in bytes.split_inclusive(|&byte| byte == b'\n') {
            let raw = raw.strip_suffix(b"\n").unwrap_or(raw);
            let line = str::from_utf8(raw.strip_suffix(b"\r").unwrap_or(raw)).ok();
            let event = line.and_then(|s| {
                if is_mac {
                    mac_event(s, &mut run)
                } else {
                    json_event(s).map(Some)
                }
            });
            let Some(event) = event else {
                report.skipped += 1;
                continue;
            };
            let Some(mut event) = event else { continue };
            let Some(at) = timestamp(&event.ts) else {
                report.skipped += 1;
                continue;
            };
            if oldest.as_ref().is_none_or(|(time, _)| at < *time) {
                oldest = Some((at, event.ts.clone()));
            }
            if at >= window_start_ms {
                event.what = event
                    .what
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(512)
                    .collect();
                in_window.push((at, event));
            }
        }
        report.sources.push(Source {
            name,
            available: true,
            oldest_ts: oldest.map(|(_, ts)| ts),
            note: is_mac.then_some("sizes are estimates"),
        });
        // Later lines come first when several events have the same timestamp.
        recent.extend(in_window.into_iter().rev());
        recent.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
        report.truncated |= recent.len() > limit;
        recent.truncate(limit);
    }
    report.events = recent.into_iter().map(|(_, event)| event).collect();
    report
}

fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn whole(s: &str) -> Option<i64> {
    digits(s)
        .then(|| s.parse::<i64>().ok())
        .flatten()
        .filter(|&n| n <= MAX_SAFE_INT)
}

fn options(raw: Option<&str>, now: i64) -> Option<(i64, usize)> {
    let args: Vec<_> = form_urlencoded::parse(raw.unwrap_or_default().as_bytes()).collect();
    let get = |name| {
        args.iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_ref())
    };
    let since = get("sinceMs").map_or(Some(now - DAY_MS), whole)?;
    let limit = get("limit").map_or(Some(MAX_LIMIT as i64), whole)?;
    (limit > 0).then_some((since, limit.min(MAX_LIMIT as i64) as usize))
}

pub(crate) async fn recent(State(state): State<AppState>, RawQuery(raw): RawQuery) -> Response {
    let Some((since, limit)) = options(raw.as_deref(), fd_store::now_ms()) else {
        return json_error(
            StatusCode::BAD_REQUEST,
            "sinceMs must be a non-negative integer and limit must be a positive integer",
        );
    };
    let read = tokio::task::spawn_blocking(move || {
        read_recent(
            &state.inner.fs_root,
            state.inner.node.clone(),
            since,
            limit,
            cfg!(target_os = "macos"),
        )
    });
    match read.await {
        Ok(report) => ([(header::CACHE_CONTROL, "no-store")], axum::Json(report)).into_response(),
        Err(_) => json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "cleanup records unavailable",
        ),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;
    use std::fs;
    use std::path::Path;

    const ACTIVE: &str =
        include_str!("../../../../server/test/fixtures/cleanup-recent/events.jsonl");
    const ROTATIONS: [&str; 3] = [
        include_str!("../../../../server/test/fixtures/cleanup-recent/events.jsonl.1"),
        include_str!("../../../../server/test/fixtures/cleanup-recent/events.jsonl.2"),
        include_str!("../../../../server/test/fixtures/cleanup-recent/events.jsonl.3"),
    ];
    const MAC: &str = include_str!("../../../../server/test/fixtures/cleanup-recent/cache-gc.log");

    fn write(root: &Path, log: &str, data: impl AsRef<[u8]>) {
        let path = root.join(log.trim_start_matches('/'));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, data).unwrap();
    }

    fn from_fixtures(root: &Path, mac: bool) -> Report {
        let now = timestamp("2026-12-06T12:00:00Z").unwrap();
        let (since, limit) = options(None, now).unwrap();
        read_recent(&Root::new(root), "fixture".into(), since, limit, mac)
    }

    #[test]
    fn cleanup_reads_rotations_skips_bad_lines_and_defaults_to_24_hours() {
        let host = tempfile::tempdir().unwrap();
        for (log, contents) in LOGS
            .into_iter()
            .zip(std::iter::once(ACTIVE).chain(ROTATIONS))
        {
            write(host.path(), log, contents);
        }
        let report = from_fixtures(host.path(), false);
        assert_eq!(
            report.window_start_ms,
            timestamp("2026-12-05T12:00:00Z").unwrap()
        );
        assert_eq!(
            report
                .events
                .iter()
                .map(|event| event.what.as_str())
                .collect::<Vec<_>>(),
            [
                "newest",
                "/cache/new",
                "/rotate-1",
                "/window-start",
                "/rotate-2"
            ]
        );
        assert_eq!(
            report
                .events
                .iter()
                .map(|e| e.bytes_freed)
                .collect::<Vec<_>>(),
            [None, Some(25), Some(0), Some(1024), Some(0)]
        );
        assert_eq!(
            report.sources.iter().map(|s| s.name).collect::<Vec<_>>(),
            [
                "events.jsonl",
                "events.jsonl.1",
                "events.jsonl.2",
                "events.jsonl.3"
            ]
        );
        assert_eq!(
            report.sources[3].oldest_ts.as_deref(),
            Some("2026-12-05T11:59:59.999Z")
        );
        assert_eq!(report.skipped, 3);
        assert!(!report.truncated);
        let report = read_recent(&Root::new(host.path()), "fixture".into(), 0, 1, false);
        assert_eq!(report.events.len(), 1);
        assert_eq!(report.events[0].what, "newest");
        assert!(report.truncated);
        assert_eq!(options(Some("sinceMs=0&limit=1000"), 0), Some((0, 500)));
    }

    #[test]
    fn cleanup_reads_only_the_bounded_tail_and_sanitises_unicode_paths() {
        let host = tempfile::tempdir().unwrap();
        let mut contents = ACTIVE.as_bytes().to_vec();
        contents.extend(std::iter::repeat_n(b'x', TAIL_BYTES as usize));
        contents.push(b'\n');
        let long = serde_json::json!({"ts":"2026-12-06T00:00:00Z","node":"fixture","source":"sweep",
            "what":format!("\n{}", "🦊".repeat(513)),"bytesFreed":20});
        contents.extend(long.to_string().as_bytes());
        contents.push(b'\n');
        write(host.path(), LOGS[0], contents);
        let report = from_fixtures(host.path(), false);
        assert_eq!(report.events.len(), 1);
        assert_eq!(report.events[0].what, "🦊".repeat(512));
        assert_eq!(report.skipped, 0);
        assert!(report.truncated);
        assert!(
            report.sources[1..]
                .iter()
                .all(|s| !s.available && s.note == Some("no cleanup record"))
        );
    }

    #[test]
    fn cleanup_parses_mac_cache_gc_runs() {
        let host = tempfile::tempdir().unwrap();
        write(host.path(), MAC_LOG, MAC);
        let report = from_fixtures(host.path(), true);
        let events: Vec<_> = report
            .events
            .iter()
            .map(|e| {
                (
                    e.ts.as_str(),
                    e.source.as_str(),
                    e.what.as_str(),
                    e.bytes_freed,
                )
            })
            .collect();
        assert_eq!(
            events,
            [
                (
                    "2026-12-05T17:15:00Z",
                    "mac-cache-gc",
                    "cache.example/base:older",
                    Some(13_107_200)
                ),
                (
                    "2026-12-05T15:15:00Z",
                    "mac-cache-gc",
                    "cache.example/other:old",
                    None
                ),
                (
                    "2026-12-05T15:15:00Z",
                    "mac-cache-gc",
                    "cache.example/base:old",
                    Some(1_610_612_736)
                ),
            ]
        );
        assert_eq!(report.skipped, 1);
        assert_eq!(report.sources[4].note, Some("sizes are estimates"));
        assert_eq!(
            report.sources[4].oldest_ts.as_deref(),
            Some("2026-12-05T15:15:00Z")
        );
    }
}
