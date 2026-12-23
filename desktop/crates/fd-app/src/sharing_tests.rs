//! Tests of the sharing owner election and the live sync between app processes.
//!
//! Two `AppState` values in one test stand for two app processes that use one config folder:
//! the OS lock works between two open files, so it does not matter that they share a process.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use fd_client::MockBackend;

use crate::AppState;
use crate::config::{AppConfig, ConfigStore, ServerConfig};
use crate::local::{Control, DeviceInfo};
use crate::sharing::fake::FakeHost;
use crate::sharing::{STATE_FILE, SharingStateFile};
use crate::state::SharingState;
use crate::worker::Jobs;

const TOKEN_A: &str = "aaaaaaaaaaaaaaaa";
const TOKEN_B: &str = "bbbbbbbbbbbbbbbb";

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("fd-sharing-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn server(id: &str, token: Option<&str>, share: bool) -> ServerConfig {
    ServerConfig {
        id: id.to_owned(),
        name: id.to_owned(),
        address: format!("https://{id}.example.com"),
        token: String::new(),
        agent_token: token.map(str::to_owned),
        session_cookie: None,
        share_local: share,
        share_port: None,
    }
}

fn save(dir: &Path, servers: Vec<ServerConfig>) {
    let config = AppConfig {
        servers,
        ..AppConfig::default()
    };
    assert!(ConfigStore::at(dir).save(&config).is_ok());
}

/// One app process: its own state and its own fake host, on the shared config folder.
fn process(dir: &Path) -> (AppState, Arc<FakeHost>) {
    let host = Arc::new(FakeHost::default());
    let mut s = AppState::new(
        Arc::new(|_| Arc::new(MockBackend::sample())),
        ConfigStore::at(dir),
        Jobs::inline(),
        host.clone(),
        DeviceInfo {
            name: "dev".to_owned(),
            platform: "Linux".to_owned(),
        },
    );
    s.control = Control::Process;
    (s, host)
}

/// A pause, so that two writes of one file never share a time stamp.
fn settle() {
    std::thread::sleep(Duration::from_millis(30));
}

#[test]
fn only_the_first_process_owns_the_services_and_the_second_starts_none() {
    let dir = scratch("elect");
    save(&dir, vec![server("a", Some(TOKEN_A), true)]);
    let (mut first, host1) = process(&dir);
    let (mut second, host2) = process(&dir);
    first.start_sharing();
    second.start_sharing();
    assert!(first.owns_sharing());
    assert!(!second.owns_sharing());
    assert_eq!(host1.running(), vec!["a".to_owned()]);
    assert!(
        host2.calls().is_empty(),
        "no duplicate service: {:?}",
        host2.calls()
    );
    // later actions of the second process never start a service either
    second.set_share_local("a", true);
    second.save_agent_token("a");
    second.save_shared_path();
    second.sync_with_others();
    assert!(host2.calls().is_empty(), "{:?}", host2.calls());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_follower_shows_the_live_state_of_the_owner_and_not_private() {
    let dir = scratch("state");
    save(
        &dir,
        vec![
            server("a", Some(TOKEN_A), true),
            server("d", Some("short"), true),
            server("c", Some(TOKEN_B), false),
        ],
    );
    let (mut owner, _) = process(&dir);
    let (mut follower, host) = process(&dir);
    owner.start_sharing();
    follower.start_sharing();
    assert!(!follower.owns_sharing());
    assert_eq!(follower.sharing_state(), SharingState::Shared);
    assert_eq!(follower.shared_with().len(), 1);
    assert_eq!(
        follower.share_port_of("a"),
        owner.share_port_of("a"),
        "the same port"
    );
    assert!(follower.share_port_of("a").is_some());
    assert!(
        follower.share_error_of("d").is_some(),
        "the error shows too"
    );
    assert_eq!(follower.share_error_of("c"), None);
    assert!(host.calls().is_empty());
    // the file is the channel
    let file = SharingStateFile::read(&dir);
    assert!(
        file.0
            .get("a")
            .is_some_and(|s| s.running && s.port.is_some())
    );
    assert!(
        file.0
            .get("d")
            .is_some_and(|s| !s.running && s.error.is_some())
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn turning_sharing_off_in_a_follower_stops_the_service_of_the_owner() {
    let dir = scratch("toggle");
    save(
        &dir,
        vec![
            server("a", Some(TOKEN_A), true),
            server("b", Some(TOKEN_B), true),
        ],
    );
    let (mut owner, host) = process(&dir);
    let (mut follower, follower_host) = process(&dir);
    owner.start_sharing();
    follower.start_sharing();
    assert_eq!(host.running(), vec!["a".to_owned(), "b".to_owned()]);
    settle();

    follower.set_share_local("a", false);
    assert!(
        !ConfigStore::at(&dir).load().servers[0].share_local,
        "the follower saved the switch"
    );
    assert_eq!(
        host.running().len(),
        2,
        "nothing stops before the owner looks"
    );
    assert!(owner.sync_with_others());
    assert_eq!(host.running(), vec!["b".to_owned()], "only a stopped");
    assert!(owner.share_port_of("a").is_none());
    assert!(follower.sync_with_others());
    assert!(follower.share_port_of("a").is_none());
    assert_eq!(follower.shared_with().len(), 1);

    // and on again
    settle();
    follower.set_share_local("a", true);
    assert!(owner.sync_with_others());
    assert_eq!(host.running(), vec!["a".to_owned(), "b".to_owned()]);
    assert!(follower_host.calls().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_damaged_config_keeps_the_current_settings_and_sharing() {
    let dir = scratch("damaged-config");
    save(&dir, vec![server("a", Some(TOKEN_A), true)]);
    let (mut owner, host) = process(&dir);
    owner.start_sharing();
    let original = owner.config.clone();
    assert_eq!(host.running(), ["a"]);

    let path = dir.join(crate::config::CONFIG_FILE);
    assert!(std::fs::write(&path, r#"{"servers":["#).is_ok());
    assert!(!owner.sync_with_others());
    assert!(!owner.sync_with_others());
    assert_eq!(owner.config, original);
    assert_eq!(host.running(), ["a"]);

    save(&dir, vec![server("a", Some(TOKEN_A), false)]);
    assert!(owner.sync_with_others());
    assert!(!owner.config.servers[0].share_local);
    assert!(host.running().is_empty());
    owner.shutdown_sharing();
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_token_and_a_folder_saved_in_a_follower_restart_the_services_of_the_owner() {
    let dir = scratch("restart");
    save(
        &dir,
        vec![
            server("a", Some(TOKEN_A), true),
            server("b", Some(TOKEN_B), true),
        ],
    );
    let (mut owner, host) = process(&dir);
    let (mut follower, _) = process(&dir);
    owner.start_sharing();
    follower.start_sharing();
    let before = host.specs().len();
    settle();

    follower.agent_edit_mut("a").text = "cccccccccccccccc".to_owned();
    follower.save_agent_token("a");
    assert!(owner.sync_with_others());
    let specs = host.specs();
    assert_eq!(specs.len(), before + 1, "only the service of a restarts");
    let last = specs.last().cloned().unwrap_or_else(|| specs[0].clone());
    assert_eq!(
        (last.server_id.as_str(), last.token.as_str()),
        ("a", "cccccccccccccccc")
    );

    settle();
    let folder = dir.join("shared");
    follower.shared_path.text = folder.display().to_string();
    follower.save_shared_path();
    assert!(owner.sync_with_others());
    let roots: Vec<String> = host
        .specs()
        .iter()
        .rev()
        .take(2)
        .map(|s| s.root.clone())
        .collect();
    assert!(
        roots.iter().all(|r| *r == folder.display().to_string()),
        "both services restart with the new folder: {roots:?}"
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn removing_a_server_in_a_follower_stops_its_service_and_cleans_its_folder() {
    let dir = scratch("remove");
    save(
        &dir,
        vec![
            server("a", Some(TOKEN_A), true),
            server("b", Some(TOKEN_B), true),
        ],
    );
    let (mut owner, host) = process(&dir);
    let (mut follower, _) = process(&dir);
    owner.start_sharing();
    follower.start_sharing();
    for id in ["a", "b"] {
        assert!(std::fs::create_dir_all(dir.join("sharing").join(id)).is_ok());
    }
    settle();
    follower.remove_server("a");
    follower.remove_server("a");
    assert_eq!(ConfigStore::at(&dir).load().servers.len(), 1);
    assert!(owner.sync_with_others());
    assert_eq!(host.running(), vec!["b".to_owned()]);
    assert!(owner.config.server("a").is_none());
    assert!(!dir.join("sharing/a").exists(), "the state folder is gone");
    assert!(dir.join("sharing/b").exists(), "the other one stays");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_follower_takes_the_lock_when_the_owner_leaves() {
    let dir = scratch("takeover");
    save(&dir, vec![server("a", Some(TOKEN_A), true)]);
    let (mut owner, _) = process(&dir);
    let (mut follower, host) = process(&dir);
    owner.start_sharing();
    follower.start_sharing();
    assert!(!follower.sync_with_others() || !follower.owns_sharing());
    assert!(host.calls().is_empty());
    owner.shutdown_sharing();
    assert!(
        !dir.join(STATE_FILE).exists(),
        "the owner removes its state when it leaves"
    );
    assert!(follower.sync_with_others());
    assert!(follower.owns_sharing());
    assert_eq!(host.running(), vec!["a".to_owned()]);
    assert!(
        SharingStateFile::read(&dir)
            .0
            .get("a")
            .is_some_and(|s| s.running),
        "the new owner publishes"
    );
    // the old owner does not start anything again
    owner.sync_with_others();
    assert!(!owner.owns_sharing());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_second_app_start_next_to_a_live_owner_never_takes_over() {
    let dir = scratch("second");
    save(&dir, vec![server("a", Some(TOKEN_A), true)]);
    let (mut owner, host) = process(&dir);
    owner.start_sharing();
    let (mut second, second_host) = process(&dir);
    second.start_sharing();
    for _ in 0..3 {
        second.sync_with_others();
        owner.sync_with_others();
    }
    assert!(owner.owns_sharing());
    assert!(!second.owns_sharing());
    assert_eq!(host.running(), vec!["a".to_owned()]);
    assert!(second_host.calls().is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn with_no_config_folder_sharing_fails_closed() {
    let host = Arc::new(FakeHost::default());
    let mut s = AppState::new(
        Arc::new(|_| Arc::new(MockBackend::sample())),
        ConfigStore::memory(),
        Jobs::inline(),
        host.clone(),
        DeviceInfo {
            name: "dev".to_owned(),
            platform: "Linux".to_owned(),
        },
    );
    s.control = Control::Process;
    assert!(s.share_root.is_none());
    s.config.servers.push(server("a", Some(TOKEN_A), false));
    s.set_share_local("a", true);
    assert!(
        host.specs().is_empty(),
        "no /tmp fallback: {:?}",
        host.calls()
    );
    assert!(s.share_error_of("a").is_some());
    assert!(!std::env::temp_dir().join("filedeck/sharing/a").exists());
}

#[test]
fn removing_a_server_removes_its_state_folder() {
    let dir = scratch("clean");
    save(
        &dir,
        vec![
            server("a", Some(TOKEN_A), true),
            server("b", Some(TOKEN_B), false),
        ],
    );
    let (mut s, host) = process(&dir);
    s.start_sharing();
    for id in ["a", "b"] {
        assert!(std::fs::create_dir_all(dir.join("sharing").join(id)).is_ok());
    }
    s.remove_server("b");
    s.remove_server("b");
    assert!(
        !dir.join("sharing/b").exists(),
        "a server that is gone leaves no folder"
    );
    assert!(dir.join("sharing/a").exists());
    assert_eq!(host.running(), vec!["a".to_owned()]);
    let _ = std::fs::remove_dir_all(&dir);
}
