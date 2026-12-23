//! Screenshots of the redesigned UI, for a visual review.
//!
//! Set `FD_UI_SHOTS=<dir>` to write PNGs of the desktop (1280x800) and the phone (360x800) in
//! the dark and light themes. Without it the test does nothing. The shots read a small fixture
//! home folder, so the file table shows real local files.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use fd_client::MockBackend;
use rune::{Env, Runtime};

use crate::config::{ConfigStore, ServerConfig};
use crate::layout_tests::rasterise;
use crate::local::{Control, DeviceInfo};
use crate::worker::Jobs;
use crate::{AppState, Tab, view};

const DAY: u64 = 86_400;

fn file(path: &Path, bytes: u64, days_old: u64) {
    if let Some(p) = path.parent() {
        let _ = fs::create_dir_all(p);
    }
    if let Ok(f) = fs::File::create(path) {
        let _ = f.set_len(bytes);
        let _ = f.set_modified(SystemTime::now() - Duration::from_secs(days_old * DAY + 3_600));
    }
}

/// A home folder with a believable mix of folders and files.
pub(crate) fn fixture(root: &Path) -> PathBuf {
    let home = root.join("home-fixture").join("thomas");
    let _ = fs::remove_dir_all(root.join("home-fixture"));
    for dir in [
        "Documents/Invoices",
        "Downloads",
        "Pictures/Holiday",
        "Projects/filedeck/src",
        "Music",
        "Desktop",
    ] {
        let _ = fs::create_dir_all(home.join(dir));
    }
    file(&home.join("Documents/Invoices/2026-11.pdf"), 184_000, 12);
    file(&home.join("Projects/filedeck/Cargo.toml"), 1_800, 2);
    file(&home.join("Projects/filedeck/src/main.rs"), 6_400, 1);
    file(&home.join("Pictures/Holiday/IMG_0412.jpg"), 4_200_000, 90);
    file(&home.join("Pictures/Holiday/IMG_0413.jpg"), 3_900_000, 90);
    file(&home.join("Music/mix-2025.flac"), 310_000_000, 200);
    file(
        &home.join("Downloads/ubuntu-26.04-desktop-amd64.iso"),
        5_800_000_000,
        30,
    );
    file(&home.join("Downloads/installer-old.dmg"), 940_000_000, 160);
    file(&home.join("notes.md"), 4_096, 0);
    file(&home.join("report-q3.pdf"), 2_400_000, 45);
    file(&home.join("backup-2026-10.tar.gz"), 1_450_000_000, 35);
    file(&home.join(".bashrc"), 3_800, 400);
    file(&home.join(".cache/pip/wheel.bin"), 120_000_000, 20);
    file(&home.join(".cache/mesa/shader.bin"), 64_000_000, 8);
    home
}

pub(crate) fn state(home: &Path, phone: bool, dark: bool) -> AppState {
    let mut s = AppState::new(
        Arc::new(|_| {
            let mut m = MockBackend::sample();
            m.groups = serde_json::from_str(include_str!(
                "../../fd-client/tests/fixtures/groups-macbook.json"
            ))
            .unwrap_or_default();
            Arc::new(m)
        }),
        ConfigStore::memory(),
        Jobs::inline(),
        Arc::new(crate::sharing::fake::FakeHost::default()),
        DeviceInfo {
            name: "thomas-laptop".to_owned(),
            platform: if phone { "Android" } else { "Linux" }.to_owned(),
        },
    );
    if phone {
        s.control = Control::None;
    }
    s.dark_override = Some(dark);
    s.config.servers.push(ServerConfig {
        id: "server-1".to_owned(),
        name: "Office server".to_owned(),
        address: "https://files.office.example.com:8080".to_owned(),
        token: "demo-token".to_owned(),
        agent_token: Some("0123456789abcdef".to_owned()),
        session_cookie: None,
        share_local: true,
        share_port: None,
    });
    // a desktop starts the sharing service of the shared server, as the app does at launch
    s.start_sharing();
    s.fetch_server_nodes("server-1");
    s.set_local_home(&home.display().to_string());
    s.mac_titlebar = false;
    s
}

pub(crate) fn write(dir: &Path, name: &str, mut rt: Runtime<AppState>, size: (f32, f32)) {
    let (w, h) = (size.0 as u32, size.1 as u32);
    let rgba = render_rgba(&mut rt, w, h);
    rune::render::write_png(&dir.join(format!("{name}.png")), w, h, &rgba)
        .unwrap_or_else(|e| panic!("{name}.png: {e}"));
}

fn render_rgba(rt: &mut Runtime<AppState>, w: u32, h: u32) -> Vec<u8> {
    for _ in 0..5 {
        rt.frame(1.0 / 60.0);
    }
    // the painter writes the Windows byte order; PNG wants R, G, B, A
    let mut rgba = rasterise(rt, w, h);
    for i in (0..rgba.len()).step_by(4) {
        rgba.swap(i, i + 2);
    }
    rgba
}

/// A newer release is on offer, so the banner shows.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn offer_update(s: &mut AppState) {
    s.update.status = crate::state::UpdateStatus::Available(crate::updater::UpdateInfo {
        version: "0.11.0".to_owned(),
        tag: "desktop-v0.11.0".to_owned(),
        page_url: None,
        package: None,
    });
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn offer_update(_s: &mut AppState) {}

type Setup = fn(&mut AppState);

#[test]
fn render_share_panel_screenshots() -> Result<(), Box<dyn std::error::Error>> {
    let dir = std::env::var_os("FD_SHARE_QR_SHOTS").map(PathBuf::from);
    if let Some(dir) = &dir {
        fs::create_dir_all(dir)?;
    }
    for (theme, dark) in [("dark", true), ("light", false)] {
        for (device, phone, size) in [
            ("desktop", false, (1440.0, 900.0)),
            ("mobile", true, (390.0, 844.0)),
        ] {
            let mut s = state(Path::new("/"), phone, dark);
            s.open_share_panel("server-1", Some("node-b"));
            let mut rt = Runtime::new(s, view, size, Env::new(dark, 1.0));
            let (w, h) = (size.0 as u32, size.1 as u32);
            let rgba = render_rgba(&mut rt, w, h);
            let mut png = std::io::Cursor::new(Vec::new());
            let image = image::RgbaImage::from_raw(w, h, rgba).ok_or("invalid screenshot")?;
            image.write_to(&mut png, image::ImageFormat::Png)?;
            let link = crate::share_qr::scan_image(png.get_ref())?;
            assert_eq!(link.node(), Some("node-b"));
            if let Some(dir) = &dir {
                fs::write(
                    dir.join(format!("{device}-{theme}-share.png")),
                    png.into_inner(),
                )?;
            }
        }
    }
    Ok(())
}

fn scenes() -> Vec<(&'static str, Setup)> {
    vec![
        ("browse", |s| {
            let p = format!("{}/Projects", s.local_home);
            s.open_dir(p);
        }),
        ("browse-home", |_| {}),
        ("split", |s| {
            let panel = s.ws.focus;
            s.split_panel(panel);
            s.set_tab(Tab::Sizes);
        }),
        ("split-browse", |s| {
            let panel = s.ws.focus;
            s.split_panel(panel);
            let p = format!("{}/Documents", s.local_home);
            s.open_dir(p);
        }),
        ("storage", |s| s.set_tab(Tab::Sizes)),
        ("disk", |s| s.set_tab(Tab::Pressure)),
        ("cleanup", |s| s.set_tab(Tab::Cleanup)),
        ("devices", |s| s.set_tab(Tab::Devices)),
        ("settings", |s| s.set_tab(Tab::Settings)),
        ("add-server", |s| {
            s.open_add_server();
            s.server_share_local = true;
        }),
        ("menu-new", |s| {
            let panel = s.ws.focus;
            s.toggle_menu(panel, crate::state::PanelMenu::New);
        }),
        ("menu-view", |s| {
            let panel = s.ws.focus;
            s.toggle_menu(panel, crate::state::PanelMenu::View);
        }),
        ("menu-more", |s| {
            let panel = s.ws.focus;
            s.toggle_menu(panel, crate::state::PanelMenu::More);
        }),
        ("search", |s| s.toggle_search()),
        ("starred", |s| {
            s.toggle_bookmark();
            let p = format!("{}/Projects", s.local_home);
            s.open_dir(p);
        }),
        ("update-banner", offer_update),
    ]
}

#[test]
fn render_web_parity_screenshots() {
    let Some(dir) = std::env::var_os("FD_UI_SHOTS") else {
        return;
    };
    let dir = PathBuf::from(dir);
    let _ = fs::create_dir_all(&dir);
    let home = fixture(&dir);
    for dark in [true, false] {
        let theme = if dark { "dark" } else { "light" };
        let desk = (1440.0_f32, 900.0_f32);
        for (name, setup) in scenes() {
            let mut s = state(&home, false, dark);
            setup(&mut s);
            let rt = Runtime::new(s, view, desk, Env::new(true, 1.0));
            write(&dir, &format!("desktop-{theme}-{name}"), rt, desk);
        }
        // the traffic lights of a macOS window sit in the top 28 points
        let mut s = state(&home, false, dark);
        s.mac_titlebar = true;
        let rt = Runtime::new(s, view, desk, Env::new(true, 1.0));
        write(&dir, &format!("desktop-{theme}-macos-inset"), rt, desk);

        let phone = (390.0_f32, 844.0_f32);
        for (name, setup) in scenes()
            .into_iter()
            .filter(|(n, _)| !n.starts_with("split") && *n != "update-banner")
        {
            let mut s = state(&home, true, dark);
            setup(&mut s);
            let rt = Runtime::new(s, view, phone, Env::new(true, 1.0));
            write(&dir, &format!("mobile-{theme}-{name}"), rt, phone);
        }
        let mut s = state(&home, true, dark);
        s.drawer_open = true;
        let rt = Runtime::new(s, view, phone, Env::new(true, 1.0));
        write(&dir, &format!("mobile-{theme}-drawer"), rt, phone);
        // two panels on a phone show the strip of panel tabs
        let mut s = state(&home, true, dark);
        let panel = s.ws.focus;
        s.split_panel(panel);
        s.set_tab(Tab::Sizes);
        let rt = Runtime::new(s, view, phone, Env::new(true, 1.0));
        write(&dir, &format!("mobile-{theme}-panels"), rt, phone);
    }
    let _ = fs::remove_dir_all(dir.join("home-fixture"));
}

#[test]
fn render_side_panel_screenshots() {
    use crate::config::SidePanelPosition;
    use crate::state::Pane;

    let Some(dir) = std::env::var_os("FD_SIDE_PANEL_SHOTS") else {
        return;
    };
    let dir = PathBuf::from(dir);
    let home = fixture(&dir);
    for dark in [true, false] {
        let theme = if dark { "dark" } else { "light" };
        let desk = (1440.0, 900.0);
        for position in SidePanelPosition::ALL {
            let mut s = state(&home, false, dark);
            s.press_entry(&home.join("notes.md").display().to_string(), false, false);
            s.set_side_panel_position(s.cur_id(), position, false);
            let rt = Runtime::new(s, view, desk, Env::new(true, 1.0));
            let name = position.label(false).to_lowercase();
            write(&dir, &format!("desktop-{theme}-{name}"), rt, desk);
        }
        let mut s = state(&home, false, dark);
        s.press_entry(&home.join("notes.md").display().to_string(), false, false);
        let picker = format!("pane-position-{}", s.cur_id());
        let mut rt = Runtime::new(s, view, desk, Env::new(true, 1.0));
        for _ in 0..4 {
            rt.frame(1.0 / 60.0);
        }
        let (x, y) = rt
            .find(&picker)
            .unwrap_or_else(|| panic!("no position button"));
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        for _ in 0..4 {
            rt.frame(1.0 / 60.0);
        }
        assert!(rt.find("pane-position-option-3").is_some());
        write(&dir, &format!("desktop-{theme}-position-menu"), rt, desk);
        let desk_split = (1280.0, 800.0);
        let mut s = state(&home, false, dark);
        s.split_panel(s.ws.focus);
        s.toggle_pane(Pane::Properties);
        let rt = Runtime::new(s, view, desk_split, Env::new(true, 1.0));
        write(&dir, &format!("desktop-{theme}-stacked"), rt, desk_split);

        let phone = (390.0, 844.0);
        let mut s = state(&home, true, dark);
        s.toggle_pane(Pane::Properties);
        let rt = Runtime::new(s, view, phone, Env::new(true, 1.0));
        write(&dir, &format!("mobile-{theme}-properties"), rt, phone);
    }
    let _ = fs::remove_dir_all(dir.join("home-fixture"));
}

/// Screenshots for the side-by-side check with the web app: 1280x800, dark, the same views in the
/// same order. Set `FD_PARITY_SHOTS=<dir>` to write `desktop-NN-<name>.png`.
#[test]
fn render_web_side_by_side_screenshots() {
    let Some(dir) = std::env::var_os("FD_PARITY_SHOTS") else {
        return;
    };
    let dir = PathBuf::from(dir);
    let _ = fs::create_dir_all(&dir);
    let home = fixture(&dir);
    let scenes: [(&str, Setup); 7] = [
        ("01-files", |_| {}),
        ("02-jobs-open", |s| s.jobs_open = true),
        ("03-storage", |s| s.open_view(Tab::Storage)),
        ("04-job-status", |s| s.open_view(Tab::Jobs)),
        ("05-disk", |s| s.open_view(Tab::Pressure)),
        ("06-nodes", |s| s.open_view(Tab::Nodes)),
        ("07-events", |s| s.open_view(Tab::Events)),
    ];
    for (name, setup) in scenes {
        let mut s = state(&home, false, true);
        setup(&mut s);
        let rt = Runtime::new(s, view, (1280.0, 800.0), Env::new(true, 1.0));
        write(&dir, &format!("desktop-{name}"), rt, (1280.0, 800.0));
    }
    let _ = fs::remove_dir_all(dir.join("home-fixture"));
}
