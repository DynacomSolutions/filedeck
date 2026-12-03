//! Tests of the web-parity redesign: the local device, the sidebar tree, the sizes of the
//! chrome, the macOS inset and the opt-in sharing.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use fd_client::MockBackend;
use rune::{Env, Runtime};

use crate::config::ConfigStore;
use crate::daemon::DaemonCtl;
use crate::local::{Control, DeviceInfo};
use crate::state::Source;
use crate::theme::{BAR_H, HEADER_BTN_H, HEADER_H, MAC_TITLEBAR, ROW_H, SIDEBAR_WIDTH, TOOL_H};
use crate::worker::{Jobs, Payload, Response, Ticket};
use crate::{AppState, Tab, view};

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("fd-parity-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn state(home: &Path) -> AppState {
    let mut ctl = DaemonCtl::system();
    ctl.port = 1;
    let mut s = AppState::new(
        Arc::new(|_| Arc::new(MockBackend::sample())),
        ConfigStore::memory(),
        Jobs::inline(),
        ctl,
        DeviceInfo {
            name: "dev".to_owned(),
            platform: "Linux".to_owned(),
        },
    );
    s.mac_titlebar = false;
    s.set_local_home(&home.display().to_string());
    s
}

fn run(s: AppState, size: (f32, f32)) -> Runtime<AppState> {
    let mut rt = Runtime::new(s, view, size, Env::new(true, 1.0));
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }
    rt
}

fn rect(rt: &Runtime<AppState>, key: &str) -> [f32; 4] {
    rt.elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some(key))
        .unwrap_or_else(|| panic!("{key} missing"))
        .rect
}

fn tap(rt: &mut Runtime<AppState>, key: &str) {
    let Some((x, y)) = rt.find(key) else {
        panic!("{key} missing");
    };
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
}

fn texts(rt: &Runtime<AppState>) -> Vec<String> {
    rt.elements()
        .into_iter()
        .filter(|e| !e.exiting)
        .filter_map(|e| e.text)
        .collect()
}

fn with_server(s: &mut AppState, share: bool) {
    s.server_address = rune::TextEdit::new("https://files.example.com");
    s.server_name = rune::TextEdit::new("Office");
    s.server_share_local = share;
    s.submit_server();
}

// ---- local by default ----------------------------------------------------------------

#[test]
fn the_app_starts_in_local_browse_with_real_folders_and_no_server() {
    let home = scratch("start");
    let _ = std::fs::create_dir_all(home.join("docs"));
    let _ = std::fs::write(home.join("a.txt"), "12345");
    let s = state(&home);
    assert_eq!(s.tab(), Tab::Browse);
    assert_eq!(s.cur().source, Some(Source::Local));
    assert_eq!(s.cur().current_path, home.display().to_string());
    let rows: Vec<(&str, bool, u64)> = s
        .cur()
        .entries
        .iter()
        .map(|e| (e.name.as_str(), e.is_dir, e.size))
        .collect();
    assert_eq!(rows, [("docs", true, 0), ("a.txt", false, 5)]);
    assert!(s.config.servers.is_empty());
    assert!(!s.local_running(), "no daemon runs");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn local_browse_navigates_folders_up_and_by_address() {
    let home = scratch("nav");
    let _ = std::fs::create_dir_all(home.join("docs/inner"));
    let mut s = state(&home);
    let docs = home.join("docs").display().to_string();
    s.open_dir(docs.clone());
    assert_eq!(s.cur().current_path, docs);
    assert_eq!(s.cur().entries.len(), 1);
    s.go_up();
    assert_eq!(s.cur().current_path, home.display().to_string());
    // the address bar takes a typed path
    s.edit_address();
    assert!(s.cur().editing_address);
    let inner = home.join("docs/inner").display().to_string();
    *s.address_mut(s.cur_id()) = rune::TextEdit::new(&inner);
    s.submit_address();
    assert_eq!(s.cur().current_path, inner);
    assert!(!s.cur().editing_address);
    // a path that is not a folder is refused and the tab stays where it is
    s.edit_address();
    *s.address_mut(s.cur_id()) = rune::TextEdit::new("/definitely/not/here");
    s.submit_address();
    assert_eq!(s.cur().current_path, inner);
    assert!(s.last_error.is_some());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_press_selects_and_a_second_press_opens_a_folder_but_touch_opens_at_once() {
    let home = scratch("press");
    let _ = std::fs::create_dir_all(home.join("docs"));
    let docs = home.join("docs").display().to_string();
    let mut s = state(&home);
    s.press_entry(&docs, true, false);
    assert_eq!(s.cur().selected_entry.as_deref(), Some(docs.as_str()));
    assert_eq!(s.cur().current_path, home.display().to_string());
    s.press_entry(&docs, true, false);
    assert_eq!(s.cur().current_path, docs);
    s.go_up();
    s.press_entry(&docs, true, true);
    assert_eq!(s.cur().current_path, docs, "touch opens on the first press");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn local_sizes_walk_the_folder_and_partial_lists_show_while_it_runs() {
    let home = scratch("sizes");
    let _ = std::fs::create_dir_all(home.join("big"));
    let _ = std::fs::write(home.join("big/a.bin"), vec![1u8; 4000]);
    let _ = std::fs::write(home.join("small.txt"), "x");
    let mut s = state(&home);
    s.set_tab(Tab::Sizes);
    let names: Vec<String> = s.cur().du_entries.iter().map(|d| d.path.clone()).collect();
    assert_eq!(names.len(), 2);
    assert!(names[0].ends_with("big"), "the biggest first: {names:?}");
    assert!(s.cur().loaded.du && !s.cur().loading.du);

    // a partial list from a running walk replaces the rows and keeps the view loading
    s.refresh();
    let id = s.cur_id();
    let generation = 99;
    s.apply(Response {
        generation: 0,
        view: id,
        payload: Payload::DuPart(
            Ticket {
                generation,
                node: "dev".to_owned(),
                path: home.display().to_string(),
            },
            Vec::new(),
        ),
    });
    assert!(!s.cur().du_entries.is_empty(), "a stale part is ignored");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn local_disk_reads_the_mounts_and_cleanup_moves_items_to_the_trash() {
    let home = scratch("disk");
    let _ = std::fs::create_dir_all(home.join(".cache/huge"));
    let f = std::fs::File::create(home.join(".cache/huge/blob.bin"));
    assert!(f.and_then(|f| f.set_len(20 << 20)).is_ok());
    let mut s = state(&home);
    s.set_tab(Tab::Pressure);
    assert!(s.cur().loaded.pressure, "the mounts were read");
    s.set_tab(Tab::Cleanup);
    assert_eq!(s.cur().cleanup.len(), 1);
    let item = s.cur().cleanup[0].items[0].path.clone();
    s.toggle_cleanup_item(&item);
    s.approve_selected_cleanup();
    assert!(
        s.status_message.contains("Queued trash job"),
        "{}",
        s.status_message
    );
    assert!(!std::path::Path::new(&item).exists());
    assert!(home.join(crate::local_fs::TRASH_DIR).is_dir());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_phone_browses_its_local_files_without_a_daemon() {
    let home = scratch("phone");
    let _ = std::fs::create_dir_all(home.join("DCIM"));
    let mut s = state(&home);
    s.control = Control::None;
    let rt = run(s, (360.0, 800.0));
    assert!(rt.find(&format!("entry-{}/DCIM", home.display())).is_some());
    let all = texts(&rt);
    assert!(
        !all.iter()
            .any(|t| t.contains("cannot run a background daemon"))
    );
    let _ = std::fs::remove_dir_all(&home);
}

// ---- opt-in sharing ------------------------------------------------------------------

#[test]
fn sharing_is_off_unless_the_user_turns_it_on() {
    let home = scratch("share");
    let mut s = state(&home);
    with_server(&mut s, false);
    assert!(!s.config.servers[0].share_local);
    assert!(!s.sharing_anywhere());
    assert!(
        s.daemon_message.is_empty() && !s.local_busy,
        "no daemon action"
    );
    // a change later, in the server settings, is saved
    s.set_share_local("server-1", true);
    assert!(s.config.servers[0].share_local);
    assert!(s.sharing_anywhere());
    s.set_share_local("server-1", false);
    assert!(!s.sharing_anywhere());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_share_switch_on_the_server_card_flips_the_saved_choice() {
    let home = scratch("switch");
    let mut s = state(&home);
    s.control = Control::None;
    with_server(&mut s, false);
    s.set_tab(Tab::Devices);
    let mut rt = run(s, (1100.0, 700.0));
    tap(&mut rt, "share-server-1");
    assert!(rt.state.config.servers[0].share_local);
    tap(&mut rt, "share-server-1");
    assert!(!rt.state.config.servers[0].share_local);
    // the sidebar says which server gets this device
    tap(&mut rt, "share-server-1");
    assert!(texts(&rt).iter().any(|t| t == "Shared"));
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_add_server_form_has_the_share_switch_off_by_default() {
    let home = scratch("form");
    let mut s = state(&home);
    s.server_share_local = true;
    s.open_add_server();
    assert!(!s.server_share_local, "a new form starts with sharing off");
    let rt = run(s, (1100.0, 700.0));
    assert!(rt.find("toggle-share-local").is_some());
    assert!(
        texts(&rt)
            .iter()
            .any(|t| t == "Share this device with this server")
    );
    let _ = std::fs::remove_dir_all(&home);
}

// ---- the sidebar tree -----------------------------------------------------------------

#[test]
fn the_sidebar_lists_this_device_and_every_server_with_its_nodes() {
    let home = scratch("tree");
    let mut s = state(&home);
    with_server(&mut s, true);
    s.control = Control::None;
    let mut rt = run(s, (1100.0, 700.0));
    for key in [
        "sidebar",
        "tree-device",
        "tree-root-home",
        "tree-server-server-1",
        "tree-node-server-1-node-a",
        "tree-node-server-1-node-b",
        "btn-add-server-side",
        "tab-sizes",
        "tab-pressure",
        "tab-cleanup",
        "tab-settings",
    ] {
        assert!(rt.find(key).is_some(), "{key} missing");
    }
    let all = texts(&rt);
    for label in ["THIS DEVICE", "SERVERS", "Shared", "dev", "Office"] {
        assert!(all.iter().any(|t| t == label), "{label} missing: {all:?}");
    }
    assert_eq!(rect(&rt, "sidebar")[2], SIDEBAR_WIDTH);

    // a node opens in Browse, then This Device brings the local folder back
    tap(&mut rt, "tree-node-server-1-node-b");
    assert_eq!(
        rt.state.cur().source,
        Some(Source::Server("server-1".to_owned()))
    );
    assert_eq!(rt.state.cur().selected_node.as_deref(), Some("node-b"));
    assert_eq!(rt.state.tab(), Tab::Browse);
    tap(&mut rt, "tree-device");
    assert_eq!(rt.state.cur().source, Some(Source::Local));
    assert_eq!(rt.state.cur().current_path, home.display().to_string());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_chrome_has_the_web_app_sizes_on_a_desktop() {
    let home = scratch("sizes-chrome");
    let _ = std::fs::write(home.join("a.txt"), "x");
    let s = state(&home);
    let panel = s.ws.focus;
    let rt = run(s, (1280.0, 800.0));
    assert_eq!(rect(&rt, "sidebar")[2], 240.0);
    let header = rect(&rt, "header");
    assert_eq!(header[3], HEADER_H);
    assert_eq!(HEADER_H, 52.0);
    for key in [
        "hdr-sizes",
        "hdr-pressure",
        "hdr-cleanup",
        "hdr-add-server",
        "btn-toggle-theme",
        "hdr-settings",
    ] {
        assert_eq!(rect(&rt, key)[3], HEADER_BTN_H, "{key}");
    }
    assert_eq!(HEADER_BTN_H, 30.0);
    assert_eq!(rect(&rt, &format!("strip-{panel}"))[3], BAR_H / 2.0);
    for key in [
        "btn-up",
        "btn-refresh",
        "btn-sizes",
        "btn-pressure",
        "btn-cleanup",
        "btn-split",
        &format!("add-{panel}"),
    ] {
        assert_eq!(rect(&rt, key)[3], TOOL_H, "{key}");
    }
    let row = rect(&rt, &format!("entry-{}/a.txt", home.display()));
    assert_eq!(row[3], ROW_H + 1.0, "32 points and a 1 point rule");
    let panel_rect = rect(&rt, &format!("panel-{panel}"));
    assert_eq!(
        panel_rect[0],
        SIDEBAR_WIDTH + 1.0 + crate::theme::GUTTER,
        "the 10 point gutter"
    );
    let all = texts(&rt);
    for col in ["NAME", "SIZE", "MODIFIED"] {
        assert!(all.iter().any(|t| t == col), "{col} column");
    }
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_phone_has_a_top_bar_a_drawer_and_a_bottom_bar_with_six_views() {
    let home = scratch("phone-chrome");
    let mut s = state(&home);
    s.control = Control::None;
    let mut rt = run(s, (360.0, 800.0));
    for key in ["top-bar", "btn-drawer", "btn-toggle-theme", "hdr-settings"] {
        assert!(rt.find(key).is_some(), "{key} missing");
    }
    for tab in Tab::ALL {
        assert!(rt.find(tab.key()).is_some(), "{} missing", tab.key());
    }
    assert_eq!(
        Tab::ALL.map(Tab::label),
        ["Browse", "Sizes", "Disk", "Cleanup", "Devices", "Settings"]
    );
    assert!(rt.find("drawer").is_none());
    tap(&mut rt, "btn-drawer");
    assert!(rt.state.drawer_open);
    assert!(rt.find("drawer").is_some());
    tap(&mut rt, "drawer-scrim");
    assert!(!rt.state.drawer_open);
    let _ = std::fs::remove_dir_all(&home);
}

// ---- macOS window controls ---------------------------------------------------------------

#[test]
fn on_macos_the_logo_and_the_header_sit_below_the_traffic_lights() {
    const { assert!(MAC_TITLEBAR >= 28.0) };
    let home = scratch("mac");
    for dark in [true, false] {
        let mut s = state(&home);
        s.dark_override = Some(dark);
        s.mac_titlebar = true;
        let rt = run(s, (1280.0, 800.0));
        let mark = rect(&rt, "brand-mark");
        assert!(
            mark[1] >= MAC_TITLEBAR,
            "the logo starts at y {} inside the title bar",
            mark[1]
        );
        let header = rect(&rt, "header");
        assert!(
            header[1] >= MAC_TITLEBAR,
            "the header starts at y {}",
            header[1]
        );
        let brand = rect(&rt, "brand");
        assert!(brand[1] >= MAC_TITLEBAR);
    }
    // another system keeps the logo at the top
    let mut s = state(&home);
    s.mac_titlebar = false;
    let rt = run(s, (1280.0, 800.0));
    assert!(rect(&rt, "brand-mark")[1] < MAC_TITLEBAR);
    let _ = std::fs::remove_dir_all(&home);
}
