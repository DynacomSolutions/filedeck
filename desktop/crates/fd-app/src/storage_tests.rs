//! The Storage view matches the web Storage view: same data, rings, colours and numbers.

use std::path::Path;
use std::sync::Arc;

use fd_client::MockBackend;
use fd_client::groups::GroupsResult;
use rune::{Env, Runtime};

use crate::config::{ConfigStore, ServerConfig};
use crate::layout_tests::rasterise;
use crate::local::DeviceInfo;
use crate::sharing::fake::FakeHost;
use crate::storage::{self, Level, Mode};
use crate::worker::Jobs;
use crate::{AppState, Tab, view};

const FIXTURE: &str = include_str!("../../fd-client/tests/fixtures/groups-macbook.json");
const USED: u64 = 372_116_357_120;

fn web(name: &str) -> String {
    let p = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../../web/src")
        .join(name);
    std::fs::read_to_string(&p).unwrap_or_else(|e| panic!("{}: {e}", p.display()))
}

fn fixture() -> GroupsResult {
    serde_json::from_str(FIXTURE).unwrap_or_default()
}

fn state(dark: bool) -> AppState {
    state_with(dark).0
}

/// A state whose hub answer the test can change after the start.
fn state_with(dark: bool) -> (AppState, Arc<std::sync::Mutex<MockBackend>>) {
    let mut mock = MockBackend::sample();
    mock.groups = fixture();
    let shared = Arc::new(std::sync::Mutex::new(mock));
    let hub = shared.clone();
    let mut s = AppState::new(
        Arc::new(move |_| {
            let m = hub.lock().map(|m| m.clone()).unwrap_or_default();
            Arc::new(m)
        }),
        ConfigStore::memory(),
        Jobs::inline(),
        Arc::new(FakeHost::default()),
        DeviceInfo {
            name: "dev".to_owned(),
            platform: "Linux".to_owned(),
        },
    );
    s.mac_titlebar = false;
    s.dark_override = Some(dark);
    s.config.servers.push(ServerConfig {
        id: "server-1".to_owned(),
        name: "Office".to_owned(),
        address: "https://files.example.com".to_owned(),
        token: "t".to_owned(),
        agent_token: None,
        session_cookie: None,
        share_local: false,
        share_port: None,
    });
    s.fetch_server_nodes("server-1");
    (s, shared)
}

fn hexes(src: &str, name: &str) -> Vec<String> {
    let line = src
        .lines()
        .find(|l| {
            l.starts_with(&format!("export const {name} = ["))
                || l.starts_with(&format!("const {name} = ["))
        })
        .unwrap_or_else(|| panic!("{name} in storagePalette.ts"));
    line.split('"')
        .skip(1)
        .step_by(2)
        .map(str::to_owned)
        .collect()
}

#[test]
fn the_palette_and_the_rings_are_the_ones_of_the_web_app() {
    let pal = web("storagePalette.ts");
    assert_eq!(hexes(&pal, "LIGHT_HUES"), storage::LIGHT);
    assert_eq!(hexes(&pal, "DARK"), storage::DARK);
    assert!(pal.contains("{ light: \"#5f6b7a\", dark: \"#8794a3\" }"));
    assert!(pal.contains("{ light: \"#ffffff\", dark: \"#151518\" }"));
    assert!(pal.contains("index % 2 === 0 ? 0.42 : mode === \"dark\" ? 0.34 : 0.54"));
    assert!(pal.contains("const SHADES = [0, 14, 26]"));
    assert!(pal.contains("[35, 55, 78, 100]"));
    let sun = web("storageSunburst.ts");
    assert!(sun.contains("export const RADIUS = 190;"));
    assert!(sun.contains("RADIUS * 0.5, RADIUS * 0.66 - RING_GAP / 2"));
    assert!(sun.contains("RADIUS * 0.66 + RING_GAP / 2, RADIUS * 0.83 - RING_GAP / 2"));
    assert!(sun.contains("RADIUS * 0.83 + RING_GAP / 2, RADIUS"));
    assert!(sun.contains("export const RING_GAP = 2 * SCALE;"));
    assert_eq!(storage::NODE_RING, [0.5, 0.66]);
    assert_eq!(storage::DRIVE_RING, [0.66, 0.83]);
    assert_eq!(storage::GROUP_RING, [0.83, 1.0]);
}

#[test]
fn the_fifteen_groups_fill_the_ring_and_sum_to_the_used_bytes() {
    let g = fixture();
    let (total, slices) = storage::slices(&g.nodes);
    assert_eq!(total, USED, "not the 82.6 GB of a partial walk");
    let groups: Vec<_> = slices.iter().filter(|s| s.level == Level::Group).collect();
    assert_eq!(groups.len(), 15);
    assert_eq!(groups.iter().map(|s| s.bytes).sum::<u64>(), USED);
    let first = slices[0].start;
    let last = groups.last().map_or(0.0, |s| s.end);
    assert!(
        (last - first - std::f32::consts::TAU).abs() < 1e-3,
        "{first} {last}"
    );
    assert!(slices.iter().any(|s| s.label == "Mac CI node"));
    assert_eq!(storage::percent(75.6e9 / USED as f64), "20%");
}

#[test]
fn colours_follow_the_web_rules() {
    assert_eq!(storage::node_colour(0, true), "#56B4E9");
    // the expected values are what `storagePalette.ts` returns for the same calls
    assert_eq!(storage::child_shade("#56B4E9", 1, true), "#6ebfec");
    assert_eq!(storage::pressure_colour("#56B4E9", 3, true), "#56b4e9");
    assert_eq!(storage::pressure_colour("#0072B2", 1, false), "#73b1d5");
    assert_eq!(
        storage::node_colour(8, false),
        "#ae5529",
        "the golden angle hue"
    );
}

fn run(s: AppState) -> Runtime<AppState> {
    let mut rt = Runtime::new(s, view, (1280.0, 900.0), Env::new(true, 1.0));
    for _ in 0..4 {
        rt.frame(1.0 / 60.0);
    }
    rt
}

fn texts(rt: &Runtime<AppState>) -> Vec<String> {
    rt.elements().into_iter().filter_map(|e| e.text).collect()
}

#[test]
fn the_storage_view_reads_the_hub_groups_and_shows_the_legend_and_the_used_line() {
    let mut s = state(true);
    s.open_view(Tab::Storage);
    assert_eq!(
        s.storage.result.as_ref().map(|r| r.nodes.len()),
        Some(1),
        "the groups came from the backend"
    );
    let mut rt = run(s);
    for key in [
        "storage-modes",
        "storage-node",
        "storage-sunburst",
        "storage-legend",
        "storage-used",
    ] {
        assert!(rt.find(key).is_some(), "{key} missing");
    }
    for mode in ["size", "read", "write"] {
        assert!(rt.find(&format!("storage-mode-{mode}")).is_some(), "{mode}");
    }
    let t = texts(&rt);
    assert!(
        t.iter().any(|x| x == "346.6 GiB"),
        "the total is the hub total: {t:?}"
    );
    assert!(
        t.iter().any(|x| x == "346.6 GiB used of 460.4 GiB"),
        "{t:?}"
    );
    for name in ["Mac CI node", "Unreal Engine share", "macOS system"] {
        assert!(t.iter().any(|x| x == name), "{name} missing");
    }
    // the node selector and the mode toggle work
    let Some((x, y)) = rt.find("storage-mode-read") else {
        panic!("read toggle")
    };
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    assert_eq!(rt.state.storage.mode, Mode::Read);
}

#[test]
fn the_sunburst_draws_arcs_in_the_three_rings() {
    let mut s = state(true);
    s.open_view(Tab::Storage);
    let mut rt = run(s);
    let (w, h) = (1280u32, 900u32);
    let px = rasterise(&mut rt, w, h);
    let [x, y, ww, hh] = rt
        .elements()
        .into_iter()
        .find(|e| e.key.as_deref() == Some("storage-sunburst"))
        .map(|e| e.rect)
        .unwrap_or_default();
    let (cx, cy) = (x + ww / 2.0, y + hh / 2.0);
    // the pixels along a ray through the group ring, the drive ring and the node ring all differ from the card
    let at = |r: f32| {
        let i = (((cy - r) as u32 * w + cx as u32) * 4) as usize;
        [px[i], px[i + 1], px[i + 2]]
    };
    let scale = ww / (2.0 * storage::RADIUS);
    let page = at(storage::RADIUS * scale + 20.0);
    for (name, r) in [("group", 0.91), ("drive", 0.745), ("node", 0.58)] {
        assert_ne!(
            at(storage::RADIUS * scale * r),
            page,
            "{name} ring is empty"
        );
    }
    assert_eq!(
        page,
        at(storage::RADIUS * scale + 30.0),
        "nothing outside the wheel"
    );
}

fn total(s: &AppState) -> usize {
    s.storage.result.as_ref().map_or(0, |r| r.nodes.len())
}

#[test]
fn refresh_asks_the_hub_again_on_the_storage_view() {
    let (mut s, hub) = state_with(true);
    s.open_view(Tab::Storage);
    assert_eq!(total(&s), 1);
    if let Ok(mut m) = hub.lock() {
        m.groups.nodes.clear();
    }
    s.refresh();
    assert_eq!(total(&s), 0, "Refresh fetched /api/groups again");
}

#[test]
fn the_storage_view_asks_again_after_sixty_seconds_and_keeps_old_data_on_failure() {
    let (mut s, hub) = state_with(true);
    s.open_view(Tab::Storage);
    assert!(!s.poll_storage(), "not yet due");
    if let Ok(mut m) = hub.lock() {
        m.groups_status = Some(500);
    }
    s.storage.fetched_at =
        std::time::Instant::now().checked_sub(std::time::Duration::from_secs(61));
    assert!(s.poll_storage(), "due after 60 s");
    assert!(s.storage.error.is_some());
    assert_eq!(total(&s), 1, "the old data stays on screen");
}

#[test]
fn a_new_node_never_shows_the_data_of_the_old_node() {
    let (mut s, hub) = state_with(true);
    s.open_view(Tab::Storage);
    if let Ok(mut m) = hub.lock() {
        m.groups_status = Some(500);
    }
    s.set_storage_node(Some("other".to_owned()));
    assert!(s.storage.result.is_none(), "old node data cleared");
    // a late answer for the old node is dropped
    s.apply(crate::worker::Response {
        generation: 0,
        view: 0,
        payload: crate::worker::Payload::Groups(
            "server-1".to_owned(),
            None,
            s.storage.request_id,
            Ok(fixture()),
        ),
    });
    assert!(s.storage.result.is_none(), "late answer dropped");
}

#[test]
fn a_b_a_late_reply_is_dropped_by_request_id() {
    let (mut s, _) = state_with(true);
    s.open_view(Tab::Storage);
    let first_id = s.storage.request_id;
    s.set_storage_node(Some("b".to_owned()));
    s.set_storage_node(None);
    assert!(s.storage.request_id > first_id);
    // clear the latest result and inject a stale reply for the first request of None
    s.storage.result = None;
    s.apply(crate::worker::Response {
        generation: 0,
        view: 0,
        payload: crate::worker::Payload::Groups(
            "server-1".to_owned(),
            None,
            first_id,
            Ok(fixture()),
        ),
    });
    assert!(s.storage.result.is_none(), "stale A->B->A reply dropped");
}

#[test]
fn poll_storage_returns_false_when_last_server_is_removed() {
    let (mut s, _) = state_with(true);
    s.open_view(Tab::Storage);
    s.storage.fetched_at =
        std::time::Instant::now().checked_sub(std::time::Duration::from_secs(61));
    // remove the only saved server (two presses: confirm then remove)
    s.remove_server("server-1");
    s.remove_server("server-1");
    assert!(s.config.servers.is_empty());
    assert!(
        !s.poll_storage(),
        "poll_storage must return false when no server exists"
    );
    // even if fetched_at were still set, no request goes out so poll_storage returns false
    s.storage.fetched_at =
        std::time::Instant::now().checked_sub(std::time::Duration::from_secs(61));
    assert!(!s.poll_storage());
}

#[test]
fn a_200_non_json_answer_from_a_saved_server_shows_the_web_text() {
    use std::io::{Read, Write};
    use std::net::TcpListener;

    let Ok(listener) = TcpListener::bind("127.0.0.1:0") else {
        panic!("bind mock hub");
    };
    let Ok(addr) = listener.local_addr() else {
        panic!("local addr");
    };
    let server = std::thread::spawn(move || {
        if let Ok((mut stream, _)) = listener.accept() {
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            let body = "<!doctype html><html><body>FileDeck</body></html>";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes());
        }
    });
    let client = fd_client::ServerClient::new(
        format!("http://{addr}"),
        Some("saved-server-token".to_owned()),
    );
    let Err(err) = fd_client::Backend::groups(&client, None) else {
        panic!("200 HTML must fail JSON decode for saved server");
    };
    assert!(
        matches!(err, fd_client::ClientError::AuthenticatedDecode),
        "expected AuthenticatedDecode, got {err:?}"
    );
    assert_eq!(
        crate::storage_view::groups_failure_text(&err),
        "This hub does not provide grouped storage data yet."
    );
    let _ = server.join();
}

#[test]
fn a_failed_groups_call_gives_the_text_of_the_web_app() {
    for (status, text) in [
        (403, "Your account may not read storage totals on this hub."),
        (404, "This hub does not provide grouped storage data yet."),
        (500, "This hub could not provide grouped storage data."),
    ] {
        let (mut s, hub) = state_with(true);
        if let Ok(mut m) = hub.lock() {
            m.groups_status = Some(status);
        }
        s.open_view(Tab::Storage);
        assert_eq!(s.storage.error.as_deref(), Some(text), "{status}");
    }
    let web = web("StorageSunburst.tsx");
    for text in [
        "Your account may not read storage totals on this hub.",
        "This hub does not provide grouped storage data yet.",
        "This hub could not provide grouped storage data.",
    ] {
        assert!(web.contains(text), "{text}");
    }
}

#[test]
fn the_storage_keys_carry_the_panel_suffix() {
    let src = include_str!("storage_view.rs");
    let bare: Vec<&str> = src
        .lines()
        .map(str::trim)
        .filter(|l| !l.starts_with("//"))
        .filter(|l| l.contains(".key("))
        .filter(|l| !l.contains(".key(c.k(") && !l.contains(".key(key)"))
        .collect();
    assert!(
        bare.is_empty(),
        "every key in storage_view.rs must go through c.k(): {bare:?}"
    );
}
