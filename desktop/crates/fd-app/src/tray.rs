//! The desktop tray of the process that owns the local sharing daemons.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use rune::{AppHandle, Tray, TrayError, TrayEvent, TrayIcon, TrayItem, TraySpec};

use crate::{AppState, config::ServerConfig, sharing::ShareRun};

const RETRY_DELAYS_SECS: [u64; 4] = [1, 2, 5, 10];
#[cfg(any(windows, test))]
const WINDOWS_REFRESH_INTERVAL: Duration = Duration::from_secs(30);

pub(crate) struct SharingTray {
    app: AppHandle<AppState>,
    state: TrayState<Tray>,
}

fn default_refresh_interval() -> Option<Duration> {
    // Rune's Windows tray window does not receive Explorer's restart broadcast.
    #[cfg(windows)]
    {
        Some(WINDOWS_REFRESH_INTERVAL)
    }
    #[cfg(not(windows))]
    {
        None
    }
}

fn build_tray_spec(menu: &[TrayItem]) -> Result<TraySpec, TrayError> {
    let mark =
        include_str!("../../../../web/public/logo-mark.svg").replace("currentColor", "#3974c8");
    let (width, height, pixels) = rune::image::svg_rgba(mark.as_bytes(), 44)
        .map_err(|e| TrayError::Backend(e.to_string()))?;
    let icon = TrayIcon::rgba(width, height, pixels).template(true);
    Ok(
        TraySpec::new("solutions.dynacom.filedeck", "FileDeck", icon)
            .tooltip("FileDeck daemon running")
            .menu(menu.to_vec()),
    )
}

impl SharingTray {
    pub(crate) fn new(app: AppHandle<AppState>) -> Self {
        Self {
            app,
            state: TrayState::new(default_refresh_interval()),
        }
    }

    pub(crate) fn sync(
        &mut self,
        owner: bool,
        servers: &[ServerConfig],
        runs: &BTreeMap<String, ShareRun>,
    ) {
        self.state
            .sync(owner, servers, runs, Instant::now(), |menu| {
                Self::create_tray(&self.app, menu)
            });
    }

    fn create_tray(app: &AppHandle<AppState>, menu: &[TrayItem]) -> Result<Tray, TrayError> {
        let spec = build_tray_spec(menu)?;
        let app = app.clone();
        Tray::new(spec, move |event| match event {
            TrayEvent::Activate { token: Some(token) } => app.activate(token),
            TrayEvent::Activate { token: None } => app.open(),
            TrayEvent::Menu(id) if id == "open" => app.open(),
            TrayEvent::Menu(id) if id == "quit" => app.quit(),
            _ => {}
        })
    }
}

trait TrayHandle {
    fn set_menu(&self, menu: Vec<TrayItem>);
}

impl TrayHandle for Tray {
    fn set_menu(&self, menu: Vec<TrayItem>) {
        Tray::set_menu(self, menu);
    }
}

struct TrayState<T> {
    tray: Option<T>,
    menu: Vec<TrayItem>,
    refresh_interval: Option<Duration>,
    next_create_at: Option<Instant>,
    retry_index: usize,
}

impl<T: TrayHandle> TrayState<T> {
    fn new(refresh_interval: Option<Duration>) -> Self {
        Self {
            tray: None,
            menu: Vec::new(),
            refresh_interval,
            next_create_at: None,
            retry_index: 0,
        }
    }

    fn sync(
        &mut self,
        owner: bool,
        servers: &[ServerConfig],
        runs: &BTreeMap<String, ShareRun>,
        now: Instant,
        create: impl FnOnce(&[TrayItem]) -> Result<T, TrayError>,
    ) {
        if !should_show(owner, runs) {
            self.tray = None;
            self.menu.clear();
            self.next_create_at = None;
            self.retry_index = 0;
            return;
        }

        if let Some(deadline) = self.next_create_at {
            if now >= deadline {
                self.tray = None;
                self.menu.clear();
            } else if self.tray.is_none() {
                return;
            }
        }

        let menu = sharing_menu(servers, runs);
        if let Some(tray) = &self.tray {
            if menu != self.menu {
                tray.set_menu(menu.clone());
                self.menu = menu;
            }
            return;
        }

        match create(&menu) {
            Ok(tray) => {
                self.tray = Some(tray);
                self.menu = menu;
                self.next_create_at = self.refresh_interval.map(|interval| now + interval);
                self.retry_index = 0;
            }
            Err(e) => {
                eprintln!("filedeck: cannot show the sharing tray: {e}");
                self.next_create_at =
                    Some(now + Duration::from_secs(RETRY_DELAYS_SECS[self.retry_index]));
                self.retry_index = (self.retry_index + 1).min(RETRY_DELAYS_SECS.len() - 1);
            }
        }
    }
}

fn should_show(owner: bool, runs: &BTreeMap<String, ShareRun>) -> bool {
    owner
        && runs
            .values()
            .any(|run| matches!(run, ShareRun::Running { .. }))
}

fn sharing_menu(servers: &[ServerConfig], runs: &BTreeMap<String, ShareRun>) -> Vec<TrayItem> {
    let mut menu = vec![TrayItem::action("status", "FileDeck daemon running").enabled(false)];
    for server in servers {
        let status = match runs.get(&server.id) {
            Some(ShareRun::Running { .. }) => "Sharing on",
            Some(ShareRun::Failed(_)) => "Sharing off (service failed)",
            None => "Sharing off",
        };
        menu.push(
            TrayItem::action(
                format!("server:{}", server.id),
                format!("{}: {status}", server.name),
            )
            .enabled(false),
        );
    }
    menu.extend([
        TrayItem::Separator,
        TrayItem::action("open", "Open FileDeck"),
        TrayItem::action("quit", "Quit"),
    ]);
    menu
}

#[cfg(test)]
mod tests {
    use std::{cell::Cell, rc::Rc};

    use super::*;

    #[derive(Default)]
    struct TrayFactory {
        attempts: Cell<usize>,
        failures_left: Cell<usize>,
        live: Rc<Cell<bool>>,
    }

    impl TrayFactory {
        fn create(&self, _menu: &[TrayItem]) -> Result<TestTray, TrayError> {
            self.attempts.set(self.attempts.get() + 1);
            let failures_left = self.failures_left.get();
            if failures_left > 0 {
                self.failures_left.set(failures_left - 1);
                return Err(TrayError::Backend("tray unavailable".to_owned()));
            }
            assert!(!self.live.replace(true), "the previous tray is still live");
            Ok(TestTray(Rc::clone(&self.live)))
        }
    }

    struct TestTray(Rc<Cell<bool>>);

    impl TrayHandle for TestTray {
        fn set_menu(&self, _menu: Vec<TrayItem>) {}
    }

    impl Drop for TestTray {
        fn drop(&mut self) {
            self.0.set(false);
        }
    }

    #[test]
    fn tray_appears_for_the_first_running_service_and_leaves_after_the_last() {
        let mut tray = TrayState::new(None);
        let factory = TrayFactory::default();
        let now = Instant::now();
        let mut sync = |runs: &BTreeMap<_, _>| {
            tray.sync(true, &[], runs, now, |menu| factory.create(menu));
        };
        let mut runs = BTreeMap::new();
        runs.insert("a".to_owned(), ShareRun::Failed("port busy".to_owned()));
        sync(&runs);
        assert_eq!(factory.attempts.get(), 0);

        runs.insert("b".to_owned(), ShareRun::Running { port: 8080 });
        sync(&runs);
        assert!(factory.live.get());
        runs.insert("c".to_owned(), ShareRun::Running { port: 8081 });
        sync(&runs);
        runs.remove("b");
        sync(&runs);
        assert!(factory.live.get());
        runs.insert(
            "c".to_owned(),
            ShareRun::Failed("process exited".to_owned()),
        );
        sync(&runs);
        assert!(!factory.live.get());
        assert_eq!(factory.attempts.get(), 1);
    }

    #[test]
    fn a_follower_does_not_duplicate_the_owners_tray() {
        let runs = BTreeMap::from([("a".to_owned(), ShareRun::Running { port: 8080 })]);
        let factory = TrayFactory::default();
        TrayState::new(None).sync(false, &[], &runs, Instant::now(), |menu| {
            factory.create(menu)
        });
        assert_eq!(factory.attempts.get(), 0);
    }

    #[test]
    fn failed_creation_retries_with_bounded_backoff_for_an_unchanged_menu() {
        let mut tray = TrayState::new(None);
        let factory = TrayFactory::default();
        factory.failures_left.set(5);
        let runs = BTreeMap::from([("a".to_owned(), ShareRun::Running { port: 8080 })]);
        let start = Instant::now();

        tray.sync(true, &[], &runs, start, |menu| factory.create(menu));
        assert_eq!(factory.attempts.get(), 1);
        for (attempts, elapsed) in [1, 3, 8, 18, 28].into_iter().enumerate() {
            let deadline = start + Duration::from_secs(elapsed);
            tray.sync(
                true,
                &[],
                &runs,
                deadline - Duration::from_millis(1),
                |_| panic!("retried before the deadline"),
            );
            assert!(tray.menu.is_empty());
            tray.sync(true, &[], &runs, deadline, |menu| factory.create(menu));
            assert_eq!(factory.attempts.get(), attempts + 2);
        }
        assert!(factory.live.get());
    }

    #[test]
    fn windows_timer_recreates_the_tray_and_drops_the_old_handle_first() {
        let mut tray = TrayState::new(Some(WINDOWS_REFRESH_INTERVAL));
        let factory = TrayFactory::default();
        let runs = BTreeMap::from([("a".to_owned(), ShareRun::Running { port: 8080 })]);
        let start = Instant::now();
        let mut sync = |now| tray.sync(true, &[], &runs, now, |menu| factory.create(menu));

        sync(start);
        sync(start + WINDOWS_REFRESH_INTERVAL - Duration::from_millis(1));
        assert_eq!(factory.attempts.get(), 1);
        sync(start + WINDOWS_REFRESH_INTERVAL);
        assert_eq!(factory.attempts.get(), 2);
        assert!(factory.live.get());
    }

    #[test]
    fn tray_spec_builds_with_icon_and_expected_menu_actions() {
        let menu = sharing_menu(&[], &BTreeMap::new());
        assert_eq!(
            menu,
            vec![
                TrayItem::action("status", "FileDeck daemon running").enabled(false),
                TrayItem::Separator,
                TrayItem::action("open", "Open FileDeck"),
                TrayItem::action("quit", "Quit"),
            ]
        );
        assert!(build_tray_spec(&menu).is_ok());
    }

    #[cfg(windows)]
    #[test]
    fn windows_default_refresh_interval_is_enabled() {
        assert_eq!(default_refresh_interval(), Some(WINDOWS_REFRESH_INTERVAL));
    }

    #[cfg(windows)]
    #[test]
    fn windows_tray_construction_and_drop_do_not_panic() {
        let menu = sharing_menu(&[], &BTreeMap::new());
        let spec = build_tray_spec(&menu).expect("tray spec builds on Windows");
        match Tray::new(spec, |_| {}) {
            Ok(tray) => {
                tray.set_menu(menu);
                drop(tray);
            }
            Err(err) => {
                eprintln!("filedeck test: Windows tray backend unavailable: {err}");
            }
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_default_refresh_interval_is_none() {
        assert_eq!(default_refresh_interval(), None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_tray_spec_builds_without_panic() {
        let menu = sharing_menu(&[], &BTreeMap::new());
        assert!(build_tray_spec(&menu).is_ok());
    }
}
