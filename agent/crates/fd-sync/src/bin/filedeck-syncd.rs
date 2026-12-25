//! `filedeck-syncd`: shadow/observe daemon and manifest CLI for FileDeck sync
//! (RFC 0001 §3, §6, §7.1; Momento `mo-3f8c8k`).
//!
//! All subcommands are strictly read-only with respect to synced folders:
//! no file is ever created, modified, or deleted inside any watched root.

use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::os::unix::fs::FileTypeExt;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};

use fd_sync::manifest::{Manifest, build_manifest, diff_manifests};
use fd_sync::metrics::SyncMetrics;
use fd_sync::policy::is_default_ignored;
use fd_sync::reader::{ApplyStats, WatchedFolder, apply_event_line, consume_stream};
use fd_sync::stat_cache::{EntryKind, StatCache, SyncError};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream, UnixStream};
use tokio::sync::watch;

const USAGE: &str = "\
usage:
  filedeck-syncd manifest --folder-id <id> --root <path> [--output <file>] [--exclude <name>...]
  filedeck-syncd compare <left.json> <right.json> [--json]
  filedeck-syncd observe --node <id> --state-dir <dir> --folder <id>=<path> [--folder ...]
                         [--events-socket <path>] [--metrics-addr <host:port>] [--exclude <name>...]
  filedeck-syncd --help | -h";

const DEFAULT_EXCLUDES: &[&str] = &[
    ".stfolder",
    ".stignore",
    ".stversions",
    ".filedeck-sync",
    ".filedeck-trash",
    "node_modules",
    "target",
    "cargo-target",
];

const MAX_HTTP_REQUEST_BYTES: usize = 16 * 1024;
const MAX_HTTP_HEADERS: usize = 64;

#[derive(Debug, PartialEq, Eq)]
enum Command {
    Help,
    Manifest(ManifestArgs),
    Compare(CompareArgs),
    Observe(ObserveArgs),
}

#[derive(Debug, PartialEq, Eq)]
struct ManifestArgs {
    folder_id: String,
    root: PathBuf,
    output: Option<PathBuf>,
    excludes: Vec<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct CompareArgs {
    left: PathBuf,
    right: PathBuf,
    json: bool,
}

#[derive(Debug, PartialEq, Eq)]
struct ObserveArgs {
    node: String,
    state_dir: PathBuf,
    folders: Vec<WatchedFolderArg>,
    events_socket: Option<PathBuf>,
    metrics_addr: Option<String>,
    excludes: Vec<String>,
}

#[derive(Debug, PartialEq, Eq)]
struct WatchedFolderArg {
    id: String,
    root: PathBuf,
}

fn next_value(it: &mut std::slice::Iter<'_, String>, flag: &str) -> Result<String, String> {
    it.next()
        .cloned()
        .ok_or_else(|| format!("{flag} requires a value"))
}

fn parse_folder_spec(spec: &str) -> Result<WatchedFolderArg, String> {
    let Some((id, path)) = spec.split_once('=') else {
        return Err(format!("--folder expects <id>=<path>, got {spec:?}"));
    };
    if id.is_empty() || path.is_empty() {
        return Err(format!(
            "--folder expects non-empty <id>=<path>, got {spec:?}"
        ));
    }
    Ok(WatchedFolderArg {
        id: id.to_owned(),
        root: PathBuf::from(path),
    })
}

fn parse_args(args: &[String]) -> Result<Command, String> {
    let Some((first, rest)) = args.split_first() else {
        return Err(format!("missing subcommand\n{USAGE}"));
    };
    match first.as_str() {
        "--help" | "-h" | "help" => Ok(Command::Help),
        "manifest" => parse_manifest_args(rest).map(Command::Manifest),
        "compare" => parse_compare_args(rest).map(Command::Compare),
        "observe" => parse_observe_args(rest).map(Command::Observe),
        other => Err(format!("unknown subcommand {other:?}\n{USAGE}")),
    }
}

fn parse_manifest_args(args: &[String]) -> Result<ManifestArgs, String> {
    let mut folder_id: Option<String> = None;
    let mut root: Option<PathBuf> = None;
    let mut output: Option<PathBuf> = None;
    let mut excludes: Vec<String> = Vec::new();

    let mut it = args.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--folder-id" => folder_id = Some(next_value(&mut it, "--folder-id")?),
            "--root" => root = Some(PathBuf::from(next_value(&mut it, "--root")?)),
            "--output" => output = Some(PathBuf::from(next_value(&mut it, "--output")?)),
            "--exclude" => excludes.push(next_value(&mut it, "--exclude")?),
            other => return Err(format!("unknown argument for manifest: {other:?}\n{USAGE}")),
        }
    }

    let folder_id = folder_id.ok_or_else(|| "manifest requires --folder-id".to_owned())?;
    if folder_id.is_empty() {
        return Err("--folder-id must not be empty".to_owned());
    }
    let root = root.ok_or_else(|| "manifest requires --root".to_owned())?;

    Ok(ManifestArgs {
        folder_id,
        root,
        output,
        excludes,
    })
}

fn parse_compare_args(args: &[String]) -> Result<CompareArgs, String> {
    let mut positional: Vec<PathBuf> = Vec::new();
    let mut json = false;

    for arg in args {
        match arg.as_str() {
            "--json" => json = true,
            s if s.starts_with('-') => {
                return Err(format!("unknown argument for compare: {s:?}\n{USAGE}"));
            }
            _ => positional.push(PathBuf::from(arg)),
        }
    }

    if positional.len() != 2 {
        return Err(format!(
            "compare requires exactly two manifest files (<left.json> <right.json>)\n{USAGE}"
        ));
    }
    let mut it = positional.into_iter();
    let left = it
        .next()
        .ok_or_else(|| "missing left manifest path".to_owned())?;
    let right = it
        .next()
        .ok_or_else(|| "missing right manifest path".to_owned())?;

    Ok(CompareArgs { left, right, json })
}

fn parse_observe_args(args: &[String]) -> Result<ObserveArgs, String> {
    let mut node: Option<String> = None;
    let mut state_dir: Option<PathBuf> = None;
    let mut folders: Vec<WatchedFolderArg> = Vec::new();
    let mut events_socket: Option<PathBuf> = None;
    let mut metrics_addr: Option<String> = None;
    let mut excludes: Vec<String> = Vec::new();

    let mut it = args.iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--node" => node = Some(next_value(&mut it, "--node")?),
            "--state-dir" => state_dir = Some(PathBuf::from(next_value(&mut it, "--state-dir")?)),
            "--folder" => folders.push(parse_folder_spec(&next_value(&mut it, "--folder")?)?),
            "--events-socket" => {
                events_socket = Some(PathBuf::from(next_value(&mut it, "--events-socket")?));
            }
            "--metrics-addr" => metrics_addr = Some(next_value(&mut it, "--metrics-addr")?),
            "--exclude" => excludes.push(next_value(&mut it, "--exclude")?),
            other => return Err(format!("unknown argument for observe: {other:?}\n{USAGE}")),
        }
    }

    let node = node.ok_or_else(|| "observe requires --node".to_owned())?;
    if node.is_empty() {
        return Err("--node must not be empty".to_owned());
    }
    let state_dir = state_dir.ok_or_else(|| "observe requires --state-dir".to_owned())?;
    if folders.is_empty() {
        return Err("observe requires at least one --folder <id>=<path>".to_owned());
    }

    Ok(ObserveArgs {
        node,
        state_dir,
        folders,
        events_socket,
        metrics_addr,
        excludes,
    })
}

fn build_exclude_set(extra: &[String]) -> HashSet<String> {
    let mut set: HashSet<String> = DEFAULT_EXCLUDES.iter().map(|s| (*s).to_owned()).collect();
    for item in extra {
        if !item.is_empty() {
            set.insert(item.clone());
        }
    }
    set
}

fn is_excluded(rel_path: &str, name: &str, excludes: &HashSet<String>) -> bool {
    excludes.contains(name) || excludes.contains(rel_path) || is_default_ignored(rel_path)
}

/// Walks `root` strictly read-only, calling `cache.apply_lstat` for each
/// non-excluded entry and skipping excluded directories without recursing.
fn scan_folder_readonly(
    cache: &StatCache,
    folder_id: &str,
    root: &Path,
    excludes: &HashSet<String>,
) -> Result<usize, SyncError> {
    let mut stack: Vec<(PathBuf, String)> = vec![(root.to_path_buf(), String::new())];
    let mut count = 0usize;

    while let Some((dir, rel_dir)) = stack.pop() {
        let rd = fs::read_dir(&dir)?;
        let mut children: Vec<(String, PathBuf)> = Vec::new();
        for item in rd {
            let item = item?;
            let name = item.file_name().to_string_lossy().into_owned();
            children.push((name, item.path()));
        }
        children.sort_by(|a, b| a.0.cmp(&b.0));

        for (name, child_path) in children {
            let child_rel = if rel_dir.is_empty() {
                name.clone()
            } else {
                format!("{rel_dir}/{name}")
            };
            if is_excluded(&child_rel, &name, excludes) {
                continue;
            }
            if let Some(entry) = cache.apply_lstat(folder_id, root, &child_rel)? {
                count += 1;
                if entry.kind == EntryKind::Dir {
                    stack.push((child_path, entry.rel_path));
                }
            }
        }
    }

    Ok(count)
}

fn run_manifest(args: &ManifestArgs) -> Result<(), String> {
    let meta = fs::metadata(&args.root)
        .map_err(|e| format!("cannot access root {}: {e}", args.root.display()))?;
    if !meta.is_dir() {
        return Err(format!("root {} is not a directory", args.root.display()));
    }

    let excludes = build_exclude_set(&args.excludes);
    let cache =
        StatCache::open_in_memory().map_err(|e| format!("failed to open stat cache: {e}"))?;
    scan_folder_readonly(&cache, &args.folder_id, &args.root, &excludes)
        .map_err(|e| format!("failed to scan {}: {e}", args.root.display()))?;
    let entries = cache
        .list_folder(&args.folder_id)
        .map_err(|e| format!("failed to list folder {}: {e}", args.folder_id))?;
    let manifest = build_manifest(&args.folder_id, &entries);
    let json = serde_json::to_string_pretty(&manifest)
        .map_err(|e| format!("failed to serialize manifest: {e}"))?;

    if let Some(out_path) = &args.output {
        if let Some(parent) = out_path.parent()
            && !parent.as_os_str().is_empty()
        {
            fs::create_dir_all(parent).map_err(|e| {
                format!(
                    "failed to create output directory {}: {e}",
                    parent.display()
                )
            })?;
        }
        fs::write(out_path, format!("{json}\n"))
            .map_err(|e| format!("failed to write {}: {e}", out_path.display()))?;
    } else {
        let mut stdout = std::io::stdout().lock();
        writeln!(stdout, "{json}").map_err(|e| format!("failed to write stdout: {e}"))?;
    }

    Ok(())
}

fn read_manifest(path: &Path) -> Result<Manifest, String> {
    let text = fs::read_to_string(path)
        .map_err(|e| format!("failed to read manifest {}: {e}", path.display()))?;
    serde_json::from_str(&text)
        .map_err(|e| format!("failed to parse manifest {}: {e}", path.display()))
}

fn run_compare(args: &CompareArgs) -> Result<ExitCode, String> {
    let left = read_manifest(&args.left)?;
    let right = read_manifest(&args.right)?;
    let diff = diff_manifests(&left, &right);

    if args.json {
        let json = serde_json::to_string_pretty(&diff)
            .map_err(|e| format!("failed to serialize diff: {e}"))?;
        let mut stdout = std::io::stdout().lock();
        writeln!(stdout, "{json}").map_err(|e| format!("failed to write stdout: {e}"))?;
    } else if diff.equal {
        println!(
            "EQUAL: folder {} (root_hash={}, {} entries)",
            left.folder,
            left.root_hash,
            left.entries.len()
        );
    } else {
        println!("DIFF: {} vs {}", left.folder, right.folder);
        println!("  left root_hash:  {}", left.root_hash);
        println!("  right root_hash: {}", right.root_hash);
        if !diff.only_left.is_empty() {
            println!("  only_left ({}):", diff.only_left.len());
            for p in &diff.only_left {
                println!("    - {p}");
            }
        }
        if !diff.only_right.is_empty() {
            println!("  only_right ({}):", diff.only_right.len());
            for p in &diff.only_right {
                println!("    + {p}");
            }
        }
        if !diff.changed.is_empty() {
            println!("  changed ({}):", diff.changed.len());
            for p in &diff.changed {
                println!("    ~ {p}");
            }
        }
    }

    if diff.equal {
        Ok(ExitCode::SUCCESS)
    } else {
        Ok(ExitCode::from(2))
    }
}

async fn shutdown_signal() {
    use tokio::signal::unix::{SignalKind, signal};
    let (Ok(mut term), Ok(mut int)) = (
        signal(SignalKind::terminate()),
        signal(SignalKind::interrupt()),
    ) else {
        std::future::pending::<()>().await;
        return;
    };
    tokio::select! {
        _ = term.recv() => {},
        _ = int.recv() => {},
    }
}

fn parse_http_path(request_line: &str) -> Option<&str> {
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?;
    if method != "GET" && method != "HEAD" {
        return None;
    }
    let target = parts.next()?;
    Some(target.split('?').next().unwrap_or(target))
}

async fn handle_http_conn(
    mut stream: TcpStream,
    metrics: Arc<RwLock<SyncMetrics>>,
    ready: Arc<AtomicBool>,
) {
    let mut reader = BufReader::new(&mut stream);
    let mut request_line = String::new();
    let Ok(n) = reader.read_line(&mut request_line).await else {
        return;
    };
    if n == 0 || n > MAX_HTTP_REQUEST_BYTES {
        return;
    }

    let mut total_bytes = n;
    let mut header_count = 0usize;
    let mut line = String::new();
    loop {
        line.clear();
        let Ok(read) = reader.read_line(&mut line).await else {
            return;
        };
        if read == 0 {
            break;
        }
        total_bytes += read;
        header_count += 1;
        if total_bytes > MAX_HTTP_REQUEST_BYTES || header_count > MAX_HTTP_HEADERS {
            let resp = "HTTP/1.1 431 Request Header Fields Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(resp.as_bytes()).await;
            return;
        }
        if line == "\r\n" || line == "\n" {
            break;
        }
    }

    let is_head = request_line.starts_with("HEAD ");
    let (status, content_type, body) = match parse_http_path(&request_line) {
        Some("/healthz") => ("200 OK", "text/plain; charset=utf-8", "ok\n".to_owned()),
        Some("/readyz") => {
            if ready.load(Ordering::Acquire) {
                ("200 OK", "text/plain; charset=utf-8", "ready\n".to_owned())
            } else {
                (
                    "503 Service Unavailable",
                    "text/plain; charset=utf-8",
                    "starting\n".to_owned(),
                )
            }
        }
        Some("/metrics") => {
            let rendered = metrics
                .read()
                .map(|m| m.render_prometheus())
                .unwrap_or_default();
            (
                "200 OK",
                "text/plain; version=0.0.4; charset=utf-8",
                rendered,
            )
        }
        Some(_) => (
            "404 Not Found",
            "text/plain; charset=utf-8",
            "not found\n".to_owned(),
        ),
        None => (
            "405 Method Not Allowed",
            "text/plain; charset=utf-8",
            "method not allowed\n".to_owned(),
        ),
    };

    let header = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(header.as_bytes()).await;
    if !is_head {
        let _ = stream.write_all(body.as_bytes()).await;
    }
    let _ = stream.shutdown().await;
}

async fn serve_metrics(
    listener: TcpListener,
    metrics: Arc<RwLock<SyncMetrics>>,
    ready: Arc<AtomicBool>,
    mut shutdown: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _)) => {
                        let m = Arc::clone(&metrics);
                        let r = Arc::clone(&ready);
                        tokio::spawn(async move {
                            handle_http_conn(stream, m, r).await;
                        });
                    }
                    Err(e) => {
                        eprintln!("filedeck-syncd: metrics accept error: {e}");
                    }
                }
            }
            _ = shutdown.changed() => {
                break;
            }
        }
    }
}

async fn consume_events_source(
    path: &Path,
    cache: &StatCache,
    node: &str,
    folders: &[WatchedFolder],
) -> Result<ApplyStats, String> {
    if path.as_os_str() == "-" {
        let (tx, mut rx) = tokio::sync::mpsc::channel::<Result<String, String>>(64);
        std::thread::spawn(move || {
            use std::io::BufRead;
            let mut stdin = std::io::stdin().lock();
            let mut line = String::new();
            loop {
                line.clear();
                match stdin.read_line(&mut line) {
                    Ok(0) => break,
                    Ok(_) => {
                        if tx.blocking_send(Ok(line.clone())).is_err() {
                            break;
                        }
                    }
                    Err(e) => {
                        let _ = tx.blocking_send(Err(e.to_string()));
                        break;
                    }
                }
            }
        });
        let mut total = ApplyStats::default();
        while let Some(item) = rx.recv().await {
            let line = item.map_err(|e| format!("failed to read stdin event stream: {e}"))?;
            let s = apply_event_line(cache, node, folders, &line)
                .map_err(|e| format!("failed to consume stdin event stream: {e}"))?;
            total.events_processed += s.events_processed;
            total.lstats += s.lstats;
            total.targeted_checks += s.targeted_checks;
        }
        return Ok(total);
    }

    let meta = fs::symlink_metadata(path)
        .map_err(|e| format!("cannot access events source {}: {e}", path.display()))?;
    if meta.file_type().is_socket() {
        let stream = UnixStream::connect(path)
            .await
            .map_err(|e| format!("failed to connect to socket {}: {e}", path.display()))?;
        let reader = BufReader::new(stream);
        consume_stream(reader, cache, node, folders)
            .await
            .map_err(|e| format!("failed to consume socket event stream: {e}"))
    } else {
        let file = tokio::fs::File::open(path)
            .await
            .map_err(|e| format!("failed to open events file {}: {e}", path.display()))?;
        let reader = BufReader::new(file);
        consume_stream(reader, cache, node, folders)
            .await
            .map_err(|e| format!("failed to consume file event stream: {e}"))
    }
}

fn record_stream_stats(
    metrics: &Arc<RwLock<SyncMetrics>>,
    node: &str,
    folders: &[WatchedFolder],
    stats: &ApplyStats,
) {
    if let Ok(mut m) = metrics.write() {
        *m.events_total
            .entry((node.to_owned(), "*".to_owned(), "stream".to_owned()))
            .or_insert(0) += u64::try_from(stats.events_processed).unwrap_or(u64::MAX);
        if stats.targeted_checks > 0 {
            let checks = u64::try_from(stats.targeted_checks).unwrap_or(u64::MAX);
            for f in folders {
                *m.resync_total
                    .entry((
                        node.to_owned(),
                        f.id.clone(),
                        "overflow_or_reset".to_owned(),
                    ))
                    .or_insert(0) += checks;
            }
        }
    }
}

async fn run_observe(args: &ObserveArgs) -> Result<(), String> {
    fs::create_dir_all(&args.state_dir).map_err(|e| {
        format!(
            "failed to create state directory {}: {e}",
            args.state_dir.display()
        )
    })?;
    let cache_path = args.state_dir.join("stat-cache.sqlite");
    let cache = StatCache::open(&cache_path)
        .map_err(|e| format!("failed to open stat cache {}: {e}", cache_path.display()))?;

    let excludes = build_exclude_set(&args.excludes);
    let watched: Vec<WatchedFolder> = args
        .folders
        .iter()
        .map(|f| WatchedFolder {
            id: f.id.clone(),
            root: f.root.clone(),
        })
        .collect();

    let metrics = Arc::new(RwLock::new(SyncMetrics::default()));
    let ready = Arc::new(AtomicBool::new(false));
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let metrics_task = if let Some(addr) = &args.metrics_addr {
        let listener = TcpListener::bind(addr)
            .await
            .map_err(|e| format!("failed to bind metrics listener on {addr}: {e}"))?;
        let local_addr = listener
            .local_addr()
            .map_err(|e| format!("failed to read metrics listener address: {e}"))?;
        eprintln!("filedeck-syncd: metrics listening on http://{local_addr}");
        let m = Arc::clone(&metrics);
        let r = Arc::clone(&ready);
        let rx = shutdown_rx.clone();
        Some(tokio::spawn(async move {
            serve_metrics(listener, m, r, rx).await;
        }))
    } else {
        None
    };

    for f in &watched {
        let meta = fs::metadata(&f.root)
            .map_err(|e| format!("cannot access folder {} ({}): {e}", f.id, f.root.display()))?;
        if !meta.is_dir() {
            return Err(format!(
                "folder {} path {} is not a directory",
                f.id,
                f.root.display()
            ));
        }
        let scanned = scan_folder_readonly(&cache, &f.id, &f.root, &excludes)
            .map_err(|e| format!("baseline scan failed for {}: {e}", f.id))?;
        eprintln!(
            "filedeck-syncd: observe baseline folder={} entries={scanned} (read-only)",
            f.id
        );
        if let Ok(mut m) = metrics.write() {
            m.events_total.insert(
                (args.node.clone(), f.id.clone(), "baseline".to_owned()),
                u64::try_from(scanned).unwrap_or(u64::MAX),
            );
            m.dirty_paths.insert((args.node.clone(), f.id.clone()), 0);
        }
    }

    ready.store(true, Ordering::Release);

    let mut got_shutdown = false;
    let mut stream_err: Option<String> = None;

    if let Some(events_path) = &args.events_socket {
        tokio::select! {
            res = consume_events_source(events_path, &cache, &args.node, &watched) => {
                match res {
                    Ok(stats) => {
                        record_stream_stats(&metrics, &args.node, &watched, &stats);
                        eprintln!(
                            "filedeck-syncd: event stream EOF events={} lstats={} targeted_checks={}",
                            stats.events_processed, stats.lstats, stats.targeted_checks
                        );
                    }
                    Err(e) => {
                        stream_err = Some(e);
                    }
                }
            }
            () = shutdown_signal() => {
                got_shutdown = true;
            }
        }
    }

    if stream_err.is_none() && metrics_task.is_some() && !got_shutdown {
        shutdown_signal().await;
    }

    ready.store(false, Ordering::Release);
    let _ = shutdown_tx.send(true);
    if let Some(task) = metrics_task {
        let _ = task.await;
    }

    if let Some(err) = stream_err {
        return Err(err);
    }

    eprintln!("filedeck-syncd: shutdown complete");
    Ok(())
}

#[tokio::main]
async fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let cmd = match parse_args(&args) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("filedeck-syncd: {e}");
            return ExitCode::from(1);
        }
    };

    match cmd {
        Command::Help => {
            println!("{USAGE}");
            ExitCode::SUCCESS
        }
        Command::Manifest(a) => match run_manifest(&a) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("filedeck-syncd: {e}");
                ExitCode::from(1)
            }
        },
        Command::Compare(a) => match run_compare(&a) {
            Ok(code) => code,
            Err(e) => {
                eprintln!("filedeck-syncd: {e}");
                ExitCode::from(1)
            }
        },
        Command::Observe(a) => match run_observe(&a).await {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("filedeck-syncd: {e}");
                ExitCode::from(1)
            }
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn parses_manifest_compare_and_observe_args() {
        let m: Vec<String> = [
            "manifest",
            "--folder-id",
            "docs",
            "--root",
            "/tmp/docs",
            "--output",
            "/tmp/out.json",
            "--exclude",
            "cache",
        ]
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
        assert_eq!(
            parse_args(&m),
            Ok(Command::Manifest(ManifestArgs {
                folder_id: "docs".to_owned(),
                root: PathBuf::from("/tmp/docs"),
                output: Some(PathBuf::from("/tmp/out.json")),
                excludes: vec!["cache".to_owned()],
            }))
        );

        let c: Vec<String> = ["compare", "a.json", "b.json", "--json"]
            .iter()
            .map(|s| (*s).to_owned())
            .collect();
        assert_eq!(
            parse_args(&c),
            Ok(Command::Compare(CompareArgs {
                left: PathBuf::from("a.json"),
                right: PathBuf::from("b.json"),
                json: true,
            }))
        );

        let o: Vec<String> = [
            "observe",
            "--node",
            "eu3",
            "--state-dir",
            "/var/lib/fdsync",
            "--folder",
            "docs=/srv/docs",
            "--events-socket",
            "/run/events.sock",
            "--metrics-addr",
            "127.0.0.1:9100",
        ]
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
        assert_eq!(
            parse_args(&o),
            Ok(Command::Observe(ObserveArgs {
                node: "eu3".to_owned(),
                state_dir: PathBuf::from("/var/lib/fdsync"),
                folders: vec![WatchedFolderArg {
                    id: "docs".to_owned(),
                    root: PathBuf::from("/srv/docs"),
                }],
                events_socket: Some(PathBuf::from("/run/events.sock")),
                metrics_addr: Some("127.0.0.1:9100".to_owned()),
                excludes: Vec::new(),
            }))
        );
    }

    #[test]
    fn scan_skips_default_and_custom_excludes() {
        let Ok(dir) = tempdir() else {
            panic!("tempdir failed");
        };
        let root = dir.path();
        let setup = fs::create_dir_all(root.join("sub"))
            .and_then(|()| fs::create_dir_all(root.join(".stversions")))
            .and_then(|()| fs::create_dir_all(root.join("node_modules/pkg")))
            .and_then(|()| fs::create_dir_all(root.join("custom_skip")))
            .and_then(|()| fs::write(root.join(".stfolder"), b""))
            .and_then(|()| fs::write(root.join(".stversions/old.txt"), b"old"))
            .and_then(|()| fs::write(root.join("node_modules/pkg/index.js"), b"js"))
            .and_then(|()| fs::write(root.join("custom_skip/ignored.txt"), b"x"))
            .and_then(|()| fs::write(root.join("sub/keep.txt"), b"keep"));
        assert!(setup.is_ok());

        let Ok(cache) = StatCache::open_in_memory() else {
            panic!("open_in_memory failed");
        };
        let excludes = build_exclude_set(&["custom_skip".to_owned()]);
        let res = scan_folder_readonly(&cache, "docs", root, &excludes);
        assert!(res.is_ok());

        let Ok(entries) = cache.list_folder("docs") else {
            panic!("list_folder failed");
        };
        let paths: Vec<&str> = entries.iter().map(|e| e.rel_path.as_str()).collect();
        assert_eq!(paths, vec!["sub", "sub/keep.txt"]);
    }
}
