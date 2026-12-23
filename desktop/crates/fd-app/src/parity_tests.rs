//! Tests of the web-parity redesign: the local device, the sidebar tree, the sizes of the
//! chrome, the macOS inset and the opt-in sharing.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use fd_client::{MockBackend, MountInfo};
use rune::{Env, Runtime};

use crate::config::ConfigStore;
use crate::local::{Control, DeviceInfo};
use crate::sharing::fake::FakeHost;
use crate::sharing::{ShareRun, ShareSpec};
use crate::state::{SortKey, Source};
use crate::theme::{BAR_H, HEADER_BTN_H, HEADER_H, MAC_TITLEBAR, ROW_H, TOOL_H};
use crate::worker::{Jobs, Payload, Response, Ticket};
use crate::{AppState, Tab, view};

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("fd-parity-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn state(home: &Path) -> AppState {
    state_with_host(home).0
}

/// The app and the fake host behind it, so a test can see which services run.
fn state_with_host(home: &Path) -> (AppState, Arc<FakeHost>) {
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
    s.mac_titlebar = false;
    s.set_local_home(&home.display().to_string());
    // settings stay in memory, but a service needs a folder for its state
    s.share_root = Some(home.join("cfg"));
    (s, host)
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
    assert!(s.share_runs.is_empty(), "no sharing service runs");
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
    assert!(s.share_runs.is_empty(), "no sharing service");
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
    tokened_server(&mut s, false);
    s.set_tab(Tab::Devices);
    let mut rt = run(s, (1100.0, 700.0));
    tap(&mut rt, "share-server-1");
    assert!(rt.state.config.servers[0].share_local);
    tap(&mut rt, "share-server-1");
    assert!(!rt.state.config.servers[0].share_local);
    // the sidebar says which server gets this device once its service runs
    tap(&mut rt, "share-server-1");
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    assert!(texts(&rt).iter().any(|t| t == "Sharing"));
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
    assert!(texts(&rt).iter().any(|t| t == "Share this device"));
    let _ = std::fs::remove_dir_all(&home);
}

// ---- the sidebar tree -----------------------------------------------------------------

#[test]
fn the_sidebar_lists_this_device_and_every_server_with_its_nodes() {
    let home = scratch("tree");
    let mut s = state(&home);
    s.control = Control::Process;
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
        "tab-storage",
        "tree-trash",
        "tab-settings",
    ] {
        assert!(rt.find(key).is_some(), "{key} missing");
    }
    let all = texts(&rt);
    for label in ["NODES", "NETWORKS", "BOOKMARKS", "Sharing", "dev", "Office"] {
        assert!(all.iter().any(|t| t == label), "{label} missing: {all:?}");
    }
    assert_eq!(
        rect(&rt, "sidebar")[2],
        crate::sidebar::width(&rt.state, 1100.0)
    );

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
fn the_desktop_sidebar_lists_each_mount_from_the_selected_node_once() {
    let mock = MockBackend {
        mounts: ["/", "/srv/projects", "/network/share"]
            .into_iter()
            .map(|path| MountInfo {
                path: path.to_owned(),
                fs_type: None,
                total_bytes: 4096,
                free_bytes: 2048,
                used_bytes: None,
                walked_bytes: None,
                walked_at: None,
                unaccounted_bytes: None,
                alert: None,
            })
            .collect(),
        ..MockBackend::sample()
    };
    let mut s = AppState::new(
        Arc::new(move |_| Arc::new(mock.clone())),
        ConfigStore::memory(),
        Jobs::inline(),
        Arc::new(FakeHost::default()),
        DeviceInfo {
            name: "dev".to_owned(),
            platform: "Linux".to_owned(),
        },
    );
    with_server(&mut s, false);
    let mut rt = run(s, (1300.0, 900.0));
    tap(&mut rt, "tree-node-server-1-node-a");
    let prefix = "tree-mount-server-1-node-a-";
    let paths = rt
        .elements()
        .into_iter()
        .filter(|e| !e.exiting)
        .filter_map(|e| {
            e.key
                .and_then(|key| key.strip_prefix(prefix).map(str::to_owned))
        })
        .collect::<Vec<_>>();
    assert_eq!(paths, ["/", "/srv/projects", "/network/share"]);
    for _ in 0..30 {
        rt.frame(1.0 / 60.0);
    }
    tap(&mut rt, "tree-mount-server-1-node-a-/srv/projects");
    assert_eq!(rt.state.cur().current_path, "/srv/projects");
    if let Some(dir) = std::env::var_os("FD_MOUNT_UI_SHOTS") {
        crate::shots_tests::write(
            Path::new(&dir),
            "desktop-mount-sidebar",
            rt,
            (1300.0, 900.0),
        );
    }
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
        rect(&rt, "sidebar")[2] + 1.0 + crate::theme::GUTTER,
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
    let _ = std::fs::create_dir_all(home.join("measured"));
    let _ = std::fs::create_dir_all(home.join("zdir"));
    let mut s = state(&home);
    let Some(measured) = s
        .cur_mut_for_test()
        .entries
        .iter_mut()
        .find(|entry| entry.name == "measured")
    else {
        panic!("the measured folder is missing from the listing");
    };
    measured.size = 50;
    measured.size_scanned_at = Some(1);
    let names = |s: &AppState| -> Vec<String> {
        s.cur()
            .shown_entries()
            .iter()
            .map(|e| e.name.clone())
            .collect()
    };
    // folders first, then by name; hidden files show by default
    assert_eq!(
        names(&s),
        vec!["measured", "zdir", ".hidden", "a.txt", "b.txt"]
    );
    s.toggle_hidden();
    assert_eq!(names(&s), vec!["measured", "zdir", "a.txt", "b.txt"]);
    s.sort_by(SortKey::Size);
    assert_eq!(names(&s), vec!["b.txt", "measured", "a.txt", "zdir"]);
    s.sort_by(SortKey::Size);
    assert_eq!(
        names(&s),
        vec!["a.txt", "measured", "b.txt", "zdir"],
        "a second press flips the order"
    );
    s.toggle_search();
    s.cur_mut_for_test().filter = rune::TextEdit::new("b.");
    assert_eq!(names(&s), vec!["b.txt"]);
    s.toggle_search();
    assert_eq!(names(&s).len(), 4, "closing the search clears the filter");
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
            "Folder sizes",
            "Job status",
            "Live disks",
            "Node health",
            "Live events",
            "Cleanup",
            "Devices",
            "Settings"
        ]
    );
    assert!(rt.find("drawer").is_none());
    tap(&mut rt, "btn-drawer");
    assert!(rt.state.drawer_open);
    assert!(rt.find("drawer").is_some());
    for key in ["tab-storage", "tab-settings", "theme-dark"] {
        assert!(rt.find(key).is_some(), "{key} missing from the drawer");
    }
    // a press on the dimmed page, right of the drawer, closes it
    let scrim = rect(&rt, "drawer-scrim");
    let drawer = rect(&rt, "drawer");
    let x = (drawer[0] + drawer[2] + scrim[0] + scrim[2]) / 2.0;
    let y = scrim[1] + scrim[3] / 2.0;
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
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
    assert!(all.iter().any(|t| t == "2. Folder sizes"), "{all:?}");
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

const AGENT2: &str = "fedcba9876543210";

/// Adds a second server, "Two", with its own agent token.
fn second_server(s: &mut AppState, token: &str, share: bool) {
    s.server_name = rune::TextEdit::new("Two");
    s.server_address = rune::TextEdit::new("https://two.example.com");
    s.server_agent_token = rune::TextEdit::new(token);
    s.server_share_local = share;
    s.submit_server();
}

fn two_servers(home: &Path) -> (AppState, Arc<FakeHost>) {
    let (mut s, host) = state_with_host(home);
    s.control = Control::Process;
    tokened_server(&mut s, false);
    second_server(&mut s, AGENT2, false);
    assert_eq!(s.config.servers.len(), 2);
    (s, host)
}

fn ids(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| (*s).to_owned()).collect()
}

#[test]
fn nothing_starts_until_sharing_is_on_for_a_server() {
    let home = scratch("nothing");
    let (s, host) = two_servers(&home);
    assert!(host.calls().is_empty(), "{:?}", host.calls());
    assert!(s.shared_with().is_empty());
    assert_eq!(s.sharing_state(), crate::state::SharingState::Private);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn two_servers_run_two_independent_services_and_one_stops_alone() {
    let home = scratch("two");
    let (mut s, host) = two_servers(&home);
    s.set_share_local("server-1", true);
    assert_eq!(host.running(), ids(&["server-1"]));
    s.set_share_local("server-2", true);
    assert_eq!(host.running(), ids(&["server-1", "server-2"]));

    // two processes: own token, own state folder, own port, same shared folder
    let specs = host.specs();
    assert_eq!(specs.len(), 2);
    assert_eq!(specs[0].token, AGENT);
    assert_eq!(specs[1].token, AGENT2);
    assert_ne!(specs[0].data_dir, specs[1].data_dir, "no shared database");
    assert_eq!(specs[0].root, specs[1].root);
    let (p1, p2) = (s.share_port_of("server-1"), s.share_port_of("server-2"));
    assert!(p1.is_some() && p2.is_some() && p1 != p2, "{p1:?} {p2:?}");
    // the port is saved, so the node address that the server holds stays valid
    assert_eq!(s.config.servers[0].share_port, p1);
    assert_eq!(s.config.servers[1].share_port, p2);
    assert_eq!(s.shared_with().len(), 2);

    // turning one off stops only that one
    s.set_share_local("server-1", false);
    assert_eq!(host.running(), ids(&["server-2"]));
    assert!(host.calls().contains(&"stop server-1".to_owned()));
    assert!(!host.calls().contains(&"stop server-2".to_owned()));
    assert_eq!(
        s.share_port_of("server-2"),
        p2,
        "the other service is untouched"
    );
    assert_eq!(
        host.calls()
            .iter()
            .filter(|c| *c == "start server-2")
            .count(),
        1,
        "the other service never restarted"
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn removing_a_shared_server_stops_its_service_only() {
    let home = scratch("remove");
    let (mut s, host) = two_servers(&home);
    s.set_share_local("server-1", true);
    s.set_share_local("server-2", true);
    s.remove_server("server-1");
    assert_eq!(host.running().len(), 2, "the first press only asks");
    s.remove_server("server-1");
    assert_eq!(host.running(), ids(&["server-2"]));
    assert!(!s.share_runs.contains_key("server-1"));
    assert!(host.calls().contains(&"stop server-1".to_owned()));
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn saving_a_new_shared_folder_restarts_every_active_service() {
    let home = scratch("folder");
    let (mut s, host) = two_servers(&home);
    s.set_share_local("server-1", true);
    s.set_share_local("server-2", true);
    let before = host.specs().len();
    s.shared_path = rune::TextEdit::new("/srv/new-share");
    s.save_shared_path();
    let specs = host.specs();
    assert_eq!(specs.len(), before + 2, "both services started again");
    for spec in &specs[before..] {
        assert_eq!(spec.root, "/srv/new-share");
    }
    assert_eq!(host.running(), ids(&["server-1", "server-2"]));
    // a server with sharing off starts nothing
    s.set_share_local("server-2", false);
    let n = host.specs().len();
    s.shared_path = rune::TextEdit::new("/srv/third");
    s.save_shared_path();
    assert_eq!(host.specs().len(), n + 1);
    assert_eq!(host.running(), ids(&["server-1"]));
    // a path that is not absolute changes nothing
    s.shared_path = rune::TextEdit::new("relative");
    s.save_shared_path();
    assert_eq!(host.specs().len(), n + 1);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_missing_or_short_agent_token_fails_closed_for_that_server_only() {
    let home = scratch("failclosed");
    let (mut s, host) = two_servers(&home);
    s.set_share_local("server-1", true);
    // a third server with a short token, and a fourth with none
    s.server_name = rune::TextEdit::new("Short");
    s.server_address = rune::TextEdit::new("https://short.example.com");
    s.server_agent_token = rune::TextEdit::new("tooshort");
    s.server_share_local = false;
    s.submit_server();
    s.server_name = rune::TextEdit::new("None");
    s.server_address = rune::TextEdit::new("https://none.example.com");
    s.server_agent_token = rune::TextEdit::new("");
    s.server_share_local = false;
    s.submit_server();
    assert_eq!(s.config.servers.len(), 4);
    s.set_share_local("server-3", true);
    s.set_share_local("server-4", true);

    // nothing started for them, and the first server keeps running
    assert_eq!(host.running(), ids(&["server-1"]));
    assert!(
        !host
            .calls()
            .iter()
            .any(|c| c == "start server-3" || c == "start server-4")
    );
    assert!(
        s.share_error_of("server-3")
            .is_some_and(|e| e.contains("too short"))
    );
    assert!(
        s.share_error_of("server-4")
            .is_some_and(|e| e.contains("needs an agent token"))
    );
    assert_eq!(s.share_error_of("server-1"), None);
    assert_eq!(s.shared_with().len(), 1);

    // the error is inline on the server card and on the Sharing card
    s.set_tab(Tab::Devices);
    let rt = run(s, (1100.0, 800.0));
    assert!(rt.find("agent-token-error-server-3").is_some());
    assert!(rt.find("agent-token-error-server-4").is_some());
    assert!(rt.find("agent-token-error-server-1").is_none());
    let mut s = rt.state;
    s.set_tab(Tab::Settings);
    let rt = run(s, (900.0, 900.0));
    assert!(rt.find("sharing-error-0").is_some());
    assert!(rt.find("sharing-error-1").is_some());
    let all = texts(&rt);
    assert!(all.iter().any(|t| t == "Sharing with Office"), "{all:?}");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_service_that_cannot_start_shows_its_error_and_the_others_run() {
    let home = scratch("startfail");
    let (mut s, host) = two_servers(&home);
    host.fail_start("server-1");
    s.set_share_local("server-1", true);
    s.set_share_local("server-2", true);
    assert_eq!(host.running(), ids(&["server-2"]));
    assert_eq!(s.share_error_of("server-1").as_deref(), Some("port busy"));
    s.set_tab(Tab::Devices);
    let rt = run(s, (1100.0, 800.0));
    assert!(rt.find("share-error-server-1").is_some());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_service_that_dies_shows_private_and_an_error() {
    let home = scratch("crash");
    let (mut s, host) = two_servers(&home);
    s.set_share_local("server-1", true);
    s.set_share_local("server-2", true);
    host.crash("server-1", "The sharing service stopped (exit 1).");
    assert!(s.pump(), "the change is noticed");
    assert_eq!(s.share_port_of("server-1"), None);
    assert!(
        s.share_error_of("server-1")
            .is_some_and(|e| e.contains("stopped"))
    );
    assert_eq!(s.shared_with().len(), 1);
    assert_eq!(s.sharing_state(), crate::state::SharingState::Shared);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_pills_follow_the_services_that_really_run() {
    let home = scratch("pill");
    let (mut s, _host) = two_servers(&home);
    s.set_tab(Tab::Devices);
    let mut rt = run(s, (1100.0, 800.0));
    assert_eq!(pill_text(&rt), "Private");
    assert!(rt.find("pill-share-server-1").is_some());
    tap(&mut rt, "share-server-1");
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    assert_eq!(pill_text(&rt), "Sharing");
    let card = |rt: &Runtime<AppState>, id: &str| {
        let [x, y, w, h] = rect(rt, &format!("pill-share-{id}"));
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
            .collect::<String>()
    };
    assert_eq!(card(&rt, "server-1"), "Sharing");
    assert_eq!(card(&rt, "server-2"), "Private");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_sharing_card_names_every_shared_server() {
    let home = scratch("summary");
    let (mut s, _host) = two_servers(&home);
    s.set_tab(Tab::Settings);
    let mut rt = run(s, (900.0, 900.0));
    assert!(
        texts(&rt)
            .iter()
            .any(|t| t == "Private. Not shared with any server.")
    );
    rt.state.set_share_local("server-1", true);
    rt.state.set_share_local("server-2", true);
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
    assert!(texts(&rt).iter().any(|t| t == "Sharing with Office, Two"));
    for key in ["btn-daemon-start", "btn-daemon-stop"] {
        assert!(rt.find(key).is_none(), "{key} must not exist");
    }
    assert!(rt.find("btn-save-path").is_some());
    assert!(rt.find("input-shared-path").is_some());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_app_starts_a_service_for_every_saved_shared_server_with_a_valid_token() {
    let dir = scratch("startup");
    let _ = std::fs::create_dir_all(&dir);
    let server = |id: &str, token: Option<&str>, share: bool, port: Option<u16>| {
        crate::config::ServerConfig {
            id: id.to_owned(),
            name: id.to_owned(),
            address: format!("https://{id}.example.com"),
            token: String::new(),
            agent_token: token.map(str::to_owned),
            session_cookie: None,
            share_local: share,
            share_port: port,
        }
    };
    let config = crate::config::AppConfig {
        servers: vec![
            server("a", Some(AGENT), true, Some(9101)),
            server("b", Some(AGENT2), true, None),
            server("c", Some(AGENT), false, None),
            server("d", Some("short"), true, None),
            server("e", None, true, None),
        ],
        ..crate::config::AppConfig::default()
    };
    assert!(ConfigStore::at(&dir).save(&config).is_ok());
    let host = Arc::new(FakeHost::default());
    let mut s = AppState::new(
        Arc::new(|_| Arc::new(MockBackend::sample())),
        ConfigStore::at(&dir),
        Jobs::inline(),
        host.clone(),
        DeviceInfo {
            name: "dev".to_owned(),
            platform: "Linux".to_owned(),
        },
    );
    s.control = Control::Process;
    assert!(
        host.calls().is_empty(),
        "the app starts nothing before start_sharing"
    );
    s.start_sharing();
    assert_eq!(host.running(), ids(&["a", "b"]));
    assert_eq!(s.share_port_of("a"), Some(9101), "the saved port is kept");
    assert_ne!(s.share_port_of("a"), s.share_port_of("b"));
    assert!(s.share_error_of("d").is_some());
    assert!(s.share_error_of("e").is_some());
    assert_eq!(s.share_error_of("c"), None, "sharing is off for c");
    for spec in host.specs() {
        assert!(
            spec.data_dir.starts_with(dir.join("sharing")),
            "{:?}",
            spec.data_dir
        );
    }
    // a clean exit stops every process
    s.shutdown_sharing();
    assert!(host.calls().contains(&"stop-all".to_owned()));
    assert!(host.running().is_empty());
    assert!(s.share_runs.is_empty());
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_phone_never_shows_sharing_and_cannot_turn_sharing_on() {
    let home = scratch("phone-share");
    let (mut s, host) = state_with_host(&home);
    s.control = Control::None;
    tokened_server(&mut s, true);
    assert!(
        !s.config.servers[0].share_local,
        "the form switch is ignored on a phone"
    );
    s.set_share_local("server-1", true);
    assert!(!s.config.servers[0].share_local);
    assert!(host.calls().is_empty());
    s.set_tab(Tab::Devices);
    let rt = run(s, (390.0, 800.0));
    assert_eq!(pill_text(&rt), "Private");
    assert!(rt.find("share-server-1").is_none(), "no switch on a phone");
    assert!(rt.find("pill-share-server-1").is_none());
    assert!(
        texts(&rt)
            .iter()
            .any(|t| t.contains("Phones cannot run a background sharing service"))
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_service_gets_the_agent_token_of_its_server_and_never_the_hub_api_token() {
    let home = scratch("token");
    let (mut s, host) = state_with_host(&home);
    s.control = Control::Process;
    s.server_token = rune::TextEdit::new("a-long-hub-api-token-123456");
    with_server(&mut s, false);
    s.set_share_local("server-1", true);
    assert!(
        host.specs().is_empty(),
        "the API token is not an agent token"
    );
    assert!(s.share_error_of("server-1").is_some());
    s.agent_edit_mut("server-1").text = AGENT.to_owned();
    s.save_agent_token("server-1");
    let specs = host.specs();
    assert_eq!(specs.len(), 1);
    assert_eq!(specs[0].token, AGENT);
    assert_ne!(specs[0].token, "a-long-hub-api-token-123456");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_new_agent_token_restarts_only_that_service() {
    let home = scratch("newtoken");
    let (mut s, host) = two_servers(&home);
    s.set_share_local("server-1", true);
    s.set_share_local("server-2", true);
    s.agent_edit_mut("server-1").text = "0000111122223333".to_owned();
    s.save_agent_token("server-1");
    let calls = host.calls();
    assert_eq!(calls.iter().filter(|c| *c == "start server-1").count(), 2);
    assert_eq!(calls.iter().filter(|c| *c == "start server-2").count(), 1);
    assert!(calls.contains(&"stop server-1".to_owned()));
    assert!(!calls.contains(&"stop server-2".to_owned()));
    assert_eq!(
        host.specs().last().map(|x| x.token.clone()).as_deref(),
        Some("0000111122223333")
    );
    // the same token again restarts nothing
    s.agent_edit_mut("server-1").text = "0000111122223333".to_owned();
    s.save_agent_token("server-1");
    assert_eq!(host.calls(), calls);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn an_agent_token_under_sixteen_characters_is_rejected() {
    let home = scratch("shorttoken");
    let (mut s, host) = state_with_host(&home);
    s.control = Control::Process;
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
    // a saved server with a short token never starts a service
    s.server_share_local = false;
    s.server_agent_token = rune::TextEdit::new("tooshort");
    s.submit_server();
    s.set_share_local("server-1", true);
    assert!(host.specs().is_empty());
    assert!(
        s.share_error_of("server-1")
            .is_some_and(|e| e.contains("too short"))
    );
    // the card saves a valid token and the service then starts by itself
    s.agent_edit_mut("server-1").text = AGENT.to_owned();
    s.save_agent_token("server-1");
    assert_eq!(host.running(), ids(&["server-1"]));
    assert_eq!(s.share_error_of("server-1"), None);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_share_hint_is_honest_about_the_token_and_the_node_list() {
    let home = scratch("hint");
    let mut s = state(&home);
    s.control = Control::Process;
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

#[test]
fn share_spec_and_run_are_plain_values() {
    let spec = ShareSpec {
        server_id: "a".into(),
        node: "n".into(),
        root: "/r".into(),
        data_dir: PathBuf::from("/d"),
        token: AGENT.into(),
        preferred_port: Some(1),
    };
    assert_eq!(spec.clone(), spec);
    assert_ne!(ShareRun::Running { port: 1 }, ShareRun::Failed("x".into()));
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
fn a_denied_size_scan_shows_a_plain_note_and_one_allow_button() {
    use crate::mobile::StorageAccess;
    let home = scratch("sizes-denied");
    let raw = "/: Permission denied (os error 13)";
    for (access, banner) in [
        (StorageAccess::Denied, true),
        (StorageAccess::Unknown, false),
    ] {
        let mut s = state(&home);
        s.set_tab(Tab::Sizes);
        s.set_storage_access(access);
        s.cur_mut_for_test().du_error = Some(crate::local_fs::STORAGE_DENIED.to_owned());
        let rt = run(s, (390.0, 800.0));
        let all = texts(&rt);
        assert!(
            all.iter().any(|t| t == crate::views::ALLOW_ALL_FILES),
            "{access:?}"
        );
        assert!(!all.iter().any(|t| t.contains("os error")), "{all:?}");
        assert!(!all.iter().any(|t| t.contains(raw)));
        assert_eq!(rt.find("banner-storage-access").is_some(), banner);
        // one button only: the banner has it, or the note has it
        let buttons = rt
            .elements()
            .into_iter()
            .filter(|e| {
                e.key
                    .as_deref()
                    .is_some_and(|k| k.ends_with("btn-grant-storage-access"))
            })
            .count();
        assert_eq!(buttons, 1, "{access:?}");
    }
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_denied_size_scan_gives_no_raw_footer_error() {
    let home = scratch("sizes-footer");
    let mut s = state(&home);
    s.set_tab(Tab::Sizes);
    let tab = s.cur_id();
    let ticket = Ticket {
        generation: s.view_of(tab).generation,
        node: s.view_of(tab).selected_node.clone().unwrap_or_default(),
        path: s.view_of(tab).current_path.clone(),
    };
    let denied = fd_client::ClientError::Local(format!(
        "{} Allow \"All files access\" for FileDeck in Android Settings.",
        crate::local_fs::STORAGE_DENIED
    ));
    s.apply(Response {
        generation: ticket.generation,
        view: tab,
        payload: Payload::Du(ticket, Err(denied)),
    });
    assert!(s.last_error.is_none(), "{:?}", s.last_error);
    assert!(s.view_of(tab).du_error.is_some());
    assert!(s.view_of(tab).du_entries.is_empty());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_permission_state_machine_reloads_this_device_when_access_is_granted() {
    use crate::mobile::StorageAccess;
    let home = scratch("access-machine");
    let mut s = state(&home);
    s.set_tab(Tab::Sizes);
    // unknown -> denied: nothing reloads, the banner shows
    assert!(s.set_storage_access(StorageAccess::Denied));
    assert!(s.storage_banner());
    s.cur_mut_for_test().du_error = Some(crate::local_fs::STORAGE_DENIED.to_owned());
    let before = s.cur().generation;
    // the same state again changes nothing
    assert!(!s.set_storage_access(StorageAccess::Denied));
    assert_eq!(s.cur().generation, before);
    // denied -> granted: the error clears, the view loads again and the banner goes
    assert!(s.set_storage_access(StorageAccess::Granted));
    assert!(s.cur().du_error.is_none());
    assert!(s.cur().generation > before);
    assert!(!s.storage_banner());
    // granted -> denied (the user turned it off): no reload, the banner returns
    let again = s.cur().generation;
    assert!(s.set_storage_access(StorageAccess::Denied));
    assert_eq!(s.cur().generation, again);
    assert!(s.storage_banner());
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
fn side_panel_picker_resize_and_close_follow_the_web_controls() {
    use crate::config::SidePanelPosition;
    use crate::state::Pane;

    let dir = scratch("side-panel");
    let file = dir.join("notes.txt");
    assert!(std::fs::write(&file, "Notes").is_ok());
    let mut rt = run(state(&dir), (1280.0, 800.0));
    let tid = rt.state.cur_id();
    tap(&mut rt, &format!("entry-{}", file.display()));
    assert_eq!(rt.state.cur().visible_pane(), Pane::Preview);
    let picker = format!("pane-position-{tid}");

    let key = |rt: &mut Runtime<AppState>, key| {
        rt.key(rune::KeyEvent {
            key,
            mods: rune::Mods::default(),
        });
        rt.frame(1.0 / 60.0);
    };
    let focused = |rt: &Runtime<AppState>| {
        rt.elements()
            .into_iter()
            .find(|el| el.focused)
            .and_then(|el| el.key)
    };
    tap(&mut rt, &picker);
    assert_eq!(focused(&rt).as_deref(), Some("pane-position-option-1"));
    key(&mut rt, rune::Key::End);
    assert_eq!(focused(&rt).as_deref(), Some("pane-position-option-3"));
    key(&mut rt, rune::Key::Enter);
    assert_eq!(
        rt.state.cur().side_panel.position,
        SidePanelPosition::Bottom
    );
    assert_eq!(focused(&rt).as_deref(), Some(picker.as_str()));
    key(&mut rt, rune::Key::Down);
    assert!(rt.state.panel_menu.is_some());
    key(&mut rt, rune::Key::Escape);
    assert!(rt.state.panel_menu.is_none());
    rt.key(rune::KeyEvent {
        key: rune::Key::Enter,
        mods: rune::Mods {
            alt: true,
            ..rune::Mods::default()
        },
    });
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.cur().visible_pane(), Pane::Properties);

    for (index, position) in SidePanelPosition::ALL.into_iter().enumerate() {
        tap(&mut rt, &picker);
        let labels = texts(&rt);
        for text in ["Left", "Right", "Top", "Bottom"] {
            assert!(labels.iter().any(|label| label == text));
        }
        tap(&mut rt, &format!("pane-position-option-{index}"));
        assert_eq!(rt.state.cur().side_panel.position, position);
        assert!(rt.state.panel_menu.is_none());

        let before = rt.state.cur().side_panel.size;
        let (x, y) = rt
            .find("pane-separator")
            .unwrap_or_else(|| panic!("no separator"));
        let delta = match position {
            SidePanelPosition::Left => (35.0, 0.0),
            SidePanelPosition::Right => (-35.0, 0.0),
            SidePanelPosition::Top => (0.0, 35.0),
            SidePanelPosition::Bottom => (0.0, -35.0),
        };
        rt.pointer_down(x, y);
        rt.pointer_move(x + delta.0, y + delta.1);
        rt.frame(1.0 / 60.0);
        rt.pointer_up(x + delta.0, y + delta.1);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.cur().side_panel.size > before, "{position:?}");
        assert_eq!(rt.state.config.side_panel, rt.state.cur().side_panel);

        let remembered = rt.state.cur().side_panel;
        tap(&mut rt, "close-pane");
        assert!(rt.find("pane").is_none());
        tap(&mut rt, "btn-properties");
        assert_eq!(rt.state.cur().side_panel, remembered);
        assert_eq!(rt.state.cur().visible_pane(), Pane::Properties);
        tap(&mut rt, "pane-preview");
        assert_eq!(rt.state.cur().visible_pane(), Pane::Preview);
    }
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn side_panel_keyboard_resizes_in_the_direction_of_the_separator() {
    use crate::config::SidePanelPosition::{Bottom, Left, Right, Top};
    use rune::Key;

    for (position, grow, shrink, home, end) in [
        (Left, Key::Right, Key::Left, 150, 800),
        (Right, Key::Left, Key::Right, 800, 150),
        (Top, Key::Down, Key::Up, 150, 800),
        (Bottom, Key::Up, Key::Down, 800, 150),
    ] {
        let mut s = AppState::empty_demo();
        s.set_side_panel_position(s.cur_id(), position, false);
        s.toggle_pane(crate::state::Pane::Properties);
        let mut rt = run(s, (1280.0, 800.0));
        tap(&mut rt, "pane-separator");
        for (key, size) in [
            (grow, 450),
            (shrink, 400),
            (Key::Home, home),
            (Key::End, end),
        ] {
            rt.key(rune::KeyEvent {
                key,
                mods: rune::Mods::default(),
            });
            rt.frame(1.0 / 60.0);
            assert_eq!(rt.state.cur().side_panel.size, size, "{position:?}");
            assert_eq!(rt.state.config.side_panel, rt.state.cur().side_panel);
        }
    }
}

#[test]
fn the_file_list_keeps_its_scroll_when_the_pane_opens_moves_and_closes() {
    let dir = scratch("pane-scroll");
    for index in 0..80 {
        assert!(std::fs::write(dir.join(format!("file-{index:02}.txt")), "data").is_ok());
    }
    let mut rt = run(state(&dir), (1280.0, 800.0));
    let scroll = rect(&rt, "table-scroll");
    let entry = format!("entry-{}", dir.join("file-15.txt").display());
    let offset = |rt: &Runtime<AppState>| {
        rt.elements()
            .into_iter()
            .find(|e| e.key.as_deref() == Some(&entry) && !e.exiting)
            .unwrap_or_else(|| panic!("file row missing"))
            .scrolled[1]
    };
    assert_eq!(offset(&rt), 0.0);
    rt.wheel(scroll[0] + 50.0, scroll[1] + 50.0, -300.0);
    rt.frame(1.0 / 60.0);
    let scrolled = offset(&rt);
    assert!(scrolled > 200.0);

    tap(&mut rt, "btn-properties");
    assert!(rt.find("pane").is_some());
    assert_eq!(offset(&rt), scrolled);
    let picker = format!("pane-position-{}", rt.state.cur_id());
    tap(&mut rt, &picker);
    tap(&mut rt, "pane-position-option-0");
    assert_eq!(
        rt.state.cur().side_panel.position,
        crate::config::SidePanelPosition::Left
    );
    assert_eq!(offset(&rt), scrolled);
    tap(&mut rt, "close-pane");
    assert_eq!(offset(&rt), scrolled);
    let _ = std::fs::remove_dir_all(dir);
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
    let key = Tab::Storage.key();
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

// ---- views and the Jobs panel match the web app --------------------------------------------

fn web_file(name: &str) -> String {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../web/src")
        .join(name);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("{}: {e}", path.display()))
}

/// The kinds of the web `VIEW_ORDER` and the title of each, read from web/src/ViewPanel.tsx.
fn web_views() -> Vec<(String, String)> {
    let src = web_file("ViewPanel.tsx");
    let order = src
        .split("export const VIEW_ORDER = [")
        .nth(1)
        .and_then(|t| t.split(']').next())
        .unwrap_or_else(|| panic!("VIEW_ORDER in ViewPanel.tsx"));
    order
        .split(',')
        .map(|k| k.trim().trim_matches('"').to_owned())
        .filter(|k| !k.is_empty())
        .map(|kind| {
            let after = src
                .split(&format!("  {kind}: {{ title: \""))
                .nth(1)
                .unwrap_or_else(|| panic!("title of {kind}"));
            let title = after.split('"').next().unwrap_or_default().to_owned();
            (kind, title)
        })
        .collect()
}

#[test]
fn the_view_buttons_have_the_order_and_names_of_the_web_app() {
    let web = web_views();
    assert_eq!(web.len(), 1, "{web:?}");
    let desktop: Vec<(String, String)> = Tab::VIEW_ORDER
        .iter()
        .map(|t| {
            (
                t.key().trim_start_matches("tab-").to_owned(),
                t.label().to_owned(),
            )
        })
        .collect();
    let web_kind = |k: &str| -> String {
        match k {
            "storage" => "storage",
            "disk" => "pressure",
            other => other,
        }
        .to_owned()
    };
    let web: Vec<(String, String)> = web.into_iter().map(|(k, t)| (web_kind(&k), t)).collect();
    assert_eq!(desktop, web);
}

#[test]
fn sidebar_brand_and_main_header_join_seamlessly() {
    let home = scratch("seam-join");
    let rt = run(state(&home), (1280.0, 800.0));
    let brand = rect(&rt, "brand");
    let hdr = rect(&rt, "header");
    assert_eq!(
        brand[1] + brand[3] + 1.0,
        hdr[1] + hdr[3],
        "brand ({brand:?}) + 1px rule and header ({hdr:?}) bottom borders must align"
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn disk_state_labels_use_critical_low_space_ok_and_no_history() {
    use crate::views::disk_state_label;
    assert_eq!(disk_state_label(Some("critical")), "Critical");
    assert_eq!(disk_state_label(Some("high")), "Low space");
    assert_eq!(disk_state_label(Some("reserve")), "Low space");
    assert_eq!(disk_state_label(Some("ok")), "OK");
    assert_eq!(disk_state_label(None), "OK");
    assert_eq!(disk_state_label(Some("no_history")), "No history");
}

#[test]
fn the_jobs_panel_is_as_wide_as_the_web_one() {
    let css = web_file("styles.css");
    let rem: f32 = css
        .split(".jobs-panel{display:none;flex:0 0 ")
        .nth(1)
        .and_then(|t| t.split("rem").next())
        .and_then(|n| n.parse().ok())
        .unwrap_or_else(|| panic!("the .jobs-panel width"));
    assert_eq!(crate::theme::JOBS_PANEL_WIDTH, rem * 16.0);
}

#[test]
fn jobs_open_in_a_right_panel_under_the_header_and_not_at_the_bottom() {
    let home = scratch("jobs-panel");
    let mut rt = run(state(&home), (1280.0, 800.0));
    assert!(
        rt.find("jobs-card").is_none(),
        "closed at the start, as on the web"
    );
    tap(&mut rt, "hdr-jobs");
    for _ in 0..90 {
        rt.frame(1.0 / 60.0);
    }
    let r = rect(&rt, "jobs-card");
    assert_eq!(r[0] + r[2], 1280.0, "against the right edge: {r:?}");
    assert_eq!(r[2], crate::theme::JOBS_PANEL_WIDTH);
    assert!(r[1] >= HEADER_H, "under the header: {r:?}");
    assert!(
        r[3] > 400.0,
        "the full height, not a strip at the bottom: {r:?}"
    );
    assert!(
        rect(&rt, "side-views")[0] < r[0],
        "the sidebar stays on the left"
    );
    tap(&mut rt, "hdr-jobs");
    rt.frame(1.0 / 60.0);
    assert!(rt.find("jobs-card").is_none());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_view_button_opens_a_panel_beside_the_active_one_and_a_second_press_focuses_it() {
    let home = scratch("open-view");
    let mut s = state(&home);
    s.set_tab(Tab::Browse);
    let mut rt = run(s, (1280.0, 800.0));
    let first = rt.state.ws.focus;
    tap(&mut rt, "tab-storage");
    assert_eq!(
        rt.state.ws.panels.len(),
        2,
        "a new panel, not a replaced tab"
    );
    assert_eq!(
        rt.state
            .ws
            .panel(first)
            .and_then(|p| p.active_tab())
            .map(|t| t.kind),
        Some(Tab::Browse)
    );
    assert_eq!(rt.state.tab(), Tab::Storage);
    rt.frame(1.0 / 60.0);
    let new_panel = rt.state.ws.focus;
    let old = rect(&rt, &format!("panel-{first}"));
    let new = rect(&rt, &format!("panel-{new_panel}"));
    assert_ne!(new_panel, first);
    assert!(
        new[0] >= old[0] + old[2] - 1.0,
        "the view panel sits right of the files: {old:?} {new:?}"
    );
    // press Browse's panel then the button again: no third panel
    rt.state.ws.focus_panel(first);
    tap(&mut rt, "tab-storage");
    assert_eq!(rt.state.ws.panels.len(), 2);
    assert_eq!(rt.state.tab(), Tab::Storage);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn opening_a_view_keeps_the_active_tab_of_the_source_panel() {
    let home = scratch("keep-tab");
    let mut s = state(&home);
    s.set_tab(Tab::Browse);
    let panel = s.ws.focus;
    let browse = s.ws.panel(panel).and_then(|p| p.active_tab()).map(|t| t.id);
    s.ws.add_tab(panel, Tab::Pressure);
    s.ws.add_tab(panel, Tab::Cleanup);
    if let Some(b) = browse {
        s.ws.activate(b);
    }
    s.open_view(Tab::Nodes);
    assert_eq!(
        s.ws.panel(panel)
            .and_then(|p| p.active_tab())
            .map(|t| t.kind),
        Some(Tab::Browse),
        "the source panel switched its tab"
    );
    assert_eq!(s.tab(), Tab::Nodes);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn a_touch_device_with_a_wide_window_keeps_the_side_jobs_panel() {
    let home = scratch("touch-wide");
    let mut s = state(&home);
    s.control = Control::None;
    s.set_tab(Tab::Browse);
    s.jobs_open = true;
    let rt = run(s, (1280.0, 900.0));
    let jobs = rect(&rt, "jobs-card");
    assert_eq!(jobs[2], 320.0, "the card is 20 rem wide: {jobs:?}");
    let files = rect(&rt, "panel-1");
    assert!(files[2] > 400.0, "the files keep their width: {files:?}");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn compare_shows_only_for_two_folder_panels() {
    let home = scratch("compare-folders");
    let mut s = state(&home);
    s.set_tab(Tab::Browse);
    s.open_view(Tab::Jobs);
    assert_eq!(s.ws.panels.len(), 2);
    let rt = run(s, (1280.0, 800.0));
    assert!(
        rt.find("hdr-compare").is_none(),
        "Compare panels shows for one folder panel and one view panel"
    );
    let mut s = rt.state;
    let first = s.ws.panel_order()[0];
    s.split_panel(first);
    let rt = run(s, (1280.0, 800.0));
    assert!(
        rt.find("hdr-compare").is_some(),
        "two folder panels compare"
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_phone_jobs_panel_sits_under_the_page_and_the_files_keep_their_height() {
    let home = scratch("phone-jobs");
    let mut s = state(&home);
    s.control = Control::None;
    s.set_tab(Tab::Browse);
    s.jobs_open = true;
    let rt = run(s, (390.0, 844.0));
    let jobs = rect(&rt, "jobs-card");
    assert!(jobs[1] > 60.0, "below the top bar: {jobs:?}");
    assert!(
        jobs[1] + jobs[3] <= 844.0 + 0.5,
        "inside the window: {jobs:?}"
    );
    let files = rect(&rt, "panel-1");
    assert!(files[3] > 200.0, "the files do not shrink to 0: {files:?}");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn on_a_phone_open_jobs_and_status_closes_the_jobs_drawer() {
    let home = scratch("phone-jobs-close");
    let mut s = state(&home);
    s.control = Control::None;
    s.set_tab(Tab::Browse);
    s.jobs_open = true;
    let mut rt = run(s, (390.0, 844.0));
    tap(&mut rt, "btn-jobs-status");
    assert!(!rt.state.jobs_open, "the drawer closed");
    assert_eq!(rt.state.tab(), Tab::Jobs);
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn sharing_labels_use_share_this_device_and_invite_a_device() {
    let home = scratch("sharing-labels");
    let mut s = state(&home);
    s.control = Control::Process;
    tokened_server(&mut s, false);
    s.set_tab(Tab::Devices);
    let rt = run(s, (1100.0, 700.0));
    let all = texts(&rt);
    assert!(all.iter().any(|t| t == "Share this device"), "{all:?}");
    assert!(all.iter().any(|t| t == "Invite a device"), "{all:?}");
    assert!(
        !all.iter()
            .any(|t| t == "Share this device with this server"),
        "{all:?}"
    );
    let mut s = rt.state;
    s.open_share_panel("server-1", None);
    let rt = run(s, (1100.0, 700.0));
    let all = texts(&rt);
    assert!(all.iter().any(|t| t == "Invite a device"), "{all:?}");
    assert!(!all.iter().any(|t| t == "Share connection"), "{all:?}");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn settings_platform_matrix_hides_desktop_only_items_on_mobile() {
    let home = scratch("settings-matrix");
    let mut desktop = state(&home);
    desktop.control = Control::Process;
    desktop.set_tab(Tab::Settings);
    let rt_desktop = run(desktop, (1100.0, 700.0));
    assert!(rt_desktop.find("card-sharing").is_some());
    assert!(rt_desktop.find("card-about").is_some());
    assert!(texts(&rt_desktop).iter().any(|t| t == "Share this device"));

    let mut mobile = state(&home);
    mobile.control = Control::None;
    mobile.set_tab(Tab::Settings);
    let rt_mobile = run(mobile, (900.0, 700.0));
    assert!(rt_mobile.find("card-sharing").is_none());
    assert!(rt_mobile.find("card-about").is_some());
    assert!(!texts(&rt_mobile).iter().any(|t| t == "Share this device"));
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn phone_settings_keeps_only_top_dropdown_selector() {
    let home = scratch("phone-settings-dropdown");
    let mut s = state(&home);
    s.control = Control::None;
    s.set_tab(Tab::Settings);
    let mut rt = run(s, (390.0, 844.0));
    assert!(rt.find("settings-section-picker").is_some());
    assert!(rt.find("card-appearance").is_some());
    assert!(
        rt.find("card-about").is_none(),
        "only active section renders"
    );
    tap(&mut rt, "settings-section-picker");
    assert!(rt.find("settings-section-menu").is_some());
    assert!(rt.find("settings-section-ShareDevice").is_none());
    tap(&mut rt, "settings-section-About");
    assert!(rt.find("settings-section-menu").is_none());
    assert!(rt.find("card-about").is_some());
    assert!(rt.find("card-appearance").is_none());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn narrow_desktop_header_hides_button_words_so_commands_stay_in_reach() {
    let home = scratch("narrow-hdr");
    let s = state(&home);
    let rt = run(s, (820.0, 700.0));
    let hdr = rect(&rt, "header");
    let srv = rect(&rt, "hdr-servers");
    let jobs = rect(&rt, "hdr-jobs");
    assert!(srv[0] + srv[2] <= hdr[0] + hdr[2] + 1.0);
    assert!(jobs[0] + jobs[2] <= hdr[0] + hdr[2] + 1.0);
    assert!(srv[2] < 60.0, "compact servers button hides word: {srv:?}");
    assert!(jobs[2] < 60.0, "compact jobs button hides word: {jobs:?}");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn phone_dropdown_menu_uses_44px_rows_and_stays_inside_window() {
    let home = scratch("menu-phone-bounds");
    let mut s = state(&home);
    s.control = Control::None;
    let first = s.ws.panel_order()[0];
    s.panel_menu = Some((first, crate::state::PanelMenu::New));
    let rt = run(s, (390.0, 500.0));
    let menu = rect(&rt, &format!("menu-{first}"));
    assert!(menu[1] >= 0.0 && menu[1] + menu[3] <= 500.0, "{menu:?}");
    let item = rect(&rt, &format!("add-{first}-tab-jobs"));
    assert!(item[3] >= 44.0, "phone dropdown row >= 44px: {item:?}");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn tab_body_scroller_is_keyed_per_tab_kind() {
    let home = scratch("tab-scroll-key");
    let mut s = state(&home);
    s.set_tab(Tab::Jobs);
    let rt_jobs = run(s, (1100.0, 700.0));
    assert!(rt_jobs.find("tab-scroll-Jobs").is_some());
    let mut s = rt_jobs.state;
    s.set_tab(Tab::Settings);
    let rt_settings = run(s, (1100.0, 700.0));
    assert!(rt_settings.find("tab-scroll-Settings").is_some());
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn phone_compare_wraps_long_file_names_without_clipping() {
    let home = scratch("phone-compare-wrap");
    let long_name =
        "very-long-backup-archive-filename-that-should-wrap-cleanly-on-a-phone-screen.tar.zst";
    let _ = std::fs::write(home.join(long_name), "x");
    let mut s = state(&home);
    s.control = Control::None;
    s.compare = true;
    let rt = run(s, (360.0, 740.0));
    let key = format!("entry-{}", home.join(long_name).display());
    let row = rect(&rt, &key);
    assert!(
        row[3] > crate::theme::TOUCH,
        "wrapped compare row grows taller than single line: {row:?}"
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_new_menu_does_not_offer_a_view_that_is_open() {
    let home = scratch("new-menu");
    let mut s = state(&home);
    s.set_tab(Tab::Browse);
    s.open_view(Tab::Jobs);
    let first = s.ws.panel_order()[0];
    s.panel_menu = Some((first, crate::state::PanelMenu::New));
    let rt = run(s, (1280.0, 800.0));
    assert!(
        rt.find(&format!("add-{first}-tab-jobs")).is_none(),
        "Job status is open"
    );
    assert!(
        rt.find(&format!("add-{first}-tab-nodes")).is_some(),
        "Node health is not"
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn preview_shows_file_content_actions_git_and_permissions() {
    let home = scratch("preview-parity");
    let file_path = home.join("notes.txt");
    let _ = std::fs::write(&file_path, "Hello FileDeck preview!\nLine 2\n");
    let _ = std::process::Command::new("git")
        .args(["init", "-q"])
        .current_dir(&home)
        .status();
    let _ = std::process::Command::new("git")
        .args(["add", "notes.txt"])
        .current_dir(&home)
        .status();
    let _ = std::process::Command::new("git")
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-q",
            "-m",
            "initial commit",
        ])
        .current_dir(&home)
        .status();
    let mut s = state(&home);
    let target = file_path.display().to_string();
    s.press_entry(&target, false, false);
    assert_eq!(s.cur().visible_pane(), crate::state::Pane::Preview);
    s.pump();

    let mut rt = run(s, (1280.0, 800.0));
    let all_text = texts(&rt).join("\n");
    assert!(
        all_text.contains("Hello FileDeck preview!"),
        "preview body should render text content, got:\n{all_text}"
    );
    assert!(rt.find("preview-toggle-hex").is_some(), "hex toggle action");
    assert!(rt.find("preview-copy-path").is_some(), "copy path action");
    assert!(rt.find("preview-open").is_some(), "open file action");
    assert!(
        rt.find("pane-git-section").is_some(),
        "Git section in preview"
    );
    assert!(
        rt.find("pane-permissions-section").is_some(),
        "Permissions section in preview"
    );

    // Toggle hex dump view and verify hex bytes appear.
    tap(&mut rt, "preview-toggle-hex");
    let hex_text = texts(&rt).join("\n");
    assert!(
        hex_text.contains("00000000"),
        "hex dump should show offset header, got:\n{hex_text}"
    );

    // Permissions edit: update octal mode and apply on the local file.
    rt.state.toggle_perm_bit(0o001);
    rt.state.apply_perm_mode();
    rt.state.pump();
    assert!(
        rt.state.cur().side_data.perm_error.is_none(),
        "applying permissions should succeed: {:?}",
        rt.state.cur().side_data.perm_error
    );
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn properties_calculates_folder_size_and_supports_cancel() {
    use fd_client::{SizeJobProgress, SizeJobResult, SizeJobView};

    let home = scratch("props-size-calc");
    let folder = home.join("docs");
    let _ = std::fs::create_dir_all(&folder);
    let _ = std::fs::write(folder.join("a.txt"), "1234567890");
    let _ = std::fs::write(folder.join("b.txt"), "abcde");
    let folder_str = folder.display().to_string();

    let mut s = state(&home);
    s.press_entry(&folder_str, true, false);
    s.toggle_pane(crate::state::Pane::Properties);
    s.pump();

    let mut rt = run(s, (1280.0, 800.0));
    assert!(
        rt.find("props-size-calc").is_some(),
        "Calculate size button should be visible for a folder"
    );

    // Trigger Calculate size on the local folder; with inline jobs it completes immediately.
    tap(&mut rt, "props-size-calc");
    rt.state.pump();
    rt.frame(1.0 / 60.0);
    let done_text = texts(&rt).join("\n");
    assert!(
        rt.find("props-size-rescan").is_some(),
        "Rescan button should appear after size calculation completes"
    );
    assert!(
        done_text.contains("15 B"),
        "Calculated folder size (15 B) should be shown, got:\n{done_text}"
    );

    // Simulate a live running size job to verify Cancel action is shown and works.
    let tab = rt.state.cur_id();
    let ticket = Ticket {
        generation: rt.state.cur().generation,
        node: rt
            .state
            .cur()
            .selected_node
            .clone()
            .unwrap_or_else(|| "local".to_owned()),
        path: folder_str.clone(),
    };
    rt.state.cur_mut().side_data.size_job = Some(SizeJobView {
        id: "sz-live".to_owned(),
        kind: "size".to_owned(),
        state: "running".to_owned(),
        path: Some(folder_str.clone()),
        requested_path: Some(folder_str.clone()),
        cancelable: true,
        progress: SizeJobProgress {
            bytes: 4096,
            entries: 4,
        },
        result: None,
        error: None,
    });
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert!(
        rt.find("props-size-cancel").is_some(),
        "Cancel button should appear while size job is live"
    );

    // Cancel the running job.
    tap(&mut rt, "props-size-cancel");
    rt.state.pump();
    rt.invalidate();
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state
            .cur()
            .side_data
            .size_job
            .as_ref()
            .map(|j| j.state.as_str()),
        Some("canceled")
    );
    assert!(
        rt.find("props-size-calc").is_some(),
        "Calculate again button should reappear after cancel"
    );

    // Verify restoring a finished size job payload updates the entry size.
    let finished = SizeJobView {
        id: "sz-restored".to_owned(),
        kind: "size".to_owned(),
        state: "done".to_owned(),
        path: Some(folder_str.clone()),
        requested_path: None,
        cancelable: true,
        progress: SizeJobProgress::default(),
        result: Some(SizeJobResult {
            bytes: 2048,
            disk_bytes: 2048,
            files: 4,
            dirs: 1,
            symlinks: 0,
            errors: 0,
            truncated: false,
            mounts_skipped: 0,
        }),
        error: None,
    };
    let generation = ticket.generation;
    rt.state.apply(Response {
        view: tab,
        generation,
        payload: Payload::SizeJob(ticket, Ok(finished)),
    });
    assert_eq!(
        rt.state
            .cur()
            .entries
            .iter()
            .find(|e| e.path == folder_str)
            .map(|e| e.size),
        Some(2048)
    );
    let _ = std::fs::remove_dir_all(&home);
}
