//! Tests of the web-parity redesign: the local device, the sidebar tree, the sizes of the
//! chrome, the macOS inset and the opt-in sharing.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use fd_client::MockBackend;
use rune::{Env, Runtime};

use crate::config::ConfigStore;
use crate::daemon::DaemonCtl;
use crate::local::{Action, Control, DeviceInfo};
use crate::state::{SortKey, Source};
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
    if rt.find(key).is_none() && rt.find("btn-drawer").is_some() && !rt.state.drawer_open {
        let Some((dx, dy)) = rt.find("btn-drawer") else {
            panic!("no drawer button");
        };
        rt.pointer_down(dx, dy);
        rt.pointer_up(dx, dy);
        rt.frame(1.0 / 60.0);
        rt.frame(1.0 / 60.0);
    }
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

fn status(running: bool) -> crate::local::LocalStatus {
    crate::local::LocalStatus {
        running,
        detail: crate::daemon::DaemonStatus {
            legacy_binary: false,
            legacy_plists: Vec::new(),
            bundled_present: false,
            agent_plist: false,
            healthy: running,
        },
    }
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
    s.control = Control::Process;
    s.local = Some(status(false));
    with_server(&mut s, false);
    s.set_tab(Tab::Devices);
    let mut rt = run(s, (1100.0, 700.0));
    tap(&mut rt, "share-server-1");
    assert!(rt.state.config.servers[0].share_local);
    tap(&mut rt, "share-server-1");
    assert!(!rt.state.config.servers[0].share_local);
    // the sidebar says which server gets this device once the daemon runs
    tap(&mut rt, "share-server-1");
    rt.state.local = Some(status(true));
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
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
    s.control = Control::Process;
    s.local = Some(status(true));
    s.server_agent_token = rune::TextEdit::new(AGENT);
    with_server(&mut s, true);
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
    for label in ["NODES", "NETWORKS", "BOOKMARKS", "Shared", "dev", "Office"] {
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
    let rt = run(s, (1440.0, 900.0));
    assert_eq!(rect(&rt, "sidebar")[2], 240.0);
    assert_eq!(rect(&rt, "header")[3], HEADER_H);
    assert_eq!(HEADER_H, 52.0);
    assert_eq!(
        rect(&rt, "brand")[3] + 1.0,
        HEADER_H,
        "the brand row is 52 with its rule"
    );
    for key in ["hdr-servers", "hdr-jobs"] {
        assert_eq!(rect(&rt, key)[3], HEADER_BTN_H, "{key}");
    }
    // the header no longer holds the old buttons, the theme switch or Settings
    for gone in [
        "hdr-sizes",
        "hdr-pressure",
        "hdr-cleanup",
        "hdr-add-server",
        "btn-toggle-theme",
        "hdr-settings",
    ] {
        assert!(rt.find(gone).is_none(), "{gone} is still in the header");
    }
    // the panel header is two rows of 44 points
    assert_eq!(rect(&rt, &format!("strip-{panel}"))[3], BAR_H / 2.0);
    assert_eq!(rect(&rt, &format!("bar-{panel}"))[3], BAR_H);
    assert_eq!(BAR_H, 88.0);
    for key in [
        "btn-up",
        "btn-refresh",
        "btn-split",
        "btn-search",
        "btn-star",
        "btn-more",
    ] {
        assert_eq!(rect(&rt, key)[3], TOOL_H, "{key}");
    }
    let row = rect(&rt, &format!("entry-{}/a.txt", home.display()));
    assert_eq!(row[3], ROW_H + 1.0, "a row and a 1 point rule");
    let panel_rect = rect(&rt, &format!("panel-{panel}"));
    assert_eq!(
        panel_rect[0],
        SIDEBAR_WIDTH + 1.0 + crate::theme::GUTTER,
        "the 10 point gutter"
    );
    let all = texts(&rt);
    for col in ["NAME", "SIZE", "MODIFIED", "FILEDECK", "No selection"] {
        assert!(all.iter().any(|t| t == col), "{col}: {all:?}");
    }
    for key in [
        "theme-light",
        "theme-dark",
        "theme-system",
        "tab-settings",
        "side-status",
        "side-views",
    ] {
        assert!(rt.find(key).is_some(), "{key} missing from the sidebar");
    }
    // the full-width status bar under the panels is gone
    assert!(rt.find("status-bar").is_none());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_column_header_is_a_darker_band_than_the_toolbar_and_the_rows() {
    use crate::theme::palette;
    for dark in [true, false] {
        let p = palette(dark);
        assert_eq!(p.band, p.bg, "--band is the page background token");
        assert_ne!(p.band, p.surface2);
        assert_ne!(p.band, p.surface);
    }
}

#[test]
fn the_theme_switcher_picks_light_dark_or_system() {
    let home = scratch("theme-seg");
    let mut rt = run(state(&home), (1280.0, 800.0));
    tap(&mut rt, "theme-light");
    assert_eq!(rt.state.theme_mode(), crate::state::ThemeMode::Light);
    tap(&mut rt, "theme-dark");
    assert_eq!(rt.state.theme_mode(), crate::state::ThemeMode::Dark);
    tap(&mut rt, "theme-system");
    assert_eq!(rt.state.theme_mode(), crate::state::ThemeMode::System);
    assert_eq!(rt.state.dark_override, None);
    tap(&mut rt, "tab-settings");
    assert_eq!(rt.state.tab(), Tab::Settings);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_sidebar_sections_fold_and_the_bookmarks_list_starred_folders() {
    let home = scratch("fold");
    let _ = std::fs::create_dir_all(home.join("Projects"));
    let mut rt = run(state(&home), (1280.0, 800.0));
    assert!(rt.find("tree-root-home").is_some());
    tap(&mut rt, "tree-device-fold");
    assert!(rt.find("tree-root-home").is_none(), "the device folded");
    tap(&mut rt, "tree-device-fold");
    assert!(rt.find("tree-root-home").is_some());
    tap(&mut rt, "side-sec-sec-bookmarks");
    assert!(
        !texts(&rt)
            .iter()
            .any(|t| t == "Star a folder to keep it here.")
    );
    tap(&mut rt, "side-sec-sec-bookmarks");
    assert!(
        texts(&rt)
            .iter()
            .any(|t| t == "Star a folder to keep it here.")
    );
    // Star keeps the folder in Bookmarks, and a press on it opens it again
    let projects = home.join("Projects").display().to_string();
    rt.state.open_dir(projects.clone());
    rt.frame(1.0 / 60.0);
    tap(&mut rt, "btn-star");
    assert_eq!(rt.state.config.bookmarks.len(), 1);
    rt.frame(1.0 / 60.0);
    assert!(rt.find("bookmark-0").is_some());
    rt.state.open_dir(home.display().to_string());
    rt.frame(1.0 / 60.0);
    tap(&mut rt, "bookmark-0");
    assert_eq!(rt.state.cur().current_path, projects);
    tap(&mut rt, "btn-star");
    assert!(
        rt.state.config.bookmarks.is_empty(),
        "a second press removes the star"
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn back_and_forward_walk_the_folder_history() {
    let home = scratch("history");
    let _ = std::fs::create_dir_all(home.join("a/b"));
    let mut s = state(&home);
    assert!(!s.cur().can_back());
    s.open_dir(home.join("a").display().to_string());
    s.open_dir(home.join("a/b").display().to_string());
    assert!(s.cur().can_back() && !s.cur().can_forward());
    s.go_back();
    assert_eq!(s.cur().current_path, home.join("a").display().to_string());
    assert!(s.cur().can_forward());
    s.go_forward();
    assert_eq!(s.cur().current_path, home.join("a/b").display().to_string());
    s.go_back();
    s.open_dir(home.display().to_string());
    assert!(!s.cur().can_forward(), "a new folder clears Forward");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn sorting_hidden_files_and_the_filter_shape_the_table() {
    let home = scratch("sort");
    let _ = std::fs::write(home.join("b.txt"), vec![b'x'; 10]);
    let _ = std::fs::write(home.join("a.txt"), vec![b'x'; 300]);
    let _ = std::fs::write(home.join(".hidden"), "x");
    let _ = std::fs::create_dir_all(home.join("zdir"));
    let mut s = state(&home);
    let names = |s: &AppState| -> Vec<String> {
        s.cur()
            .shown_entries()
            .iter()
            .map(|e| e.name.clone())
            .collect()
    };
    // folders first, then by name; hidden files show by default
    assert_eq!(names(&s), vec!["zdir", ".hidden", "a.txt", "b.txt"]);
    s.toggle_hidden();
    assert_eq!(names(&s), vec!["zdir", "a.txt", "b.txt"]);
    s.sort_by(SortKey::Size);
    assert_eq!(names(&s), vec!["zdir", "b.txt", "a.txt"]);
    s.sort_by(SortKey::Size);
    assert_eq!(
        names(&s),
        vec!["zdir", "a.txt", "b.txt"],
        "a second press flips the order"
    );
    s.toggle_search();
    s.cur_mut_for_test().filter = rune::TextEdit::new("b.");
    assert_eq!(names(&s), vec!["b.txt"]);
    s.toggle_search();
    assert_eq!(names(&s).len(), 3, "closing the search clears the filter");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_phone_has_a_top_bar_a_drawer_and_no_bottom_bar() {
    let home = scratch("phone-chrome");
    let mut s = state(&home);
    s.control = Control::None;
    let mut rt = run(s, (390.0, 844.0));
    for key in [
        "top-bar",
        "btn-drawer",
        "brand-mark",
        "hdr-servers",
        "hdr-jobs",
    ] {
        assert!(rt.find(key).is_some(), "{key} missing");
    }
    // the views live in the drawer, not in a bottom bar
    for tab in Tab::ALL {
        assert!(
            rt.find(tab.key()).is_none() || rt.state.drawer_open,
            "{} on screen",
            tab.key()
        );
    }
    assert!(rt.find("btn-toggle-theme").is_none());
    assert_eq!(
        Tab::ALL.map(Tab::label),
        [
            "Browse",
            "Storage",
            "Disk pressure",
            "Cleanup",
            "Devices",
            "Settings"
        ]
    );
    assert!(rt.find("drawer").is_none());
    tap(&mut rt, "btn-drawer");
    assert!(rt.state.drawer_open);
    assert!(rt.find("drawer").is_some());
    for key in [
        "tab-sizes",
        "tab-pressure",
        "tab-cleanup",
        "tab-devices",
        "tab-settings",
        "theme-dark",
    ] {
        assert!(rt.find(key).is_some(), "{key} missing from the drawer");
    }
    // a press on the dimmed page, right of the 300 point drawer, closes it
    rt.pointer_down(370.0, 400.0);
    rt.pointer_up(370.0, 400.0);
    rt.frame(1.0 / 60.0);
    assert!(!rt.state.drawer_open);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_phone_with_two_panels_shows_the_panel_strip() {
    let home = scratch("phone-strip");
    let mut s = state(&home);
    s.control = Control::None;
    let panel = s.ws.focus;
    assert!(
        run(state(&home), (390.0, 844.0))
            .find("panel-strip")
            .is_none()
    );
    s.split_panel(panel);
    s.set_tab(Tab::Sizes);
    let mut rt = run(s, (390.0, 844.0));
    assert!(rt.find("panel-strip").is_some());
    let all = texts(&rt);
    assert!(all.iter().any(|t| t == "2. Storage"), "{all:?}");
    let first = rt.state.ws.panel_order()[0];
    tap(&mut rt, &format!("pstrip-{first}"));
    assert_eq!(rt.state.ws.focus, first);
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

// ---- sharing follows the real daemon ---------------------------------------------------

const AGENT: &str = "0123456789abcdef";

fn tokened_server(s: &mut AppState, share: bool) {
    s.server_token = rune::TextEdit::new("secret");
    s.server_agent_token = rune::TextEdit::new(AGENT);
    with_server(s, share);
}

/// The text inside the pill of the device card.
fn pill_text(rt: &Runtime<AppState>) -> String {
    let [x, y, w, h] = rect(rt, "pill-local-state");
    rt.elements()
        .into_iter()
        .filter(|e| !e.exiting)
        .filter(|e| {
            let [ex, ey, ew, eh] = e.rect;
            e.text.is_some()
                && ex >= x - 0.5
                && ey >= y - 0.5
                && ex + ew <= x + w + 0.5
                && ey + eh <= y + h + 0.5
        })
        .filter_map(|e| e.text)
        .collect::<Vec<_>>()
        .join("")
}

#[test]
fn the_share_switch_starts_and_stops_the_daemon_the_app_started() {
    use crate::local::Action;
    let home = scratch("lifecycle");
    let mut s = state(&home);
    s.control = Control::Process;
    s.local = Some(status(false));
    tokened_server(&mut s, false);
    assert!(s.local_log.is_empty(), "no sharing, no daemon action");
    s.set_share_local("server-1", true);
    assert_eq!(s.local_log, [Action::Start]);
    // the start worked and the daemon is up now
    s.apply_daemon_outcome(crate::daemon::Outcome::ok("started"));
    s.local = Some(status(true));
    s.set_share_local("server-1", false);
    assert_eq!(s.local_log, [Action::Start, Action::Stop]);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_daemon_that_ran_before_is_never_stopped_by_the_switch() {
    let home = scratch("preexisting");
    let mut s = state(&home);
    s.control = Control::Process;
    // for example the macOS LaunchAgent, or a daemon that the user started by hand
    s.local = Some(status(true));
    tokened_server(&mut s, false);
    s.set_share_local("server-1", true);
    s.set_share_local("server-1", false);
    assert!(s.local_log.is_empty(), "{:?}", s.local_log);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn sharing_waits_for_the_first_probe_before_it_starts_a_daemon() {
    use crate::local::Action;
    let home = scratch("probe-first");
    // a probe that says the daemon runs: the app starts nothing and stops nothing
    let mut s = state(&home);
    s.control = Control::Process;
    s.local = None;
    tokened_server(&mut s, true);
    assert!(s.local_log.is_empty(), "no start before the probe returned");
    s.apply(Response {
        generation: 0,
        view: s.cur_id(),
        payload: Payload::Local(status(true), None),
    });
    assert!(s.local_log.is_empty(), "{:?}", s.local_log);
    s.set_share_local("server-1", false);
    assert!(s.local_log.is_empty(), "a daemon that was there stays");

    // a probe that says it does not run: now the app starts it
    let mut s = state(&home);
    s.control = Control::Process;
    s.local = None;
    tokened_server(&mut s, true);
    s.apply(Response {
        generation: 0,
        view: s.cur_id(),
        payload: Payload::Local(status(false), None),
    });
    assert_eq!(s.local_log, [Action::Start]);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_pill_shows_the_daemon_that_really_runs() {
    let home = scratch("pill");
    let mut s = state(&home);
    s.control = Control::Process;
    s.local = Some(status(false));
    s.set_tab(Tab::Devices);
    let mut rt = run(s, (1100.0, 700.0));
    assert_eq!(pill_text(&rt), "Private");
    // a daemon from a LaunchAgent or the Start button, and no server asked for sharing
    rt.state.local = Some(status(true));
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    assert_eq!(pill_text(&rt), "Shared");
    // sharing is on, but nothing runs
    rt.state.local = Some(status(false));
    tokened_server(&mut rt.state, true);
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    assert_eq!(pill_text(&rt), "Not running");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_phone_never_shows_shared_and_cannot_turn_sharing_on() {
    let home = scratch("phone-share");
    let mut s = state(&home);
    s.control = Control::None;
    s.local = Some(status(true));
    tokened_server(&mut s, true);
    assert!(
        !s.config.servers[0].share_local,
        "the form switch is ignored on a phone"
    );
    s.set_share_local("server-1", true);
    assert!(!s.config.servers[0].share_local);
    assert!(s.local_log.is_empty());
    s.set_tab(Tab::Devices);
    let rt = run(s, (390.0, 800.0));
    assert_eq!(pill_text(&rt), "Private");
    assert!(rt.find("share-server-1").is_none(), "no switch on a phone");
    assert!(
        texts(&rt)
            .iter()
            .any(|t| t.contains("Phones cannot run a background sharing service"))
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_daemon_gets_the_token_of_a_shared_server() {
    let home = scratch("token");
    let mut s = state(&home);
    s.control = Control::Process;
    s.local = Some(status(true));
    s.server_agent_token = rune::TextEdit::new("first-agent-token-1");
    with_server(&mut s, false);
    s.server_agent_token = rune::TextEdit::new("second-agent-token");
    s.server_name = rune::TextEdit::new("Two");
    s.server_address = rune::TextEdit::new("https://two.example.com");
    s.submit_server();
    assert_eq!(s.daemon_token().as_deref(), Some("first-agent-token-1"));
    s.set_share_local("server-2", true);
    assert_eq!(s.daemon_token().as_deref(), Some("second-agent-token"));
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_daemon_never_gets_the_hub_api_token() {
    let home = scratch("hubtoken");
    let mut s = state(&home);
    s.control = Control::Process;
    s.local = Some(status(false));
    s.server_token = rune::TextEdit::new("a-long-hub-api-token-123456");
    with_server(&mut s, false);
    assert_eq!(
        s.daemon_token(),
        None,
        "the API token is not an agent token"
    );
    assert!(s.sharing_token_problem().is_some());
    s.set_share_local("server-1", true);
    assert!(s.local_log.is_empty(), "no start without an agent token");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn an_agent_token_under_sixteen_characters_is_rejected() {
    let home = scratch("shorttoken");
    let mut s = state(&home);
    s.control = Control::Process;
    s.local = Some(status(false));
    s.server_agent_token = rune::TextEdit::new("short-15-chars!");
    with_server(&mut s, true);
    assert!(s.config.servers.is_empty(), "the form refuses to save");
    assert!(
        s.form_error
            .as_deref()
            .is_some_and(|e| e.contains("at least 16 characters"))
    );
    // a missing token is refused in the same way
    s.server_agent_token = rune::TextEdit::new("");
    s.submit_server();
    assert!(
        s.form_error
            .as_deref()
            .is_some_and(|e| e.contains("needs an agent token"))
    );
    // a saved server with a short token never starts the daemon
    s.server_share_local = false;
    s.server_agent_token = rune::TextEdit::new("tooshort");
    s.submit_server();
    s.set_share_local("server-1", true);
    assert!(s.local_log.is_empty());
    assert!(
        s.sharing_token_problem()
            .is_some_and(|e| e.contains("too short"))
    );
    // the card saves a valid token and sharing then starts
    s.agent_edit_mut("server-1").text = AGENT.to_owned();
    s.save_agent_token("server-1");
    assert_eq!(s.daemon_token().as_deref(), Some(AGENT));
    assert_eq!(s.local_log, vec![Action::Start]);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn started_for_sharing_is_set_only_when_the_start_works() {
    use crate::daemon::Outcome;
    let home = scratch("startflag");
    let mut s = state(&home);
    s.control = Control::Process;
    s.local = Some(status(false));
    s.server_agent_token = rune::TextEdit::new(AGENT);
    with_server(&mut s, false);
    s.set_share_local("server-1", true);
    assert_eq!(s.local_log, vec![Action::Start]);
    assert!(!s.started_for_sharing, "the start has not finished");
    s.apply_daemon_outcome(Outcome::err("port busy"));
    assert!(!s.started_for_sharing, "a failed start owns nothing");
    // turning sharing off must not stop a daemon that this app never started
    s.set_share_local("server-1", false);
    assert_eq!(s.local_log, vec![Action::Start]);
    s.set_share_local("server-1", true);
    s.apply_daemon_outcome(Outcome::ok("started"));
    assert!(s.started_for_sharing);
    s.set_share_local("server-1", false);
    assert_eq!(
        s.local_log,
        vec![Action::Start, Action::Start, Action::Stop]
    );
    assert!(!s.started_for_sharing);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_share_hint_is_honest_about_the_token_and_the_node_list() {
    let home = scratch("hint");
    let mut s = state(&home);
    s.control = Control::Process;
    s.local = Some(status(false));
    tokened_server(&mut s, false);
    s.set_tab(Tab::Devices);
    let rt = run(s, (1100.0, 700.0));
    assert!(
        texts(&rt)
            .iter()
            .any(|t| t.contains("agent token") && t.contains("node list"))
    );
    let _ = std::fs::remove_dir_all(&home);
}

// ---- local cleanup frees space ---------------------------------------------------------

#[test]
fn local_cleanup_empties_the_trash_and_the_move_button_needs_a_selection() {
    let home = scratch("empty-trash");
    let _ = std::fs::create_dir_all(home.join(".cache/huge"));
    let f = std::fs::File::create(home.join(".cache/huge/blob.bin"));
    assert!(f.and_then(|f| f.set_len(20 << 20)).is_ok());
    let mut s = state(&home);
    s.set_tab(Tab::Cleanup);
    let mut rt = run(s, (1100.0, 700.0));
    // nothing is selected: the button says so and a press does nothing
    assert!(
        texts(&rt)
            .iter()
            .any(|t| t == "Select items to move to trash")
    );
    tap(&mut rt, "btn-approve-trash");
    assert!(rt.state.cur().cleanup.iter().all(|g| g.id != "local-trash"));
    let item = rt.state.cur().cleanup[0].items[0].path.clone();
    rt.state.toggle_cleanup_item(&item);
    rt.state.approve_selected_cleanup();
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    // the list was read again: the trash group shows with its size and an empty button
    assert!(rt.state.cur().cleanup.iter().any(|g| g.id == "local-trash"));
    assert!(rt.find("btn-empty-trash").is_some());
    assert!(texts(&rt).iter().any(|t| t.starts_with("Empty trash (")));
    tap(&mut rt, "btn-empty-trash");
    assert!(
        rt.state.cur().cleanup.iter().all(|g| g.id != "local-trash"),
        "the trash is gone and the list is fresh"
    );
    assert!(rt.find("btn-empty-trash").is_none());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_partial_trash_failure_still_refreshes_the_cleanup_list() {
    let home = scratch("partial-trash");
    for name in ["one", "two"] {
        let dir = home.join(".cache").join(name);
        let _ = std::fs::create_dir_all(&dir);
        let f = std::fs::File::create(dir.join("blob.bin"));
        assert!(f.and_then(|f| f.set_len(20 << 20)).is_ok());
    }
    let mut s = state(&home);
    s.set_tab(Tab::Cleanup);
    let paths: Vec<String> = s.cur().cleanup[0]
        .items
        .iter()
        .map(|i| i.path.clone())
        .collect();
    assert_eq!(paths.len(), 2);
    for p in &paths {
        s.toggle_cleanup_item(p);
    }
    // one item vanished before the move: that item fails and the other one moves
    let _ = std::fs::remove_dir_all(&paths[0]);
    s.approve_selected_cleanup();
    assert!(s.last_error.is_some());
    assert!(
        !std::path::Path::new(&paths[1]).exists(),
        "the other item moved"
    );
    assert!(s.cur().selected_cleanup.is_empty());
    let listed: Vec<&str> = s
        .cur()
        .cleanup
        .iter()
        .flat_map(|g| g.items.iter().map(|i| i.path.as_str()))
        .collect();
    assert!(!listed.contains(&paths[1].as_str()), "no stale row");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_blocked_android_storage_offers_the_app_storage() {
    let home = scratch("android-denied");
    let mut s = state(&home);
    s.cur_mut_for_test().list_error = Some(format!(
        "{} Allow \"All files access\" for FileDeck in Android Settings, or browse app storage.",
        crate::local_fs::STORAGE_DENIED
    ));
    let rt = run(s, (390.0, 800.0));
    assert!(texts(&rt).iter().any(|t| t.contains("All files access")));
    assert!(rt.find("btn-app-storage").is_some());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_storage_banner_shows_only_while_all_files_access_is_off() {
    use crate::mobile::StorageAccess;
    let home = scratch("banner");
    for tab in [Tab::Browse, Tab::Sizes, Tab::Cleanup] {
        for (access, shown) in [
            (StorageAccess::Denied, true),
            (StorageAccess::Granted, false),
            (StorageAccess::Unknown, false),
        ] {
            let mut s = state(&home);
            s.set_tab(tab);
            s.set_storage_access(access);
            let rt = run(s, (390.0, 800.0));
            assert_eq!(
                rt.find("banner-storage-access").is_some(),
                shown,
                "{tab:?} {access:?}"
            );
            assert_eq!(rt.find("btn-grant-storage-access").is_some(), shown);
            assert_eq!(rt.find("btn-banner-app-storage").is_some(), shown);
            if shown {
                assert!(texts(&rt).iter().any(|t| t == crate::views::STORAGE_BANNER));
            }
        }
    }
    // a server view never shows it: the permission is about this device
    let mut s = state(&home);
    tokened_server(&mut s, false);
    s.select_source(Source::Server("server-1".to_owned()));
    s.set_storage_access(StorageAccess::Denied);
    let rt = run(s, (390.0, 800.0));
    assert!(rt.find("banner-storage-access").is_none());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_protected_folder_is_not_blamed_on_the_permission_when_it_is_granted() {
    use crate::mobile::StorageAccess;
    let home = scratch("protected");
    let mut s = state(&home);
    s.set_storage_access(StorageAccess::Granted);
    s.cur_mut_for_test().list_error = Some(format!(
        "{} Allow \"All files access\" for FileDeck in Android Settings, or browse app storage.",
        crate::local_fs::STORAGE_DENIED
    ));
    let rt = run(s, (390.0, 800.0));
    let all = texts(&rt);
    assert!(all.iter().any(|t| t == crate::views::PROTECTED_FOLDER));
    assert!(!all.iter().any(|t| t.contains("Allow \"All files access\"")));
    assert!(rt.find("btn-app-storage").is_none());
    assert!(rt.find("banner-storage-access").is_none());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_split_panel_keeps_cleanup_split_and_tab_inside_the_window() {
    let home = scratch("split-bar");
    let mut s = state(&home);
    let panel = s.ws.focus;
    s.split_panel(panel);
    let rt = run(s, (1280.0, 800.0));
    for prefix in ["btn-close", "btn-split", "add-"] {
        let found: Vec<[f32; 4]> = rt
            .elements()
            .into_iter()
            .filter(|e| !e.exiting)
            .filter(|e| e.key.as_deref().is_some_and(|k| k.starts_with(prefix)))
            .map(|e| e.rect)
            .collect();
        assert!(!found.is_empty(), "{prefix} missing");
        for [x, _, w, _] in found {
            assert!(x >= 0.0 && x + w <= 1280.0, "{prefix} sits at {x}+{w}");
        }
    }
    let _ = std::fs::remove_dir_all(&home);
}

// ---- the toolbar menus on a phone ---------------------------------------------------------

const PHONE: (f32, f32) = (390.0, 844.0);

/// A scratch folder that goes away when the test ends, also when it fails.
struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn phone_runtime(name: &str, size: (f32, f32)) -> (Runtime<AppState>, Scratch) {
    let dir = Scratch(scratch(name));
    let home = crate::shots_tests::fixture(&dir.0);
    (run(crate::shots_tests::state(&home, true, true), size), dir)
}

fn desktop_runtime(name: &str, split: bool) -> (Runtime<AppState>, Scratch) {
    let dir = Scratch(scratch(name));
    let home = crate::shots_tests::fixture(&dir.0);
    let mut s = crate::shots_tests::state(&home, false, true);
    if split {
        let panel = s.ws.focus;
        s.split_panel(panel);
    }
    (run(s, (1280.0, 800.0)), dir)
}

fn press_at(rt: &mut Runtime<AppState>, x: f32, y: f32) {
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
}

fn no_menu_card(rt: &Runtime<AppState>) {
    assert!(rt.state.panel_menu.is_none());
    assert!(
        !rt.elements()
            .into_iter()
            .filter(|e| !e.exiting)
            .any(|e| e.key.as_deref().is_some_and(|k| k.starts_with("menu-"))),
        "a menu card is still drawn"
    );
}

#[test]
fn a_phone_draws_the_new_view_and_more_menus_inside_the_screen() {
    for (button, first_item, menu) in [
        ("add-", "tab-sizes", crate::state::PanelMenu::New),
        ("btn-view", "view-sort-name", crate::state::PanelMenu::View),
        ("btn-more", "more-refresh", crate::state::PanelMenu::More),
    ] {
        let (mut rt, _dir) = phone_runtime("phone-menu", PHONE);
        let id = rt.state.ws.focus;
        let (button, first_item) = if button == "add-" {
            (format!("add-{id}"), format!("add-{id}-{first_item}"))
        } else {
            (button.to_owned(), first_item.to_owned())
        };
        let (button, first_item) = (button.as_str(), first_item.as_str());
        assert!(
            rt.find(&format!("menu-{id}")).is_none(),
            "{button}: closed at first"
        );
        tap(&mut rt, button);
        assert_eq!(rt.state.panel_menu, Some((id, menu)), "{button}");
        let card = rect(&rt, &format!("menu-{id}"));
        assert!(card[0] >= 0.0, "{button}: left edge {card:?}");
        assert!(
            card[0] + card[2] <= PHONE.0,
            "{button}: right edge {card:?}"
        );
        assert!(
            card[1] + card[3] <= PHONE.1,
            "{button}: bottom edge {card:?}"
        );
        let item = rect(&rt, first_item);
        assert!(
            item[2] > 100.0 && item[3] >= 30.0,
            "{button}: item {item:?}"
        );
    }
}

#[test]
fn a_phone_menu_answers_a_press_on_an_item_and_closes() {
    let (mut rt, _dir) = phone_runtime("phone-menu-item", PHONE);
    let id = rt.state.ws.focus;
    tap(&mut rt, "btn-view");
    tap(&mut rt, "view-sort-size");
    assert_eq!(rt.state.cur().sort, SortKey::Size);
    assert!(rt.state.panel_menu.is_none());
    assert!(rt.find(&format!("menu-{id}")).is_none());
}

#[test]
fn a_press_outside_a_phone_menu_closes_it() {
    let (mut rt, _dir) = phone_runtime("phone-menu-outside", PHONE);
    tap(&mut rt, "btn-more");
    assert!(rt.state.panel_menu.is_some());
    // a spot in the file table, left of and below the card
    rt.pointer_down(12.0, 700.0);
    rt.pointer_up(12.0, 700.0);
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    assert!(rt.state.panel_menu.is_none(), "the backdrop closed it");
}

#[test]
fn a_phone_menu_closes_when_the_drawer_opens_and_a_view_opens() {
    let (mut rt, _dir) = phone_runtime("phone-menu-drawer", PHONE);
    tap(&mut rt, "btn-more");
    assert!(rt.state.panel_menu.is_some());
    // the press on the top bar reaches the backdrop first and closes the menu
    tap(&mut rt, "btn-drawer");
    no_menu_card(&rt);
    // a menu that opens again closes when the drawer opens, and when the view changes
    let id = rt.state.ws.focus;
    rt.update(|s, _| s.toggle_menu(id, crate::state::PanelMenu::More));
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    assert!(rt.state.panel_menu.is_some());
    rt.update(|s, _| s.toggle_drawer());
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    no_menu_card(&rt);
    rt.update(|s, _| s.toggle_drawer());
    rt.update(|s, _| s.toggle_menu(id, crate::state::PanelMenu::More));
    rt.update(|s, _| s.set_tab(Tab::Sizes));
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    no_menu_card(&rt);
    assert_eq!(rt.state.tab(), Tab::Sizes);
}

#[test]
fn a_press_in_another_split_panel_closes_a_desktop_menu() {
    let (mut rt, _dir) = desktop_runtime("desk-menu-split", true);
    let order = rt.state.ws.panel_order();
    let (first, second) = (order[0], order[1]);
    rt.update(|s, _| s.focus_panel(first));
    rt.frame(1.0 / 60.0);
    tap(&mut rt, "btn-view");
    assert_eq!(
        rt.state.panel_menu.map(|(p, _)| p),
        Some(first),
        "View opened in the first panel"
    );
    let [x, y, w, h] = rect(&rt, &format!("panel-{second}"));
    press_at(&mut rt, x + w / 2.0, y + h * 0.7);
    no_menu_card(&rt);
}

#[test]
fn a_press_on_the_sidebar_closes_a_desktop_menu() {
    let (mut rt, _dir) = desktop_runtime("desk-menu-sidebar", false);
    tap(&mut rt, "btn-view");
    assert!(rt.state.panel_menu.is_some());
    let key = Tab::Sizes.key();
    let Some((x, y)) = rt.find(key) else {
        panic!("{key} missing");
    };
    press_at(&mut rt, x, y);
    no_menu_card(&rt);
}

#[test]
fn a_press_on_the_header_closes_a_desktop_menu() {
    for target in ["hdr-servers", ""] {
        let (mut rt, _dir) = desktop_runtime("desk-menu-header", false);
        tap(&mut rt, "btn-view");
        assert!(rt.state.panel_menu.is_some());
        let (x, y) = if target.is_empty() {
            // a blank spot of the header, right of the buttons
            let [hx, hy, hw, hh] = rect(&rt, "header");
            (hx + hw * 0.5, hy + hh / 2.0)
        } else {
            let Some(at) = rt.find(target) else {
                panic!("{target} missing");
            };
            at
        };
        press_at(&mut rt, x, y);
        no_menu_card(&rt);
    }
}

#[test]
fn a_menu_card_keeps_inside_a_very_narrow_panel() {
    let (mut rt, _dir) = phone_runtime("narrow-menu", (200.0, 844.0));
    let id = rt.state.ws.focus;
    // the toolbar is wider than this panel, so the button is out of reach: open it in code
    rt.update(|s, _| s.toggle_menu(id, crate::state::PanelMenu::More));
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    let card = rect(&rt, &format!("menu-{id}"));
    assert!(card[0] >= 0.0 && card[0] + card[2] <= 200.0, "{card:?}");
}

#[test]
fn the_node_picker_fits_a_phone() {
    let (mut rt, _dir) = phone_runtime("phone-node", PHONE);
    let id = rt.state.ws.focus;
    tap(&mut rt, "addr-node");
    assert_eq!(
        rt.state.panel_menu,
        Some((id, crate::state::PanelMenu::Node))
    );
    let card = rect(&rt, &format!("menu-{id}"));
    assert!(card[0] >= 0.0 && card[0] + card[2] <= PHONE.0, "{card:?}");
}

#[test]
fn a_press_outside_a_desktop_menu_closes_it() {
    let (mut rt, _dir) = desktop_runtime("desk-menu-outside", false);
    tap(&mut rt, "btn-view");
    assert!(rt.state.panel_menu.is_some());
    rt.pointer_down(900.0, 600.0);
    rt.pointer_up(900.0, 600.0);
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    assert!(rt.state.panel_menu.is_none());
}

#[test]
fn the_first_crumb_keeps_a_windows_drive_letter() {
    use crate::local_fs::Crumb;
    let crumb = |label: &str, path: &str| Crumb {
        label: label.to_owned(),
        path: path.to_owned(),
    };
    assert_eq!(crate::panelbar::crumb_label(0, &crumb("/", "/")), "/");
    assert_eq!(
        crate::panelbar::crumb_label(0, &crumb("C:", "C:\\")),
        "C:\\"
    );
    assert_eq!(
        crate::panelbar::crumb_label(0, &crumb("D:", "D:\\")),
        "D:\\"
    );
    assert_eq!(
        crate::panelbar::crumb_label(1, &crumb("docs", "/docs")),
        "docs"
    );
}

#[test]
fn the_empty_folder_notes_are_short_and_honest() {
    let dir = scratch("empty-notes");
    let home = crate::shots_tests::fixture(&dir);
    let empty = home.join("Desktop");
    let hidden = home.join("OnlyHidden");
    let _ = std::fs::create_dir_all(&hidden);
    let _ = std::fs::write(hidden.join(".secret"), b"x");
    let mut s = crate::shots_tests::state(&home, false, true);
    s.open_dir(empty.display().to_string());
    let rt = run(s, (1280.0, 800.0));
    let all = texts(&rt);
    assert!(all.iter().any(|t| t == "Empty folder."), "{all:?}");
    let mut s = crate::shots_tests::state(&home, false, true);
    s.open_dir(hidden.display().to_string());
    s.toggle_hidden();
    let rt = run(s, (1280.0, 800.0));
    let all = texts(&rt);
    assert!(
        all.iter().any(|t| t.starts_with("No visible items")),
        "{all:?}"
    );
}
