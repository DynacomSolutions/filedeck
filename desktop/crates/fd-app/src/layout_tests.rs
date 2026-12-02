//! Phone layout checks: no text leaves its card, and text sits inside its input.
//!
//! The checks run on Rune's own layout (`Runtime::elements`), so they need no GPU. Set
//! `FD_UI_SHOTS=<dir>` to also write PNG screenshots, rasterised on the CPU by Rune's
//! `CpuPainter`.

use fd_client::{
    CleanupGroup, CleanupItem, DiskPressureItem, DiskPressureSnapshot, DuEntry, FsEntry,
    MockBackend, NodeInfo,
};
use rune::render::cpu_boot::{CpuPainter, Scene, Target};
use rune::{Env, Runtime, TextEdit};
use std::sync::Arc;

use crate::config::{ConfigStore, ServerConfig};
use crate::daemon::DaemonCtl;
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
    });
    m.entries.push(FsEntry {
        name: "A folder name with several words that is long enough to wrap".to_owned(),
        path: format!("{LONG_PATH}/folder"),
        is_dir: true,
        size: 0,
        mtime_ms: 0,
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
    let mut ctl = DaemonCtl::system();
    ctl.port = 1;
    let mut s = AppState::new(
        connector(),
        ConfigStore::memory(),
        Jobs::inline(),
        ctl,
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
        });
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
        |_| {},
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

// ---- screenshots -----------------------------------------------------------

/// Draws the runtime's frame on the CPU and returns its RGBA bytes.
fn rasterise(rt: &mut Runtime<AppState>, width: u32, height: u32) -> Vec<u8> {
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
