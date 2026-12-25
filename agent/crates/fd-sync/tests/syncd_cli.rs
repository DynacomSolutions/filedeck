use std::collections::BTreeSet;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use fd_sync::manifest::{Manifest, ManifestDiff};
use fd_sync::stat_cache::StatCache;
use tempfile::tempdir;
use tokio::io::AsyncWriteExt;
use tokio::net::UnixListener;

fn bin_path() -> &'static str {
    env!("CARGO_BIN_EXE_filedeck-syncd")
}

fn snapshot_tree(root: &Path) -> BTreeSet<String> {
    let mut out = BTreeSet::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, rel)) = stack.pop() {
        let Ok(rd) = fs::read_dir(&dir) else {
            continue;
        };
        for item in rd.flatten() {
            let name = item.file_name().to_string_lossy().into_owned();
            let child_rel = if rel.is_empty() {
                name
            } else {
                format!("{rel}/{name}")
            };
            let path = item.path();
            out.insert(child_rel.clone());
            if path.is_dir() && !path.is_symlink() {
                stack.push((path, child_rel));
            }
        }
    }
    out
}

fn pick_free_addr() -> String {
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(e) => panic!("bind free port failed: {e}"),
    };
    let addr = match listener.local_addr() {
        Ok(a) => a,
        Err(e) => panic!("local_addr failed: {e}"),
    };
    addr.to_string()
}

fn http_get(addr: &str, path: &str) -> Result<(String, String), std::io::Error> {
    let mut stream = TcpStream::connect(addr)?;
    stream.set_read_timeout(Some(Duration::from_secs(2)))?;
    let req = format!("GET {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
    stream.write_all(req.as_bytes())?;
    let mut resp = String::new();
    stream.read_to_string(&mut resp)?;
    let (head, body) = resp
        .split_once("\r\n\r\n")
        .map(|(h, b)| (h.to_owned(), b.to_owned()))
        .unwrap_or((resp, String::new()));
    let status = head.lines().next().unwrap_or_default().to_owned();
    Ok((status, body))
}

fn wait_for_http(addr: &str, path: &str) -> (String, String) {
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        if let Ok(res) = http_get(addr, path) {
            return res;
        }
        if Instant::now() >= deadline {
            panic!("timed out waiting for http://{addr}{path}");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn manifest_is_deterministic_and_writes_zero_files_to_root() {
    let Ok(dir) = tempdir() else {
        panic!("tempdir failed");
    };
    let root = dir.path().join("watched");
    let setup = fs::create_dir_all(root.join("sub"))
        .and_then(|()| fs::create_dir_all(root.join("node_modules/x")))
        .and_then(|()| fs::create_dir_all(root.join("target/debug")))
        .and_then(|()| fs::create_dir_all(root.join("cargo-target/out")))
        .and_then(|()| fs::create_dir_all(root.join(".stversions")))
        .and_then(|()| fs::write(root.join(".stfolder"), b""))
        .and_then(|()| fs::write(root.join("node_modules/x/a.js"), b"js"))
        .and_then(|()| fs::write(root.join("target/debug/bin"), b"bin"))
        .and_then(|()| fs::write(root.join("cargo-target/out/o"), b"o"))
        .and_then(|()| fs::write(root.join(".stversions/old.txt"), b"old"))
        .and_then(|()| fs::write(root.join("alpha.txt"), b"alpha"))
        .and_then(|()| fs::write(root.join("sub/beta.txt"), b"beta"))
        .and_then(|()| fs::write(root.join("ignore.me"), b"nope"));
    assert!(setup.is_ok());

    let before = snapshot_tree(&root);
    let out1 = dir.path().join("m1.json");
    let out2 = dir.path().join("m2.json");

    for out in [&out1, &out2] {
        let status = match Command::new(bin_path())
            .args([
                "manifest",
                "--folder-id",
                "docs",
                "--root",
                &root.to_string_lossy(),
                "--output",
                &out.to_string_lossy(),
                "--exclude",
                "ignore.me",
            ])
            .status()
        {
            Ok(s) => s,
            Err(e) => panic!("failed to run manifest: {e}"),
        };
        assert!(status.success());
    }

    let after = snapshot_tree(&root);
    assert_eq!(before, after, "manifest must not touch watched root");

    let m1_text = match fs::read_to_string(&out1) {
        Ok(t) => t,
        Err(e) => panic!("read m1: {e}"),
    };
    let m2_text = match fs::read_to_string(&out2) {
        Ok(t) => t,
        Err(e) => panic!("read m2: {e}"),
    };
    let m1: Manifest = match serde_json::from_str(&m1_text) {
        Ok(m) => m,
        Err(e) => panic!("parse m1: {e}"),
    };
    let m2: Manifest = match serde_json::from_str(&m2_text) {
        Ok(m) => m,
        Err(e) => panic!("parse m2: {e}"),
    };

    assert_eq!(m1.root_hash, m2.root_hash);
    assert_eq!(m1.dir_hashes, m2.dir_hashes);
    let paths: Vec<&str> = m1.entries.iter().map(|e| e.rel_path.as_str()).collect();
    assert_eq!(paths, vec!["alpha.txt", "sub", "sub/beta.txt"]);
}

#[test]
fn compare_returns_0_for_equal_and_2_with_exact_diffs() {
    let Ok(dir) = tempdir() else {
        panic!("tempdir failed");
    };
    let left_root = dir.path().join("left");
    let right_root = dir.path().join("right");
    let setup = fs::create_dir_all(&left_root)
        .and_then(|()| fs::create_dir_all(&right_root))
        .and_then(|()| fs::write(left_root.join("same.txt"), b"same"))
        .and_then(|()| fs::write(left_root.join("only_l.txt"), b"l"))
        .and_then(|()| fs::write(left_root.join("changed.txt"), b"old"))
        .and_then(|()| fs::write(right_root.join("same.txt"), b"same"))
        .and_then(|()| fs::write(right_root.join("only_r.txt"), b"r"))
        .and_then(|()| fs::write(right_root.join("changed.txt"), b"longer-new"));
    assert!(setup.is_ok());

    // Normalize mtime on same.txt so high-resolution filesystems (e.g. APFS) treat them as equal.
    let fixed_mtime = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
    for p in [left_root.join("same.txt"), right_root.join("same.txt")] {
        let f = match fs::File::options().write(true).open(&p) {
            Ok(f) => f,
            Err(e) => panic!("open {}: {e}", p.display()),
        };
        if let Err(e) = f.set_modified(fixed_mtime) {
            panic!("set_modified {}: {e}", p.display());
        }
    }

    let left_json = dir.path().join("left.json");
    let right_json = dir.path().join("right.json");

    for (root, out) in [(&left_root, &left_json), (&right_root, &right_json)] {
        let s = match Command::new(bin_path())
            .args([
                "manifest",
                "--folder-id",
                "docs",
                "--root",
                &root.to_string_lossy(),
                "--output",
                &out.to_string_lossy(),
            ])
            .status()
        {
            Ok(s) => s,
            Err(e) => panic!("manifest failed: {e}"),
        };
        assert!(s.success());
    }

    // Identical compare -> exit 0
    let eq_out = match Command::new(bin_path())
        .args([
            "compare",
            &left_json.to_string_lossy(),
            &left_json.to_string_lossy(),
        ])
        .output()
    {
        Ok(o) => o,
        Err(e) => panic!("compare eq failed: {e}"),
    };
    assert_eq!(eq_out.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&eq_out.stdout).contains("EQUAL:"));

    // Divergent compare with --json -> exit 2 with exact fields
    let diff_out = match Command::new(bin_path())
        .args([
            "compare",
            &left_json.to_string_lossy(),
            &right_json.to_string_lossy(),
            "--json",
        ])
        .output()
    {
        Ok(o) => o,
        Err(e) => panic!("compare diff failed: {e}"),
    };
    assert_eq!(diff_out.status.code(), Some(2));
    let diff: ManifestDiff = match serde_json::from_slice(&diff_out.stdout) {
        Ok(d) => d,
        Err(e) => panic!("parse diff json: {e}"),
    };
    assert!(!diff.equal);
    assert_eq!(diff.only_left, vec!["only_l.txt".to_owned()]);
    assert_eq!(diff.only_right, vec!["only_r.txt".to_owned()]);
    assert_eq!(diff.changed, vec!["changed.txt".to_owned()]);
}

#[tokio::test]
async fn observe_updates_stat_cache_from_socket_serves_http_and_never_writes_root() {
    let Ok(dir) = tempdir() else {
        panic!("tempdir failed");
    };
    let root = dir.path().join("sync");
    let state_dir = dir.path().join("state");
    let sock_path = dir.path().join("events.sock");
    assert!(fs::create_dir_all(&root).is_ok());
    assert!(fs::write(root.join("initial.txt"), b"init").is_ok());

    let listener = match UnixListener::bind(&sock_path) {
        Ok(l) => l,
        Err(e) => panic!("bind unix socket: {e}"),
    };

    let p_new = root.join("from_event.txt");
    let root_for_task = root.clone();
    let emitter = tokio::spawn(async move {
        let Ok((mut stream, _)) = listener.accept().await else {
            return;
        };
        let _ = fs::write(root_for_task.join("from_event.txt"), b"event-data");
        let p_str = p_new.to_string_lossy().into_owned();
        let line = format!("{{\"kind\":\"create\",\"path\":{p_str:?},\"cursor\":\"cur-42\"}}\n");
        let _ = stream.write_all(line.as_bytes()).await;
        let _ = stream.shutdown().await;
    });

    let metrics_addr = pick_free_addr();
    let folder_spec = format!("docs={}", root.display());
    let mut child = match Command::new(bin_path())
        .args([
            "observe",
            "--node",
            "eu3",
            "--state-dir",
            &state_dir.to_string_lossy(),
            "--folder",
            &folder_spec,
            "--events-socket",
            &sock_path.to_string_lossy(),
            "--metrics-addr",
            &metrics_addr,
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => panic!("spawn observe: {e}"),
    };

    let (health_status, health_body) = wait_for_http(&metrics_addr, "/healthz");
    assert!(health_status.contains("200"), "got {health_status}");
    assert_eq!(health_body, "ok\n");

    let (ready_status, _) = wait_for_http(&metrics_addr, "/readyz");
    assert!(ready_status.contains("200"), "got {ready_status}");

    let _ = emitter.await;

    // Poll /metrics until the streamed event is recorded.
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut metrics_body = String::new();
    loop {
        if let Ok((status, body)) = http_get(&metrics_addr, "/metrics") {
            assert!(status.contains("200"), "got {status}");
            metrics_body = body;
            if metrics_body
                .contains("filedeck_sync_events_total{node=\"eu3\",folder=\"*\",kind=\"stream\"} 1")
            {
                break;
            }
        }
        if Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    assert!(
        metrics_body.contains("filedeck_sync_db_up 0"),
        "missing db_up metric in:\n{metrics_body}"
    );
    assert!(
        metrics_body.contains(
            "filedeck_sync_events_total{node=\"eu3\",folder=\"docs\",kind=\"baseline\"} 1"
        ),
        "missing baseline metric in:\n{metrics_body}"
    );
    assert!(
        metrics_body
            .contains("filedeck_sync_events_total{node=\"eu3\",folder=\"*\",kind=\"stream\"} 1"),
        "missing stream metric in:\n{metrics_body}"
    );

    // Send SIGTERM for clean shutdown.
    let pid = child.id().to_string();
    let _ = Command::new("kill").args(["-TERM", &pid]).status();
    let exit_status = match child.wait() {
        Ok(s) => s,
        Err(e) => panic!("wait observe: {e}"),
    };
    assert!(
        exit_status.success(),
        "expected clean SIGTERM exit, got {exit_status}"
    );

    // Verify StatCache recorded both the baseline file and the streamed event + cursor.
    let cache_path = state_dir.join("stat-cache.sqlite");
    let cache = match StatCache::open(&cache_path) {
        Ok(c) => c,
        Err(e) => panic!("open stat cache: {e}"),
    };
    let cursor = match cache.get_cursor("eu3") {
        Ok(c) => c,
        Err(e) => panic!("get cursor: {e}"),
    };
    assert_eq!(cursor.as_deref(), Some("cur-42"));

    let entries = match cache.list_folder("docs") {
        Ok(e) => e,
        Err(e) => panic!("list folder: {e}"),
    };
    let paths: Vec<&str> = entries.iter().map(|e| e.rel_path.as_str()).collect();
    assert_eq!(paths, vec!["from_event.txt", "initial.txt"]);

    // Verify no extra files were written inside watched root.
    let after = snapshot_tree(&root);
    let expected: BTreeSet<String> = ["initial.txt", "from_event.txt"]
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    assert_eq!(after, expected);
}
