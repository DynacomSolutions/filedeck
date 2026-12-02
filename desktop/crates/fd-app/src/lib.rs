//! FileDeck native client built on Rune for macOS, Linux, Windows, Android and iOS.
//!
//! FileDeck works like Syncthing. Each device is a node that runs its own
//! daemon ("This Device") and connects to any number of FileDeck servers that
//! the user adds. The app covers node overview, directory browsing, cached
//! folder sizes (`du`), live disk pressure and cleanup approval (nothing is
//! deleted directly; approved paths become a reversible trash job).
//!
//! No server address is built in. Network and system calls run on a worker
//! thread ([`worker`]), and each tab fetches its data only when it opens.

pub mod config;
pub mod daemon;
pub mod local;
pub mod state;
pub mod theme;
pub mod ui;
pub mod worker;

use rune::{App, AppSpec, Tx, Waker};

pub use state::{AppState, Conn, Source, Tab};
pub use ui::view;

fn setup(s: &mut AppState, waker: Waker) {
    s.set_waker(waker);
}

fn poll(s: &mut AppState, _now: f64, _tx: &mut Tx) -> bool {
    s.pump()
}

/// The window spec shared by the desktop, Android and iOS hosts.
pub fn app_spec(size: (f32, f32)) -> AppSpec<AppState> {
    AppSpec {
        min_size: Some((320.0, 480.0)),
        setup: Some(setup),
        poll: Some(poll),
        ..AppSpec::new("FileDeck", size, AppState::live, view)
    }
}

pub fn start() {
    App::new(app_spec((960.0, 680.0))).run();
}

#[cfg(target_os = "android")]
rune::android_main!(start);

#[cfg(test)]
mod tests;
