//! The desktop tray of the process that owns the local sharing daemons.

use std::collections::BTreeMap;

use rune::{AppHandle, Tray, TrayError, TrayEvent, TrayIcon, TrayItem, TraySpec};

use crate::{AppState, config::ServerConfig, sharing::ShareRun};

pub(crate) struct SharingTray {
    app: AppHandle<AppState>,
    tray: Option<Tray>,
    menu: Vec<TrayItem>,
}

impl SharingTray {
    pub(crate) fn new(app: AppHandle<AppState>) -> Self {
        Self {
            app,
            tray: None,
            menu: Vec::new(),
        }
    }

    pub(crate) fn sync(
        &mut self,
        owner: bool,
        servers: &[ServerConfig],
        runs: &BTreeMap<String, ShareRun>,
    ) {
        if !should_show(owner, runs) {
            self.tray = None;
            self.menu.clear();
            return;
        }

        let menu = sharing_menu(servers, runs);
        if menu == self.menu {
            return;
        }
        self.menu = menu;
        if let Some(tray) = &self.tray {
            tray.set_menu(self.menu.clone());
        } else {
            match self.create_tray() {
                Ok(tray) => self.tray = Some(tray),
                Err(e) => eprintln!("filedeck: cannot show the sharing tray: {e}"),
            }
        }
    }

    fn create_tray(&self) -> Result<Tray, TrayError> {
        let mark =
            include_str!("../../../../web/public/logo-mark.svg").replace("currentColor", "#3974c8");
        let (width, height, pixels) = rune::image::svg_rgba(mark.as_bytes(), 44)
            .map_err(|e| TrayError::Backend(e.to_string()))?;
        let icon = TrayIcon::rgba(width, height, pixels).template(true);
        let spec = TraySpec::new("solutions.dynacom.filedeck", "FileDeck", icon)
            .tooltip("FileDeck daemon running")
            .menu(self.menu.clone());
        let app = self.app.clone();
        Tray::new(spec, move |event| match event {
            TrayEvent::Activate { token: Some(token) } => app.activate(token),
            TrayEvent::Activate { token: None } => app.open(),
            TrayEvent::Menu(id) if id == "open" => app.open(),
            TrayEvent::Menu(id) if id == "quit" => app.quit(),
            _ => {}
        })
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
    use super::*;

    #[test]
    fn tray_appears_for_the_first_running_service_and_leaves_after_the_last() {
        let mut runs = BTreeMap::new();
        assert!(!should_show(true, &runs));
        runs.insert("a".to_owned(), ShareRun::Failed("port busy".to_owned()));
        assert!(!should_show(true, &runs));
        runs.insert("b".to_owned(), ShareRun::Running { port: 8080 });
        runs.insert("c".to_owned(), ShareRun::Running { port: 8081 });
        assert!(should_show(true, &runs));
        runs.remove("b");
        assert!(should_show(true, &runs));
        runs.insert(
            "c".to_owned(),
            ShareRun::Failed("process exited".to_owned()),
        );
        assert!(!should_show(true, &runs));
    }

    #[test]
    fn a_follower_does_not_duplicate_the_owners_tray() {
        let runs = BTreeMap::from([("a".to_owned(), ShareRun::Running { port: 8080 })]);
        assert!(!should_show(false, &runs));
    }
}
