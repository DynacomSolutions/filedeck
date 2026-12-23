//! Phone layout checks: no text leaves its card, and text sits inside its input.
//!
//! The checks run on Rune's own layout (`Runtime::elements`), so they need no GPU. Set
//! `FD_UI_SHOTS=<dir>` to also write PNG screenshots, rasterised on the CPU by Rune's
//! `CpuPainter`.

use fd_client::{
    CleanupGroup, CleanupItem, DiskPressureItem, DiskPressureSnapshot, DuEntry, FsEntry,
    MockBackend, MountInfo, NodeInfo,
};
use rune::render::cpu_boot::{CpuPainter, Scene, Target};
use rune::{Env, Runtime, TextEdit};
use std::sync::Arc;

use crate::config::{ConfigStore, ServerConfig};
use crate::local::{Control, DeviceInfo};
use crate::state::Connector;
use crate::worker::Jobs;
use crate::{AppState, Tab, view};

/// The widths of common phones in logical points, the Pixel 10 Pro XL last.
const WIDTHS: [f32; 3] = [360.0, 390.0, 412.0];
const HEIGHT: f32 = 915.0;

const LONG_PATH: &str = "/storage/emulated/0/Android/data/solutions.dynacom.filedeck/files/a-very-long-folder-name-with-no-spaces-at-all";

fn long_mock() -> MockBackend {
    let mut m = MockBackend::sample();
    m.nodes.push(NodeInfo {
        name: "a-node-with-a-very-long-name-that-cannot-fit-a-phone".to_owned(),
        online: false,
        os: Some("linux".to_owned()),
        version: Some("0.10.0-rc.1+build.12345.abcdef".to_owned()),
        watched: Some(true),
    });
    m.entries.push(FsEntry {
        name: "a-really-long-file-name-without-any-spaces-in-it-at-all.tar.gz".to_owned(),
        path: format!("{LONG_PATH}/a-really-long-file-name.tar.gz"),
        is_dir: false,
        size: 5 << 30,
        mtime_ms: 0,
        size_scanned_at: None,
    });
    m.entries.push(FsEntry {
        name: "A folder name with several words that is long enough to wrap".to_owned(),
        path: format!("{LONG_PATH}/folder"),
        is_dir: true,
        size: 0,
        mtime_ms: 0,
        size_scanned_at: None,
    });
    m.du_entries.push(DuEntry {
        path: LONG_PATH.to_owned(),
        bytes: 3 << 30,
        disk_bytes: 3 << 30,
        files: 10,
        dirs: 2,
        stale: true,
    });
    m.pressure = Some(DiskPressureSnapshot {
        node: "a-node-with-a-very-long-name-that-cannot-fit-a-phone".to_owned(),
        state: "ok".to_owned(),
        disks: vec![DiskPressureItem {
            name: "nvme0n1".to_owned(),
            util: 14.2,
            psi_full_10: 0.3,
            read_mb_s: 42.5,
            write_mb_s: 18.0,
        }],
    });
    m.cleanup.push(CleanupGroup {
        id: "long".to_owned(),
        category: "downloads".to_owned(),
        reason: "Old installers and archives that nobody has opened for more than ninety days"
            .to_owned(),
        items: vec![CleanupItem {
            path: format!("{LONG_PATH}/installer.dmg"),
            bytes: 2 << 30,
            links: 0,
        }],
        total_bytes: 2 << 30,
    });
    m
}

fn connector() -> Connector {
    Arc::new(|_| Arc::new(long_mock()))
}

fn phone(servers: bool) -> AppState {
    let mut s = AppState::new(
        connector(),
        ConfigStore::memory(),
        Jobs::inline(),
        Arc::new(crate::sharing::fake::FakeHost::default()),
        DeviceInfo {
            name: "Pixel 10 Pro XL".to_owned(),
            platform: "Android".to_owned(),
        },
    );
    s.control = Control::None;
    s.dark_override = Some(true);
    s.config.local.shared_path = "/storage/emulated/0".to_owned();
    s.shared_path = TextEdit::new("/storage/emulated/0");
    if servers {
        s.config.servers.push(ServerConfig {
            id: "server-1".to_owned(),
            name: "The office server with a rather long display name".to_owned(),
            address: "https://a-very-long-server-host-name.office.example.com:8080/files"
                .to_owned(),
            token: String::new(),
            agent_token: None,
            session_cookie: None,
            share_local: false,
            share_port: None,
        });
        s.fetch_server_nodes("server-1");
        s.select_server("server-1");
    }
    s
}

fn runtime(state: AppState, width: f32) -> Runtime<AppState> {
    let mut rt = Runtime::new(state, view, (width, HEIGHT), Env::new(true, 1.0));
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }
    rt
}

fn right(r: [f32; 4]) -> f32 {
    r[0] + r[2]
}

fn bottom(r: [f32; 4]) -> f32 {
    r[1] + r[3]
}

/// The nearest enclosing box of `path` that the app drew as a card, a row or a button.
fn contains(outer: &str, inner: &str) -> bool {
    inner.len() > outer.len() && inner.starts_with(outer) && inner[outer.len()..].starts_with('/')
}

/// Every text must end inside the window, and inside every element that holds it.
///
/// The window edge catches a text that a card lets out. The element check catches a text
/// that leaves a card, a row or a pill while the card itself stays in the window.
fn assert_text_inside(rt: &Runtime<AppState>, what: &str, width: f32) {
    let els = rt.elements();
    let mut texts = 0;
    for e in els.iter().filter(|e| e.text.is_some() && !e.exiting) {
        texts += 1;
        let t = e.text.as_deref().unwrap_or("");
        assert!(
            right(e.rect) <= width + 0.5,
            "{what} @{width}: text {t:?} ends at {:.1}, past the window edge {width}",
            right(e.rect)
        );
        for outer in els.iter().filter(|o| contains(&o.path, &e.path)) {
            // a scroller or the root may be wider than its text, never narrower
            if outer.rect[2] <= 0.0 || outer.rect[3] <= 0.0 {
                continue;
            }
            assert!(
                right(e.rect) <= right(outer.rect) + 0.5,
                "{what} @{width}: text {t:?} ends at {:.1}, past its parent {:?} at {:.1}",
                right(e.rect),
                outer.key.as_deref().unwrap_or(&outer.path),
                right(outer.rect)
            );
        }
    }
    assert!(texts > 0, "{what}: the view has no text");
}

fn each_width(name: &str, setup: impl Fn(&mut AppState), keys: &[&str]) {
    for width in WIDTHS {
        let mut state = phone(!keys.contains(&"empty"));
        setup(&mut state);
        let rt = runtime(state, width);
        assert_text_inside(&rt, name, width);
        for k in keys.iter().filter(|k| **k != "empty") {
            assert!(rt.find(k).is_some(), "{name} @{width}: {k} is missing");
        }
    }
}

#[test]
fn devices_text_wraps_inside_its_cards() {
    each_width(
        "devices-empty",
        |s| s.set_tab(Tab::Devices),
        &["empty", "card-this-device", "card-add-server-empty"],
    );
    each_width(
        "devices-servers",
        |s| s.set_tab(Tab::Devices),
        &["card-this-device", "server-server-1"],
    );
}

#[test]
fn the_long_server_card_lists_its_nodes_inside_the_card() {
    each_width(
        "devices-nodes",
        |s| s.set_tab(Tab::Devices),
        &["server-server-1", "node-node-a"],
    );
}

#[test]
fn add_server_text_wraps_inside_the_form() {
    each_width(
        "add-server",
        |s| {
            s.open_add_server();
            s.form_error = Some(
                "Could not reach https://a-very-long-server-host-name.office.example.com:8080/files: connection refused by the remote host"
                    .to_owned(),
            );
            s.server_name = TextEdit::new(
                "An office server whose name is much too long for one line of the field",
            );
        },
        &[
            "empty",
            "form-add-server",
            "form-error",
            "input-server-name",
        ],
    );
}

#[test]
fn data_tabs_wrap_long_paths_and_messages() {
    for (name, tab) in [
        ("browse", Tab::Browse),
        ("sizes", Tab::Sizes),
        ("disk", Tab::Pressure),
        ("cleanup", Tab::Cleanup),
    ] {
        each_width(
            name,
            move |s| {
                s.select_node("node-a".to_owned());
                s.set_tab(tab);
            },
            &[],
        );
    }
}

#[test]
fn settings_and_status_text_wrap() {
    each_width("settings", |s| s.set_tab(Tab::Settings), &[]);
    each_width(
        "error-banner",
        |s| {
            s.last_error = Some(
                "request failed: error sending request for url (https://a-very-long-server-host-name.office.example.com:8080/api/v1/nodes)"
                    .to_owned(),
            );
        },
        &[],
    );
}

// ---- the Android review of 0.10.7 ------------------------------------------

fn runtime_sized(state: AppState, size: (f32, f32)) -> Runtime<AppState> {
    let mut rt = Runtime::new(state, view, size, Env::new(true, 1.0));
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }
    rt
}

fn rect_of(rt: &Runtime<AppState>, key: &str) -> [f32; 4] {
    rt.elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some(key))
        .unwrap_or_else(|| panic!("{key} missing"))
        .rect
}

#[test]
fn side_panel_positions_share_the_available_space() {
    use crate::config::SidePanelPosition::{self, Left, Right, Top};
    assert_eq!(SidePanelPosition::default(), Right);
    for position in SidePanelPosition::ALL {
        let mut s = phone(false);
        if position != Right {
            s.set_side_panel_position(s.cur_id(), position, false);
        }
        s.toggle_pane(crate::state::Pane::Properties);
        let rt = runtime_sized(s, (1400.0, 900.0));
        let pane = rect_of(&rt, "pane");
        let list = rect_of(&rt, "pane-list");
        let split = rect_of(&rt, "pane-split");
        let separator = rect_of(&rt, "pane-separator");
        let axis = if matches!(position, Left | Right) {
            0
        } else {
            1
        };
        let dim = axis + 2;
        let (first, second) = if matches!(position, Left | Top) {
            (pane, list)
        } else {
            (list, pane)
        };
        let center = separator[axis] + separator[dim] / 2.0;
        assert_eq!(separator[dim], 24.0, "{position:?}");
        assert!(
            (pane[dim] - (split[dim] - 3.0) * 0.4).abs() <= 1.0,
            "{position:?}"
        );
        assert!(
            (first[axis] + first[dim] - (center - 1.5)).abs() <= 1.0,
            "{position:?}"
        );
        assert!((center + 1.5 - second[axis]).abs() <= 1.0, "{position:?}");
        assert!(rect_of(&rt, "pane-scroll")[3] > 0.0, "{position:?}");
    }
}

#[test]
fn side_panel_stacks_in_a_narrow_split_and_replaces_the_phone_list() {
    use crate::config::SidePanelPosition::{Left, Right};
    for position in [Left, Right] {
        let mut s = phone(false);
        s.split_panel(s.ws.focus);
        s.set_side_panel_position(s.cur_id(), position, false);
        s.toggle_pane(crate::state::Pane::Properties);
        let rt = runtime_sized(s, (1280.0, 900.0));
        let suffix = format!("~{}", rt.state.cur_id());
        let pane = rect_of(&rt, &format!("pane{suffix}"));
        let list = rect_of(&rt, &format!("pane-list{suffix}"));
        assert_eq!(pane[0], list[0]);
        assert_eq!(pane[2], list[2]);
        assert_eq!(pane[1] < list[1], position == Left);
        assert!(pane[3] > list[3]);
        assert_eq!(rt.state.cur().side_panel.position, position);
        assert_eq!(rt.state.cur().side_panel.size, 400);
    }
    let mut s = phone(false);
    s.toggle_pane(crate::state::Pane::Preview);
    let rt = runtime_sized(s, (390.0, 844.0));
    assert!(rt.find("pane").is_some());
    assert!(rt.find("pane-list").is_none());
    assert!(rt.find("pane-separator").is_none());
    assert!(rt.find("actions").is_none());
}

fn resize_split_to_width(rt: &mut Runtime<AppState>, width: f32, current_width: f32) {
    let active_panel = format!("panel-{}", rt.state.ws.focus);
    let panel_width = rect_of(rt, &active_panel)[2];
    rt.set_viewport((current_width + 2.0 * (width - panel_width), 900.0), 1.0);
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }
    assert!((rect_of(rt, &active_panel)[2] - width).abs() <= 1.0);
}

#[test]
fn side_panel_drag_keeps_its_axis_and_extent_during_live_shrink() {
    let mut s = phone(false);
    s.split_panel(s.ws.focus);
    s.toggle_pane(crate::state::Pane::Properties);
    let mut rt = runtime_sized(s, (1280.0, 900.0));
    let panel = format!("panel-{}", rt.state.ws.focus);
    let initial_width = rect_of(&rt, &panel)[2];
    let wide_viewport = 1280.0 + 2.0 * (630.0 - initial_width);
    resize_split_to_width(&mut rt, 630.0, 1280.0);

    let suffix = format!("~{}", rt.state.cur_id());
    let separator = format!("pane-separator{suffix}");
    let extent = rect_of(&rt, &format!("pane-split{suffix}"))[2] - 3.0;
    let (x, y) = rt
        .find(&separator)
        .unwrap_or_else(|| panic!("no wide separator"));
    // Press near the edge of the hit area, outside the visible line.
    rt.pointer_down(x + 10.0, y);
    rt.pointer_move(x - 10.0, y);
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state.cur().side_panel.size,
        (400.0 + 20_000.0 / extent).round() as u16
    );

    resize_split_to_width(&mut rt, 620.0, wide_viewport);
    assert_eq!(
        rect_of(&rt, &separator)[3],
        24.0,
        "stacked inside the border"
    );
    rt.pointer_move(x - 30.0, y + 100.0);
    rt.frame(1.0 / 60.0);
    rt.pointer_up(x - 30.0, y + 100.0);
    rt.frame(1.0 / 60.0);
    assert_eq!(
        rt.state.cur().side_panel.size,
        (400.0 + 40_000.0 / extent).round() as u16
    );
    assert_eq!(rt.state.config.side_panel, rt.state.cur().side_panel);
    assert!(!rt.state.cur().side_panel.narrow_resized);
}

#[test]
fn changing_dock_while_stacked_carries_fifty_eight_percent_to_wide_layout() {
    let mut s = phone(false);
    s.split_panel(s.ws.focus);
    s.toggle_pane(crate::state::Pane::Properties);
    let mut rt = runtime_sized(s, (1280.0, 900.0));
    let picker = format!("pane-position-{}", rt.state.cur_id());
    let tap = |rt: &mut Runtime<AppState>, key| {
        let (x, y) = rt
            .find(key)
            .unwrap_or_else(|| panic!("no position control"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        for _ in 0..4 {
            rt.frame(1.0 / 60.0);
        }
    };
    tap(&mut rt, &picker);
    tap(&mut rt, "pane-position-option-3");
    assert_eq!(
        rt.state.cur().side_panel,
        crate::config::SidePanelLayout::default()
    );
    tap(&mut rt, &picker);
    tap(&mut rt, "pane-position-option-0");
    assert_eq!(
        rt.state.cur().side_panel.position,
        crate::config::SidePanelPosition::Left
    );
    assert_eq!(rt.state.config.side_panel.size, 580);

    resize_split_to_width(&mut rt, 630.0, 1280.0);
    let suffix = format!("~{}", rt.state.cur_id());
    let pane = rect_of(&rt, &format!("pane{suffix}"));
    let split = rect_of(&rt, &format!("pane-split{suffix}"));
    assert!((pane[2] - (split[2] - 3.0) * 0.58).abs() <= 1.0);
    assert_eq!(pane[0], split[0]);
}

#[test]
fn new_tab_inherits_the_visible_stacked_size() {
    let mut s = phone(false);
    s.split_panel(s.ws.focus);
    s.toggle_pane(crate::state::Pane::Properties);
    let tab = s.cur_id();
    s.resize_side_panel(tab, 450, true, true);
    let mut rt = runtime_sized(s, (1280.0, 900.0));
    let fraction = |rt: &Runtime<AppState>| {
        let suffix = format!("~{}", rt.state.cur_id());
        rect_of(rt, &format!("pane{suffix}"))[3]
            / (rect_of(rt, &format!("pane-split{suffix}"))[3] - 3.0)
    };
    assert!((fraction(&rt) - 0.45).abs() <= 0.002);
    rt.update(|s, _| {
        s.add_tab(s.ws.focus, crate::state::Tab::Browse);
        s.toggle_pane(crate::state::Pane::Properties);
    });
    assert_ne!(rt.state.cur_id(), tab);
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }
    assert!((fraction(&rt) - 0.45).abs() <= 0.002);
}

fn texts(rt: &Runtime<AppState>) -> Vec<String> {
    rt.elements()
        .into_iter()
        .filter(|e| !e.exiting)
        .filter_map(|e| e.text)
        .collect()
}

#[test]
fn a_landscape_phone_keeps_the_one_column_layout() {
    for size in [(800.0, 360.0), (915.0, 412.0), (599.0, 900.0)] {
        let rt = runtime_sized(phone(false), size);
        assert!(
            rt.find("btn-drawer").is_some(),
            "{size:?}: no drawer button"
        );
        assert!(
            rt.find(Tab::Settings.key()).is_none(),
            "{size:?}: the views belong in the drawer, not in a bottom bar"
        );
        assert!(rt.find("sidebar").is_none(), "{size:?}: a sidebar drew");
        assert!(rt.find("sidebar-separator").is_none());
    }
}

#[test]
fn a_tablet_gets_the_sidebar() {
    let rt = runtime_sized(phone(false), (900.0, 700.0));
    assert!(rt.find("sidebar").is_some(), "no sidebar");
    let nav = rect_of(&rt, Tab::Settings.key());
    assert!(
        nav[0] < right(rect_of(&rt, "sidebar")),
        "Settings is not in the sidebar"
    );
}

#[test]
fn sidebar_resize_keeps_each_row_and_share_action_inside() {
    let mut state = phone(true);
    state.device.name = "a-very-long-device-name-without-any-spaces".to_owned();
    state.config.bookmarks.push(crate::config::Bookmark {
        source: crate::state::Source::Local,
        node: None,
        path: LONG_PATH.to_owned(),
    });
    state.config.sidebar_width = Some(1);
    let mut rt = runtime_sized(state, (1100.0, 900.0));
    rt.update(|s, _| s.open_node("server-1", "node-a"));
    rt.frame(1.0 / 60.0);
    rt.update(|s, _| {
        s.cur_mut_for_test().mounts = vec![MountInfo {
            path: LONG_PATH.to_owned(),
            fs_type: None,
            total_bytes: 1024,
            free_bytes: 103,
            used_bytes: Some(921),
            walked_bytes: None,
            walked_at: None,
            unaccounted_bytes: None,
            alert: Some("high".to_owned()),
        }];
    });
    rt.frame(1.0 / 60.0);
    let width = |rt: &Runtime<AppState>| rect_of(rt, "sidebar")[2];
    let check_rows = |rt: &Runtime<AppState>| {
        let elements = rt.elements();
        let sidebar = elements
            .iter()
            .find(|e| e.key.as_deref() == Some("sidebar"))
            .unwrap_or_else(|| panic!("sidebar missing"));
        for el in elements
            .iter()
            .filter(|e| !e.exiting && contains(&sidebar.path, &e.path))
        {
            assert!(
                el.rect[0] >= sidebar.rect[0] - 0.5 && right(el.rect) <= right(sidebar.rect) + 0.5,
                "sidebar width {}: {:?} overflows at {:?}",
                sidebar.rect[2],
                el.path,
                el.rect,
            );
        }
        let mount_key = format!("tree-mount-server-1-node-a-{LONG_PATH}");
        let mount = elements
            .iter()
            .find(|e| e.key.as_deref() == Some(mount_key.as_str()) && !e.exiting)
            .unwrap_or_else(|| panic!("high usage mount missing"));
        assert!(
            elements.iter().any(|e| {
                !e.exiting
                    && contains(&mount.path, &e.path)
                    && e.text.as_deref() == Some("!")
                    && e.rect[2] > 0.0
                    && e.rect[0] >= mount.rect[0] - 0.5
                    && right(e.rect) <= right(mount.rect) + 0.5
            }),
            "high usage marker fits beside the drive name"
        );
        let share = rect_of(rt, "side-share-server-1-");
        let server = rect_of(rt, "tree-server-server-1");
        assert!(right(server) <= share[0] + 0.5, "server and Share overlap");
        assert!(share[2] >= 44.0, "Share retains its target");
    };
    let key = |rt: &mut Runtime<AppState>, key| {
        rt.key(rune::KeyEvent {
            key,
            mods: rune::Mods::default(),
        });
        rt.frame(1.0 / 60.0);
    };
    let point = |rt: &Runtime<AppState>| {
        let [x, y, w, h] = rect_of(rt, "sidebar-separator");
        (x + w / 2.0, y + h / 2.0)
    };

    assert_eq!(width(&rt), 200.0);
    check_rows(&rt);
    rt.update(|_, tx| tx.focus("sidebar-separator", true));
    rt.frame(1.0 / 60.0);
    assert!(
        rt.elements()
            .iter()
            .any(|e| e.focused && e.key.as_deref() == Some("sidebar-separator"))
    );
    key(&mut rt, rune::Key::Right);
    assert_eq!(
        width(&rt),
        216.0,
        "saved width: {:?}",
        rt.state.config.sidebar_width
    );
    key(&mut rt, rune::Key::Left);
    assert_eq!(width(&rt), 200.0);
    key(&mut rt, rune::Key::Home);
    assert_eq!(width(&rt), 240.0);
    check_rows(&rt);

    let (x, y) = point(&rt);
    rt.pointer_down(x, y);
    rt.pointer_move(30.0, y);
    rt.pointer_up(30.0, y);
    rt.frame(1.0 / 60.0);
    assert_eq!(width(&rt), 200.0);
    assert_eq!(rt.state.config.sidebar_width, Some(200));

    let (x, y) = point(&rt);
    rt.pointer_down(x, y);
    rt.pointer_move(900.0, y);
    rt.frame(0.0);
    assert_eq!(width(&rt), 550.0);
    assert_eq!(
        rt.state.config.sidebar_width,
        Some(200),
        "a live drag has not saved"
    );
    rt.pointer_up(900.0, y);
    rt.frame(0.0);
    assert_eq!(rt.state.config.sidebar_width, Some(550));
    check_rows(&rt);

    let mut reopened = phone(true);
    let json = serde_json::to_string(&rt.state.config)
        .unwrap_or_else(|error| panic!("serialise settings: {error}"));
    reopened.config =
        serde_json::from_str(&json).unwrap_or_else(|error| panic!("load settings: {error}"));
    let mut reopened = runtime_sized(reopened, (800.0, 900.0));
    assert_eq!(width(&reopened), 400.0);
    assert_eq!(reopened.state.config.sidebar_width, Some(550));
    reopened.set_viewport((1100.0, 900.0), 1.0);
    for _ in 0..4 {
        reopened.frame(1.0 / 60.0);
    }
    assert_eq!(width(&reopened), 550.0);

    rt.frame(1.0);
    let (x, y) = point(&rt);
    for _ in 0..2 {
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
    }
    assert_eq!(width(&rt), 240.0);
    assert_eq!(rt.state.config.sidebar_width, None);
}

#[test]
fn the_wide_rule_needs_a_tablet_short_side_on_a_phone() {
    use crate::ui::wide_enough;
    assert!(!wide_enough(800.0, 360.0, true));
    assert!(
        wide_enough(800.0, 360.0, false),
        "a desktop window keeps the old rule"
    );
    assert!(wide_enough(1024.0, 768.0, true));
    assert!(!wide_enough(599.0, 1200.0, true));
    assert!(!wide_enough(719.0, 719.0, true));
}

#[test]
fn a_long_device_name_never_breaks_inside_a_word_at_360() {
    let mut s = phone(false);
    s.device.name = "sdk_gphone64_x86_64".to_owned();
    s.set_tab(Tab::Devices);
    let rt = runtime_sized(s, (360.0, HEIGHT));
    let name = rt
        .elements()
        .into_iter()
        .find(|e| e.text.as_deref() == Some("sdk_gphone64_x86_64"))
        .unwrap_or_else(|| panic!("the device name is missing"));
    assert!(
        name.rect[3] < 30.0,
        "the name wraps over {:.0} points",
        name.rect[3]
    );
    let pill = rect_of(&rt, "pill-local-state");
    assert!(
        pill[1] >= bottom(name.rect),
        "the pill sits beside the name"
    );
}

#[test]
fn mobile_copy_does_not_promise_a_local_daemon() {
    let mut s = phone(false);
    s.set_tab(Tab::Devices);
    let rt = runtime_sized(s, (360.0, HEIGHT));
    let all = texts(&rt);
    assert!(all.iter().any(|t| t == "Android"), "{all:?}");
    assert!(!all.iter().any(|t| t.contains("local daemon")), "{all:?}");
    assert!(!all.iter().any(|t| t.contains("Shared folder")), "{all:?}");
    assert!(
        !all.iter()
            .any(|t| t.contains("cannot run a background daemon")),
        "the dead end is gone: {all:?}"
    );
    let mut s = phone(false);
    s.set_tab(Tab::Settings);
    let rt = runtime_sized(s, (360.0, HEIGHT));
    let all = texts(&rt);
    assert!(!all.iter().any(|t| t.starts_with("Settings file")));
    assert!(
        !all.iter().any(|t| t.starts_with("Shared folder")),
        "{all:?}"
    );
}

#[test]
fn a_phone_opens_into_the_local_file_browser() {
    let home = std::env::temp_dir().join(format!("fd-phone-home-{}", std::process::id()));
    let _ = std::fs::create_dir_all(home.join("DCIM"));
    let _ = std::fs::write(home.join("a.txt"), "x");
    let mut s = phone(false);
    s.set_local_home(&home.display().to_string());
    let rt = runtime_sized(s, (360.0, HEIGHT));
    assert_eq!(rt.state.tab(), Tab::Browse);
    assert!(rt.find("btn-drawer").is_some(), "the drawer button");
    assert!(rt.find(&format!("entry-{}/DCIM", home.display())).is_some());
    let all = texts(&rt);
    assert!(!all.iter().any(|t| t.contains("Add a server")), "{all:?}");
    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn the_phone_drawer_lists_this_device_and_the_servers() {
    let mut s = phone(true);
    s.drawer_open = true;
    let rt = runtime_sized(s, (360.0, HEIGHT));
    for key in [
        "drawer",
        "tree-device",
        "tree-server-server-1",
        "tree-node-server-1-node-a",
        "btn-add-server-side",
    ] {
        assert!(rt.find(key).is_some(), "{key} missing");
    }
    // every row is a touch target, as tall as a web button (44 points)
    for key in ["tree-device", "tree-node-server-1-node-a"] {
        assert!(rect_of(&rt, key)[3] >= 44.0, "{key} is too small to press");
    }
    assert_text_inside(&rt, "drawer", 360.0);
}

#[test]
fn a_desktop_shows_the_shared_folder_and_no_start_or_stop() {
    let mut s = phone(false);
    s.control = Control::Process;
    s.set_tab(Tab::Settings);
    let rt = runtime_sized(s, (1000.0, 700.0));
    let all = texts(&rt);
    assert!(
        all.iter().any(|t| t == "Shared folder"),
        "a clear label above the folder input: {all:?}"
    );
    assert!(
        !all.iter().any(|t| t.starts_with("Shared folder in use")),
        "the folder is not shown twice: {all:?}"
    );
    assert!(rt.find("input-shared-path").is_some());
    assert!(rt.find("btn-save-path").is_some());
    assert!(rt.find("btn-daemon-start").is_none());
    assert!(rt.find("btn-daemon-stop").is_none());
}

#[test]
fn settings_and_the_add_server_form_have_no_refresh_button() {
    for tab in [Tab::Settings, Tab::AddServer] {
        let mut s = phone(false);
        s.set_tab(tab);
        let rt = runtime_sized(s, (360.0, HEIGHT));
        assert!(rt.find("btn-refresh").is_none(), "{tab:?}");
    }
    let rt = runtime_sized(phone(false), (360.0, HEIGHT));
    assert!(rt.find("btn-refresh").is_some());
}

#[test]
fn the_main_buttons_are_44_points_tall() {
    let rt = runtime_sized(phone(false), (360.0, HEIGHT));
    for key in ["btn-refresh", "btn-up", "btn-drawer"] {
        let r = rect_of(&rt, key);
        assert!(r[3] >= 44.0, "{key} is {} points tall", r[3]);
    }
    let mut s = phone(false);
    s.set_tab(Tab::Devices);
    let rt = runtime_sized(s, (360.0, HEIGHT));
    let r = rect_of(&rt, "btn-add-server");
    assert!(r[3] >= 48.0, "btn-add-server is {} points tall", r[3]);
}

#[test]
fn the_cutout_strip_takes_the_surface_colour() {
    let mut s = phone(false);
    s.dark_override = Some(false);
    let mut rt = Runtime::new(s, view, (800.0, 360.0), Env::new(true, 1.0));
    rt.set_safe_area([0.0, 0.0, 0.0, 48.0]);
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }
    let strip = rect_of(&rt, "cutout-left");
    assert_eq!((strip[0], strip[2]), (0.0, 48.0));
}

// ---- screenshots -----------------------------------------------------------

/// Draws the runtime's frame on the CPU and returns its RGBA bytes.
pub(crate) fn rasterise(rt: &mut Runtime<AppState>, width: u32, height: u32) -> Vec<u8> {
    let mut buf = vec![0u8; (width * height * 4) as usize];
    let mut painter = CpuPainter::new(2);
    painter.fill_masks(&mut rt.text.atlas);
    let scene = Scene::new(
        &rt.instances,
        &rt.text.atlas,
        &rt.images,
        (width, height),
        rt.clear_color(),
    );
    painter
        .paint(&scene, &mut Target::new(&mut buf, width, height))
        .unwrap_or_else(|_| panic!("the CPU painter needs the GPU for this view"));
    buf
}

/// Rows of `rect` (device pixels) that hold ink: a pixel far from the field's own fill.
fn ink_rows(px: &[u8], width: u32, rect: [f32; 4]) -> Option<(u32, u32)> {
    let [x, y, w, h] = rect.map(|v| v.round() as i32);
    let at = |cx: i32, cy: i32| {
        let i = ((cy as u32 * width + cx as u32) * 4) as usize;
        [px[i], px[i + 1], px[i + 2]]
    };
    // the fill is read from just inside the border, at the top left
    let fill = at(x + 4, y + 4);
    let (mut first, mut last) = (None, None);
    for cy in y + 3..y + h - 3 {
        let inked = (x + 6..x + w - 6).any(|cx| {
            let c = at(cx, cy);
            (0..3).any(|k| (i32::from(c[k]) - i32::from(fill[k])).abs() > 24)
        });
        if inked {
            first.get_or_insert(cy);
            last = Some(cy);
        }
    }
    Some((first? as u32, last? as u32))
}

/// A field's placeholder sits in the middle of the field. Before the fix it sat at the top.
#[test]
fn input_text_is_centred_vertically() {
    for width in WIDTHS {
        let mut s = phone(false);
        s.open_add_server();
        let mut rt = runtime(s, width);
        let px = rasterise(&mut rt, width as u32, HEIGHT as u32);
        for key in [
            "input-server-name",
            "input-server-address",
            "input-server-token",
        ] {
            let field = rt
                .elements()
                .into_iter()
                .find(|e| e.key.as_deref() == Some(key))
                .unwrap_or_else(|| panic!("{key} missing"));
            let r = field.rect;
            let (first, last) = ink_rows(&px, width as u32, r)
                .unwrap_or_else(|| panic!("{key} @{width}: the placeholder drew nothing"));
            let top = first as f32 - r[1];
            let below = bottom(r) - last as f32 - 1.0;
            assert!(
                top >= 8.0 && (top - below).abs() <= 5.0,
                "{key} @{width}: {top:.1} px of space above the text and {below:.1} px below it"
            );
        }
    }
}

type Shot = (&'static str, fn() -> AppState);

/// Writes one PNG per view to `$FD_UI_SHOTS`, for a visual review. Skipped when it is unset.
#[test]
fn render_phone_screenshots() {
    let Some(dir) = std::env::var_os("FD_UI_SHOTS") else {
        return;
    };
    let dir = std::path::PathBuf::from(dir);
    let (w, h, scale) = (412.0_f32, 915.0_f32, 2.0_f32);
    let shots: Vec<Shot> = vec![
        ("devices", || phone(false)),
        ("devices-server", || {
            let mut s = phone(true);
            s.set_tab(Tab::Devices);
            s
        }),
        ("add-server", || {
            let mut s = phone(false);
            s.open_add_server();
            s
        }),
        ("browse", || {
            let mut s = phone(true);
            s.select_node("node-a".to_owned());
            s
        }),
        ("sizes", || {
            let mut s = phone(true);
            s.select_node("node-a".to_owned());
            s.set_tab(Tab::Sizes);
            s
        }),
        ("cleanup", || {
            let mut s = phone(true);
            s.select_node("node-a".to_owned());
            s.set_tab(Tab::Cleanup);
            s
        }),
        ("settings", || {
            let mut s = phone(false);
            s.set_tab(Tab::Settings);
            s
        }),
    ];
    for (name, make) in shots {
        let mut rt = Runtime::new(make(), view, (w, h), Env::new(true, scale));
        for _ in 0..4 {
            rt.frame(1.0 / 60.0);
        }
        let (pw, ph) = ((w * scale) as u32, (h * scale) as u32);
        let px = rasterise(&mut rt, pw, ph);
        // the painter writes the Windows byte order; PNG wants R, G, B, A
        let mut rgba = px.clone();
        for i in (0..rgba.len()).step_by(4) {
            rgba.swap(i, i + 2);
        }
        rune::render::write_png(&dir.join(format!("{name}.png")), pw, ph, &rgba)
            .unwrap_or_else(|e| panic!("{name}.png: {e}"));
    }
}
