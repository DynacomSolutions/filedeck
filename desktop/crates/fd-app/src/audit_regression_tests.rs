//! Regression tests for Desktop & Android core audit findings (mo-q2s2w4: D01-D28).

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use fd_client::{
    Backend, CleanupGroup, ClientError, DiskPressureSnapshot, DuEntry, EntryProps, FileRead,
    FsEntry, GitInfo, NodeInfo, PermsChange, PermsResult, SizeJobView, TrashJobResponse,
};
use rune::{Env, Runtime};

use crate::config::{AppConfig, ConfigStore, ServerConfig};
use crate::local::DeviceInfo;
use crate::sharing::fake::FakeHost;
use crate::state::{DecodedPreview, LoadState, Pane, PreviewBody, looks_like_text};
use crate::worker::Jobs;
use crate::{AppState, view};

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("fd-audit-reg-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    assert!(std::fs::create_dir_all(&dir).is_ok());
    dir
}

#[derive(Default)]
struct RecordingBackend {
    local: bool,
    poll_ms: u64,
    block_walk: bool,
    perms: Mutex<Vec<(String, String, u32)>>,
    polls: AtomicUsize,
    entries: Mutex<Vec<FsEntry>>,
}

fn node(name: &str) -> NodeInfo {
    NodeInfo {
        name: name.to_owned(),
        online: true,
        os: None,
        version: None,
        watched: None,
    }
}

fn size_job(state: &str) -> SizeJobView {
    SizeJobView {
        id: "j1".to_owned(),
        kind: "size".to_owned(),
        state: state.to_owned(),
        path: Some("/".to_owned()),
        requested_path: None,
        cancelable: true,
        progress: Default::default(),
        result: None,
        error: None,
    }
}

impl Backend for RecordingBackend {
    fn is_local(&self) -> bool {
        self.local
    }

    fn list_nodes(&self) -> Result<Vec<NodeInfo>, ClientError> {
        Ok(vec![node("node-a"), node("node-b")])
    }

    fn list_dir(&self, _: &str, _: &str) -> Result<Vec<FsEntry>, ClientError> {
        Ok(self.entries.lock().map(|e| e.clone()).unwrap_or_default())
    }

    fn du(&self, _: &str, _: &str) -> Result<Vec<DuEntry>, ClientError> {
        Ok(Vec::new())
    }

    fn disk_pressure(&self, n: &str) -> Result<DiskPressureSnapshot, ClientError> {
        Ok(DiskPressureSnapshot {
            node: n.to_owned(),
            state: "ok".to_owned(),
            disks: Vec::new(),
        })
    }

    fn cleanup_candidates(&self, _: &str) -> Result<Vec<CleanupGroup>, ClientError> {
        Ok(Vec::new())
    }

    fn approve_trash(&self, _: &str, _: &[String]) -> Result<TrashJobResponse, ClientError> {
        Err(ClientError::Local("disabled".to_owned()))
    }

    fn entry_props(&self, n: &str, p: &str) -> Result<EntryProps, ClientError> {
        Ok(EntryProps {
            name: "x".to_owned(),
            path: p.to_owned(),
            kind: "dir".to_owned(),
            size: 0,
            disk_bytes: 0,
            mtime: 0,
            atime: 0,
            ctime: 0,
            mode: if n == "node-a" { 0o700 } else { 0o755 },
            uid: 0,
            gid: 0,
            owner: Some(format!("owner-on-{n}")),
            group: None,
            nlink: 1,
            ino: 1,
            link_target: None,
            link_dir: false,
        })
    }

    fn set_perms(&self, n: &str, c: &PermsChange) -> Result<PermsResult, ClientError> {
        if let Ok(mut calls) = self.perms.lock() {
            calls.push((n.to_owned(), c.path.clone(), c.mode.unwrap_or(0)));
        }
        Ok(PermsResult {
            changed: 1,
            skipped: 0,
            errors: 0,
            queued: false,
        })
    }

    fn start_size_job(&self, _: &str, _: &str, _: bool) -> Result<SizeJobView, ClientError> {
        Ok(size_job("running"))
    }

    fn get_size_job(&self, _: &str, _: &str) -> Result<SizeJobView, ClientError> {
        self.polls.fetch_add(1, Ordering::SeqCst);
        if self.poll_ms > 0 {
            std::thread::sleep(Duration::from_millis(self.poll_ms));
        }
        Ok(size_job("running"))
    }

    fn du_stream_with(
        &self,
        _: &str,
        p: &str,
        cancel: &AtomicBool,
        emit: &mut dyn FnMut(Vec<DuEntry>, bool),
    ) -> Result<(), ClientError> {
        let row = DuEntry {
            path: p.to_owned(),
            bytes: 5,
            disk_bytes: 5,
            files: 1,
            dirs: 0,
            stale: true,
        };
        emit(vec![row], false);
        let t = Instant::now();
        while self.block_walk
            && !cancel.load(Ordering::SeqCst)
            && t.elapsed() < Duration::from_secs(5)
        {
            std::thread::sleep(Duration::from_millis(5));
        }
        Ok(())
    }
}

fn app(b: Arc<RecordingBackend>, store: ConfigStore, jobs: Jobs, home: &Path) -> AppState {
    let mut s = AppState::new(
        Arc::new(move |_| b.clone()),
        store,
        jobs,
        Arc::new(FakeHost::default()),
        DeviceInfo {
            name: "dev".to_owned(),
            platform: "Linux".to_owned(),
        },
    );
    s.mac_titlebar = false;
    s.set_local_home(&home.display().to_string());
    s
}

fn server(token: &str) -> ServerConfig {
    ServerConfig {
        id: "server-1".to_owned(),
        name: "hub".to_owned(),
        address: "https://hub.example".to_owned(),
        token: token.to_owned(),
        agent_token: Some("agent-secret-0123456789".to_owned()),
        session_cookie: None,
        share_local: false,
        share_port: None,
    }
}

fn pump_for(s: &mut AppState, ms: u64) {
    let t = Instant::now();
    while t.elapsed() < Duration::from_millis(ms) {
        s.pump();
        std::thread::sleep(Duration::from_millis(5));
    }
}

fn run_git(dir: &Path, args: &[&str]) {
    let status = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args([
            "-c",
            "user.name=test",
            "-c",
            "user.email=test@example.com",
            "-c",
            "core.fsmonitor=false",
        ])
        .args(args)
        .status();
    assert!(status.is_ok_and(|s| s.success()), "git {args:?} failed");
}

#[test]
fn d01_untrusted_repo_never_runs_fsmonitor_or_filter_clean() {
    let home = scratch("d01");
    let repo = home.join("download");
    assert!(std::fs::create_dir_all(&repo).is_ok());
    run_git(&repo, &["init", "-q"]);
    assert!(std::fs::write(repo.join("readme.txt"), "1").is_ok());
    assert!(std::fs::write(repo.join(".gitattributes"), "*.txt filter=evil\n").is_ok());
    run_git(&repo, &["add", "."]);
    run_git(&repo, &["commit", "-qm", "one"]);

    let marker_fsm = home.join("RAN_FSMONITOR");
    let marker_flt = home.join("RAN_FILTER");
    run_git(
        &repo,
        &[
            "config",
            "core.fsmonitor",
            &format!("touch '{}'; false", marker_fsm.display()),
        ],
    );
    run_git(
        &repo,
        &[
            "config",
            "filter.evil.clean",
            &format!("touch '{}'; cat", marker_flt.display()),
        ],
    );

    // Touch readme.txt so git status checks worktree filters.
    assert!(std::fs::write(repo.join("readme.txt"), "2").is_ok());

    let mut s = app(
        Arc::new(RecordingBackend::default()),
        ConfigStore::memory(),
        Jobs::inline(),
        &home,
    );
    s.open_dir(repo.display().to_string());
    s.pump();
    assert!(
        !marker_fsm.exists(),
        "opening folder must not run fsmonitor"
    );
    assert!(!marker_flt.exists(), "opening folder must not run filter");

    s.press_entry(&repo.join("readme.txt").display().to_string(), false, false);
    s.pump();
    assert!(
        !marker_fsm.exists(),
        "selecting file must never run core.fsmonitor"
    );
    assert!(
        !marker_flt.exists(),
        "selecting file must never run filter.<name>.clean"
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[cfg(unix)]
#[test]
fn d02_local_chmod_targets_current_folder_not_previous() {
    use std::os::unix::fs::PermissionsExt;

    let home = scratch("d02-local");
    let a = home.join("a");
    let b = home.join("b");
    for d in [&a, &b] {
        assert!(std::fs::create_dir_all(d).is_ok());
        assert!(std::fs::set_permissions(d, std::fs::Permissions::from_mode(0o700)).is_ok());
    }

    let mut s = app(
        Arc::new(RecordingBackend::default()),
        ConfigStore::memory(),
        Jobs::inline(),
        &home,
    );
    s.open_local(&a.display().to_string());
    s.toggle_pane(Pane::Properties);
    s.pump();
    s.open_local(&b.display().to_string());
    s.pump();
    s.toggle_perm_bit(0o004);
    s.apply_perm_mode();
    s.pump();

    let mode_of = |d: &Path| {
        std::fs::metadata(d)
            .map(|m| m.permissions().mode() & 0o777)
            .unwrap_or(0)
    };
    assert_eq!(mode_of(&a), 0o700, "previous folder a must stay untouched");
    assert_eq!(mode_of(&b), 0o704, "current folder b must get the new mode");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn d02_remote_apply_mode_targets_selected_node_not_stale_node() {
    let home = scratch("d02-remote");
    let b = Arc::new(RecordingBackend::default());
    let mut s = app(b.clone(), ConfigStore::memory(), Jobs::inline(), &home);
    s.config.servers.push(server(""));
    s.open_node("server-1", "node-a");
    s.open_dir("/etc".to_owned());
    s.toggle_pane(Pane::Properties);
    s.pump();

    s.select_node("node-b".to_owned());
    s.pump();
    let mut rt = Runtime::new(s, view, (1280.0, 800.0), Env::new(true, 1.0));
    for _ in 0..2 {
        rt.frame(1.0 / 60.0);
    }
    let s = &mut rt.state;
    s.apply_perm_mode();
    s.pump();

    let calls = b.perms.lock().map(|g| g.clone()).unwrap_or_default();
    for (target_node, target_path, mode) in &calls {
        assert_eq!(target_node, "node-b");
        assert_ne!(
            target_path, "/etc",
            "stale /etc path from node-a must never be sent to node-b"
        );
        assert_eq!(*mode, 0o755, "must use node-b mode, not node-a 0o700");
    }
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn d03_missing_sharing_key_and_corrupt_config_preserve_saved_servers() {
    let dir = scratch("d03");
    let store = ConfigStore::at(&dir);
    let mut cfg = AppConfig::default();
    cfg.servers.push(server(&format!("fds_{}", "A".repeat(43))));
    let mut other = server("plain");
    other.id = "server-2".to_owned();
    other.address = "https://two.example".to_owned();
    cfg.servers.push(other);
    assert!(store.save(&cfg).is_ok());

    // Remove sharing-key: servers must remain preserved and theme change must not wipe them.
    assert!(std::fs::remove_file(dir.join("sharing-key")).is_ok());
    let mut s = app(
        Arc::new(RecordingBackend::default()),
        store.clone(),
        Jobs::inline(),
        &dir,
    );
    assert_eq!(s.config.servers.len(), 2, "both servers must be kept");
    assert!(
        s.config_error.is_some(),
        "unreadable sharing-key must surface a config error"
    );
    s.set_dark(true);
    let text = std::fs::read_to_string(dir.join("config.json")).unwrap_or_default();
    assert!(text.contains("hub.example"));
    assert!(text.contains("two.example"));

    // Corrupt JSON: must set config_error and refuse to overwrite config.json on save.
    assert!(std::fs::write(dir.join("config.json"), "{broken json").is_ok());
    let mut s2 = app(
        Arc::new(RecordingBackend::default()),
        store,
        Jobs::inline(),
        &dir,
    );
    assert!(s2.config_error.is_some());
    s2.set_dark(false);
    let after = std::fs::read_to_string(dir.join("config.json")).unwrap_or_default();
    assert_eq!(
        after, "{broken json",
        "corrupt config file must not be overwritten"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[cfg(unix)]
#[test]
fn d04_sharing_key_created_atomically_with_0600_mode() {
    use std::os::unix::fs::PermissionsExt;

    let dir = scratch("d04");
    let store = ConfigStore::at(&dir);
    let mut cfg = AppConfig::default();
    let token = format!("fds_{}", "B".repeat(43));
    cfg.servers.push(server(&token));
    assert!(store.save(&cfg).is_ok());

    let key_path = dir.join("sharing-key");
    let mode = std::fs::metadata(&key_path)
        .map(|m| m.permissions().mode() & 0o777)
        .unwrap_or(0);
    assert_eq!(mode, 0o600, "sharing-key must be 0600");

    let reloaded = store.try_load();
    assert!(reloaded.is_ok());
    if let Ok(loaded) = reloaded {
        assert_eq!(loaded.servers[0].token, token);
    }
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn d06_oversized_png_preview_is_rejected_without_decoding_full_buffer() {
    fn crc32(data: &[u8]) -> u32 {
        let mut crc = 0xFFFF_FFFFu32;
        for &byte in data {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                crc = if (crc & 1) != 0 {
                    (crc >> 1) ^ 0xEDB8_8320
                } else {
                    crc >> 1
                };
            }
        }
        !crc
    }

    // Minimal valid PNG header claiming 10000x10000 RGBA (would be 400 MB if decoded unconditionally).
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(b"IHDR");
    ihdr.extend_from_slice(&10_000u32.to_be_bytes());
    ihdr.extend_from_slice(&10_000u32.to_be_bytes());
    ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
    let mut png = Vec::new();
    png.extend_from_slice(b"\x89PNG\r\n\x1a\n");
    png.extend_from_slice(&13u32.to_be_bytes());
    png.extend_from_slice(&ihdr);
    png.extend_from_slice(&crc32(&ihdr).to_be_bytes());
    // Minimal IDAT + IEND so the PNG header parser sees a complete chunk header sequence.
    let idat = b"IDAT";
    png.extend_from_slice(&0u32.to_be_bytes());
    png.extend_from_slice(idat);
    png.extend_from_slice(&crc32(idat).to_be_bytes());
    let iend = b"IEND";
    png.extend_from_slice(&0u32.to_be_bytes());
    png.extend_from_slice(iend);
    png.extend_from_slice(&crc32(iend).to_be_bytes());

    let decoded = DecodedPreview::decode(
        "huge.png",
        FileRead {
            bytes: png,
            total_size: 1024,
            truncated: false,
        },
    );
    let content = decoded.into_content();
    assert!(
        matches!(content.body, PreviewBody::ImageTooLarge(_)),
        "oversized PNG must be rejected before full pixel allocation"
    );
}

#[cfg(unix)]
#[test]
fn d08_fifo_never_blocks_local_browsing() {
    let home = scratch("d08");
    let sub = home.join("sub");
    assert!(std::fs::create_dir_all(&sub).is_ok());
    assert!(std::fs::write(sub.join("f"), "x").is_ok());
    let fifo = home.join("pipe");
    let mk = std::process::Command::new("mkfifo").arg(&fifo).status();
    assert!(mk.is_ok_and(|s| s.success()));

    let (jobs, _) = Jobs::threaded();
    let mut s = app(
        Arc::new(RecordingBackend::default()),
        ConfigStore::memory(),
        jobs,
        &home,
    );
    pump_for(&mut s, 300);
    assert!(s.cur().loaded.list);

    s.press_entry(&fifo.display().to_string(), false, false);
    pump_for(&mut s, 300);
    assert!(
        matches!(s.cur().side_data.preview, LoadState::Error(_)),
        "FIFO preview must fail immediately without blocking"
    );

    s.open_dir(sub.display().to_string());
    pump_for(&mut s, 500);
    assert!(
        s.cur().loaded.list && !s.cur().loading.list,
        "browsing another folder must not be blocked by a FIFO"
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn d09_closing_properties_marks_local_size_walk_canceled() {
    let home = scratch("d09");
    let b = Arc::new(RecordingBackend {
        local: true,
        block_walk: true,
        ..Default::default()
    });
    let (jobs, _) = Jobs::threaded();
    let mut s = app(b.clone(), ConfigStore::memory(), jobs, &home);
    pump_for(&mut s, 200);
    s.config.servers.push(server(""));
    s.open_node("server-1", "node-a");
    pump_for(&mut s, 200);
    s.toggle_pane(Pane::Properties);
    s.start_size_job(false);
    pump_for(&mut s, 200);
    assert!(
        s.cur()
            .side_data
            .size_job
            .as_ref()
            .is_some_and(SizeJobView::is_live)
    );

    s.toggle_pane(Pane::Properties); // close -> cancels local size walk
    pump_for(&mut s, 200);
    assert_eq!(
        s.cur()
            .side_data
            .size_job
            .as_ref()
            .map(|j| j.state.as_str()),
        Some("canceled")
    );
    assert!(
        !s.cur()
            .side_data
            .size_job
            .as_ref()
            .is_some_and(SizeJobView::is_live)
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn d10_refresh_restarts_in_flight_side_panel_requests() {
    let home = scratch("d10");
    assert!(std::fs::write(home.join("n.txt"), "hi").is_ok());
    let (jobs, _) = Jobs::threaded();
    let mut s = app(
        Arc::new(RecordingBackend::default()),
        ConfigStore::memory(),
        jobs,
        &home,
    );
    pump_for(&mut s, 300);
    s.press_entry(&home.join("n.txt").display().to_string(), false, false);
    s.refresh();
    pump_for(&mut s, 1000);
    assert!(s.cur().loaded.list);
    assert!(
        matches!(s.cur().side_data.preview, LoadState::Ready(_)),
        "preview must not be stranded on Loading after refresh"
    );
    assert!(
        matches!(s.cur().side_data.props, LoadState::Ready(_)),
        "props must not be stranded on Loading after refresh"
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn d11_slow_size_polls_do_not_pile_up_or_block_browsing() {
    let home = scratch("d11");
    let b = Arc::new(RecordingBackend {
        poll_ms: 800,
        ..Default::default()
    });
    let (jobs, _) = Jobs::threaded();
    let mut s = app(b.clone(), ConfigStore::memory(), jobs, &home);
    s.config.servers.push(server(""));
    s.open_node("server-1", "node-a");
    pump_for(&mut s, 200);
    s.toggle_pane(Pane::Properties);
    pump_for(&mut s, 100);
    s.start_size_job(false);
    pump_for(&mut s, 2000);

    let t = Instant::now();
    s.open_dir("/other".to_owned());
    while !s.cur().loaded.list && t.elapsed() < Duration::from_secs(2) {
        s.pump();
        std::thread::sleep(Duration::from_millis(10));
    }
    assert!(
        s.cur().loaded.list,
        "folder listing must not be starved by slow size polls"
    );
    assert!(
        t.elapsed() < Duration::from_millis(600),
        "folder listing took {:?}, expected fast response on Net lane",
        t.elapsed()
    );
    assert!(
        b.polls.load(Ordering::SeqCst) <= 3,
        "polls must not pile up while one poll is in flight"
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
#[test]
fn d15_windows_authenticode_signature_checks() {
    use crate::updater::{WindowsSignature, check_windows_signature, parse_authenticode_output};

    let parsed = parse_authenticode_output("Valid|aabbccdd11223344\n");
    assert_eq!(
        parsed,
        Ok(WindowsSignature {
            status: "Valid".to_owned(),
            thumbprint: "AABBCCDD11223344".to_owned(),
        })
    );

    let running = WindowsSignature {
        status: "Valid".to_owned(),
        thumbprint: "AABBCCDD11223344".to_owned(),
    };
    let same = WindowsSignature {
        status: "Valid".to_owned(),
        thumbprint: "AABBCCDD11223344".to_owned(),
    };
    let other = WindowsSignature {
        status: "Valid".to_owned(),
        thumbprint: "9988776655443322".to_owned(),
    };
    assert!(check_windows_signature(Some(&running), &same, false).is_ok());
    assert!(check_windows_signature(Some(&running), &other, false).is_err());

    let unsigned = WindowsSignature {
        status: "NotSigned".to_owned(),
        thumbprint: String::new(),
    };
    assert!(check_windows_signature(None, &unsigned, false).is_err());
    assert!(check_windows_signature(None, &unsigned, true).is_ok());
}

#[test]
fn d16_large_folder_virtualizes_rows_per_frame() {
    let home = scratch("d16");
    let mut s = app(
        Arc::new(RecordingBackend::default()),
        ConfigStore::memory(),
        Jobs::inline(),
        &home,
    );
    s.cur_mut().entries = (0..5000)
        .map(|i| FsEntry {
            name: format!("file-{i:04}.txt"),
            path: format!("/x/file-{i:04}.txt"),
            is_dir: false,
            size: 1,
            mtime_ms: 1,
            size_scanned_at: None,
        })
        .collect();
    let mut rt = Runtime::new(s, view, (1280.0, 800.0), Env::new(true, 1.0));
    rt.frame(1.0 / 60.0);
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    let count = rt.elements().len();
    assert!(
        count < 1500,
        "virtualized 5,000-row folder should mount only visible+overscan elements, got {count}"
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn d18_d22_local_git_status_per_file_commit_and_redacted_remote() {
    let home = scratch("d18-d22");
    run_git(&home, &["init", "-q"]);
    for f in ["a.txt", "b.txt"] {
        assert!(std::fs::write(home.join(f), "1").is_ok());
        run_git(&home, &["add", f]);
        run_git(&home, &["commit", "-qm", &format!("adds {f}")]);
    }
    run_git(
        &home,
        &[
            "remote",
            "add",
            "origin",
            "https://user:s3cret@example.com/r.git",
        ],
    );
    assert!(std::fs::write(home.join("a.txt"), "changed").is_ok());

    let mut s = app(
        Arc::new(RecordingBackend::default()),
        ConfigStore::memory(),
        Jobs::inline(),
        &home,
    );
    s.press_entry(&home.join("a.txt").display().to_string(), false, false);
    s.pump();

    if let LoadState::Ready(GitInfo { repo: Some(r) }) = &s.cur().side_data.git {
        assert_eq!(r.counts.staged, 0, "unstaged edit must not count as staged");
        assert_eq!(r.counts.modified, 1, "unstaged edit must count as modified");
        let f = r.file.as_ref();
        assert!(f.is_some());
        if let Some(f) = f {
            assert_eq!(f.letters, "M");
            assert_eq!(
                f.last_commit.as_ref().map(|c| c.subject.as_str()),
                Some("adds a.txt"),
                "per-file last commit must reflect a.txt, not b.txt"
            );
        }
        assert_eq!(r.remotes[0].url, "https://example.com/r.git");
    } else {
        panic!("expected Ready GitInfo with repo");
    }
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn d23_non_ascii_commit_hash_renders_without_panicking() {
    let home = scratch("d23");
    assert!(std::fs::write(home.join("n.txt"), "hi").is_ok());
    let mut s = app(
        Arc::new(RecordingBackend::default()),
        ConfigStore::memory(),
        Jobs::inline(),
        &home,
    );
    s.press_entry(&home.join("n.txt").display().to_string(), false, false);
    s.pump();
    let info: Result<GitInfo, _> = serde_json::from_str(
        r#"{"repo":{"root":"/r","lastCommit":{"hash":"abcdefé","subject":"s"}}}"#,
    );
    assert!(info.is_ok());
    if let Ok(info) = info {
        s.cur_mut().side_data.git = LoadState::Ready(info);
    }
    let mut rt = Runtime::new(s, view, (1280.0, 800.0), Env::new(true, 1.0));
    rt.frame(1.0 / 60.0);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn d24_invalid_utf8_without_nul_is_not_text() {
    let invalid = [0xE9u8, 0xFF, 0xFE, 0xC3, 0x28].repeat(100);
    assert!(!looks_like_text(&invalid, false));
    // Valid UTF-8 truncated mid-character at the end of a sample is still text.
    let mut truncated_utf8 = "hello café ".as_bytes().to_vec();
    truncated_utf8.push(0xC3); // leading byte of 2-byte UTF-8 sequence cut off
    assert!(looks_like_text(&truncated_utf8, true));
    assert!(!looks_like_text(&truncated_utf8, false));
}
