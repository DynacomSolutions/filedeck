use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use fd_client::{
    Backend, CleanupGroup, ClientError, DiskPressureSnapshot, DuEntry, FsEntry, MockBackend,
    NodeInfo, TrashJobResponse,
};
use rune::{Env, Runtime, TextEdit};

use crate::config::ConfigStore;
use crate::local::DeviceInfo;
use crate::multiwin::{self, Incoming, LaunchArgs, Spawner, TabSpec, Transport};
use crate::state::{Conn, Connector, Source};
use crate::worker::{Jobs, Payload, Response, Ticket};
use crate::workspace::{Node, PanelId, Side, TabId};
use crate::{AppState, Tab, view};

fn pos(rt: &Runtime<AppState>, key: &str) -> (f32, f32) {
    match rt.find(key) {
        Some(p) => p,
        None => panic!("{key} missing"),
    }
}

/// Presses a key. A phone keeps the views in its drawer, so the drawer opens first.
fn tap(rt: &mut Runtime<AppState>, key: &str) {
    if rt.find(key).is_none() && rt.find("btn-drawer").is_some() && !rt.state.drawer_open {
        let (dx, dy) = pos(rt, "btn-drawer");
        rt.pointer_down(dx, dy);
        rt.pointer_up(dx, dy);
        rt.frame(1.0 / 60.0);
        rt.frame(1.0 / 60.0);
    }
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

fn ctl() -> Arc<dyn crate::sharing::ShareHost> {
    Arc::new(crate::sharing::fake::FakeHost::default())
}

fn scratch(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("fd-app-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

/// A folder with two entries, for tests that read this device.
fn fixture_home(name: &str) -> std::path::PathBuf {
    let dir = scratch(name);
    let _ = std::fs::create_dir_all(dir.join("docs"));
    let _ = std::fs::write(dir.join("notes.md"), "hello");
    dir
}

#[test]
fn first_run_opens_this_device_in_browse_with_no_server_and_no_daemon() {
    let counts = Arc::new(Counts::default());
    let home = fixture_home("first");
    let mut state = AppState::new(
        counting(&counts, Duration::ZERO),
        ConfigStore::memory(),
        Jobs::inline(),
        ctl(),
        device(),
    );
    state.set_local_home(&home.display().to_string());
    let mut rt = runtime(state, (390.0, 844.0));
    assert!(rt.state.config.servers.is_empty());
    assert_eq!(rt.state.tab(), Tab::Browse, "Browse is the first view");
    assert_eq!(rt.state.cur().source, Some(Source::Local));
    assert_eq!(rt.state.cur().conn, Conn::Connected);
    assert_eq!(rt.state.cur().selected_node.as_deref(), Some("test-device"));
    let names: Vec<&str> = rt
        .state
        .cur()
        .entries
        .iter()
        .map(|e| e.name.as_str())
        .collect();
    assert_eq!(names, ["docs", "notes.md"], "real folders, no server");
    assert!(rt.find(&format!("entry-{}/docs", home.display())).is_some());
    assert!(rt.state.share_runs.is_empty(), "no service was needed");
    assert_eq!(counts.nodes.load(Ordering::SeqCst), 0, "no call was made");

    // the Devices page still offers the first server
    tap(&mut rt, "hdr-servers");
    assert!(rt.find("card-this-device").is_some());
    assert!(rt.find("card-add-server-empty").is_some());
    assert!(rt.find("btn-add-server").is_some());
    let _ = std::fs::remove_dir_all(&home);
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
    tap(&mut rt, "hdr-servers");
    tap(&mut rt, "btn-add-server");
    assert_eq!(rt.state.tab(), Tab::AddServer);
    for key in [
        "input-server-name",
        "input-server-address",
        "input-server-token",
        "toggle-share-local",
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
    assert!(!rt.state.server_share_local, "sharing is off by default");
    tap(&mut rt, "toggle-share-local");
    assert!(rt.state.server_share_local);
    tap(&mut rt, "toggle-share-local");
    assert!(!rt.state.server_share_local);
    tap(&mut rt, "btn-save-server");
    assert_eq!(rt.state.tab(), Tab::Devices);
    assert_eq!(rt.state.config.servers.len(), 1);
    let saved = &rt.state.config.servers[0];
    assert_eq!(saved.name, "Office");
    assert_eq!(saved.address, "https://server.example.com:8080");
    assert_eq!(saved.token, "tok");
    assert!(!saved.share_local, "off unless the user turned it on");
    assert_eq!(
        rt.state
            .servers_live
            .get("server-1")
            .map(|l| l.conn.clone()),
        Some(Conn::Connected)
    );
    assert_eq!(counts.nodes.load(Ordering::SeqCst), 1);
    assert!(rt.find("server-server-1").is_some());
    assert!(rt.find("node-node-a").is_some());
    assert!(rt.find("card-add-server-empty").is_none());

    // a second state reads the saved list, loads its nodes and still opens this device
    let again = AppState::new(
        counting(&counts, Duration::ZERO),
        ConfigStore::at(&dir),
        Jobs::inline(),
        ctl(),
        device(),
    );
    assert_eq!(again.config.servers.len(), 1);
    assert_eq!(again.cur().source, Some(Source::Local));
    assert_eq!(
        again.servers_live.get("server-1").map(|l| l.nodes.len()),
        Some(2)
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn servers_can_be_reconnected_and_removed_with_a_confirm_press() {
    let mut state = AppState::demo();
    state.server_address = TextEdit::new("https://second.example.com");
    state.submit_server();
    assert_eq!(state.config.servers.len(), 2);
    assert_eq!(state.servers_live.len(), 2);
    // tall enough for the two server cards and the longer sharing hint
    let mut rt = runtime(state, (390.0, 1200.0));
    assert_eq!(rt.state.tab(), Tab::Devices);
    tap(&mut rt, "btn-open-server-1");
    assert_eq!(
        rt.state
            .servers_live
            .get("server-1")
            .map(|l| l.conn.clone()),
        Some(Conn::Connected)
    );

    // the node of a server opens in the tab, in Browse
    tap(&mut rt, "node-node-b");
    assert_eq!(rt.state.tab(), Tab::Browse);
    assert_eq!(rt.state.cur().selected_node.as_deref(), Some("node-b"));
    tap(&mut rt, "hdr-servers");

    tap(&mut rt, "btn-remove-server-1");
    assert_eq!(rt.state.config.servers.len(), 2, "first press only asks");
    tap(&mut rt, "btn-remove-server-1");
    assert_eq!(rt.state.config.servers.len(), 1);
    assert!(!rt.state.servers_live.contains_key("server-1"));
    assert!(rt.state.config.active_server.is_none());
    // the tab that looked at the removed server falls back to this device
    rt.state.set_tab(Tab::Browse);
    assert_eq!(rt.state.cur().source, Some(Source::Local));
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
    assert_eq!(get(&counts.nodes), 1, "the sidebar loads the nodes");
    state.open_node("server-1", "node-a");
    assert_eq!(get(&counts.nodes), 2, "the tab loads them again");
    assert_eq!(
        [
            get(&counts.list),
            get(&counts.du),
            get(&counts.pressure),
            get(&counts.cleanup)
        ],
        [1, 0, 0, 0],
        "opening a node loads its folder and nothing else"
    );
    state.set_tab(Tab::Sizes);
    assert_eq!([get(&counts.list), get(&counts.du)], [1, 1]);
    state.set_tab(Tab::Browse);
    assert_eq!([get(&counts.list), get(&counts.du)], [1, 1]);
    state.set_tab(Tab::Sizes);
    state.set_tab(Tab::Browse);
    assert_eq!([get(&counts.list), get(&counts.du)], [1, 1], "no refetch");
    state.set_tab(Tab::Pressure);
    state.set_tab(Tab::Cleanup);
    assert_eq!([get(&counts.pressure), get(&counts.cleanup)], [1, 1]);
    assert_eq!(state.cur().entries.len(), 2);
    assert!(state.cur().pressure.is_some());
    assert_eq!(state.cur().cleanup.len(), 1);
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
    state.open_node("server-1", "node-a");
    state.set_tab(Tab::Sizes);
    assert!(
        start.elapsed() < Duration::from_millis(150),
        "actions took {:?}",
        start.elapsed()
    );
    assert_eq!(state.cur().conn, Conn::Connecting);
    assert!(state.cur().nodes.is_empty());
    assert_eq!(
        state.servers_live.get("server-1").map(|l| l.conn.clone()),
        Some(Conn::Connecting)
    );

    // the answer arrives later through the channel
    let deadline = Instant::now() + Duration::from_secs(5);
    while state.cur().conn != Conn::Connected && Instant::now() < deadline {
        state.pump();
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(state.cur().conn, Conn::Connected);
    assert_eq!(state.cur().nodes.len(), 2);
    assert_eq!(
        state.servers_live.get("server-1").map(|l| l.nodes.len()),
        Some(2)
    );
    // the Sizes tab was open, so its data followed the node list
    let deadline = Instant::now() + Duration::from_secs(5);
    while state.cur().du_entries.is_empty() && Instant::now() < deadline {
        state.pump();
        std::thread::sleep(Duration::from_millis(10));
    }
    assert_eq!(state.cur().du_entries.len(), 3);
}

#[test]
fn answers_for_a_view_that_is_gone_are_dropped() {
    let mut state = AppState::demo();
    state.set_tab(Tab::Browse);
    let before = state.cur().entries.clone();
    assert_eq!(before.len(), 2);
    state.select_node("node-b".to_owned());
    // an old answer from node-a, from before the switch
    let view = state.cur_id();
    state.apply(Response {
        generation: 0,
        view,
        payload: Payload::List(
            Ticket {
                generation: 0,
                node: "node-a".to_owned(),
                path: "/".to_owned(),
            },
            Ok(Vec::new()),
        ),
    });
    assert_eq!(state.cur().selected_node.as_deref(), Some("node-b"));
    assert_eq!(
        state.cur().entries.len(),
        2,
        "the stale empty list was ignored"
    );
}

#[test]
fn browse_goes_into_a_folder_and_back_up() {
    let mut state = AppState::demo();
    state.set_tab(Tab::Browse);
    state.open_dir("/Projects/app".to_owned());
    assert_eq!(state.cur().current_path, "/Projects/app");
    state.go_up();
    assert_eq!(state.cur().current_path, "/Projects");
    state.go_up();
    assert_eq!(state.cur().current_path, "/");
    state.go_up();
    assert_eq!(state.cur().current_path, "/");
}

#[test]
fn navigation_is_a_drawer_on_phones_and_a_sidebar_on_desktops() {
    let mut narrow = runtime(AppState::demo(), (390.0, 844.0));
    narrow.rt_frames();
    assert!(narrow.find("btn-drawer").is_some(), "the drawer button");
    assert!(narrow.find("sidebar").is_none());
    assert!(narrow.find("tab-storage").is_none(), "no bottom bar");
    tap(&mut narrow, "btn-drawer");
    let (_, y0) = pos(&narrow, "tab-storage");
    let (_, y1) = pos(&narrow, "tab-settings");
    assert!(y1 > y0, "the view buttons stack in the drawer");

    let mut wide = runtime(AppState::demo(), (1100.0, 700.0));
    wide.rt_frames();
    let (x, y0) = pos(&wide, "tab-settings");
    let (_, y1) = pos(&wide, "tab-storage");
    assert!(
        x < crate::sidebar::width(&wide.state, 1100.0),
        "sidebar, got x={x}"
    );
    assert!(y0 > y1 - 1.0, "the view buttons sit in the sidebar");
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
fn the_phone_top_bar_stays_below_the_safe_area_and_the_page_gives_way_to_the_keyboard() {
    let mut rt = runtime(AppState::demo(), (390.0, 844.0));
    rt.set_safe_area([36.0, 0.0, 24.0, 0.0]);
    rt.rt_frames();
    let (_, y) = pos(&rt, "btn-drawer");
    assert!(y > 36.0, "below the status bar, got y={y}");
    let (_, py) = pos(&rt, &format!("panel-{}", rt.state.ws.focus));
    assert!(
        py < 844.0 - 24.0,
        "the panel is above the home indicator, got y={py}"
    );

    rt.set_keyboard_inset(300.0);
    rt.rt_frames();
    let r = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("app-root"))
        .map(|e| e.rect);
    assert!(r.is_some());
    rt.set_keyboard_inset(0.0);
    rt.rt_frames();
    assert!(rt.find("btn-drawer").is_some());
}

#[test]
fn cleanup_item_is_ticked_and_approved_through_the_worker() {
    let mut rt = runtime(AppState::demo(), (390.0, 844.0));
    assert_eq!(rt.state.cur().nodes.len(), 2);
    assert_eq!(rt.state.cur().selected_node.as_deref(), Some("node-a"));

    // the Cleanup view has no sidebar button any more: it opens from the model, and a press redraws
    rt.state.set_tab(Tab::Cleanup);
    tap(&mut rt, "btn-drawer");
    rt.pointer_down(370.0, 400.0);
    rt.pointer_up(370.0, 400.0);
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.tab(), Tab::Cleanup);
    assert!(rt.state.cur().selected_cleanup.is_empty());

    tap(&mut rt, "cleanup-/Caches/DerivedData");
    assert!(
        rt.state
            .cur()
            .selected_cleanup
            .contains("/Caches/DerivedData")
    );

    tap(&mut rt, "btn-approve-trash");
    assert!(rt.find("cleanup-confirm-box").is_some());
    assert!(
        rt.state
            .cur()
            .selected_cleanup
            .contains("/Caches/DerivedData")
    );

    tap(&mut rt, "btn-confirm-trash");
    assert!(rt.state.cur().selected_cleanup.is_empty());
    assert!(rt.state.status_message.contains("Queued trash job"));
}

#[test]
fn the_sharing_card_has_no_start_or_stop_and_keeps_the_folder_and_status() {
    let mut state = AppState::empty_demo();
    state.set_tab(Tab::Settings);
    let rt = runtime(state, (900.0, 900.0));
    for key in [
        "card-sharing",
        "sharing-summary",
        "input-shared-path",
        "btn-save-path",
    ] {
        assert!(rt.find(key).is_some(), "{key} missing");
    }
    for key in [
        "btn-daemon-start",
        "btn-daemon-stop",
        "btn-daemon-replace",
        "pill-daemon-state",
    ] {
        assert!(rt.find(key).is_none(), "{key} must be gone");
    }
    let all: Vec<String> = rt
        .elements()
        .into_iter()
        .filter(|e| !e.exiting)
        .filter_map(|e| e.text)
        .collect();
    assert!(
        all.iter()
            .any(|t| t == "Private. Not shared with any server.")
    );
    assert!(!all.iter().any(|t| t == "Start" || t == "Stop"), "{all:?}");
    assert!(!all.iter().any(|t| t.to_lowercase().contains("legacy")));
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
    assert_eq!(state.cur().conn, Conn::Connected);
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
fn about_shows_the_release_version_when_the_build_names_one() {
    let v = crate::ui::version();
    assert_eq!(
        v,
        option_env!("FILEDECK_VERSION_NAME").unwrap_or(env!("CARGO_PKG_VERSION"))
    );
    let ui = include_str!("ui.rs");
    assert!(!ui.contains(r#"format!("FileDeck {}", env!("CARGO_PKG_VERSION"))"#));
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
    assert!(manifest.contains(r#"android:name=".FileDeckActivity""#));
    let activity = include_str!(
        "../../../android/app/src/main/java/solutions/dynacom/filedeck/FileDeckActivity.kt"
    );
    assert!(activity.contains(": RuneActivity()"));
    assert!(activity.contains("setSystemBarsAppearance"));
    assert!(activity.contains("SYSTEM_UI_FLAG_LIGHT_STATUS_BAR"));
    assert!(manifest.contains("dev.rune.lib_name"));
    assert!(manifest.contains("fd_app"));
    assert!(manifest.contains(r#"android:icon="@mipmap/ic_launcher""#));
    assert!(manifest.contains(r#"android:roundIcon="@mipmap/ic_launcher_round""#));
    assert!(manifest.contains(r#"android:theme="@style/Theme.FileDeck""#));

    let base = include_str!("../../../android/app/src/main/res/values/styles.xml");
    assert!(base.contains("Theme.FileDeck"));
    assert!(base.contains("NoActionBar"));
    assert!(base.contains("windowLightStatusBar"));
    // light by default, dark under night mode, for the splash and the bar icons
    let light = include_str!("../../../android/app/src/main/res/values/colors.xml");
    let night = include_str!("../../../android/app/src/main/res/values-night/colors.xml");
    assert!(light.contains(r#"name="filedeck_brand">#ffffff"#));
    assert!(night.contains(r#"name="filedeck_brand">#151518"#));
    let bars = include_str!("../../../android/app/src/main/res/values/bools.xml");
    let bars_night = include_str!("../../../android/app/src/main/res/values-night/bools.xml");
    assert!(bars.contains("true") && bars_night.contains("false"));
    let v31 = include_str!("../../../android/app/src/main/res/values-v31/styles.xml");
    assert!(v31.contains("android:windowSplashScreenBackground"));
    assert!(v31.contains("android:windowSplashScreenAnimatedIcon"));
    let adaptive =
        include_str!("../../../android/app/src/main/res/mipmap-anydpi-v26/ic_launcher.xml");
    assert!(adaptive.contains("adaptive-icon"));
    assert!(adaptive.contains("ic_launcher_foreground"));
}

// ---- panels, tabs and windows ---------------------------------------------------

const WIDE: (f32, f32) = (1100.0, 700.0);

fn frames(rt: &mut Runtime<AppState>) {
    for _ in 0..3 {
        rt.frame(1.0 / 60.0);
    }
}

fn center_of(rt: &Runtime<AppState>, key: &str) -> (f32, f32) {
    pos(rt, key)
}

/// Presses on `from`, moves in steps to `(x, y)` and releases there.
fn drag_to(rt: &mut Runtime<AppState>, from: &str, x: f32, y: f32) {
    let (fx, fy) = center_of(rt, from);
    rt.pointer_move(fx, fy);
    rt.pointer_down(fx, fy);
    frames(rt);
    for i in 1..=8 {
        let t = i as f32 / 8.0;
        rt.pointer_move(fx + (x - fx) * t, fy + (y - fy) * t);
        rt.frame(1.0 / 60.0);
    }
    rt.pointer_up(x, y);
    frames(rt);
}

fn tab_ids(rt: &Runtime<AppState>, panel: PanelId) -> Vec<TabId> {
    rt.state
        .ws
        .panel(panel)
        .map(|p| p.tabs.iter().map(|t| t.id).collect())
        .unwrap_or_default()
}

/// A window with one panel holding Devices, Sizes and Disk.
fn three_tabs() -> Runtime<AppState> {
    let mut state = AppState::empty_demo();
    let p = state.ws.focus;
    state.add_tab(p, Tab::Sizes);
    state.add_tab(p, Tab::Pressure);
    let mut rt = runtime(state, WIDE);
    frames(&mut rt);
    rt
}

#[test]
fn the_window_starts_with_one_panel_and_a_tab_strip() {
    let rt = three_tabs();
    assert_eq!(rt.state.ws.panels.len(), 1);
    let p = rt.state.ws.focus;
    let ids = tab_ids(&rt, p);
    assert_eq!(ids.len(), 3);
    for id in &ids {
        assert!(rt.find(&format!("ptab-{id}")).is_some());
        assert!(rt.find(&format!("close-{id}")).is_some() || *id != ids[2]);
    }
    assert!(rt.find(&format!("strip-{p}")).is_some());
    assert!(rt.find(&format!("panel-{p}")).is_some());
}

#[test]
fn dragging_a_tab_within_its_strip_reorders_it() {
    let mut rt = three_tabs();
    let p = rt.state.ws.focus;
    let ids = tab_ids(&rt, p);
    let (lx, ly) = center_of(&rt, &format!("ptab-{}", ids[2]));
    // drop to the right of the last tab: the first tab goes to the end
    drag_to(&mut rt, &format!("ptab-{}", ids[0]), lx + 120.0, ly);
    assert_eq!(tab_ids(&rt, p), vec![ids[1], ids[2], ids[0]]);
    assert!(rt.state.drag.is_none());
    // and back to the front
    // the left half of the first tab, from the rectangles the view measured
    let first = rt.state.geometry().tabs[0].2;
    drag_to(
        &mut rt,
        &format!("ptab-{}", ids[0]),
        first[0] + 10.0,
        first[1] + first[3] / 2.0,
    );
    assert_eq!(tab_ids(&rt, p), vec![ids[0], ids[1], ids[2]]);
    assert_eq!(rt.state.ws.check(), Ok(()));
}

#[test]
fn a_press_on_a_tab_without_a_drag_just_selects_it() {
    let mut rt = three_tabs();
    let p = rt.state.ws.focus;
    let ids = tab_ids(&rt, p);
    tap(&mut rt, &format!("ptab-{}", ids[0]));
    assert_eq!(rt.state.ws.focused_tab().map(|t| t.id), Some(ids[0]));
    assert_eq!(tab_ids(&rt, p), ids);
    assert!(rt.state.drag.is_none());
}

#[test]
fn a_drop_on_a_panel_edge_splits_it_and_a_drop_on_a_strip_moves_the_tab() {
    let mut rt = three_tabs();
    let p1 = rt.state.ws.focus;
    let ids = tab_ids(&rt, p1);
    // the right edge of the panel body
    let (w, h) = WIDE;
    drag_to(&mut rt, &format!("ptab-{}", ids[2]), w - 20.0, h / 2.0);
    assert_eq!(rt.state.ws.panels.len(), 2, "the drop split the panel");
    let p2 = rt.state.ws.panel_of(ids[2]).unwrap_or(0);
    assert_ne!(p1, p2);
    assert_eq!(tab_ids(&rt, p1), vec![ids[0], ids[1]]);
    assert_eq!(tab_ids(&rt, p2), vec![ids[2]]);
    assert!(matches!(rt.state.ws.root, Node::Split { .. }));
    assert!(rt.find(&format!("panel-{p2}")).is_some());
    // two panels show two views at once
    assert!(rt.find("tab-body").is_some());

    // move the first tab of the left panel onto the strip of the right panel
    let (sx, sy) = center_of(&rt, &format!("strip-{p2}"));
    drag_to(&mut rt, &format!("ptab-{}", ids[0]), sx, sy);
    assert_eq!(
        tab_ids(&rt, p2),
        vec![ids[0], ids[2]],
        "a lone tab has no chip, so the drop lands first"
    );
    assert_eq!(tab_ids(&rt, p1), vec![ids[1]]);
    assert_eq!(rt.state.ws.check(), Ok(()));
}

#[test]
fn moving_the_last_tab_out_of_a_panel_collapses_it() {
    let mut rt = three_tabs();
    let p1 = rt.state.ws.focus;
    let ids = tab_ids(&rt, p1);
    let (w, h) = WIDE;
    drag_to(&mut rt, &format!("ptab-{}", ids[2]), w - 20.0, h / 2.0);
    assert_eq!(rt.state.ws.panels.len(), 2);
    let p2 = rt.state.ws.panel_of(ids[2]).unwrap_or(0);
    // drag the lone tab of the right panel back onto the left strip
    let (lx, ly) = center_of(&rt, &format!("ptab-{}", ids[1]));
    drag_to(&mut rt, &format!("grip-{p2}"), lx + 20.0, ly);
    assert_eq!(rt.state.ws.panels.len(), 1, "the empty panel is gone");
    assert!(rt.state.ws.panel(p2).is_none());
    assert!(rt.find(&format!("panel-{p2}")).is_none());
    assert_eq!(rt.state.ws.root, Node::Leaf(p1));
    assert_eq!(rt.state.ws.tab_count(), 3);
}

#[test]
fn closing_tabs_keeps_at_least_one_panel_and_one_tab_in_the_first_window() {
    let mut rt = three_tabs();
    let p = rt.state.ws.focus;
    let ids = tab_ids(&rt, p);
    for id in &ids[..2] {
        tap(&mut rt, &format!("close-{id}"));
    }
    // a lone tab in a lone panel has no strip: the address bar takes its place
    assert!(rt.find(&format!("close-{}", ids[2])).is_none());
    rt.state.close_tab(ids[2]);
    assert_eq!(rt.state.ws.panels.len(), 1);
    assert_eq!(
        rt.state.ws.tab_count(),
        1,
        "a fresh Browse tab took its place"
    );
    assert_eq!(rt.state.tab(), Tab::Browse);
    assert_eq!(rt.state.cur().source, Some(Source::Local));
    assert!(!rt.state.should_quit());
    assert_eq!(rt.state.ws.check(), Ok(()));
}

#[test]
fn a_torn_off_window_quits_when_its_last_tab_goes() {
    let mut state = AppState::empty_demo();
    state.torn_off = true;
    let id = state.cur_id();
    state.close_tab(id);
    assert!(state.should_quit());
    // a tab that arrives later keeps it open
    state.open_here(TabSpec::new(Tab::Sizes));
    assert!(!state.should_quit());
    assert_eq!(state.tab(), Tab::Sizes);
}

#[test]
fn each_tab_keeps_its_own_server_node_and_folder() {
    let mut state = AppState::demo();
    let p = state.ws.focus;
    state.select_node("node-a".to_owned());
    state.open_dir("/home".to_owned());
    state.add_tab(p, Tab::Sizes);
    let first = state.ws.panel(p).map(|p| p.tabs[0].id).unwrap_or(0);
    let second = state.cur_id();
    assert_ne!(first, second);
    // the new tab starts at the same place
    assert_eq!(
        state.view_of(second).selected_node.as_deref(),
        Some("node-a")
    );
    assert_eq!(state.view_of(second).current_path, "/home");
    // moving one does not move the other
    state.open_dir("/var".to_owned());
    assert_eq!(state.view_of(second).current_path, "/var");
    assert_eq!(state.view_of(first).current_path, "/home");
    // each tab loaded its own data
    assert!(state.view_of(second).loaded.du);
    assert!(state.view_of(first).loaded.list);
}

#[test]
fn a_drag_cancelled_by_the_system_changes_nothing() {
    let mut state = AppState::empty_demo();
    let p = state.ws.focus;
    state.add_tab(p, Tab::Sizes);
    let ids: Vec<TabId> = state
        .ws
        .panel(p)
        .map(|p| p.tabs.iter().map(|t| t.id).collect())
        .unwrap_or_default();
    state.tab_drag_start(ids[0], 10.0, 10.0);
    state.tab_drag_move(300.0, 10.0, 290.0, 0.0);
    assert!(state.drag.is_some_and(|d| d.moved));
    state.tab_drag_end(300.0, 10.0, true, None);
    assert!(state.drag.is_none());
    assert_eq!(state.ws.panel(p).map(|p| p.tabs.len()), Some(2));
}

#[test]
fn a_narrow_window_shows_one_panel_and_the_panel_strip() {
    let mut state = AppState::empty_demo();
    let p = state.ws.focus;
    state.add_tab(p, Tab::Sizes);
    let sizes = state.cur_id();
    state.ws.split_tab(sizes, p, Side::Right);
    assert_eq!(state.ws.panels.len(), 2);
    let mut rt = runtime(state, (390.0, 844.0));
    frames(&mut rt);
    let shown = rt
        .state
        .ws
        .panels
        .iter()
        .filter(|p| rt.find(&format!("panel-{}", p.id)).is_some())
        .count();
    assert_eq!(shown, 1, "a phone shows the focused panel only");
    assert!(
        rt.find("tab-nodes").is_none(),
        "the views are in the drawer"
    );
    assert!(rt.find("panel-strip").is_some(), "the panel tabs show");
    assert!(rt.find("ptab-1").is_none(), "no tab chips on a phone");
}

// ---- tear-off ---------------------------------------------------------------------

#[derive(Default)]
struct Recorder(std::sync::Mutex<Vec<LaunchArgs>>);

impl Spawner for Recorder {
    fn spawn(&self, args: &LaunchArgs) -> std::io::Result<()> {
        self.0
            .lock()
            .map_err(|_| std::io::Error::other("lock"))?
            .push(args.clone());
        Ok(())
    }
}

fn joined(dir: &std::path::Path, rec: &Arc<Recorder>) -> AppState {
    let mut state = AppState::demo();
    let waker = Arc::new(std::sync::Mutex::new(None));
    state.join_windows_with(
        Some(dir.to_owned()),
        Transport::native(),
        rec.clone(),
        &waker,
    );
    state
}

fn pump_until(state: &mut AppState, what: &str, done: impl Fn(&AppState) -> bool) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while !done(state) {
        state.pump();
        assert!(Instant::now() < deadline, "timed out waiting for: {what}");
        std::thread::sleep(Duration::from_millis(5));
    }
}

#[test]
fn dragging_a_tab_past_the_window_opens_it_in_a_new_window() {
    let dir = scratch("tear");
    let rec = Arc::new(Recorder::default());
    let mut state = joined(&dir, &rec);
    state.select_node("node-a".to_owned());
    state.open_dir("/home".to_owned());
    let p = state.ws.focus;
    state.add_tab(p, Tab::Pressure);
    let mut rt = runtime(state, WIDE);
    frames(&mut rt);
    let ids = tab_ids(&rt, p);
    assert_eq!(ids.len(), 2);
    // release 60 points left of the window
    drag_to(&mut rt, &format!("ptab-{}", ids[0]), -60.0, 200.0);
    pump_until(&mut rt.state, "the new window", |s| {
        rec.0.lock().map(|g| !g.is_empty()).unwrap_or(false) && !s.should_quit()
    });
    let calls = rec.0.lock().map(|g| g.clone()).unwrap_or_default();
    assert_eq!(calls.len(), 1);
    let spec = calls[0]
        .open_tab
        .clone()
        .unwrap_or_else(|| TabSpec::new(Tab::Devices));
    assert_eq!(spec.kind, Tab::Browse);
    assert_eq!(spec.node.as_deref(), Some("node-a"));
    assert_eq!(spec.path, "/home");
    assert_eq!(spec.source, Some(Source::Server("server-1".to_owned())));
    // the tab left this window
    assert_eq!(rt.state.ws.tab_count(), 1);
    assert!(rt.state.ws.tab(ids[0]).is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_window_adopts_a_tab_that_another_window_sends_through_the_channel() {
    let dir = scratch("cross");
    let rec = Arc::new(Recorder::default());
    let mut a = joined(&dir, &rec);
    let mut b = joined(&dir, &rec);
    a.select_node("node-a".to_owned());
    a.open_dir("/media".to_owned());
    let pa = a.ws.focus;
    a.add_tab(pa, Tab::Sizes);
    let moved = a.ws.panel(pa).map(|p| p.tabs[0].id).unwrap_or(0);
    // B is on the desktop at 2000,100 and 800 x 600
    b.set_placement((2000, 100), (800, 600), 1.0);
    a.set_placement((0, 100), (800, 600), 1.0);
    a.tear_off(moved, Some((2300, 300)));
    assert_eq!(a.ws.tab_count(), 1, "A gave the tab up");
    pump_until(&mut b, "B to adopt the tab", |s| s.ws.tab_count() == 2);
    pump_until(&mut a, "A to hear the tab arrived", |s| {
        s.status_message == "Moved the tab to another window"
    });
    assert_eq!(a.status_message, "Moved the tab to another window");
    assert!(
        rec.0.lock().map(|g| g.is_empty()).unwrap_or(false),
        "no new window opened"
    );
    let got = b.ws.focused_tab();
    assert_eq!(got.map(|t| t.kind), Some(Tab::Browse));
    assert_eq!(b.cur().selected_node.as_deref(), Some("node-a"));
    assert_eq!(b.cur().current_path, "/media");
    assert!(b.cur().loaded.list, "B loaded the folder itself");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_tab_that_cannot_leave_comes_back() {
    struct Broken;
    impl Spawner for Broken {
        fn spawn(&self, _: &LaunchArgs) -> std::io::Result<()> {
            Err(std::io::Error::other("no exe"))
        }
    }
    let dir = scratch("back");
    let mut state = AppState::demo();
    let waker = Arc::new(std::sync::Mutex::new(None));
    state.join_windows_with(
        Some(dir.clone()),
        Transport::native(),
        Arc::new(Broken),
        &waker,
    );
    let p = state.ws.focus;
    state.add_tab(p, Tab::Sizes);
    let moved = state.ws.panel(p).map(|p| p.tabs[0].id).unwrap_or(0);
    state.tear_off(moved, None);
    pump_until(&mut state, "the tab to return", |s| s.last_error.is_some());
    assert_eq!(state.ws.tab_count(), 2, "nothing was lost");
    assert!(
        state
            .last_error
            .as_deref()
            .is_some_and(|e| e.contains("no exe"))
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_window_without_a_channel_keeps_its_tabs() {
    let mut state = AppState::empty_demo();
    let p = state.ws.focus;
    state.add_tab(p, Tab::Sizes);
    let id = state.cur_id();
    assert!(!state.can_pop_out());
    state.tear_off(id, None);
    assert_eq!(state.ws.tab_count(), 2);
    assert!(state.last_error.is_some());
}

#[test]
fn the_pop_out_button_is_shown_only_when_windows_can_talk() {
    let dir = scratch("popout");
    let rec = Arc::new(Recorder::default());
    let state = joined(&dir, &rec);
    let mut rt = runtime(state, WIDE);
    frames(&mut rt);
    tap(&mut rt, "btn-more");
    assert!(rt.find("more-window").is_some());
    tap(&mut rt, "more-window");
    pump_until(&mut rt.state, "the pop-out", |_| {
        rec.0.lock().map(|g| g.len() == 1).unwrap_or(false)
    });
    let mut alone = runtime(AppState::empty_demo(), WIDE);
    tap(&mut alone, "btn-more");
    assert!(alone.find("more-window").is_none());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn an_incoming_tab_dropped_on_a_split_zone_makes_a_new_panel() {
    let mut rt = three_tabs();
    frames(&mut rt);
    let (w, h) = WIDE;
    // the point is in desktop pixels: this window sits at 500,50
    rt.state.set_placement((500, 50), (w as u32, h as u32), 1.0);
    let from = rt.state.cur_id();
    let _ = from;
    let before = rt.state.ws.panels.len();
    // simulate the channel: a tab arrives and is dropped on the right edge of the panel
    rt.state.push_incoming(Incoming::Adopt {
        tab: TabSpec::new(Tab::Settings),
        at: Some((500 + (w as i32) - 15, 50 + (h as i32) / 2)),
    });
    rt.state.pump();
    assert_eq!(rt.state.ws.panels.len(), before + 1);
    assert_eq!(rt.state.tab(), Tab::Settings);
    assert_eq!(rt.state.ws.check(), Ok(()));
}

#[test]
fn a_transferred_tab_keeps_its_pane_layout_in_another_window() {
    use crate::config::SidePanelPosition::{Left, Top};

    let mut from = AppState::empty_demo();
    from.set_side_panel_position(from.cur_id(), Left, false);
    for (size, stacked) in [(300, false), (450, true)] {
        from.resize_side_panel(from.cur_id(), size, stacked, true);
        let tab = TabSpec::from_json(&from.spec_of(from.cur_id()).to_json())
            .unwrap_or_else(|e| panic!("valid transfer payload: {e}"));

        let mut to = AppState::empty_demo();
        to.set_side_panel_position(to.cur_id(), Top, false);
        to.push_incoming(Incoming::Adopt { tab, at: None });
        to.pump();

        assert_eq!(to.config.side_panel.position, Top);
        assert_eq!(to.cur().side_panel, from.cur().side_panel);
        assert_eq!(to.cur().side_panel.size_for(stacked), size);
    }
}

#[test]
fn the_launch_arguments_open_a_torn_off_tab() {
    let spec = TabSpec {
        kind: Tab::Cleanup,
        source: None,
        node: None,
        path: "/".to_owned(),
        side_panel: None,
    };
    let args = LaunchArgs {
        open_tab: Some(spec.clone()),
        window_pos: Some((40, 50)),
    };
    assert_eq!(LaunchArgs::parse(&args.to_args()), Ok(args));
    let _ = multiwin::launch();
}
