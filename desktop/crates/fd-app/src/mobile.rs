//! What only a phone needs: the Back button, frame pacing and the system bar style.
//!
//! The Rune Android host draws a frame only when something asks for one. These parts keep
//! asking for a short time after a launch or a change, so a result that arrives off the
//! input path still reaches the screen, and they tell the Android shell which bar icons to use.

use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::time::Duration;

use rune::{Key, KeyEvent, Tx};

use crate::config::{DirEnv, config_dir};
use crate::local::Control;
use crate::state::{AppState, Tab};

/// Seconds that frames keep coming after the app starts, for the first picture.
pub const LAUNCH_SECS: f64 = 2.0;
/// Seconds that frames keep coming after a change, for the transition that it starts.
pub const SETTLE_SECS: f64 = 1.5;

/// Decides when the poll hook must ask for the next frame.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Pacing {
    awake_until: f64,
    print: u64,
}

impl Default for Pacing {
    fn default() -> Self {
        Self {
            awake_until: LAUNCH_SECS,
            print: 0,
        }
    }
}

impl Pacing {
    /// Records one poll at `now`. `print` stands for what the screen shows and `changed` is
    /// true when a worker result arrived. True while the next frame must be asked for.
    pub fn step(&mut self, now: f64, print: u64, changed: bool) -> bool {
        if changed || print != self.print {
            self.print = print;
            self.awake_until = self.awake_until.max(now + SETTLE_SECS);
        }
        now < self.awake_until
    }
}

impl AppState {
    /// True on a device with no daemon control, a phone or a tablet.
    pub fn is_mobile(&self) -> bool {
        self.control == Control::None
    }

    /// One press of the system Back button. Closes open panels before navigating.
    /// Returns false at the top of Browse so the system can leave the app.
    pub fn back(&mut self) -> bool {
        if self.pending_http_confirm.is_some() {
            self.cancel_http_warning();
            return true;
        }
        if self.sign_in_server.is_some() {
            self.cancel_sign_in();
            return true;
        }
        if self.cur().cleanup_confirm_open {
            self.cancel_cleanup_confirm();
            return true;
        }
        if self.drawer_open {
            self.drawer_open = false;
            return true;
        }
        if self.panel_menu.take().is_some() {
            return true;
        }
        if self.settings_menu_open {
            self.settings_menu_open = false;
            return true;
        }
        if self.confirm_remove.take().is_some() {
            return true;
        }
        if self.cur().share_panel.is_some() {
            self.close_share_panel();
            return true;
        }
        if self.tab() == Tab::Browse && self.cur().visible_pane() != crate::state::Pane::None {
            self.close_pane();
            return true;
        }
        match self.tab() {
            Tab::AddServer => self.cancel_add_server(),
            Tab::Browse if !self.at_top() => self.go_up(),
            Tab::Browse => return false,
            _ => self.set_tab(Tab::Browse),
        }
        true
    }

    /// Asks the runtime for the next frame while a launch or a change is still settling.
    /// Desktop hosts draw on their own, so only a phone asks.
    pub fn pace(&mut self, now: f64, changed: bool, tx: &mut Tx) {
        if !self.is_mobile() {
            return;
        }
        let print = self.screen_print();
        if self.pacing.step(now, print, changed) {
            tx.wake_after(Duration::ZERO);
        }
    }

    /// A hash of what decides the picture, to see that it changed.
    fn screen_print(&self) -> u64 {
        let mut h = DefaultHasher::new();
        (self.tab() as u8).hash(&mut h);
        self.cur_id().hash(&mut h);
        self.ws.panels.len().hash(&mut h);
        self.status_message.hash(&mut h);
        self.last_error.hash(&mut h);
        self.form_error.hash(&mut h);
        self.any_busy().hash(&mut h);
        self.config.servers.len().hash(&mut h);
        self.dark_override.hash(&mut h);
        self.storage_access.hash(&mut h);
        self.panel_menu.hash(&mut h);
        self.compare.hash(&mut h);
        self.drag.is_some().hash(&mut h);
        self.sign_in_server.is_some().hash(&mut h);
        self.pending_http_confirm.is_some().hash(&mut h);
        self.active_view_as().is_some().hash(&mut h);
        self.cur().cleanup_confirm_open.hash(&mut h);
        self.cur().current_path.hash(&mut h);
        h.finish()
    }
}

/// The Back key of Android reaches the app as Escape. A phone handles it as Back. A desktop
/// leaves Escape alone.
pub fn on_key(s: &mut AppState, key: &KeyEvent, _tx: &mut Tx) -> bool {
    if s.tab() == Tab::Browse
        && key.key == Key::Enter
        && key.mods.alt
        && !key.mods.ctrl
        && !key.mods.cmd
    {
        s.toggle_pane(crate::state::Pane::Properties);
        return true;
    }
    s.is_mobile() && key.key == Key::Escape && s.back()
}

/// The file that tells the Android shell the effective theme.
const APPEARANCE_FILE: &str = "appearance";

/// The text of the appearance file for a theme.
pub fn appearance_text(dark: bool) -> &'static str {
    if dark { "dark" } else { "light" }
}

/// Writes the effective theme next to the settings file, where `FileDeckActivity` reads it
/// to choose light or dark system bar icons. Returns the path written.
pub fn publish_appearance(dir: &Path, dark: bool) -> std::io::Result<PathBuf> {
    std::fs::create_dir_all(dir)?;
    let path = dir.join(APPEARANCE_FILE);
    let text = appearance_text(dark);
    if std::fs::read_to_string(&path).ok().as_deref() != Some(text) {
        // write a new file and rename it, so a reader never sees half a word
        let tmp = dir.join("appearance.tmp");
        std::fs::write(&tmp, text)?;
        std::fs::rename(&tmp, &path)?;
    }
    Ok(path)
}

/// Publishes the theme the view drew last, once for each change, on Android only.
pub fn sync_appearance(s: &mut AppState) {
    if !cfg!(target_os = "android") {
        return;
    }
    let Some(dark) = s.drawn_dark() else {
        return;
    };
    if s.appearance_sent == Some(dark) {
        return;
    }
    if let Some(dir) = config_dir(&DirEnv::system())
        && publish_appearance(&dir, dark).is_ok()
    {
        s.appearance_sent = Some(dark);
    }
}

/// The file where `FileDeckActivity` says whether the app has "All files access".
const STORAGE_ACCESS_FILE: &str = "storage_access";
/// The file that the app creates to ask `FileDeckActivity` to open the Settings page for it.
const REQUEST_STORAGE_ACCESS_FILE: &str = "request_storage_access";
/// Seconds between two reads of the access file, so a change made in Settings shows soon.
const STORAGE_POLL_SECS: f64 = 1.0;

/// Whether this app may read the whole shared storage of an Android phone.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum StorageAccess {
    /// The shell has not said yet, or this is not a phone.
    #[default]
    Unknown,
    Granted,
    Denied,
}

impl StorageAccess {
    /// Reads the text of the access file.
    pub fn parse(text: &str) -> Self {
        match text.trim() {
            "granted" => Self::Granted,
            "denied" => Self::Denied,
            _ => Self::Unknown,
        }
    }
}

/// Reads the access file in `dir`. A missing file means that the shell has not said.
pub fn read_storage_access(dir: &Path) -> StorageAccess {
    std::fs::read_to_string(dir.join(STORAGE_ACCESS_FILE))
        .map(|t| StorageAccess::parse(&t))
        .unwrap_or_default()
}

/// Creates the request file in `dir`. `FileDeckActivity` deletes it and opens Settings.
pub fn request_storage_access(dir: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    std::fs::write(dir.join(REQUEST_STORAGE_ACCESS_FILE), b"1")
}

impl AppState {
    /// True when Browse, Sizes and Cleanup of this device show the banner for the missing
    /// "All files access" permission.
    pub fn storage_banner(&self) -> bool {
        self.storage_access == StorageAccess::Denied && self.is_local_view()
    }

    /// The Grant access button: asks the Android shell to open the Settings page.
    pub fn grant_storage_access(&mut self) {
        if !cfg!(target_os = "android") {
            return;
        }
        if let Some(dir) = config_dir(&DirEnv::system())
            && request_storage_access(&dir).is_err()
        {
            self.last_error = Some("Could not open the access settings".to_owned());
        }
    }

    /// Records what the shell says. Returns true when the state changed, and reloads the folder
    /// when access moves from denied to granted.
    pub fn set_storage_access(&mut self, now: StorageAccess) -> bool {
        let before = std::mem::replace(&mut self.storage_access, now);
        if before == now {
            return false;
        }
        if now == StorageAccess::Granted {
            self.reload_local_views();
        }
        true
    }
}

/// Reads the access file about once a second, on Android only. Returns true when the state
/// changed so the host redraws and arms pacing without waiting for a touch.
pub fn sync_storage_access(s: &mut AppState, now: f64) -> bool {
    if !cfg!(target_os = "android") {
        return false;
    }
    if s.storage_polled
        .is_some_and(|t| now - t < STORAGE_POLL_SECS && now >= t)
    {
        return false;
    }
    s.storage_polled = Some(now);
    if let Some(dir) = config_dir(&DirEnv::system()) {
        let read = read_storage_access(&dir);
        return s.set_storage_access(read);
    }
    false
}

/// The file that the app creates to ask `FileDeckActivity` to open the live camera QR scanner.
const REQUEST_QR_SCAN_FILE: &str = "request_qr_scan";
/// The file where `FileDeckActivity` writes the live camera QR scanner outcome.
const QR_SCAN_RESULT_FILE: &str = "qr_scan_result";

/// Outcome written by `FileDeckActivity` after `QrScanActivity` finishes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QrScanReply {
    Code { serial: u64, value: String },
    Photo { serial: u64 },
    Cancelled { serial: u64 },
    Error { serial: u64, message: String },
}

impl QrScanReply {
    pub fn serial(&self) -> u64 {
        match self {
            Self::Code { serial, .. }
            | Self::Photo { serial }
            | Self::Cancelled { serial }
            | Self::Error { serial, .. } => *serial,
        }
    }
}

/// Requests the Android shell to launch the live camera QR scanner for `serial`.
pub fn request_qr_scan(dir: &Path, serial: u64) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let _ = std::fs::remove_file(dir.join(QR_SCAN_RESULT_FILE));
    let tmp = dir.join("request_qr_scan.tmp");
    std::fs::write(&tmp, serial.to_string())?;
    std::fs::rename(&tmp, dir.join(REQUEST_QR_SCAN_FILE))
}

/// Parses a `qr_scan_result` file written by `FileDeckActivity` (`<serial>\n<kind>\n<payload>`).
pub fn parse_qr_scan_result(text: &str) -> Option<QrScanReply> {
    let mut lines = text.splitn(3, '\n');
    let serial = lines.next()?.trim().parse::<u64>().ok()?;
    let kind = lines.next()?.trim();
    let payload = lines.next().unwrap_or("").trim();
    match kind {
        "code" => Some(QrScanReply::Code {
            serial,
            value: payload.to_owned(),
        }),
        "photo" => Some(QrScanReply::Photo { serial }),
        "cancel" => Some(QrScanReply::Cancelled { serial }),
        "error" => Some(QrScanReply::Error {
            serial,
            message: if payload.is_empty() {
                "Could not scan QR code.".to_owned()
            } else {
                payload.to_owned()
            },
        }),
        _ => None,
    }
}

/// Reads and removes `qr_scan_result` in `dir`, returning any completed reply.
pub fn take_qr_scan_result(dir: &Path) -> Option<QrScanReply> {
    let path = dir.join(QR_SCAN_RESULT_FILE);
    let text = std::fs::read_to_string(&path).ok()?;
    let _ = std::fs::remove_file(&path);
    parse_qr_scan_result(&text)
}

/// Checks for a completed Android live QR scan reply while a scan is active.
pub fn sync_qr_scan(s: &mut AppState, tx: &mut Tx) -> bool {
    if !cfg!(target_os = "android") || !s.has_active_qr_scan() {
        return false;
    }
    let Some(dir) = config_dir(&DirEnv::system()) else {
        return false;
    };
    let Some(reply) = take_qr_scan_result(&dir) else {
        return false;
    };
    s.apply_android_qr_reply(reply, tx);
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn phone() -> AppState {
        let mut s = AppState::demo();
        s.control = Control::None;
        s
    }

    #[test]
    fn back_closes_the_add_server_form_then_returns_to_browse_and_leaves() {
        let mut s = phone();
        s.open_add_server();
        assert_eq!(s.tab(), Tab::AddServer);
        assert!(s.back(), "the form closes");
        assert_eq!(s.tab(), Tab::Devices);
        assert!(s.back(), "Devices returns to Browse");
        assert_eq!(s.tab(), Tab::Browse);
        assert!(!s.back(), "Browse at the top lets the app leave");
        assert_eq!(s.tab(), Tab::Browse);
    }

    #[test]
    fn back_goes_up_one_folder_at_a_time_then_leaves() {
        let mut s = phone();
        s.select_node("laptop".to_owned());
        s.open_dir("/a/b".to_owned());
        assert_eq!(s.tab(), Tab::Browse);
        assert!(s.back());
        assert_eq!(
            (s.tab(), s.cur().current_path.as_str()),
            (Tab::Browse, "/a")
        );
        assert!(s.back());
        assert_eq!((s.tab(), s.cur().current_path.as_str()), (Tab::Browse, "/"));
        assert!(!s.back(), "the top of a node leaves the app");
        assert_eq!(s.tab(), Tab::Browse);
    }

    #[test]
    fn back_stops_climbing_at_the_home_folder_of_this_device() {
        let home = std::env::temp_dir().join(format!("fd-back-{}", std::process::id()));
        let _ = std::fs::create_dir_all(home.join("sub"));
        let mut s = phone();
        s.set_local_home(&home.display().to_string());
        s.open_dir(home.join("sub").display().to_string());
        assert!(s.back(), "one folder up");
        assert_eq!(s.cur().current_path, home.display().to_string());
        assert!(!s.back(), "home is the top, not the file system root");
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn back_from_the_other_views_returns_to_browse() {
        for tab in [
            Tab::Sizes,
            Tab::Pressure,
            Tab::Cleanup,
            Tab::Devices,
            Tab::Settings,
        ] {
            let mut s = phone();
            s.set_tab(tab);
            assert!(s.back(), "{tab:?}");
            assert_eq!(s.tab(), Tab::Browse);
        }
    }

    #[test]
    fn back_closes_an_open_drawer_or_menu_before_it_moves() {
        let mut s = phone();
        s.set_tab(Tab::Settings);
        s.panel_menu = Some((0, crate::state::PanelMenu::New));
        s.drawer_open = true;
        assert!(s.back());
        assert!(!s.drawer_open, "the drawer closed first");
        assert!(s.back());
        assert_eq!(s.tab(), Tab::Settings, "the menu closed next");
        assert!(s.back());
        assert_eq!(s.tab(), Tab::Browse);
    }

    #[test]
    fn back_closes_share_and_preview_panes_before_navigating() {
        use crate::state::Pane;

        let mut s = phone();
        s.open_share_panel("server-1", None);
        assert!(s.cur().share_panel.as_ref().is_some_and(Result::is_ok));
        assert!(s.back());
        assert!(s.cur().share_panel.is_none());
        assert_eq!(s.tab(), Tab::Devices);

        assert!(s.back());
        assert_eq!(s.tab(), Tab::Browse);
        s.open_dir("/folder".to_owned());
        s.toggle_pane(Pane::Preview);
        assert_eq!(s.cur().visible_pane(), Pane::Preview);
        assert!(s.back());
        assert_eq!(s.cur().visible_pane(), Pane::None);
        assert_eq!(s.cur().current_path, "/folder");
    }

    #[test]
    fn a_launch_keeps_frames_coming_and_then_settles() {
        let mut p = Pacing::default();
        assert!(p.step(0.0, 7, false), "the first picture");
        assert!(p.step(LAUNCH_SECS - 0.1, 7, false));
        assert!(
            !p.step(LAUNCH_SECS + 0.1, 7, false),
            "idle after the launch"
        );
    }

    #[test]
    fn a_change_or_a_worker_result_wakes_the_loop_again() {
        let mut p = Pacing::default();
        assert!(p.step(10.0, 1, false), "the first print counts as a change");
        assert!(!p.step(12.0, 1, false), "no change, no frames");
        assert!(p.step(12.0, 2, false), "the screen changed");
        assert!(p.step(12.0 + SETTLE_SECS - 0.1, 2, false));
        assert!(!p.step(12.0 + SETTLE_SECS + 0.1, 2, false));
        assert!(p.step(20.0, 2, true), "a worker result arrived");
    }

    #[test]
    fn the_screen_print_follows_the_tab() {
        let mut s = phone();
        let a = s.screen_print();
        s.set_tab(Tab::Settings);
        assert_ne!(a, s.screen_print());
    }

    #[test]
    fn the_appearance_file_holds_the_effective_theme() {
        let dir = std::env::temp_dir().join(format!("fd-appearance-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = publish_appearance(&dir, true).unwrap_or_else(|e| panic!("write: {e}"));
        assert_eq!(
            std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read: {e}")),
            "dark"
        );
        publish_appearance(&dir, false).unwrap_or_else(|e| panic!("write: {e}"));
        assert_eq!(
            std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read: {e}")),
            "light"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_access_file_and_the_request_file_follow_the_shell_handshake() {
        let dir = std::env::temp_dir().join(format!("fd-storage-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(read_storage_access(&dir), StorageAccess::Unknown);
        std::fs::create_dir_all(&dir).unwrap_or_else(|e| panic!("dir: {e}"));
        std::fs::write(dir.join("storage_access"), "denied").unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(read_storage_access(&dir), StorageAccess::Denied);
        std::fs::write(dir.join("storage_access"), "granted\n").unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(read_storage_access(&dir), StorageAccess::Granted);
        assert_eq!(StorageAccess::parse("what"), StorageAccess::Unknown);
        request_storage_access(&dir).unwrap_or_else(|e| panic!("request: {e}"));
        assert!(dir.join("request_storage_access").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_banner_needs_a_denied_permission_and_a_local_view() {
        let mut s = phone();
        assert!(!s.storage_banner());
        s.set_storage_access(StorageAccess::Denied);
        assert_eq!(s.is_local_view(), s.storage_banner());
        s.set_storage_access(StorageAccess::Granted);
        assert!(!s.storage_banner());
    }

    #[test]
    fn a_slow_gpu_gets_one_and_a_half_seconds_to_settle() {
        assert!((SETTLE_SECS - 1.5).abs() < f64::EPSILON);
    }

    #[test]
    fn a_desktop_is_not_mobile() {
        let mut s = AppState::demo();
        s.control = Control::Process;
        assert!(!s.is_mobile());
        assert!(phone().is_mobile());
    }

    #[test]
    fn qr_scan_request_and_reply_round_trip() {
        let dir = std::env::temp_dir().join(format!("fd-qr-ipc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        request_qr_scan(&dir, 7).unwrap_or_else(|e| panic!("request: {e}"));
        assert_eq!(
            std::fs::read_to_string(dir.join(REQUEST_QR_SCAN_FILE)).unwrap_or_default(),
            "7"
        );
        assert!(take_qr_scan_result(&dir).is_none());

        std::fs::write(dir.join(QR_SCAN_RESULT_FILE), "7\ncode\nfiledeck://share\n")
            .unwrap_or_else(|e| panic!("write: {e}"));
        assert_eq!(
            take_qr_scan_result(&dir),
            Some(QrScanReply::Code {
                serial: 7,
                value: "filedeck://share".to_owned(),
            })
        );
        assert!(
            !dir.join(QR_SCAN_RESULT_FILE).exists(),
            "reading consumes the reply file"
        );

        assert_eq!(
            parse_qr_scan_result("8\nphoto\n"),
            Some(QrScanReply::Photo { serial: 8 })
        );
        assert_eq!(
            parse_qr_scan_result("9\ncancel\n"),
            Some(QrScanReply::Cancelled { serial: 9 })
        );
        assert_eq!(
            parse_qr_scan_result("10\nerror\nCamera busy\n"),
            Some(QrScanReply::Error {
                serial: 10,
                message: "Camera busy".to_owned(),
            })
        );
        assert_eq!(parse_qr_scan_result("bad"), None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn android_qr_reply_populates_add_server_form_and_handles_cancel() {
        use fd_client::share_link::ShareLink;
        use rune::{Env, Runtime};

        let mut s = phone();
        s.open_add_server();
        let mut rt = Runtime::new(s, crate::view, (390.0, 844.0), Env::new(true, 1.0));
        rt.frame(0.0);

        let tab = rt.state.cur_id();
        let mut tx = Tx::default();
        rt.state.begin_qr_scan(&mut tx);
        let serial = rt.state.qr_scan_serial().unwrap_or(0);
        assert!(rt.state.qr_scan_active(tab));

        let link = ShareLink::new("office", "https://files.example.com", Some("nas"))
            .unwrap_or_else(|e| panic!("link: {e}"));
        rt.state.apply_android_qr_reply(
            QrScanReply::Code {
                serial,
                value: link.encode(),
            },
            &mut tx,
        );
        assert!(!rt.state.qr_scan_active(tab));
        assert_eq!(rt.state.server_name.text, "office");
        assert_eq!(
            rt.state.server_address.text,
            "https://files.example.com/devices/~nas"
        );
        assert!(rt.state.form_error.is_none());

        rt.state.begin_qr_scan(&mut tx);
        let serial2 = rt.state.qr_scan_serial().unwrap_or(0);
        rt.state
            .apply_android_qr_reply(QrScanReply::Cancelled { serial: serial2 }, &mut tx);
        assert!(!rt.state.qr_scan_active(tab));
        assert!(rt.state.form_error.is_none());

        rt.state.begin_qr_scan(&mut tx);
        let serial3 = rt.state.qr_scan_serial().unwrap_or(0);
        rt.state.apply_android_qr_reply(
            QrScanReply::Code {
                serial: serial3,
                value: "not-a-filedeck-qr".to_owned(),
            },
            &mut tx,
        );
        assert!(!rt.state.qr_scan_active(tab));
        assert!(rt.state.form_error.is_some());
    }
}
