//! Tests for Audit Wave A5 (mo-05qrzo):
//! - D05: Full account sign-in / sign-out / 401 handling across Desktop & Mobile
//! - D13: OS-native / encrypted secret storage and legacy plaintext token migration
//! - D14: Non-localhost HTTP warning & confirmation before sending credentials
//! - W03: Visibility-only "View as" UI across Desktop & Mobile
//! - D19: Server-side Cleanup UI (node switcher, summary, two-step confirm, ops job poll)

use std::error::Error;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use fd_client::{
    AdminAccount, AdminAccountsResponse, AuthMe, Backend, CleanupGroup, CleanupItem, ClientError,
    DiskPressureSnapshot, DuEntry, FileRead, FsEntry, GitInfo, LoginResult, NodeInfo, OpsJobCounts,
    OpsJobProgress, OpsJobStatus, PermsChange, PermsResult, TrashJobResponse, ViewAsTarget,
};
use rune::{Env, Runtime, TextEdit};

use crate::config::ConfigStore;
use crate::local::DeviceInfo;
use crate::sharing::fake::FakeHost;
use crate::state::{AuthStatus, Connector, Endpoint, Pane, PendingHttpAction};
use crate::worker::Jobs;
use crate::{AppState, Tab, view};

type TestResult = Result<(), Box<dyn Error>>;

fn lock(m: &Mutex<SpyState>) -> MutexGuard<'_, SpyState> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn scratch_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "fd-a5-{tag}-{}-{}",
        std::process::id(),
        Instant::now().elapsed().as_nanos()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::create_dir_all(&dir);
    dir
}

#[derive(Default)]
struct SpyState {
    endpoints: Vec<Endpoint>,
    login_calls: usize,
    logout_calls: usize,
    preview_calls: usize,
    git_calls: usize,
    set_perms_calls: usize,
    cleanup_read_calls: usize,
    approve_calls: Vec<(String, Vec<String>)>,
    ops_job_polls: usize,
    unauthorized: bool,
    cleanup_error: Option<String>,
    login_me: Option<AuthMe>,
    admin_accounts: Option<AdminAccountsResponse>,
}

struct SpyBackend {
    spy: Arc<Mutex<SpyState>>,
    job_poll_step: Arc<AtomicUsize>,
}

impl Backend for SpyBackend {
    fn list_nodes(&self) -> Result<Vec<NodeInfo>, ClientError> {
        let g = lock(&self.spy);
        if g.unauthorized {
            return Err(ClientError::Status {
                status: 401,
                message: "unauthorized".to_owned(),
            });
        }
        Ok(vec![
            NodeInfo {
                name: "mac-studio".to_owned(),
                online: true,
                os: Some("macos".to_owned()),
                version: Some("0.10.0".to_owned()),
                watched: Some(true),
            },
            NodeInfo {
                name: "hq0".to_owned(),
                online: true,
                os: Some("linux".to_owned()),
                version: Some("0.10.0".to_owned()),
                watched: Some(true),
            },
        ])
    }

    fn list_dir(&self, _node: &str, _path: &str) -> Result<Vec<FsEntry>, ClientError> {
        let g = lock(&self.spy);
        if g.unauthorized {
            return Err(ClientError::Status {
                status: 401,
                message: "unauthorized".to_owned(),
            });
        }
        Ok(vec![FsEntry {
            name: "secret.txt".to_owned(),
            path: "/secret.txt".to_owned(),
            is_dir: false,
            size: 42,
            mtime_ms: 0,
            size_scanned_at: None,
        }])
    }

    fn du(&self, _node: &str, _path: &str) -> Result<Vec<DuEntry>, ClientError> {
        Ok(vec![])
    }

    fn disk_pressure(&self, _node: &str) -> Result<DiskPressureSnapshot, ClientError> {
        Ok(DiskPressureSnapshot {
            node: "mac-studio".to_owned(),
            state: "ok".to_owned(),
            disks: vec![],
        })
    }

    fn cleanup_candidates(&self, node: &str) -> Result<Vec<CleanupGroup>, ClientError> {
        let mut g = lock(&self.spy);
        g.cleanup_read_calls += 1;
        if let Some(err) = &g.cleanup_error {
            return Err(ClientError::Status {
                status: 500,
                message: err.clone(),
            });
        }
        Ok(vec![CleanupGroup {
            id: format!("cache-{node}"),
            category: format!("{node} caches"),
            reason: "Stale build caches".to_owned(),
            items: vec![
                CleanupItem {
                    path: format!("/{node}/cache/a.bin"),
                    bytes: 4 << 20,
                    links: 0,
                },
                CleanupItem {
                    path: format!("/{node}/cache/b.bin"),
                    bytes: 6 << 20,
                    links: 0,
                },
            ],
            total_bytes: 10 << 20,
        }])
    }

    fn approve_trash(&self, node: &str, paths: &[String]) -> Result<TrashJobResponse, ClientError> {
        let mut g = lock(&self.spy);
        g.approve_calls.push((node.to_owned(), paths.to_vec()));
        Ok(TrashJobResponse {
            id: "job-trash-42".to_owned(),
            state: "queued".to_owned(),
        })
    }

    fn get_ops_job(&self, id: &str) -> Result<OpsJobStatus, ClientError> {
        let mut g = lock(&self.spy);
        g.ops_job_polls += 1;
        let step = self.job_poll_step.fetch_add(1, Ordering::SeqCst);
        let state = if step == 0 { "running" } else { "completed" };
        Ok(OpsJobStatus {
            id: id.to_owned(),
            op: "trash".to_owned(),
            state: state.to_owned(),
            counts: OpsJobCounts {
                total: 2,
                done: if step == 0 { 1 } else { 2 },
                failed: 0,
                skipped: 0,
            },
            progress: OpsJobProgress {
                bytes: if step == 0 { 4 << 20 } else { 10 << 20 },
                ..OpsJobProgress::default()
            },
            error: None,
        })
    }

    fn auth_me(&self) -> Result<AuthMe, ClientError> {
        let g = lock(&self.spy);
        if g.unauthorized {
            return Err(ClientError::Status {
                status: 401,
                message: "sign in required".to_owned(),
            });
        }
        Ok(g.login_me.clone().unwrap_or(AuthMe {
            auth: true,
            kind: Some("virtual".to_owned()),
            name: Some("alice".to_owned()),
            admin: true,
            shared: false,
            method: Some("session".to_owned()),
        }))
    }

    fn login(&self, username: &str, _password: &str) -> Result<LoginResult, ClientError> {
        let mut g = lock(&self.spy);
        g.login_calls += 1;
        g.unauthorized = false;
        let me = g.login_me.clone().unwrap_or(AuthMe {
            auth: true,
            kind: Some("virtual".to_owned()),
            name: Some(username.to_owned()),
            admin: true,
            shared: false,
            method: Some("session".to_owned()),
        });
        Ok(LoginResult {
            me,
            session_cookie: "sess-token-xyz-999".to_owned(),
        })
    }

    fn logout(&self) -> Result<(), ClientError> {
        let mut g = lock(&self.spy);
        g.logout_calls += 1;
        g.unauthorized = true;
        Ok(())
    }

    fn list_admin_accounts(&self) -> Result<AdminAccountsResponse, ClientError> {
        let g = lock(&self.spy);
        Ok(g.admin_accounts.clone().unwrap_or(AdminAccountsResponse {
            accounts: vec![AdminAccount {
                name: "bob".to_owned(),
                admin: false,
            }],
            system: vec![AdminAccount {
                name: "ops".to_owned(),
                admin: false,
            }],
        }))
    }

    fn read_file_range(
        &self,
        _node: &str,
        _path: &str,
        _max_bytes: usize,
    ) -> Result<FileRead, ClientError> {
        let mut g = lock(&self.spy);
        g.preview_calls += 1;
        Ok(FileRead {
            bytes: b"hello".to_vec(),
            total_size: 5,
            truncated: false,
        })
    }

    fn file_download_url(&self, node: &str, path: &str) -> Option<String> {
        Some(format!(
            "https://hub.example.com/api/nodes/{node}/file?path={path}"
        ))
    }

    fn git_info(&self, _node: &str, _path: &str) -> Result<GitInfo, ClientError> {
        let mut g = lock(&self.spy);
        g.git_calls += 1;
        Ok(GitInfo::default())
    }

    fn set_perms(&self, _node: &str, _change: &PermsChange) -> Result<PermsResult, ClientError> {
        let mut g = lock(&self.spy);
        g.set_perms_calls += 1;
        Ok(PermsResult::default())
    }
}

fn make_state(store: ConfigStore, spy: Arc<Mutex<SpyState>>) -> AppState {
    let job_step = Arc::new(AtomicUsize::new(0));
    let connector: Connector = {
        let spy = spy.clone();
        Arc::new(move |ep: &Endpoint| {
            lock(&spy).endpoints.push(ep.clone());
            Arc::new(SpyBackend {
                spy: spy.clone(),
                job_poll_step: job_step.clone(),
            })
        })
    };
    let mut s = AppState::new(
        connector,
        store,
        Jobs::inline(),
        Arc::new(FakeHost::default()),
        DeviceInfo {
            name: "test-host".to_owned(),
            platform: "Linux".to_owned(),
        },
    );
    s.mac_titlebar = false;
    s
}

fn run_ui(s: AppState, size: (f32, f32)) -> Runtime<AppState> {
    let mut rt = Runtime::new(s, view, size, Env::new(true, 1.0));
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }
    rt
}

fn tap(rt: &mut Runtime<AppState>, key: &str) {
    let (x, y) = rt
        .find(key)
        .unwrap_or_else(|| panic!("expected element {key:?} to be present"));
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
}

#[test]
fn d05_account_sign_in_sign_out_and_401_handling() -> TestResult {
    let dir = scratch_dir("d05");
    let spy = Arc::new(Mutex::new(SpyState {
        unauthorized: true,
        ..SpyState::default()
    }));
    let mut s = make_state(ConfigStore::at(&dir), spy.clone());
    s.server_address = TextEdit::new("https://hub.example.com");
    s.server_name = TextEdit::new("Hub");
    s.submit_server();
    let sid = s.config.servers[0].id.clone();

    // 401 on initial connect/auth_me marks the server SignedOut.
    assert!(s.server_needs_sign_in(&sid));

    // Open sign-in modal, enter credentials, and submit.
    s.open_sign_in(&sid);
    s.sign_in_user = TextEdit::new("alice");
    s.sign_in_pass = TextEdit::new("correct-horse");
    s.submit_sign_in();

    assert!(s.sign_in_server.is_none());
    assert!(s.sign_in_pass.text.is_empty());
    assert_eq!(lock(&spy).login_calls, 1);
    assert_eq!(
        s.config.servers[0].session_cookie.as_deref(),
        Some("sess-token-xyz-999")
    );
    assert!(matches!(
        s.server_auth(&sid).map(|a| &a.status),
        Some(AuthStatus::SignedIn(me)) if me.name.as_deref() == Some("alice") && me.admin
    ));

    // Session cookie MUST NOT be written into plaintext config.json.
    let raw_cfg = std::fs::read_to_string(dir.join("config.json"))?;
    assert!(!raw_cfg.contains("sess-token-xyz-999"));

    // Reloading ConfigStore from disk restores the session cookie from the encrypted store.
    let reloaded = ConfigStore::at(&dir).load();
    assert_eq!(
        reloaded.servers[0].session_cookie.as_deref(),
        Some("sess-token-xyz-999")
    );

    // Sign out clears session cookie and calls logout.
    s.sign_out(&sid);
    assert_eq!(lock(&spy).logout_calls, 1);
    assert!(s.config.servers[0].session_cookie.is_none());
    assert!(s.server_needs_sign_in(&sid));

    let reloaded_after = ConfigStore::at(&dir).load();
    assert!(reloaded_after.servers[0].session_cookie.is_none());

    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}

#[test]
fn d13_legacy_plaintext_tokens_migrate_and_scrub_config() -> TestResult {
    let dir = scratch_dir("d13");
    let legacy_json = r#"{
        "servers": [{
            "id": "server-1",
            "name": "Legacy",
            "address": "https://legacy.example.com",
            "token": "legacy-api-secret-123",
            "agent_token": "legacy-agent-secret-456",
            "share_local": false
        }]
    }"#;
    std::fs::write(dir.join("config.json"), legacy_json)?;

    let store = ConfigStore::at(&dir);
    let loaded = store.load();
    assert_eq!(loaded.servers.len(), 1);
    assert_eq!(loaded.servers[0].token, "legacy-api-secret-123");
    assert_eq!(
        loaded.servers[0].agent_token.as_deref(),
        Some("legacy-agent-secret-456")
    );

    // Legacy plaintext secrets were scrubbed from config.json and sealed into secrets store.
    let scrubbed = std::fs::read_to_string(dir.join("config.json"))?;
    assert!(!scrubbed.contains("legacy-api-secret-123"));
    assert!(!scrubbed.contains("legacy-agent-secret-456"));
    let secret_blob = std::fs::read(dir.join(fd_keystore::SECRETS_FILE_NAME))?;
    assert!(
        !secret_blob
            .windows("legacy-api-secret-123".len())
            .any(|w| w == b"legacy-api-secret-123")
    );

    // Subsequent load still returns the migrated credentials.
    let loaded_again = ConfigStore::at(&dir).load();
    assert_eq!(loaded_again.servers[0].token, "legacy-api-secret-123");
    assert_eq!(
        loaded_again.servers[0].agent_token.as_deref(),
        Some("legacy-agent-secret-456")
    );

    // Deleting server secrets removes them completely.
    store.delete_server_secrets("server-1");
    let after_delete = ConfigStore::at(&dir).load();
    assert!(after_delete.servers[0].token.is_empty());
    assert!(after_delete.servers[0].agent_token.is_none());

    let _ = std::fs::remove_dir_all(&dir);
    Ok(())
}

#[test]
fn d14_non_localhost_http_warns_and_requires_confirmation() -> TestResult {
    let spy = Arc::new(Mutex::new(SpyState::default()));
    let mut s = make_state(ConfigStore::memory(), spy.clone());

    // Localhost and HTTPS never prompt.
    for safe in [
        "https://files.example.com",
        "http://localhost:8080",
        "http://127.0.0.1:8080",
        "http://[::1]:8080",
    ] {
        s.server_address = TextEdit::new(safe);
        s.server_token = TextEdit::new("tok-safe");
        s.submit_server();
        assert!(
            s.pending_http_confirm.is_none(),
            "safe address {safe} must not trigger HTTP warning"
        );
    }

    // Remote plaintext HTTP with token triggers warning modal and waits for confirmation.
    let before = s.config.servers.len();
    s.server_address = TextEdit::new("http://192.168.1.50:8080");
    s.server_name = TextEdit::new("LanHub");
    s.server_token = TextEdit::new("lan-secret");
    s.submit_server();
    assert_eq!(s.config.servers.len(), before);
    assert!(matches!(
        s.pending_http_confirm,
        Some(PendingHttpAction::AddServer { .. })
    ));

    // Render on phone viewport and cancel via modal button.
    let mut rt = run_ui(s, (390.0, 844.0));
    assert!(rt.find("http-warning-modal").is_some());
    tap(&mut rt, "btn-http-warn-cancel");
    assert!(rt.state.pending_http_confirm.is_none());
    assert_eq!(rt.state.config.servers.len(), before);

    // Submit again and confirm via modal button.
    rt.state.submit_server();
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(rt.find("http-warning-modal").is_some());
    tap(&mut rt, "btn-http-warn-confirm");
    assert!(rt.state.pending_http_confirm.is_none());
    assert_eq!(rt.state.config.servers.len(), before + 1);
    let lan_id = rt
        .state
        .config
        .servers
        .last()
        .ok_or("missing saved LAN server")?
        .id
        .clone();

    // Signing in to the same remote HTTP server also warns before sending password.
    rt.state.open_sign_in(&lan_id);
    rt.state.sign_in_user = TextEdit::new("alice");
    rt.state.sign_in_pass = TextEdit::new("pw123");
    rt.state.submit_sign_in();
    assert_eq!(lock(&spy).login_calls, 0);
    assert!(matches!(
        rt.state.pending_http_confirm,
        Some(PendingHttpAction::SignIn { .. })
    ));
    rt.state.confirm_http_warning();
    assert_eq!(lock(&spy).login_calls, 1);

    // Saving an agent token on remote HTTP also warns first.
    *rt.state.agent_edit_mut(&lan_id) = TextEdit::new("agent-token-0123456789abcdef");
    rt.state.save_agent_token(&lan_id);
    assert!(matches!(
        rt.state.pending_http_confirm,
        Some(PendingHttpAction::SaveAgentToken { .. })
    ));
    assert!(
        rt.state
            .config
            .server(&lan_id)
            .ok_or("missing LAN server")?
            .agent_token
            .is_none()
    );
    rt.state.confirm_http_warning();
    assert_eq!(
        rt.state
            .config
            .server(&lan_id)
            .ok_or("missing LAN server")?
            .agent_token
            .as_deref(),
        Some("agent-token-0123456789abcdef")
    );
    Ok(())
}

#[test]
fn w03_view_as_is_visibility_only_on_desktop_and_phone() {
    let spy = Arc::new(Mutex::new(SpyState::default()));
    let mut s = make_state(ConfigStore::memory(), spy.clone());
    s.server_address = TextEdit::new("https://hub.example.com");
    s.server_name = TextEdit::new("Hub");
    s.submit_server();
    let sid = s.config.servers[0].id.clone();
    s.open_node(&sid, "mac-studio");
    s.press_entry("/secret.txt", false, false);

    // Enter View-as as virtual user bob.
    s.toggle_view_as_picker(&sid);
    assert!(
        s.server_auth(&sid)
            .and_then(|a| a.admin_accounts.as_ref())
            .is_some()
    );
    s.start_view_as(&sid, ViewAsTarget::new("virt", "bob"));
    assert_eq!(
        s.server_view_as(&sid)
            .map(ViewAsTarget::header_value)
            .as_deref(),
        Some("virt:bob")
    );
    assert!(
        lock(&spy)
            .endpoints
            .iter()
            .any(|ep| ep.view_as.as_deref() == Some("virt:bob"))
    );

    // Content previews, git info, downloads, permission edits, and cleanup must stay blocked.
    let preview_before = lock(&spy).preview_calls;
    let git_before = lock(&spy).git_calls;
    let perms_before = lock(&spy).set_perms_calls;
    let cleanup_before = lock(&spy).cleanup_read_calls;

    s.press_entry("/secret.txt", false, false);
    s.toggle_pane(Pane::Preview);
    assert!(s.file_download_url("/secret.txt").is_none());
    s.apply_perm_mode();
    s.set_tab(Tab::Cleanup);

    {
        let g = lock(&spy);
        assert_eq!(
            g.preview_calls, preview_before,
            "preview must not run in View-as"
        );
        assert_eq!(g.git_calls, git_before, "git info must not run in View-as");
        assert_eq!(
            g.set_perms_calls, perms_before,
            "chmod must not run in View-as"
        );
        assert_eq!(
            g.cleanup_read_calls, cleanup_before,
            "cleanup candidates must not run in View-as"
        );
    }

    // Desktop viewport shows global View-as banner and Cleanup disabled card.
    let rt_desktop = run_ui(s, (1280.0, 800.0));
    assert!(rt_desktop.find("view-as-banner").is_some());
    assert!(rt_desktop.find("cleanup-view-as-blocked").is_some());

    // Phone viewport also shows global View-as banner and allows exiting via button.
    let mut rt_phone = run_ui(rt_desktop.state, (390.0, 844.0));
    assert!(rt_phone.find("view-as-banner").is_some());
    tap(&mut rt_phone, "btn-exit-view-as");
    assert!(rt_phone.state.server_view_as(&sid).is_none());
    assert!(rt_phone.find("view-as-banner").is_none());
    assert!(rt_phone.state.file_download_url("/secret.txt").is_some());
}

#[test]
fn d19_server_cleanup_node_switch_confirm_and_job_poll() {
    let spy = Arc::new(Mutex::new(SpyState::default()));
    let mut s = make_state(ConfigStore::memory(), spy.clone());
    s.server_address = TextEdit::new("https://hub.example.com");
    s.server_name = TextEdit::new("Hub");
    s.submit_server();
    let sid = s.config.servers[0].id.clone();

    // Open server-side Cleanup tab.
    s.open_server_cleanup(&sid, Some("mac-studio"));
    assert_eq!(s.tab(), Tab::Cleanup);
    assert_eq!(s.cur().selected_node.as_deref(), Some("mac-studio"));
    assert_eq!(s.cur().cleanup.len(), 1);

    // Switch node inside Cleanup without leaving Tab::Cleanup.
    s.select_cleanup_node("hq0".to_owned());
    assert_eq!(s.tab(), Tab::Cleanup);
    assert_eq!(s.cur().selected_node.as_deref(), Some("hq0"));
    assert_eq!(s.cur().cleanup[0].id, "cache-hq0");

    // Toggle whole group and verify two-step confirmation UI.
    s.toggle_cleanup_group("cache-hq0");
    assert_eq!(s.cur().selected_cleanup.len(), 2);

    let mut rt = run_ui(s, (1100.0, 800.0));
    assert!(rt.find("cleanup-summary").is_some());
    assert!(rt.find("cleanup-nodes").is_some());
    tap(&mut rt, "btn-approve-trash");
    assert!(rt.find("cleanup-confirm-box").is_some());
    assert!(lock(&spy).approve_calls.is_empty());

    // Confirming submits the server trash job and schedules polling.
    tap(&mut rt, "btn-confirm-trash");
    assert_eq!(lock(&spy).approve_calls.len(), 1);
    assert_eq!(lock(&spy).approve_calls[0].0, "hq0");
    assert_eq!(lock(&spy).approve_calls[0].1.len(), 2);
    assert!(rt.find("cleanup-job-status").is_some());

    // Force poll timer expiry and advance ops job from queued -> running -> completed.
    let now = Instant::now();
    let past = now - Duration::from_secs(5);
    rt.state.cur_mut().cleanup_job_poll_at = Some(past);
    rt.state.poll_cleanup_jobs(now);
    assert_eq!(
        rt.state
            .cur()
            .cleanup_job
            .as_ref()
            .map(|j| j.state.as_str()),
        Some("running")
    );
    rt.state.cur_mut().cleanup_job_poll_at = Some(past);
    rt.state.poll_cleanup_jobs(now);
    assert_eq!(
        rt.state
            .cur()
            .cleanup_job
            .as_ref()
            .map(|j| j.state.as_str()),
        Some("completed")
    );
    assert!(rt.state.cur().cleanup_job_poll_at.is_none());

    // Cleanup error surfaces visibly in cleanup-error card.
    lock(&spy).cleanup_error = Some("agent offline".to_owned());
    rt.state.select_cleanup_node("mac-studio".to_owned());
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(rt.find("cleanup-error").is_some());
}
