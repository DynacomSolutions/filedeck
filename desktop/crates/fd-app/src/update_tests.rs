//! Tests of the update state, the banner and Settings, About. The network and the install are
//! fakes: no test downloads or installs anything.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::{fs, sync::Arc};

use rune::{Env, Runtime};

use crate::local::Control;
use crate::state::{Banner, UpdateStatus};
use crate::updater::{Package, Stage, UpdateInfo, Updater};
use crate::{AppState, Tab, view};

fn info(version: &str, installable: bool) -> UpdateInfo {
    UpdateInfo {
        version: version.to_owned(),
        tag: format!("desktop-v{version}"),
        page_url: Some("https://github.com/DynacomSolutions/filedeck/releases".to_owned()),
        package: installable.then(|| Package {
            name: format!("filedeck-{version}-macos-arm64.dmg"),
            tag: format!("desktop-v{version}"),
            url: "https://github.com/x/a.dmg".to_owned(),
            size: 1,
            sha_url: "https://github.com/x/a.dmg.sha256".to_owned(),
        }),
    }
}

/// An updater that answers from a script and counts its calls.
struct Fake {
    check: Mutex<Result<Option<UpdateInfo>, String>>,
    installs: Mutex<Vec<Result<(), String>>>,
    checks: AtomicUsize,
    installed: AtomicUsize,
}

impl Fake {
    fn new(
        check: Result<Option<UpdateInfo>, String>,
        installs: Vec<Result<(), String>>,
    ) -> Arc<Self> {
        Arc::new(Self {
            check: Mutex::new(check),
            installs: Mutex::new(installs),
            checks: AtomicUsize::new(0),
            installed: AtomicUsize::new(0),
        })
    }
}

impl Updater for Fake {
    fn check(&self, _running: &str) -> Result<Option<UpdateInfo>, String> {
        self.checks.fetch_add(1, Ordering::SeqCst);
        self.check.lock().map(|g| g.clone()).unwrap_or(Ok(None))
    }

    fn install(&self, _info: &UpdateInfo, stage: &mut dyn FnMut(Stage)) -> Result<(), String> {
        self.installed.fetch_add(1, Ordering::SeqCst);
        stage(Stage::Downloading);
        stage(Stage::Verifying);
        stage(Stage::Installing);
        match self.installs.lock() {
            Ok(mut g) if !g.is_empty() => g.remove(0),
            _ => Ok(()),
        }
    }
}

fn app(fake: &Arc<Fake>) -> AppState {
    let mut s = AppState::demo();
    s.set_updater(fake.clone());
    s
}

fn runtime(s: AppState) -> Runtime<AppState> {
    let size = (1280.0, 800.0);
    let mut rt = Runtime::new(s, view, size, Env::new(true, 1.0));
    rt.frame(0.0);
    rt.frame(1.0 / 60.0);
    rt
}

fn tap(rt: &mut Runtime<AppState>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("{key} missing"));
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
}

// ---- state ----

#[test]
fn a_quiet_check_that_finds_nothing_shows_nothing() {
    let fake = Fake::new(Ok(None), vec![]);
    let mut s = app(&fake);
    s.check_for_updates(false);
    assert_eq!(s.update.status, UpdateStatus::UpToDate);
    assert_eq!(s.update_banner(), None);
    assert_eq!(s.update_text(), "Up to date");
    assert_eq!(fake.checks.load(Ordering::SeqCst), 1);
}

#[test]
fn a_quiet_check_that_fails_shows_no_banner_but_settings_say_why() {
    let fake = Fake::new(Err("Network error: offline".to_owned()), vec![]);
    let mut s = app(&fake);
    s.check_for_updates(false);
    assert_eq!(s.update_banner(), None);
    assert_eq!(s.update_text(), "Network error: offline");
}

#[test]
fn every_window_has_the_real_updater_but_only_the_first_checks_at_start() {
    // a torn-off window: the updater is set, nothing is asked at start
    let fake = Fake::new(Ok(Some(info("0.10.9", true))), vec![]);
    let mut second = AppState::demo();
    second.start_updates(fake.clone(), false);
    assert_eq!(fake.checks.load(Ordering::SeqCst), 0);
    assert_eq!(second.update.status, UpdateStatus::Unchecked);
    // Settings, About asks by hand and gets the real answer, not a false "Up to date"
    second.check_for_updates(true);
    assert_eq!(fake.checks.load(Ordering::SeqCst), 1);
    assert!(matches!(second.update.status, UpdateStatus::Available(_)));
    // the first window checks once at start
    let first_fake = Fake::new(Ok(None), vec![]);
    let mut first = AppState::demo();
    first.start_updates(first_fake.clone(), true);
    assert_eq!(first_fake.checks.load(Ordering::SeqCst), 1);
    assert_eq!(first.update.status, UpdateStatus::UpToDate);
}

#[test]
fn a_manual_check_that_fails_shows_a_banner_with_retry() {
    let fake = Fake::new(Err("offline".to_owned()), vec![]);
    let mut s = app(&fake);
    s.check_for_updates(true);
    assert_eq!(
        s.update_banner(),
        Some(Banner::Failed {
            message: "offline".to_owned(),
            can_retry: true
        })
    );
    // the network comes back: Retry checks again
    if let Ok(mut g) = fake.check.lock() {
        *g = Ok(Some(info("0.10.9", true)));
    }
    s.retry_update();
    assert_eq!(fake.checks.load(Ordering::SeqCst), 2);
    assert!(matches!(s.update_banner(), Some(Banner::Available(_))));
}

#[test]
fn a_newer_release_shows_a_banner_until_the_user_dismisses_it() {
    let fake = Fake::new(Ok(Some(info("0.10.9", true))), vec![]);
    let mut s = app(&fake);
    s.check_for_updates(false);
    assert_eq!(s.update_text(), "FileDeck 0.10.9 is available");
    assert!(matches!(s.update_banner(), Some(Banner::Available(i)) if i.version == "0.10.9"));
    s.dismiss_update();
    assert_eq!(s.update_banner(), None);
    // Settings still offers it
    assert!(matches!(s.update.status, UpdateStatus::Available(_)));
    // another quiet check of the same version keeps it hidden
    s.check_for_updates(false);
    assert_eq!(s.update_banner(), None);
    // a manual check shows it again
    s.check_for_updates(true);
    assert!(matches!(s.update_banner(), Some(Banner::Available(_))));
}

#[test]
fn a_dismissed_version_does_not_hide_a_newer_one() {
    let fake = Fake::new(Ok(Some(info("0.10.9", true))), vec![]);
    let mut s = app(&fake);
    s.check_for_updates(false);
    s.dismiss_update();
    if let Ok(mut g) = fake.check.lock() {
        *g = Ok(Some(info("0.11.0", true)));
    }
    s.check_for_updates(false);
    assert!(matches!(s.update_banner(), Some(Banner::Available(i)) if i.version == "0.11.0"));
}

#[test]
fn update_now_walks_the_stages_and_asks_the_app_to_quit() {
    let fake = Fake::new(Ok(Some(info("0.10.9", true))), vec![Ok(())]);
    let mut s = app(&fake);
    s.check_for_updates(false);
    assert!(!s.should_quit());
    s.start_update();
    assert_eq!(fake.installed.load(Ordering::SeqCst), 1);
    assert!(matches!(
        s.update.status,
        UpdateStatus::Working(_, Stage::Installing)
    ));
    assert_eq!(s.update_banner(), Some(Banner::Working(Stage::Installing)));
    assert_eq!(s.update_text(), "Installing and restarting...");
    assert!(s.should_quit());
}

#[test]
fn the_stage_texts_are_the_agreed_ones() {
    assert_eq!(AppState::stage_text(Stage::Downloading), "Downloading...");
    assert_eq!(
        AppState::stage_text(Stage::Verifying),
        "Verifying SHA-256..."
    );
    assert_eq!(
        AppState::stage_text(Stage::Installing),
        "Installing and restarting..."
    );
}

#[test]
fn a_failed_install_shows_the_error_and_retry_installs_again() {
    let fake = Fake::new(
        Ok(Some(info("0.10.9", true))),
        vec![
            Err("The download does not match its SHA-256 checksum. It was deleted.".to_owned()),
            Ok(()),
        ],
    );
    let mut s = app(&fake);
    s.check_for_updates(false);
    s.start_update();
    assert!(!s.should_quit());
    assert!(matches!(
        s.update_banner(),
        Some(Banner::Failed { can_retry: true, ref message }) if message.contains("SHA-256")
    ));
    s.retry_update();
    assert_eq!(fake.installed.load(Ordering::SeqCst), 2);
    assert!(s.should_quit());
}

#[test]
fn dismissing_a_failed_install_goes_back_to_the_offer_without_a_banner() {
    let fake = Fake::new(
        Ok(Some(info("0.10.9", true))),
        vec![Err("disk full".to_owned())],
    );
    let mut s = app(&fake);
    s.check_for_updates(false);
    s.start_update();
    s.dismiss_update();
    assert_eq!(s.update_banner(), None);
    assert!(matches!(s.update.status, UpdateStatus::Available(_)));
    // Settings can still start it
    s.start_update();
    assert_eq!(fake.installed.load(Ordering::SeqCst), 2);
}

#[test]
fn a_release_without_a_package_offers_no_install() {
    let fake = Fake::new(Ok(Some(info("0.10.9", false))), vec![]);
    let mut s = app(&fake);
    s.check_for_updates(false);
    assert!(matches!(s.update_banner(), Some(Banner::Available(i)) if !i.can_install()));
    s.start_update();
    assert_eq!(fake.installed.load(Ordering::SeqCst), 0);
    assert!(matches!(
        s.update_banner(),
        Some(Banner::Failed {
            can_retry: false,
            ..
        })
    ));
}

#[test]
fn nothing_happens_without_an_offer() {
    let fake = Fake::new(Ok(None), vec![]);
    let mut s = app(&fake);
    s.start_update();
    s.retry_update();
    s.dismiss_update();
    assert_eq!(s.update.status, UpdateStatus::Unchecked);
    assert_eq!(fake.installed.load(Ordering::SeqCst), 0);
    assert_eq!(s.update_text(), "Not checked yet");
}

#[test]
fn a_second_check_is_ignored_while_one_runs() {
    let fake = Fake::new(Ok(None), vec![]);
    let mut s = app(&fake);
    s.update.status = UpdateStatus::Checking;
    s.check_for_updates(true);
    assert_eq!(fake.checks.load(Ordering::SeqCst), 0);
    assert!(s.update.manual);
    s.update.status = UpdateStatus::Working(info("0.10.9", true), Stage::Downloading);
    s.check_for_updates(true);
    assert_eq!(fake.checks.load(Ordering::SeqCst), 0);
}

#[test]
fn a_late_check_answer_never_overwrites_an_install() {
    let fake = Fake::new(Ok(None), vec![]);
    let mut s = app(&fake);
    s.update.status = UpdateStatus::Working(info("0.10.9", true), Stage::Verifying);
    s.apply(crate::worker::Response {
        generation: 0,
        view: 0,
        payload: crate::worker::Payload::UpdateChecked(Ok(None)),
    });
    assert!(matches!(s.update.status, UpdateStatus::Working(..)));
}

#[test]
fn a_phone_never_checks_and_never_shows_a_banner() {
    let fake = Fake::new(Ok(Some(info("0.10.9", true))), vec![]);
    let mut s = app(&fake);
    s.control = Control::None;
    s.check_for_updates(true);
    assert_eq!(fake.checks.load(Ordering::SeqCst), 0);
    assert_eq!(s.update_banner(), None);
    s.update.status = UpdateStatus::Available(info("0.10.9", true));
    assert_eq!(s.update_banner(), None);
    s.start_update();
    assert_eq!(fake.installed.load(Ordering::SeqCst), 0);
}

// ---- the views ----

#[test]
fn the_banner_shows_the_version_and_both_buttons_and_dismiss_hides_it() {
    let fake = Fake::new(Ok(Some(info("0.10.9", true))), vec![]);
    let mut s = app(&fake);
    s.check_for_updates(false);
    let mut rt = runtime(s);
    assert!(rt.find("update-banner").is_some());
    assert!(rt.find("btn-update-now").is_some());
    assert!(rt.find("btn-update-dismiss").is_some());
    tap(&mut rt, "btn-update-dismiss");
    assert!(rt.find("update-banner").is_none());
    assert!(rt.state.update.dismissed.as_deref() == Some("0.10.9"));
}

#[test]
fn pressing_update_now_starts_the_install() {
    let fake = Fake::new(Ok(Some(info("0.10.9", true))), vec![Ok(())]);
    let mut s = app(&fake);
    s.check_for_updates(false);
    let mut rt = runtime(s);
    tap(&mut rt, "btn-update-now");
    assert_eq!(fake.installed.load(Ordering::SeqCst), 1);
    assert!(rt.state.should_quit());
    // while it runs no button is offered
    assert!(rt.find("btn-update-now").is_none());
    assert!(rt.find("btn-update-dismiss").is_none());
}

#[test]
fn a_failed_install_shows_retry_and_dismiss_in_the_banner() {
    let fake = Fake::new(
        Ok(Some(info("0.10.9", true))),
        vec![Err("disk full".to_owned()), Ok(())],
    );
    let mut s = app(&fake);
    s.check_for_updates(false);
    s.start_update();
    let mut rt = runtime(s);
    assert!(rt.find("btn-update-retry").is_some());
    assert!(rt.find("btn-update-dismiss").is_some());
    assert!(rt.find("btn-update-now").is_none());
    tap(&mut rt, "btn-update-retry");
    assert_eq!(fake.installed.load(Ordering::SeqCst), 2);
}

#[test]
fn a_release_without_a_package_has_no_update_now_button() {
    let fake = Fake::new(Ok(Some(info("0.10.9", false))), vec![]);
    let mut s = app(&fake);
    s.check_for_updates(false);
    let rt = runtime(s);
    assert!(rt.find("update-banner").is_some());
    assert!(rt.find("btn-update-now").is_none());
    assert!(rt.find("btn-update-dismiss").is_some());
}

#[test]
fn no_banner_shows_when_there_is_nothing_to_say() {
    let fake = Fake::new(Ok(None), vec![]);
    let mut s = app(&fake);
    s.check_for_updates(false);
    assert!(runtime(s).find("update-banner").is_none());
}

#[test]
fn a_phone_view_has_no_banner() {
    let fake = Fake::new(Ok(Some(info("0.10.9", true))), vec![]);
    let mut s = app(&fake);
    s.update.status = UpdateStatus::Available(info("0.10.9", true));
    s.control = Control::None;
    let mut rt = Runtime::new(s, view, (360.0, 800.0), Env::new(true, 1.0));
    rt.frame(0.0);
    assert!(rt.find("update-banner").is_none());
}

#[test]
fn settings_about_shows_the_status_and_the_check_button() {
    let fake = Fake::new(Ok(None), vec![]);
    let mut s = app(&fake);
    s.set_tab(Tab::Settings);
    let mut rt = runtime(s);
    assert!(rt.find("update-status").is_some());
    assert!(rt.find("btn-update-check").is_some());
    tap(&mut rt, "btn-update-check");
    assert_eq!(fake.checks.load(Ordering::SeqCst), 1);
    assert_eq!(rt.state.update_text(), "Up to date");
}

#[test]
fn settings_about_offers_update_now_for_a_newer_release() {
    let fake = Fake::new(Ok(Some(info("0.10.9", true))), vec![Ok(())]);
    let mut s = app(&fake);
    s.check_for_updates(false);
    s.dismiss_update();
    s.set_tab(Tab::Settings);
    let mut rt = runtime(s);
    assert!(rt.find("update-banner").is_none());
    assert!(rt.find("btn-update-now").is_some());
    assert!(rt.find("btn-update-check").is_none());
    tap(&mut rt, "btn-update-now");
    assert_eq!(fake.installed.load(Ordering::SeqCst), 1);
}

#[test]
fn a_manual_check_keeps_the_settings_panel_and_about_card_in_place() {
    let fake = Fake::new(Ok(None), vec![]);
    let mut s = app(&fake);
    s.set_tab(Tab::Settings);
    let before = runtime(s);
    let panel = format!("panel-{}", before.state.ws.focus);

    // The inline test worker finishes immediately. Render the in-flight state explicitly.
    let mut s = app(&fake);
    s.update.status = UpdateStatus::Checking;
    s.update.manual = true;
    s.set_tab(Tab::Settings);
    let during = runtime(s);
    let rect = |rt: &Runtime<AppState>, key: &str| {
        rt.elements()
            .iter()
            .find(|e| e.key.as_deref() == Some(key) && !e.exiting)
            .unwrap_or_else(|| panic!("{key} missing"))
            .rect
    };

    assert_eq!(rect(&before, &panel), rect(&during, &panel));
    assert_eq!(rect(&before, "card-about"), rect(&during, "card-about"));
    assert_eq!(during.state.update_text(), "Checking...");
    assert!(during.find("update-status").is_some());
    assert!(during.find("update-banner").is_none());
    assert!(during.find("btn-update-check").is_none());
    assert!(during.find("btn-update-now").is_none());
}

#[test]
fn a_phone_about_has_no_update_block() {
    let fake = Fake::new(Ok(None), vec![]);
    let mut s = app(&fake);
    s.control = Control::None;
    s.set_tab(Tab::Settings);
    let mut rt = Runtime::new(s, view, (360.0, 800.0), Env::new(true, 1.0));
    rt.frame(0.0);
    assert!(rt.find("update-status").is_none());
    assert!(rt.find("btn-update-check").is_none());
}

#[test]
fn the_update_code_is_desktop_only() {
    let lib = include_str!("lib.rs");
    for module in ["update_ui", "updater"] {
        let at = lib
            .find(&format!("pub mod {module};"))
            .unwrap_or(usize::MAX);
        assert!(at != usize::MAX, "{module}");
        let before = &lib[..at];
        assert!(
            before
                .trim_end()
                .ends_with(r#"#[cfg(not(any(target_os = "android", target_os = "ios")))]"#),
            "{module} is not gated"
        );
    }
}

// ---- screenshots ----

fn shot(dir: &Path, home: &Path, dark: bool, name: &str, setup: impl Fn(&mut AppState)) {
    let theme = if dark { "dark" } else { "light" };
    let mut s = crate::shots_tests::state(home, false, dark);
    setup(&mut s);
    let size = (1280.0_f32, 800.0_f32);
    let rt = Runtime::new(s, view, size, Env::new(true, 1.0));
    crate::shots_tests::write(dir, &format!("updater-{theme}-{name}"), rt, size);
}

/// Set `FD_UPDATER_SHOTS=<dir>` to write the PNGs of the update banner and Settings, About.
#[test]
fn render_updater_screenshots() {
    let Some(dir) = std::env::var_os("FD_UPDATER_SHOTS") else {
        return;
    };
    let dir = PathBuf::from(dir);
    let _ = fs::create_dir_all(&dir);
    let home = crate::shots_tests::fixture(&dir);
    let offer = || info("0.10.9", true);
    for dark in [true, false] {
        shot(&dir, &home, dark, "banner-available", |s| {
            s.update.status = UpdateStatus::Available(offer());
        });
        shot(&dir, &home, dark, "banner-downloading", |s| {
            s.update.status = UpdateStatus::Working(offer(), Stage::Downloading);
        });
        shot(&dir, &home, dark, "banner-verifying", |s| {
            s.update.status = UpdateStatus::Working(offer(), Stage::Verifying);
        });
        shot(&dir, &home, dark, "banner-installing", |s| {
            s.update.status = UpdateStatus::Working(offer(), Stage::Installing);
        });
        shot(&dir, &home, dark, "banner-error", |s| {
            s.update.status = UpdateStatus::Failed {
                message: "The download does not match its SHA-256 checksum. It was deleted."
                    .to_owned(),
                info: Some(offer()),
            };
        });
        shot(&dir, &home, dark, "banner-manual", |s| {
            s.update.status = UpdateStatus::Available(info("0.10.9", false));
        });
        shot(&dir, &home, dark, "about-available", |s| {
            s.update.status = UpdateStatus::Available(offer());
            s.update.dismissed = Some("0.10.9".to_owned());
            s.set_tab(Tab::Settings);
        });
        shot(&dir, &home, dark, "about-up-to-date", |s| {
            s.update.status = UpdateStatus::UpToDate;
            s.set_tab(Tab::Settings);
        });
        shot(&dir, &home, dark, "about-checking", |s| {
            s.update.status = UpdateStatus::Checking;
            s.update.manual = true;
            s.set_tab(Tab::Settings);
        });
    }
    let _ = fs::remove_dir_all(dir.join("home-fixture"));
}
