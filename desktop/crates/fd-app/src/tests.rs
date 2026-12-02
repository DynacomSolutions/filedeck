use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use fd_client::{
    Backend, CleanupGroup, ClientError, DiskPressureSnapshot, DuEntry, FsEntry, MockBackend,
    NodeInfo, TrashJobResponse,
};
use rune::{Env, Runtime, TextEdit};

use crate::config::ConfigStore;
use crate::daemon::{self, DaemonCtl};
use crate::local::DeviceInfo;
use crate::state::{Conn, Connector, Source};
use crate::worker::{Jobs, Payload, Response, Ticket};
use crate::{AppState, Tab, view};

fn pos(rt: &Runtime<AppState>, key: &str) -> (f32, f32) {
    match rt.find(key) {
        Some(p) => p,
        None => panic!("{key} missing"),
    }
}

fn tap(rt: &mut Runtime<AppState>, key: &str) {
    let (x, y) = pos(rt, key);
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
}

fn runtime(state: AppState, size: (f32, f32)) -> Runtime<AppState> {
    let mut rt = Runtime::new(state, view, size, Env::new(true, 1.0));
    rt.frame(0.0);
    rt.frame(1.0 / 60.0);
    rt
}

#[derive(Default)]
struct Counts {
    nodes: AtomicUsize,
    list: AtomicUsize,
    du: AtomicUsize,
    pressure: AtomicUsize,
    cleanup: AtomicUsize,
}

/// A mock that counts its calls, so tests see which tab fetched what.
struct Counting {
    inner: MockBackend,
    counts: Arc<Counts>,
    delay: Duration,
}

impl Backend for Counting {
    fn list_nodes(&self) -> Result<Vec<NodeInfo>, ClientError> {
        std::thread::sleep(self.delay);
        self.counts.nodes.fetch_add(1, Ordering::SeqCst);
        self.inner.list_nodes()
    }
    fn list_dir(&self, node: &str, path: &str) -> Result<Vec<FsEntry>, ClientError> {
        self.counts.list.fetch_add(1, Ordering::SeqCst);
        self.inner.list_dir(node, path)
    }
    fn du(&self, node: &str, path: &str) -> Result<Vec<DuEntry>, ClientError> {
        self.counts.du.fetch_add(1, Ordering::SeqCst);
        self.inner.du(node, path)
    }
    fn disk_pressure(&self, node: &str) -> Result<DiskPressureSnapshot, ClientError> {
        self.counts.pressure.fetch_add(1, Ordering::SeqCst);
        self.inner.disk_pressure(node)
    }
    fn cleanup_candidates(&self, node: &str) -> Result<Vec<CleanupGroup>, ClientError> {
        self.counts.cleanup.fetch_add(1, Ordering::SeqCst);
        self.inner.cleanup_candidates(node)
    }
    fn approve_trash(&self, node: &str, paths: &[String]) -> Result<TrashJobResponse, ClientError> {
        self.inner.approve_trash(node, paths)
    }
}

fn counting(counts: &Arc<Counts>, delay: Duration) -> Connector {
    let counts = counts.clone();
    Arc::new(move |_| {
        Arc::new(Counting {
            inner: MockBackend::sample(),
            counts: counts.clone(),
            delay,
        })
    })
}

fn device() -> DeviceInfo {
    DeviceInfo {
        name: "test-device".to_owned(),
        platform: "Linux".to_owned(),
    }
}

fn ctl() -> DaemonCtl {
    let mut ctl = DaemonCtl::system();
    ctl.port = 1;
    ctl
}

fn scratch(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("fd-app-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

#[test]
fn first_run_shows_this_device_and_an_add_server_card_and_connects_to_nothing() {
    let counts = Arc::new(Counts::default());
    let state = AppState::new(
        counting(&counts, Duration::ZERO),
        ConfigStore::memory(),
        Jobs::inline(),
        ctl(),
        device(),
    );
    let rt = runtime(state, (390.0, 844.0));
    assert!(rt.state.config.servers.is_empty());
    assert!(rt.state.source.is_none());
    assert_eq!(rt.state.conn, Conn::Idle);
    assert!(rt.find("card-this-device").is_some());
    assert!(rt.find("card-add-server-empty").is_some());
    assert!(rt.find("btn-add-server").is_some());
    assert_eq!(counts.nodes.load(Ordering::SeqCst), 0, "no call was made");
}

#[test]
fn add_server_form_validates_saves_and_connects() {
    let counts = Arc::new(Counts::default());
    let dir = scratch("add");
    let state = AppState::new(
        counting(&counts, Duration::ZERO),
        ConfigStore::at(&dir),
        Jobs::inline(),
        ctl(),
        device(),
    );
    let mut rt = runtime(state, (390.0, 844.0));
    tap(&mut rt, "btn-add-server");
    assert_eq!(rt.state.tab, Tab::AddServer);
    for key in [
        "input-server-name",
        "input-server-address",
        "input-server-token",
        "btn-save-server",
        "btn-cancel-server",
    ] {
        assert!(rt.find(key).is_some(), "{key} missing");
    }

    // an empty address is refused and nothing is saved
    tap(&mut rt, "btn-save-server");
    assert!(rt.state.form_error.is_some());
    assert!(rt.state.config.servers.is_empty());

    rt.state.server_name = TextEdit::new("Office");
    rt.state.server_address = TextEdit::new("server.example.com:8080");
    rt.state.server_token = TextEdit::new("tok");
    tap(&mut rt, "btn-save-server");
    assert_eq!(rt.state.tab, Tab::Devices);
    assert_eq!(rt.state.config.servers.len(), 1);
    let saved = &rt.state.config.servers[0];
    assert_eq!(saved.name, "Office");
    assert_eq!(saved.address, "https://server.example.com:8080");
    assert_eq!(saved.token, "tok");
    assert_eq!(rt.state.conn, Conn::Connected);
    assert_eq!(counts.nodes.load(Ordering::SeqCst), 1);
    assert!(rt.find("server-server-1").is_some());
    assert!(rt.find("node-node-a").is_some());
    assert!(rt.find("card-add-server-empty").is_none());

    // a second state reads the saved list and reconnects to the active server
    let again = AppState::new(
        counting(&counts, Duration::ZERO),
        ConfigStore::at(&dir),
        Jobs::inline(),
        ctl(),
        device(),
    );
    assert_eq!(again.config.servers.len(), 1);
    assert_eq!(again.source, Some(Source::Server("server-1".to_owned())));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn servers_can_be_switched_and_removed_with_a_confirm_press() {
    let mut state = AppState::demo();
    state.server_address = TextEdit::new("https://second.example.com");
    state.submit_server();
    assert_eq!(state.config.servers.len(), 2);
    assert_eq!(state.source, Some(Source::Server("server-2".to_owned())));
    let mut rt = runtime(state, (390.0, 844.0));
    tap(&mut rt, "btn-open-server-1");
    assert_eq!(rt.state.source, Some(Source::Server("server-1".to_owned())));

    tap(&mut rt, "btn-remove-server-1");
    assert_eq!(rt.state.config.servers.len(), 2, "first press only asks");
    tap(&mut rt, "btn-remove-server-1");
    assert_eq!(rt.state.config.servers.len(), 1);
    assert!(rt.state.source.is_none());
    assert!(rt.state.config.active_server.is_none());
}

#[test]
fn each_tab_fetches_only_its_own_data_and_only_once() {
    let counts = Arc::new(Counts::default());
    let mut state = AppState::new(
        counting(&counts, Duration::ZERO),
        ConfigStore::memory(),
        Jobs::inline(),
        ctl(),
        device(),
    );
    state.server_address = TextEdit::new("https://one.example.com");
    state.submit_server();
    let get = |c: &AtomicUsize| c.load(Ordering::SeqCst);
    assert_eq!(get(&counts.nodes), 1);
    assert_eq!(
        [
            get(&counts.list),
            get(&counts.du),
            get(&counts.pressure),
            get(&counts.cleanup)
        ],
        [0, 0, 0, 0],
        "connecting loads the node list and nothing else"
    );
    state.set_tab(Tab::Sizes);
    assert_eq!([get(&counts.list), get(&counts.du)], [0, 1]);
    state.set_tab(Tab::Browse);
    assert_eq!([get(&counts.list), get(&counts.du)], [1, 1]);
    state.set_tab(Tab::Sizes);
    state.set_tab(Tab::Browse);
    assert_eq!([get(&counts.list), get(&counts.du)], [1, 1], "no refetch");
    state.set_tab(Tab::Pressure);
    state.set_tab(Tab::Cleanup);
    assert_eq!([get(&counts.pressure), get(&counts.cleanup)], [1, 1]);
    assert_eq!(state.entries.len(), 2);
    assert!(state.pressure.is_some());
    assert_eq!(state.cleanup.len(), 1);
}

#[test]
fn a_slow_server_never_blocks_the_ui_thread() {
    let counts = Arc::new(Counts::default());
    let (jobs, _waker) = Jobs::threaded();
    let mut state = AppState::new(
        counting(&counts, Duration::from_millis(400)),
        ConfigStore::memory(),
        jobs,
        ctl(),
        device(),
    );
    state.server_address = TextEdit::new("https://slow.example.com");
    let start = Instant::now();
    state.submit_server();
    state.set_tab(Tab::Browse);
    state.set_tab(Tab::Sizes);
    assert!(
        start.elapsed() < Duration::from_millis(150),
        "actions took {:?}",
        start.elapsed()
    );
    assert_eq!(state.conn, Conn::Connecting);
    assert!(state.nodes.is_empty());

    // the answer arrives later through the channel
    let deadline = Instant::now() + Duration::from_secs(5);
    while state.conn != Conn::Connected && Instant::now() < deadline {
        state.pump();
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(state.conn, Conn::Connected);
    assert_eq!(state.nodes.len(), 2);
    // the Sizes tab was open, so its data followed the node list
    let deadline = Instant::now() + Duration::from_secs(5);
    while state.du_entries.is_empty() && Instant::now() < deadline {
        state.pump();
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(state.du_entries.len(), 3);
}

#[test]
fn answers_for_a_view_that_is_gone_are_dropped() {
    let mut state = AppState::demo();
    state.set_tab(Tab::Browse);
    let before = state.entries.clone();
    assert_eq!(before.len(), 2);
    state.select_node("node-b".to_owned());
    // an old answer from node-a, from before the switch
    state.apply(Response {
        generation: 0,
        payload: Payload::List(
            Ticket {
                generation: 0,
                node: "node-a".to_owned(),
                path: "/".to_owned(),
            },
            Ok(Vec::new()),
        ),
    });
    assert_eq!(state.selected_node.as_deref(), Some("node-b"));
    assert_eq!(state.entries.len(), 2, "the stale empty list was ignored");
}

#[test]
fn browse_goes_into_a_folder_and_back_up() {
    let mut state = AppState::demo();
    state.set_tab(Tab::Browse);
    state.open_dir("/Projects/app".to_owned());
    assert_eq!(state.current_path, "/Projects/app");
    state.go_up();
    assert_eq!(state.current_path, "/Projects");
    state.go_up();
    assert_eq!(state.current_path, "/");
    state.go_up();
    assert_eq!(state.current_path, "/");
}

#[test]
fn navigation_is_a_bottom_bar_on_phones_and_a_sidebar_on_desktops() {
    let mut narrow = runtime(AppState::demo(), (390.0, 844.0));
    narrow.rt_frames();
    let (_, y) = pos(&narrow, "tab-devices");
    assert!(y > 700.0, "bottom bar, got y={y}");
    let (x0, _) = pos(&narrow, "tab-devices");
    let (x1, _) = pos(&narrow, "tab-settings");
    assert!(x1 > x0 + 150.0, "tabs sit side by side");

    let mut wide = runtime(AppState::demo(), (1100.0, 700.0));
    wide.rt_frames();
    let (x, y0) = pos(&wide, "tab-devices");
    let (_, y1) = pos(&wide, "tab-settings");
    assert!(x < 224.0, "sidebar, got x={x}");
    assert!(y1 > y0 + 100.0, "tabs stack vertically");
}

trait Frames {
    fn rt_frames(&mut self);
}

impl Frames for Runtime<AppState> {
    fn rt_frames(&mut self) {
        for i in 0..4 {
            self.frame(f64::from(i) / 60.0);
        }
    }
}

#[test]
fn the_bottom_bar_stays_above_the_safe_area_and_gives_way_to_the_keyboard() {
    let mut rt = runtime(AppState::demo(), (390.0, 844.0));
    rt.set_safe_area([36.0, 0.0, 24.0, 0.0]);
    rt.rt_frames();
    let (_, y) = pos(&rt, "tab-devices");
    assert!(y < 844.0 - 24.0, "above the home indicator, got y={y}");

    rt.set_keyboard_inset(300.0);
    rt.rt_frames();
    assert!(
        rt.find("tab-devices").is_none(),
        "the keyboard hides the bar"
    );
    rt.set_keyboard_inset(0.0);
    rt.rt_frames();
    assert!(rt.find("tab-devices").is_some());
}

#[test]
fn cleanup_item_is_ticked_and_approved_through_the_worker() {
    let mut rt = runtime(AppState::demo(), (390.0, 844.0));
    assert_eq!(rt.state.nodes.len(), 2);
    assert_eq!(rt.state.selected_node.as_deref(), Some("node-a"));

    tap(&mut rt, "tab-cleanup");
    assert_eq!(rt.state.tab, Tab::Cleanup);
    assert!(rt.state.selected_cleanup.is_empty());

    tap(&mut rt, "cleanup-/Caches/DerivedData");
    assert!(rt.state.selected_cleanup.contains("/Caches/DerivedData"));

    tap(&mut rt, "btn-approve-trash");
    assert!(rt.state.selected_cleanup.is_empty());
    assert!(rt.state.status_message.contains("Queued trash job"));
}

struct ScriptedRunner;

impl daemon::Runner for ScriptedRunner {
    fn run(&self, program: &str, _args: &[String]) -> daemon::RunResult {
        if program == "bash" {
            Ok((
                daemon::EXIT_NEEDS_SUDO,
                "sudo launchctl bootout system/x\n".to_owned(),
            ))
        } else {
            Ok((0, "501\n".to_owned()))
        }
    }
}

#[test]
fn this_device_card_shows_the_daemon_and_keeps_the_macos_migration() {
    let mut state = AppState::empty_demo();
    state.show_daemon_card = true;
    state.daemon_ctl = DaemonCtl {
        layout: daemon::Layout {
            exe: "/nonexistent/FileDeck.app/Contents/MacOS/filedeck".into(),
            home: "/nonexistent/home".into(),
            legacy_binary: "/nonexistent/legacy".into(),
            legacy_plist_dir: "/nonexistent/daemons".into(),
        },
        runner: Arc::new(ScriptedRunner),
        port: 1,
    };
    state.refresh_daemon();
    let mut rt = runtime(state, (700.0, 900.0));
    for key in [
        "card-this-device",
        "pill-local-state",
        "btn-daemon-start",
        "btn-daemon-stop",
        "btn-daemon-replace",
    ] {
        assert!(rt.find(key).is_some(), "{key} missing");
    }
    let status = rt.state.local.clone();
    assert!(
        status.is_some_and(|l| !l.running
            && !l.detail.legacy_detected()
            && !l.detail.bundled_present)
    );

    // the helper is missing in this layout, so Replace reports it without running bash
    tap(&mut rt, "btn-daemon-replace");
    assert!(rt.state.last_error.is_some());
    assert!(
        rt.state
            .daemon_message
            .join(" ")
            .contains("Migration helper not found")
    );
}

#[test]
fn shared_path_is_saved_in_the_config_and_must_be_absolute() {
    let dir = scratch("path");
    let mut state = AppState::new(
        crate::state::mock_connector(),
        ConfigStore::at(&dir),
        Jobs::inline(),
        ctl(),
        device(),
    );
    state.shared_path = TextEdit::new("relative");
    state.save_shared_path();
    assert!(state.last_error.is_some());
    state.shared_path = TextEdit::new("/srv/share");
    state.save_shared_path();
    assert_eq!(state.shared_path_in_use(), "/srv/share");
    let reread = ConfigStore::at(&dir).load();
    assert_eq!(reread.local.shared_path, "/srv/share");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_unwritable_config_folder_keeps_the_app_working() {
    let dir = scratch("blocked");
    let _ = std::fs::create_dir_all(&dir);
    let blocker = dir.join("file");
    let _ = std::fs::write(&blocker, "x");
    let mut state = AppState::new(
        crate::state::mock_connector(),
        ConfigStore::at(&blocker.join("sub")),
        Jobs::inline(),
        ctl(),
        device(),
    );
    state.server_address = TextEdit::new("https://one.example.com");
    state.submit_server();
    assert_eq!(state.config.servers.len(), 1, "kept in memory");
    assert!(
        state
            .config_error
            .as_deref()
            .is_some_and(|e| e.contains("not saved"))
    );
    assert_eq!(state.conn, Conn::Connected);
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_theme_choice_is_saved() {
    let dir = scratch("theme");
    let mut state = AppState::new(
        crate::state::mock_connector(),
        ConfigStore::at(&dir),
        Jobs::inline(),
        ctl(),
        device(),
    );
    state.set_dark(false);
    assert_eq!(ConfigStore::at(&dir).load().dark, Some(false));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn no_fixed_server_address_is_left_in_the_app_code() {
    // built in pieces so this file does not match its own search
    let needle = ["files", "dynacom", "dev"].join(".");
    let crates = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("..");
    let mut stack = vec![crates];
    let mut hits = Vec::new();
    while let Some(dir) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in read.flatten() {
            let path = entry.path();
            if path.is_dir() {
                stack.push(path);
            } else if path.extension().is_some_and(|e| e == "rs") {
                let text = std::fs::read_to_string(&path).unwrap_or_default();
                if text.contains(&needle) {
                    hits.push(path);
                }
            }
        }
    }
    assert!(hits.is_empty(), "fixed address found in {hits:?}");
}

#[test]
fn the_ui_has_no_hub_wording() {
    let ui = include_str!("ui.rs");
    let state = include_str!("state.rs");
    for (name, src) in [("ui.rs", ui), ("state.rs", state)] {
        assert!(!src.to_lowercase().contains("hub"), "{name} mentions a hub");
    }
}

#[test]
fn android_manifest_has_icons_splash_and_no_action_bar() {
    let manifest = include_str!("../../../android/app/src/main/AndroidManifest.xml");
    assert!(manifest.contains("dev.rune.RuneActivity"));
    assert!(manifest.contains("dev.rune.lib_name"));
    assert!(manifest.contains("fd_app"));
    assert!(manifest.contains(r#"android:icon="@mipmap/ic_launcher""#));
    assert!(manifest.contains(r#"android:roundIcon="@mipmap/ic_launcher_round""#));
    assert!(manifest.contains(r#"android:theme="@style/Theme.FileDeck""#));

    let base = include_str!("../../../android/app/src/main/res/values/styles.xml");
    assert!(base.contains("Theme.FileDeck"));
    assert!(base.contains("NoActionBar"));
    let v31 = include_str!("../../../android/app/src/main/res/values-v31/styles.xml");
    assert!(v31.contains("android:windowSplashScreenBackground"));
    assert!(v31.contains("android:windowSplashScreenAnimatedIcon"));
    let adaptive =
        include_str!("../../../android/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml");
    assert!(adaptive.contains("adaptive-icon"));
    assert!(adaptive.contains("ic_launcher_foreground"));
}
