//! FileDeck native client built on Rune for macOS, Linux, Windows, Android and iOS.
//!
//! FileDeck works like Syncthing. Each device is a node that shows its own files
//! ("This Device") and connects to any number of FileDeck servers that the user adds. A device
//! is shared with a server only when the user turns sharing on for that server. The app covers
//! node overview, directory browsing, cached folder sizes (`du`), live disk pressure and cleanup approval (nothing is
//! deleted directly; approved paths become a reversible trash job).
//!
//! Every window holds panels, and every panel holds tabs that the user can drag between
//! panels and out into new windows ([`workspace`], [`multiwin`]).
//!
//! No server address is built in. Network and system calls run on a worker
//! thread ([`worker`]), and each tab fetches its data only when it opens.

pub mod config;
pub mod daemon;
pub mod format;
pub mod icons;
pub mod local;
pub mod local_fs;
pub mod mobile;
pub mod multiwin;
pub mod panelbar;
mod share_qr;
pub mod sharing;
mod side_panel;
pub mod sidebar;
pub mod state;
pub mod storage;
mod storage_view;
pub mod theme;
#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
mod tray;
pub mod ui;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod update_ui;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod updater;
pub mod views;
pub mod worker;
pub mod workspace;

use rune::{App, AppSpec, Tx, Waker};

pub use state::{AppState, Conn, Source, Tab, ViewData};
pub use ui::view;

fn setup(s: &mut AppState, waker: Waker) {
    s.set_waker(waker);
}

fn poll(s: &mut AppState, now: f64, tx: &mut Tx) -> bool {
    let changed = s.pump()
        | mobile::sync_storage_access(s, now)
        | mobile::sync_qr_scan(s, tx)
        | s.poll_storage();
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    s.sync_tray();
    s.pace(now, changed, tx);
    if !s.is_mobile() {
        // Wake idle windows so they can reconcile sharing with other processes.
        tx.wake_after(state::OTHERS_EVERY);
    }
    if let Some(after) = s.storage_wake_after() {
        tx.wake_after(after);
    }
    if let Some(after) = s.cleanup_wake_after() {
        tx.wake_after(after);
    }
    mobile::sync_appearance(s);
    if s.should_quit() {
        // a torn-off window closes when its last tab has left
        tx.quit();
    }
    changed
}

/// The app quits: stop every sharing service, so no `filedeckd` stays behind.
fn on_quit(s: &mut AppState, _tx: &mut Tx) {
    s.shutdown_sharing();
}

fn placement(s: &mut AppState, p: rune::WindowPlacement, _tx: &mut Tx) -> bool {
    s.set_placement(p.content_position, p.content_size, p.scale);
    false
}

/// The window spec shared by the desktop, Android and iOS hosts.
pub fn app_spec(size: (f32, f32)) -> AppSpec<AppState> {
    AppSpec {
        min_size: Some((320.0, 480.0)),
        setup: Some(setup),
        poll: Some(poll),
        on_key: Some(mobile::on_key),
        ..AppSpec::new("FileDeck", size, AppState::live, view)
    }
}

pub fn start() {
    fd_keystore::ensure_linked();
    let mut app = App::new(app_spec((960.0, 680.0))).on_quit(on_quit);
    // other windows read this window's place from the registry
    app = app.on_placement(placement);
    if let Some((x, y)) = multiwin::launch().window_pos {
        app = app.window_options(rune::WindowOptions {
            position: Some((x, y)),
            ..rune::WindowOptions::default()
        });
    }
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    if !rune::is_headless() {
        let handle = app.handle();
        app = app.init(move || {
            let mut s = AppState::live();
            s.tray = Some(tray::SharingTray::new(handle));
            s
        });
    }
    app.run();
}

#[cfg(target_os = "android")]
rune::android_main!(start);

#[cfg(test)]
mod audit_a5_tests;
#[cfg(test)]
mod audit_regression_tests;
#[cfg(test)]
mod layout_tests;
#[cfg(test)]
mod parity_tests;
#[cfg(all(test, not(target_os = "ios")))]
mod share_qr_tests;
#[cfg(test)]
mod sharing_tests;
#[cfg(test)]
mod shots_tests;
#[cfg(test)]
mod storage_tests;
#[cfg(test)]
mod tests;
#[cfg(all(test, not(any(target_os = "android", target_os = "ios"))))]
mod update_tests;
