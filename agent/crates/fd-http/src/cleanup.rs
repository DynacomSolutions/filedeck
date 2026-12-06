use std::cmp::Reverse;
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::Component;
use std::str;

use axum::extract::{RawQuery, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use fd_fs::Root;
#[cfg(any(not(target_os = "linux"), test))]
use rustix::fs::{AtFlags, Stat, statat};
use rustix::fs::{CWD, FileType, Mode, OFlags, fstat, openat};
use serde::Serialize;
use serde_json::Value;
use serde_json::value::RawValue;
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::cleanup_auth::RUN_AS_HEADER;
use crate::{AppState, json_error};

const LOGS: [&str; 4] = [
    "/var/lib/agent-cleanup/events.jsonl",
    "/var/lib/agent-cleanup/events.jsonl.1",
    "/var/lib/agent-cleanup/events.jsonl.2",
    "/var/lib/agent-cleanup/events.jsonl.3",
];
const MAC_LOG: &str = "/Library/Application Support/dynacom-mac-node/logs/cache-gc.log";
const TAIL_BYTES: u64 = 4 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 8192;
const MAX_JSON_DEPTH: i32 = 64;
const MAX_PARSED_LINES: usize = 50_000;
const CLOCK_SKEW_MS: i64 = 5 * 60_000;
const MAC_HEADER: &str = "== image-cache gc";
const DAY_MS: i64 = 86_400_000;
const MAX_LIMIT: usize = 500;
const MAX_SAFE_INT: i64 = (1 << 53) - 1;

#[derive(Debug, Serialize, PartialEq, Eq, PartialOrd, Ord)]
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
    if ts.len() > 35 || !matches!(ts.as_bytes().get(10), Some(b'T' | b't')) {
        return None;
    }
    let clock = ts
        .strip_suffix(['Z', 'z'])
        .or_else(|| ts.strip_suffix("+00:00"))
        .or_else(|| ts.strip_suffix("-00:00"))?;
    if clock.as_bytes().get(17..19) == Some(b"60") {
        return None;
    }
    let (whole, fraction) = clock.split_once('.').unwrap_or((clock, "0"));
    if whole.len() != 19 || fraction.len() > 9 || !digits(fraction) {
        return None;
    }
    let at = OffsetDateTime::parse(ts, &Rfc3339).ok()?;
    i64::try_from(at.unix_timestamp_nanos().div_euclid(1_000_000)).ok()
}

fn safe_bytes(bytes: f64) -> Option<i64> {
    (bytes >= 0.0 && bytes <= MAX_SAFE_INT as f64 && bytes.fract() == 0.0).then_some(bytes as i64)
}

fn json_integer(token: &str) -> Option<i64> {
    let unsigned = token.strip_prefix('-').unwrap_or(token);
    let (significand, exponent) = unsigned.split_once(['e', 'E']).unwrap_or((unsigned, "0"));
    let (integer, fraction) = significand.split_once('.').unwrap_or((significand, ""));
    let digits = [integer, fraction].concat();
    let digits = digits.trim_start_matches('0');
    if digits.is_empty() {
        return Some(0);
    }
    if unsigned != token {
        return None;
    }

    let shift = exponent
        .parse::<i32>()
        .ok()?
        .checked_sub(i32::try_from(fraction.len()).ok()?)?;
    if shift < 0 {
        let end = digits.len().checked_sub(shift.unsigned_abs() as usize)?;
        let (integer, remainder) = digits.split_at(end);
        if remainder.bytes().any(|digit| digit != b'0') {
            return None;
        }
        return whole(integer);
    }
    let scale = 10_i64.checked_pow(shift as u32)?;
    whole(digits)?
        .checked_mul(scale)
        .filter(|&n| n <= MAX_SAFE_INT)
}

fn json_event(line: &str) -> Option<Event> {
    let mut depth = 0;
    let mut in_string = false;
    let mut bytes = line.bytes();
    while let Some(byte) = bytes.next() {
        if in_string {
            match byte {
                b'\\' => {
                    bytes.next();
                }
                b'"' => in_string = false,
                _ => {}
            }
        } else {
            match byte {
                b'"' => in_string = true,
                b'{' | b'[' => {
                    depth += 1;
                    if depth > MAX_JSON_DEPTH {
                        return None;
                    }
                }
                b'}' | b']' => depth -= 1,
                _ => {}
            }
        }
    }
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
        Value::Number(number) => Some(if let Some(integer) = number.as_i64() {
            (0..=MAX_SAFE_INT).contains(&integer).then_some(integer)?
        } else {
            // Read the original token when the parser could not store it as an integer.
            let fields: HashMap<String, &RawValue> = serde_json::from_str(line).ok()?;
            json_integer(fields.get("bytesFreed")?.get())?
        }),
        _ => return None,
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

fn mac_run(line: &str) -> Option<(i64, String)> {
    let header = line.strip_prefix(MAC_HEADER)?;
    let (mode, rest) = header.strip_prefix(' ')?.split_once(' ')?;
    if !matches!(mode, "apply" | "auto") {
        return None;
    }
    let ts = rest.strip_suffix(" ==")?;
    let at = timestamp(ts)?;
    let ts = format!(
        "{}.{:03}Z",
        ts.get(..19)?.to_ascii_uppercase(),
        at.rem_euclid(1000)
    );
    Some((at, ts))
}

fn mac_deletion(deletion: &str) -> Option<(&str, i64)> {
    let (what, size) = deletion.strip_suffix(')')?.rsplit_once(" (")?;
    if what.is_empty() || size.contains(['(', ')']) {
        return None;
    }
    Some((what, size_bytes(size)?))
}

#[cfg(any(not(target_os = "linux"), test))]
fn open_checked_file(
    dir: &impl std::os::fd::AsFd,
    name: &std::ffi::OsStr,
    expected: Stat,
) -> io::Result<File> {
    if FileType::from_raw_mode(expected.st_mode) != FileType::RegularFile {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "not a regular cleanup file",
        ));
    }
    // A device put in place after statat can still have side effects during openat.
    let fd = openat(
        dir,
        name,
        OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NONBLOCK | OFlags::NOFOLLOW | OFlags::NOCTTY,
        Mode::empty(),
    )?;
    let opened = fstat(&fd)?;
    if FileType::from_raw_mode(opened.st_mode) != FileType::RegularFile
        || (
            opened.st_dev,
            opened.st_ino,
            opened.st_uid,
            opened.st_gid,
            opened.st_mode,
        ) != (
            expected.st_dev,
            expected.st_ino,
            expected.st_uid,
            expected.st_gid,
            expected.st_mode,
        )
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "cleanup file changed during open",
        ));
    }
    Ok(File::from(fd))
}

fn open_cleanup_file(root: &Root, log: &str) -> io::Result<File> {
    let directory = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    let mut dir = openat(CWD, "/", directory, Mode::empty())?;
    let absolute = root.path().join(log.trim_start_matches('/'));
    let mut parts = absolute.components().peekable();
    while let Some(part) = parts.next() {
        let Component::Normal(name) = part else {
            if part == Component::RootDir || part == Component::CurDir {
                continue;
            }
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid cleanup path",
            ));
        };
        if parts.peek().is_some() {
            dir = openat(&dir, name, directory, Mode::empty())?;
            continue;
        }
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            let not_regular =
                || io::Error::new(io::ErrorKind::InvalidInput, "not a regular cleanup file");
            // O_PATH pins the entry without opening a device or FIFO for I/O.
            let entry = openat(
                &dir,
                name,
                OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            )?;
            if FileType::from_raw_mode(fstat(&entry)?.st_mode) != FileType::RegularFile {
                return Err(not_regular());
            }
            let fd = openat(
                CWD,
                format!("/proc/self/fd/{}", entry.as_raw_fd()),
                OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NONBLOCK,
                Mode::empty(),
            )?;
            if FileType::from_raw_mode(fstat(&fd)?.st_mode) != FileType::RegularFile {
                return Err(not_regular());
            }
            return Ok(File::from(fd));
        }
        #[cfg(not(target_os = "linux"))]
        {
            // Check the entry relative to the same directory descriptor used for openat.
            let st = statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW)?;
            return open_checked_file(&dir, name, st);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::InvalidInput,
        "missing cleanup file name",
    ))
}

struct Tail {
    bytes: Vec<u8>,
    clipped: bool,
}

fn read_tail(
    root: &Root,
    path: &str,
    seen_files: &mut HashSet<(u64, u64)>,
) -> io::Result<Option<Tail>> {
    let mut file = open_cleanup_file(root, path)?;
    let metadata = file.metadata()?;
    if !seen_files.insert((metadata.dev(), metadata.ino())) {
        return Ok(None);
    }
    let size = metadata.len();
    let start = size.saturating_sub(TAIL_BYTES);
    let len = size - start;
    let mut previous = [0];
    if start > 0 {
        file.seek(SeekFrom::Start(start - 1))?;
        if file.read(&mut previous)? == 0 {
            previous[0] = 0;
        }
    }
    let mut bytes = Vec::with_capacity(len as usize);
    file.take(len).read_to_end(&mut bytes)?;
    let clipped = start > 0 || bytes.len() as u64 != len;
    if start > 0 && previous[0] != b'\n' {
        let first = bytes
            .iter()
            .position(|&b| b == b'\n')
            .map_or(bytes.len(), |i| i + 1);
        bytes.drain(..first);
    }
    Ok(Some(Tail { bytes, clipped }))
}

fn read_recent(
    root: &Root,
    node: String,
    window_start_ms: i64,
    now: i64,
    limit: usize,
    mac: bool,
) -> Report {
    let mut report = Report {
        node,
        window_start_ms,
        events: Vec::new(),
        sources: Vec::new(),
        truncated: false,
        skipped: 0,
    };
    let mut recent = BinaryHeap::with_capacity(limit);
    let mut seen_files = HashSet::new();
    let mut lines = 0;
    for (file_index, path) in LOGS.into_iter().chain(mac.then_some(MAC_LOG)).enumerate() {
        let is_mac = path == MAC_LOG;
        let name = path.rsplit('/').next().unwrap_or(path);
        let disk_path = if mac && !is_mac {
            format!("/private{path}")
        } else {
            path.into()
        };
        let Tail { bytes, clipped } = match read_tail(root, &disk_path, &mut seen_files) {
            Ok(Some(tail)) => tail,
            Ok(None) => {
                report.sources.push(Source {
                    name,
                    available: true,
                    oldest_ts: None,
                    note: Some("same file as an earlier cleanup record"),
                });
                continue;
            }
            Err(error) => {
                let missing = error.kind() == io::ErrorKind::NotFound;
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
        let mut oldest: Option<(i64, String)> = None;
        let mut record = |report: &mut Report, at, order, mut event: Event| {
            if at > now + CLOCK_SKEW_MS {
                report.skipped += 1;
                return;
            }
            if oldest.as_ref().is_none_or(|(time, _)| at <= *time) {
                oldest = Some((at, event.ts.clone()));
            }
            if at >= window_start_ms {
                event.what = event
                    .what
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(512)
                    .collect();
                let candidate = (at, order, event);
                if recent.len() < limit {
                    recent.push(Reverse(candidate));
                } else {
                    report.truncated = true;
                    if let Some(mut oldest) = recent.peek_mut()
                        && candidate > oldest.0
                    {
                        *oldest = Reverse(candidate);
                    }
                }
            }
        };
        // A deletion needs the run header above it in the file.
        let mut pending = Vec::new();
        for (line_index, raw) in bytes.rsplit(|&byte| byte == b'\n').enumerate() {
            let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
            if raw.iter().all(|&byte| matches!(byte, b' ' | b'\t')) {
                continue;
            }
            if lines == MAX_PARSED_LINES {
                report.truncated = true;
                break;
            }
            lines += 1;
            let order = -(line_index as i64) - file_index as i64 * (TAIL_BYTES as i64 + 2);
            let line = (raw.len() <= MAX_LINE_BYTES)
                .then(|| str::from_utf8(raw).ok())
                .flatten();
            if !is_mac {
                match line
                    .and_then(json_event)
                    .and_then(|event| Some((timestamp(&event.ts)?, event)))
                {
                    Some((at, event)) => record(&mut report, at, order, event),
                    None => report.skipped += 1,
                }
            } else if raw.starts_with(b"==") || raw.starts_with(b"freed ") {
                if let Some((at, ts)) = line.and_then(mac_run) {
                    for (order, what, bytes_freed) in pending.drain(..) {
                        record(
                            &mut report,
                            at,
                            order,
                            Event {
                                ts: ts.clone(),
                                source: "mac-cache-gc".into(),
                                what: String::from(what),
                                bytes_freed: Some(bytes_freed),
                            },
                        );
                    }
                } else {
                    report.skipped +=
                        pending.len() + usize::from(raw.starts_with(b"==") || line.is_none());
                    pending.clear();
                }
            } else if let Some(line) = line {
                if let Some(deletion) = line.strip_prefix("deleted ") {
                    if let Some((what, bytes_freed)) = mac_deletion(deletion) {
                        pending.push((order, what, bytes_freed));
                    } else {
                        report.skipped += 1;
                    }
                }
            } else {
                report.skipped += 1;
            }
        }
        report.skipped += pending.len();
        report.sources.push(Source {
            name,
            available: true,
            oldest_ts: oldest.map(|(_, ts)| ts),
            note: is_mac.then_some("sizes are estimates"),
        });
    }
    report.events = recent
        .into_sorted_vec()
        .into_iter()
        .map(|Reverse((_, _, event))| event)
        .collect();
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

pub(crate) async fn recent(
    State(state): State<AppState>,
    RawQuery(raw): RawQuery,
    headers: HeaderMap,
) -> Response {
    let now = fd_store::now_ms();
    let result = tokio::task::spawn_blocking(move || {
        let auth = &state.inner.cleanup_auth;
        let signed = match auth.authorise(&state, &headers, now) {
            Ok(signed) => signed,
            Err(e) => return e.response(),
        };
        if let Some(signed) = &signed
            && signed.probe
        {
            return match auth.ensure_current(signed) {
                Ok(()) => (
                    StatusCode::NO_CONTENT,
                    [
                        (header::CACHE_CONTROL.as_str(), "no-store"),
                        (RUN_AS_HEADER, &signed.proof),
                    ],
                )
                    .into_response(),
                Err(e) => e.response(),
            };
        }
        let Some((since, limit)) = options(raw.as_deref(), now) else {
            return json_error(
                StatusCode::BAD_REQUEST,
                "sinceMs must be a non-negative integer and limit must be a positive integer",
            );
        };
        let report = read_recent(
            &state.inner.fs_root,
            state.inner.node.clone(),
            since,
            now,
            limit,
            cfg!(target_os = "macos"),
        );
        if let Some(signed) = &signed {
            if let Err(e) = auth.ensure_current(signed) {
                return e.response();
            }
            return (
                [
                    (header::CACHE_CONTROL.as_str(), "no-store"),
                    (RUN_AS_HEADER, &signed.proof),
                ],
                axum::Json(report),
            )
                .into_response();
        }
        ([(header::CACHE_CONTROL, "no-store")], axum::Json(report)).into_response()
    });
    result.await.unwrap_or_else(|_| {
        json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "cleanup records unavailable",
        )
    })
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

    const REVERSE: &str =
        include_str!("../../../../server/test/fixtures/cleanup-recent/reverse.jsonl");

    fn write(root: &Path, log: &str, data: impl AsRef<[u8]>) {
        let path = root.join(log.trim_start_matches('/'));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, data).unwrap();
    }

    fn from_fixtures(root: &Path, mac: bool) -> Report {
        let now = timestamp("2026-12-06T12:00:00Z").unwrap();
        let (since, limit) = options(None, now).unwrap();
        read_recent(
            &Root::new(fs::canonicalize(root).unwrap()),
            "fixture".into(),
            since,
            now,
            limit,
            mac,
        )
    }

    #[test]
    fn cleanup_reads_an_inode_once_when_the_active_and_rotated_paths_share_it() {
        let host = tempfile::tempdir().unwrap();
        write(host.path(), LOGS[0], ACTIVE.lines().next().unwrap());
        fs::hard_link(
            host.path().join(LOGS[0].trim_start_matches('/')),
            host.path().join(LOGS[1].trim_start_matches('/')),
        )
        .unwrap();
        let now = timestamp("2026-12-06T12:00:00Z").unwrap();
        let report = read_recent(
            &Root::new(fs::canonicalize(host.path()).unwrap()),
            "fixture".into(),
            0,
            now,
            2,
            false,
        );
        assert_eq!(report.events.len(), 1);
        assert_eq!(report.events[0].what, "/cache/new");
        assert!(!report.truncated);
        assert_eq!(
            report.sources[1].note,
            Some("same file as an earlier cleanup record")
        );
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
        let report = read_recent(
            &Root::new(fs::canonicalize(host.path()).unwrap()),
            "fixture".into(),
            0,
            timestamp("2026-12-06T12:00:00Z").unwrap(),
            1,
            false,
        );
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
    fn cleanup_ignores_50_000_blank_lines_before_the_newest_record() {
        let host = tempfile::tempdir().unwrap();
        let record = REVERSE.lines().last().unwrap();
        write(
            host.path(),
            LOGS[0],
            "\n".repeat(49_999) + " \t\r\n" + record,
        );
        let report = from_fixtures(host.path(), false);
        assert_eq!(report.events.len(), 1);
        assert_eq!(report.events[0].what, "newest");
        assert_eq!(report.skipped, 0);
        assert!(!report.truncated);
    }

    #[test]
    fn cleanup_spends_the_remaining_line_budget_on_the_newest_records_in_a_rotation() {
        let host = tempfile::tempdir().unwrap();
        let (old, _) = REVERSE.split_once('\n').unwrap();
        write(host.path(), LOGS[0], "!\n".repeat(49_998));
        write(
            host.path(),
            LOGS[1],
            format!("{old}\n").repeat(100) + REVERSE,
        );
        let report = from_fixtures(host.path(), false);
        let names: Vec<_> = report.events.iter().map(|e| e.what.as_str()).collect();
        assert_eq!(names, ["newest", "new"]);
        assert_eq!(report.skipped, 49_998);
        assert!(report.truncated);
    }

    #[test]
    fn cleanup_parses_mac_cache_gc_runs() {
        let host = tempfile::tempdir().unwrap();
        let log = format!(
            "{MAC}== image-cache gc apply 2026-12-05T17:20:00Z ==\n\
            == image-cache gc auto 2026-12-05T17:21:00.{}Z ==\n\
            deleted cache.example/after-oversized-header:old (1 MiB)\n",
            "9".repeat(MAX_LINE_BYTES)
        );
        write(host.path(), MAC_LOG, log);
        write(host.path(), &format!("/private{}", LOGS[3]), ROTATIONS[2]);
        let report = from_fixtures(host.path(), true);
        assert!(report.sources[3].available);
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
                    "2026-12-05T17:20:00.123Z",
                    "mac-cache-gc",
                    "cache.example/last:old",
                    Some(1_048_576),
                ),
                (
                    "2026-12-05T17:15:00.000Z",
                    "mac-cache-gc",
                    "cache.example/base:older",
                    Some(13_107_200)
                ),
                (
                    "2026-12-05T15:15:00.000Z",
                    "mac-cache-gc",
                    "cache.example/base:old",
                    Some(1_610_612_736)
                ),
            ]
        );
        assert_eq!(report.skipped, 13);
        assert_eq!(report.sources[4].note, Some("sizes are estimates"));
        assert_eq!(
            report.sources[4].oldest_ts.as_deref(),
            Some("2026-12-05T15:15:00.000Z")
        );
    }

    #[test]
    fn cleanup_refuses_symlinked_files_folders_fifos_and_devices() {
        use std::os::unix::fs::symlink;
        let host = tempfile::tempdir().unwrap();
        let target = host.path().join("decoy");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("events.jsonl"), ACTIVE).unwrap();
        let log = host.path().join(LOGS[0].trim_start_matches('/'));
        let parent = log.parent().unwrap();
        fs::create_dir_all(parent).unwrap();
        let unavailable = || {
            let report = from_fixtures(host.path(), false);
            assert!(report.events.is_empty());
            assert!(!report.sources[0].available);
            assert_eq!(report.sources[0].note, Some("cleanup record unavailable"));
        };
        symlink(target.join("events.jsonl"), &log).unwrap();
        unavailable();
        fs::remove_file(&log).unwrap();
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&log)
                .status()
                .unwrap()
                .success()
        );
        unavailable();
        fs::remove_file(&log).unwrap();
        fs::remove_dir(parent).unwrap();
        symlink(target, parent).unwrap();
        unavailable();
        assert_eq!(
            open_cleanup_file(&Root::new("/"), "/dev/null")
                .unwrap_err()
                .kind(),
            io::ErrorKind::InvalidInput
        );
    }

    #[test]
    fn cleanup_checked_open_refuses_replacements_without_waiting_for_fifo_writer() {
        use std::ffi::OsStr;
        use std::os::unix::fs::{PermissionsExt, symlink};
        use std::sync::mpsc;
        use std::time::Duration;

        let host = tempfile::tempdir().unwrap();
        let name = OsStr::new("events.jsonl");
        let log = host.path().join(name);
        let original = host.path().join("original");
        let dir = File::open(host.path()).unwrap();
        fs::write(&log, ACTIVE).unwrap();
        fs::set_permissions(&log, fs::Permissions::from_mode(0o644)).unwrap();
        let expected = statat(&dir, name, AtFlags::SYMLINK_NOFOLLOW).unwrap();

        fs::set_permissions(&log, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(open_checked_file(&dir, name, expected).is_err());
        fs::set_permissions(&log, fs::Permissions::from_mode(0o644)).unwrap();
        fs::rename(&log, &original).unwrap();

        // A symlink to the original would pass the metadata check if followed.
        symlink(original, &log).unwrap();
        assert!(open_checked_file(&dir, name, expected).is_err());
        fs::remove_file(&log).unwrap();
        assert!(
            std::process::Command::new("mkfifo")
                .arg(&log)
                .status()
                .unwrap()
                .success()
        );
        let (send, recv) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = send.send(open_checked_file(&dir, name, expected));
        });
        let result = recv
            .recv_timeout(Duration::from_secs(2))
            .expect("FIFO open blocked");
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::InvalidInput);
    }

    #[test]
    fn cleanup_accepts_the_shared_utc_grammar_and_skips_future_events() {
        let host = tempfile::tempdir().unwrap();
        let fixture =
            include_str!("../../../../server/test/fixtures/cleanup-recent/timestamps.jsonl");
        write(host.path(), LOGS[0], fixture);
        let report = from_fixtures(host.path(), false);
        assert_eq!(
            report
                .events
                .iter()
                .map(|e| e.what.as_str())
                .collect::<Vec<_>>(),
            [
                "skew limit",
                "lowercase",
                "UTC offset",
                "negative zero offset",
            ]
        );
        assert_eq!(report.skipped, 5);
    }

    #[test]
    fn cleanup_bounds_json_depth_in_the_shared_fixture() {
        let host = tempfile::tempdir().unwrap();
        let records = include_str!("../../../../server/test/fixtures/cleanup-recent/depth.jsonl");
        write(host.path(), LOGS[0], records);
        let report = from_fixtures(host.path(), false);
        assert_eq!(report.events.len(), 1);
        assert_eq!(report.events[0].what, "depth 64");
        assert_eq!(report.skipped, 2);
        assert!(!report.truncated);
    }

    #[test]
    fn cleanup_rejects_lone_surrogates_in_the_shared_fixture() {
        let host = tempfile::tempdir().unwrap();
        let fixture =
            include_str!("../../../../server/test/fixtures/cleanup-recent/surrogates.jsonl");
        write(host.path(), LOGS[0], fixture);
        let report = from_fixtures(host.path(), false);
        assert_eq!(report.skipped, 4);
        assert_eq!(report.events.len(), 1);
        assert_eq!(report.events[0].what, r"🦊 \ud800");
    }

    #[test]
    fn cleanup_checks_exact_integer_byte_counts_and_overflow_in_the_shared_fixture() {
        let host = tempfile::tempdir().unwrap();
        let fixture = include_str!("../../../../server/test/fixtures/cleanup-recent/numbers.jsonl");
        write(host.path(), LOGS[0], fixture);
        let report = from_fixtures(host.path(), false);
        let expected: Value = serde_json::from_str(include_str!(
            "../../../../server/test/fixtures/cleanup-recent/numbers.expected.json"
        ))
        .unwrap();
        let actual = serde_json::json!({ "events": report.events, "skipped": report.skipped });
        assert_eq!(actual, expected);
    }

    #[test]
    fn cleanup_keeps_a_full_line_at_the_tail_boundary_and_at_most_500_events() {
        let host = tempfile::tempdir().unwrap();
        let record = |what: String| serde_json::json!({"ts":"2026-12-06T00:00:00Z","node":"fixture","source":"sweep","what":what,"bytesFreed":20});
        let padded = |records: String| {
            let mut contents = b"prefix\n".to_vec();
            contents.extend(records.as_bytes());
            contents.resize(TAIL_BYTES as usize + b"prefix\n".len(), b'x');
            write(host.path(), LOGS[0], contents);
        };
        let records = (0..501)
            .map(|i| format!("{}\n", record(i.to_string())))
            .collect();
        padded(records);
        let report = from_fixtures(host.path(), false);
        assert_eq!(report.events.len(), 500);
        assert_eq!(report.events[0].what, "500");
        assert_eq!(report.events.last().unwrap().what, "1");
        assert_eq!(report.skipped, 1);
        assert!(report.truncated);

        padded(format!("{}\n", record("boundary".into())));
        let report = from_fixtures(host.path(), false);
        assert_eq!(report.events.len(), 1);
        assert_eq!(report.events[0].what, "boundary");
        assert_eq!(report.skipped, 1);
    }
}
