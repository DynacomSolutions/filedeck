//! FileDeck native client built on Rune for macOS, Linux and Android.
//!
//! Covers node overview, directory browsing, cached folder sizes (`du`), live
//! disk pressure, cleanup candidate approval (nothing is deleted directly;
//! approved paths become a reversible hub trash job), and hub settings.

pub mod daemon;

use std::collections::BTreeSet;
use std::sync::Arc;

use fd_client::{
    Backend, CleanupGroup, DiskPressureSnapshot, DuEntry, FsEntry, HubClient, MockBackend,
    NodeInfo, format_bytes,
};
use rune::tok::{self, motion, type_};
use rune::{App, AppSpec, Cx, El, TextEdit, col, el, row, text, text_input};

use daemon::{DaemonCtl, DaemonStatus};

const DEFAULT_HUB_URL: &str = "https://files.dynacom.dev";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tab {
    Nodes,
    Browse,
    Sizes,
    Pressure,
    Cleanup,
    Settings,
}

impl Tab {
    pub const ALL: [Tab; 6] = [
        Tab::Nodes,
        Tab::Browse,
        Tab::Sizes,
        Tab::Pressure,
        Tab::Cleanup,
        Tab::Settings,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Tab::Nodes => "Nodes",
            Tab::Browse => "Browse",
            Tab::Sizes => "Sizes",
            Tab::Pressure => "Disk",
            Tab::Cleanup => "Cleanup",
            Tab::Settings => "Settings",
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Tab::Nodes => "tab-nodes",
            Tab::Browse => "tab-browse",
            Tab::Sizes => "tab-sizes",
            Tab::Pressure => "tab-pressure",
            Tab::Cleanup => "tab-cleanup",
            Tab::Settings => "tab-settings",
        }
    }
}

pub struct AppState {
    backend: Arc<dyn Backend>,
    pub tab: Tab,
    pub dark_override: Option<bool>,
    pub hub_url: TextEdit,
    pub token: TextEdit,
    pub nodes: Vec<NodeInfo>,
    pub selected_node: Option<String>,
    pub current_path: String,
    pub entries: Vec<FsEntry>,
    pub du_entries: Vec<DuEntry>,
    pub pressure: Option<DiskPressureSnapshot>,
    pub cleanup: Vec<CleanupGroup>,
    pub selected_cleanup: BTreeSet<String>,
    pub status_message: String,
    pub last_error: Option<String>,
    /// The MacBook Daemon card in Settings. On by default on macOS only.
    pub show_daemon_card: bool,
    pub daemon_ctl: DaemonCtl,
    pub daemon: Option<DaemonStatus>,
    pub daemon_message: Vec<String>,
}

impl AppState {
    pub fn new(backend: Arc<dyn Backend>, hub_url: &str) -> Self {
        let mut s = Self {
            backend,
            tab: Tab::Nodes,
            dark_override: None,
            hub_url: TextEdit::new(hub_url),
            token: TextEdit::new(""),
            nodes: Vec::new(),
            selected_node: None,
            current_path: "/".to_owned(),
            entries: Vec::new(),
            du_entries: Vec::new(),
            pressure: None,
            cleanup: Vec::new(),
            selected_cleanup: BTreeSet::new(),
            status_message: "Ready".to_owned(),
            last_error: None,
            show_daemon_card: cfg!(target_os = "macos"),
            daemon_ctl: DaemonCtl::system(),
            daemon: None,
            daemon_message: Vec::new(),
        };
        s.refresh_daemon();
        s.refresh_nodes();
        s
    }

    pub fn live_from_env() -> Self {
        let url = std::env::var("FILEDECK_URL").unwrap_or_else(|_| DEFAULT_HUB_URL.to_owned());
        let token = std::env::var("FILEDECK_TOKEN").ok();
        let client = HubClient::new(url.clone(), token);
        Self::new(Arc::new(client), &url)
    }

    pub fn demo() -> Self {
        Self::new(Arc::new(MockBackend::sample()), DEFAULT_HUB_URL)
    }

    pub fn refresh_daemon(&mut self) {
        if self.show_daemon_card {
            self.daemon = Some(self.daemon_ctl.status());
        }
    }

    fn apply_daemon_outcome(&mut self, out: daemon::Outcome) {
        let mut lines: Vec<String> = out.message.lines().map(str::to_owned).collect();
        if out.needs_sudo {
            lines.push(
                "Root rights are needed. Run the command above in Terminal, then press Replace again."
                    .to_owned(),
            );
        }
        self.daemon_message = lines;
        if out.ok {
            self.status_message = "Daemon action finished".to_owned();
            self.last_error = None;
        } else {
            self.last_error = Some("Daemon action failed, see Settings".to_owned());
        }
        self.refresh_daemon();
    }

    pub fn start_daemon(&mut self) {
        let out = self.daemon_ctl.start_bundled();
        self.apply_daemon_outcome(out);
    }

    pub fn stop_daemon(&mut self) {
        let out = self.daemon_ctl.stop_bundled();
        self.apply_daemon_outcome(out);
    }

    pub fn replace_legacy_daemon(&mut self) {
        let out = self.daemon_ctl.replace_legacy(false);
        self.apply_daemon_outcome(out);
    }

    pub fn reconnect(&mut self) {
        let url = self.hub_url.text.trim().to_owned();
        if url.is_empty() {
            self.last_error = Some("Hub URL cannot be empty".to_owned());
            return;
        }
        let tok = self.token.text.trim().to_owned();
        let client = HubClient::new(url.clone(), (!tok.is_empty()).then_some(tok));
        self.backend = Arc::new(client);
        self.refresh_nodes();
    }

    pub fn refresh_nodes(&mut self) {
        match self.backend.list_nodes() {
            Ok(nodes) => {
                if self.selected_node.is_none() {
                    self.selected_node = nodes.first().map(|n| n.name.clone());
                }
                self.nodes = nodes;
                self.last_error = None;
                self.status_message = format!("Loaded {} nodes", self.nodes.len());
                self.refresh_selected_node();
            }
            Err(e) => {
                self.last_error = Some(e.to_string());
                self.status_message = "Could not load nodes".to_owned();
            }
        }
    }

    pub fn select_node(&mut self, name: String) {
        self.selected_node = Some(name);
        self.current_path = "/".to_owned();
        self.selected_cleanup.clear();
        self.refresh_selected_node();
    }

    pub fn refresh_selected_node(&mut self) {
        let Some(node) = self.selected_node.clone() else {
            return;
        };
        if let Ok(entries) = self.backend.list_dir(&node, &self.current_path) {
            self.entries = entries;
        }
        if let Ok(du) = self.backend.du(&node, &self.current_path) {
            self.du_entries = du;
        }
        if let Ok(p) = self.backend.disk_pressure(&node) {
            self.pressure = Some(p);
        }
        if let Ok(c) = self.backend.cleanup_candidates(&node) {
            self.cleanup = c;
        }
    }

    pub fn open_dir(&mut self, path: String) {
        self.current_path = path;
        self.refresh_selected_node();
    }

    pub fn toggle_cleanup_item(&mut self, path: &str) {
        if !self.selected_cleanup.remove(path) {
            self.selected_cleanup.insert(path.to_owned());
        }
    }

    pub fn approve_selected_cleanup(&mut self) {
        let Some(node) = self.selected_node.clone() else {
            return;
        };
        if self.selected_cleanup.is_empty() {
            self.status_message = "Select at least one item first".to_owned();
            return;
        }
        let paths: Vec<String> = self.selected_cleanup.iter().cloned().collect();
        match self.backend.approve_trash(&node, &paths) {
            Ok(resp) => {
                self.status_message = format!(
                    "Queued trash job {} for {} items ({})",
                    resp.id,
                    paths.len(),
                    resp.state
                );
                self.selected_cleanup.clear();
                self.last_error = None;
            }
            Err(e) => {
                self.last_error = Some(e.to_string());
            }
        }
    }
}

pub fn view(s: &AppState, cx: &mut Cx<AppState>) -> El {
    let dark = s.dark_override.unwrap_or_else(|| cx.system_dark());
    let t = tok::theme(dark);
    let accent = tok::accent(0, dark);
    let [top, right, bottom, left] = cx.safe_area();
    let bottom_pad = bottom.max(cx.keyboard_inset());

    let header = row()
        .w_full()
        .gap(8.0)
        .center()
        .child(text("FileDeck").font(type_::TITLE).color(t.text))
        .child(
            text(s.selected_node.as_deref().unwrap_or("No node"))
                .font(type_::LABEL)
                .color(t.text_secondary),
        )
        .child(el().grow(1.0))
        .child(
            el().key("btn-refresh")
                .role("button")
                .label("Refresh")
                .padding(8.0)
                .radius(8.0)
                .fill(t.card)
                .on_press(|s: &mut AppState| s.refresh_nodes())
                .child(text("Refresh").font(type_::LABEL).color(t.text)),
        );

    let mut nav = row().w_full().gap(6.0);
    for tab in Tab::ALL {
        let active = s.tab == tab;
        nav = nav.child(
            el().key(tab.key())
                .role("tab")
                .label(tab.label())
                .padding(8.0)
                .radius(8.0)
                .fill(if active { accent } else { t.card })
                .motion(motion::SNAPPY)
                .on_press(move |s: &mut AppState| s.tab = tab)
                .child(text(tab.label()).font(type_::LABEL).color(if active {
                    t.knob
                } else {
                    t.text
                })),
        );
    }

    let body = match s.tab {
        Tab::Nodes => view_nodes(s, dark),
        Tab::Browse => view_browse(s, dark),
        Tab::Sizes => view_sizes(s, dark),
        Tab::Pressure => view_pressure(s, dark),
        Tab::Cleanup => view_cleanup(s, dark),
        Tab::Settings => view_settings(s, dark),
    };

    let footer_text = s.last_error.as_deref().unwrap_or(s.status_message.as_str());
    let footer = row()
        .w_full()
        .padding(8.0)
        .radius(8.0)
        .fill(t.card)
        .child(text(footer_text).font(type_::LABEL).color(t.text_secondary));

    col()
        .w_full()
        .h_full()
        .pt(12.0 + top)
        .pr(12.0 + right)
        .pb(12.0 + bottom_pad)
        .pl(12.0 + left)
        .gap(10.0)
        .fill(t.bg)
        .child(header)
        .child(nav)
        .child(col().w_full().grow(1.0).min_h(0.0).gap(8.0).child(body))
        .child(footer)
}

fn view_nodes(s: &AppState, dark: bool) -> El {
    let t = tok::theme(dark);
    let accent = tok::accent(0, dark);
    let mut list = col().w_full().gap(8.0);
    if s.nodes.is_empty() {
        return list.child(
            text("No nodes loaded. Check Hub URL in Settings.")
                .font(type_::BODY)
                .color(t.text_secondary),
        );
    }
    for node in &s.nodes {
        let selected = s.selected_node.as_deref() == Some(node.name.as_str());
        let name = node.name.clone();
        let meta = format!(
            "{} | {} | {}",
            if node.online { "online" } else { "offline" },
            node.os.as_deref().unwrap_or("unknown"),
            node.version.as_deref().unwrap_or("-")
        );
        list = list.child(
            row()
                .key(format!("node-{}", node.name))
                .w_full()
                .padding(12.0)
                .radius(10.0)
                .fill(t.card)
                .border(if selected { 1.5 } else { 0.0 }, accent)
                .on_press(move |s: &mut AppState| s.select_node(name.clone()))
                .child(
                    col()
                        .gap(2.0)
                        .child(text(&node.name).font(type_::BODY).color(t.text))
                        .child(text(meta).font(type_::LABEL).color(t.text_secondary)),
                ),
        );
    }
    list
}

fn view_browse(s: &AppState, dark: bool) -> El {
    let t = tok::theme(dark);
    let mut list = col().w_full().gap(6.0).child(
        text(format!("Path: {}", s.current_path))
            .font(type_::LABEL)
            .color(t.text_secondary),
    );
    if s.entries.is_empty() {
        return list.child(
            text("Folder is empty")
                .font(type_::BODY)
                .color(t.text_secondary),
        );
    }
    for entry in &s.entries {
        let path = entry.path.clone();
        let is_dir = entry.is_dir;
        let label = if is_dir {
            format!("{}/", entry.name)
        } else {
            format!("{} ({})", entry.name, format_bytes(entry.size))
        };
        let mut item = row()
            .key(format!("entry-{}", entry.path))
            .w_full()
            .padding(10.0)
            .radius(8.0)
            .fill(t.card)
            .child(text(label).font(type_::BODY).color(t.text));
        if is_dir {
            item = item.on_press(move |s: &mut AppState| s.open_dir(path.clone()));
        }
        list = list.child(item);
    }
    list
}

fn view_sizes(s: &AppState, dark: bool) -> El {
    let t = tok::theme(dark);
    let accent = tok::accent(0, dark);
    let max_bytes = s
        .du_entries
        .iter()
        .map(|d| d.disk_bytes.max(d.bytes))
        .max()
        .unwrap_or(1)
        .max(1);
    let mut list = col().w_full().gap(8.0);
    if s.du_entries.is_empty() {
        return list.child(
            text("No cached sizes")
                .font(type_::BODY)
                .color(t.text_secondary),
        );
    }
    for item in &s.du_entries {
        let size = item.disk_bytes.max(item.bytes);
        let frac = ((size as f32) / (max_bytes as f32)).clamp(0.02, 1.0);
        let suffix = if item.stale { " (stale)" } else { "" };
        list = list.child(
            col()
                .key(format!("du-{}", item.path))
                .w_full()
                .padding(10.0)
                .radius(8.0)
                .fill(t.card)
                .gap(4.0)
                .child(
                    row()
                        .w_full()
                        .child(text(&item.path).font(type_::BODY).color(t.text))
                        .child(el().grow(1.0))
                        .child(
                            text(format!("{}{}", format_bytes(size), suffix))
                                .font(type_::LABEL)
                                .color(t.text_secondary),
                        ),
                )
                .child(
                    el().w_full()
                        .h(6.0)
                        .radius(3.0)
                        .fill(t.control_off)
                        .child(el().w_frac(frac).h(6.0).radius(3.0).fill(accent)),
                ),
        );
    }
    list
}

fn view_pressure(s: &AppState, dark: bool) -> El {
    let t = tok::theme(dark);
    let mut list = col().w_full().gap(8.0);
    let Some(snap) = &s.pressure else {
        return list.child(
            text("No disk pressure data")
                .font(type_::BODY)
                .color(t.text_secondary),
        );
    };
    list = list.child(
        text(format!("Node {} | state: {}", snap.node, snap.state))
            .font(type_::LABEL)
            .color(t.text_secondary),
    );
    for disk in &snap.disks {
        let line = format!(
            "{}: util {:.1}% | PSI10 {:.2}% | R {:.1} MB/s | W {:.1} MB/s",
            disk.name, disk.util, disk.psi_full_10, disk.read_mb_s, disk.write_mb_s
        );
        list = list.child(
            row()
                .key(format!("disk-{}", disk.name))
                .w_full()
                .padding(10.0)
                .radius(8.0)
                .fill(t.card)
                .child(text(line).font(type_::BODY).color(t.text)),
        );
    }
    list
}

fn view_cleanup(s: &AppState, dark: bool) -> El {
    let t = tok::theme(dark);
    let accent = tok::accent(0, dark);
    let mut list = col().w_full().gap(8.0).child(
        text("Nothing is deleted directly. Approved items move to FileDeck trash.")
            .font(type_::LABEL)
            .color(t.text_secondary),
    );
    for group in &s.cleanup {
        list = list.child(
            text(format!(
                "{} ({}) - {}",
                group.category,
                format_bytes(group.total_bytes),
                group.reason
            ))
            .font(type_::BODY)
            .color(t.text),
        );
        for item in &group.items {
            let checked = s.selected_cleanup.contains(&item.path);
            let path = item.path.clone();
            let mark = if checked { "[x]" } else { "[ ]" };
            list = list.child(
                row()
                    .key(format!("cleanup-{}", item.path))
                    .w_full()
                    .padding(10.0)
                    .radius(8.0)
                    .fill(t.card)
                    .border(if checked { 1.5 } else { 0.0 }, accent)
                    .on_press(move |s: &mut AppState| s.toggle_cleanup_item(&path))
                    .child(
                        text(format!(
                            "{mark} {} ({})",
                            item.path,
                            format_bytes(item.bytes)
                        ))
                        .font(type_::BODY)
                        .color(t.text),
                    ),
            );
        }
    }
    list = list.child(
        el().key("btn-approve-trash")
            .role("button")
            .label("Move selected to trash")
            .padding(10.0)
            .radius(8.0)
            .fill(accent)
            .on_press(|s: &mut AppState| s.approve_selected_cleanup())
            .child(
                text(format!(
                    "Move {} selected to trash",
                    s.selected_cleanup.len()
                ))
                .font(type_::BODY)
                .color(t.knob),
            ),
    );
    list
}

fn view_daemon_card(s: &AppState, dark: bool) -> El {
    let t = tok::theme(dark);
    let accent = tok::accent(0, dark);
    let mut card = col()
        .w_full()
        .gap(6.0)
        .padding(10.0)
        .radius(8.0)
        .fill(t.card)
        .child(text("MacBook Daemon").font(type_::BODY).color(t.text));
    match &s.daemon {
        Some(d) => {
            for line in d.lines() {
                card = card.child(text(line).font(type_::LABEL).color(t.text_secondary));
            }
        }
        None => {
            card = card.child(
                text("Daemon status not read yet")
                    .font(type_::LABEL)
                    .color(t.text_secondary),
            );
        }
    }
    let legacy = s.daemon.as_ref().is_some_and(DaemonStatus::legacy_detected);
    let replace_label = if legacy {
        "Replace legacy daemon"
    } else {
        "Install app daemon"
    };
    let button = |key: &'static str, label: &'static str, fill| {
        el().key(key)
            .role("button")
            .label(label)
            .padding(10.0)
            .radius(8.0)
            .fill(fill)
            .child(text(label).font(type_::BODY).color(t.text))
    };
    card = card.child(
        row()
            .gap(8.0)
            .child(
                button("btn-daemon-start", "Start", t.bg)
                    .on_press(|s: &mut AppState| s.start_daemon()),
            )
            .child(
                button("btn-daemon-stop", "Stop", t.bg)
                    .on_press(|s: &mut AppState| s.stop_daemon()),
            )
            .child(
                el().key("btn-daemon-replace")
                    .role("button")
                    .label(replace_label)
                    .padding(10.0)
                    .radius(8.0)
                    .fill(accent)
                    .on_press(|s: &mut AppState| s.replace_legacy_daemon())
                    .child(text(replace_label).font(type_::BODY).color(t.knob)),
            ),
    );
    card = card.child(
        text("Grant FileDeck.app Full Disk Access in System Settings > Privacy & Security.")
            .font(type_::LABEL)
            .color(t.text_secondary),
    );
    for line in &s.daemon_message {
        card = card.child(text(line).font(type_::LABEL).color(t.text));
    }
    card
}

fn view_settings(s: &AppState, dark: bool) -> El {
    let t = tok::theme(dark);
    let accent = tok::accent(0, dark);
    let settings = col()
        .w_full()
        .gap(10.0)
        .child(text("Hub URL").font(type_::LABEL).color(t.text_secondary))
        .child(
            text_input(&s.hub_url, type_::BODY)
                .key("input-hub-url")
                .label("Hub URL")
                .placeholder(DEFAULT_HUB_URL, t.text_secondary)
                .color(t.text)
                .w_full()
                .h(42.0)
                .padding(10.0)
                .radius(8.0)
                .fill(t.card)
                .on_edit(|s: &mut AppState| &mut s.hub_url),
        )
        .child(
            text("API token (X-Filedeck-Token)")
                .font(type_::LABEL)
                .color(t.text_secondary),
        )
        .child(
            text_input(&s.token, type_::BODY)
                .key("input-token")
                .label("API token")
                .placeholder("Optional read-only token", t.text_secondary)
                .color(t.text)
                .w_full()
                .h(42.0)
                .padding(10.0)
                .radius(8.0)
                .fill(t.card)
                .on_edit(|s: &mut AppState| &mut s.token),
        )
        .child(
            row()
                .gap(8.0)
                .child(
                    el().key("btn-connect")
                        .role("button")
                        .label("Connect")
                        .padding(10.0)
                        .radius(8.0)
                        .fill(accent)
                        .on_press(|s: &mut AppState| s.reconnect())
                        .child(text("Connect").font(type_::BODY).color(t.knob)),
                )
                .child(
                    el().key("btn-toggle-theme")
                        .role("button")
                        .label("Toggle theme")
                        .padding(10.0)
                        .radius(8.0)
                        .fill(t.card)
                        .on_press(move |s: &mut AppState| s.dark_override = Some(!dark))
                        .child(
                            text(if dark {
                                "Switch to light"
                            } else {
                                "Switch to dark"
                            })
                            .font(type_::BODY)
                            .color(t.text),
                        ),
                ),
        );
    if s.show_daemon_card {
        settings.child(view_daemon_card(s, dark))
    } else {
        settings
    }
}

pub fn start() {
    App::new(AppSpec::new(
        "FileDeck",
        (960.0, 680.0),
        AppState::live_from_env,
        view,
    ))
    .run();
}

#[cfg(target_os = "android")]
rune::android_main!(start);

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Env, Runtime};

    #[test]
    fn desktop_and_android_views_switch_tabs_and_approve_cleanup() {
        let mut rt = Runtime::new(AppState::demo(), view, (390.0, 844.0), Env::new(true, 3.0));
        rt.set_safe_area([36.0, 0.0, 24.0, 0.0]);
        rt.set_keyboard_inset(0.0);
        rt.frame(0.0);

        assert_eq!(rt.state.nodes.len(), 2);
        assert_eq!(rt.state.selected_node.as_deref(), Some("node-a"));

        // Switch to Cleanup tab
        let (cx, cy) = match rt.find("tab-cleanup") {
            Some(pos) => pos,
            None => panic!("tab-cleanup missing"),
        };
        rt.pointer_down(cx, cy);
        rt.pointer_up(cx, cy);
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.tab, Tab::Cleanup);
        assert!(
            rt.state.selected_cleanup.is_empty(),
            "nothing ticked by default"
        );

        // Tick one cleanup candidate and approve trash
        let (ix, iy) = match rt.find("cleanup-/Caches/DerivedData") {
            Some(pos) => pos,
            None => panic!("cleanup item missing"),
        };
        rt.pointer_down(ix, iy);
        rt.pointer_up(ix, iy);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.selected_cleanup.contains("/Caches/DerivedData"));

        let (bx, by) = match rt.find("btn-approve-trash") {
            Some(pos) => pos,
            None => panic!("approve button missing"),
        };
        rt.pointer_down(bx, by);
        rt.pointer_up(bx, by);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.selected_cleanup.is_empty());
        assert!(rt.state.status_message.contains("Queued trash job"));
    }

    struct ScriptedRunner;

    impl daemon::Runner for ScriptedRunner {
        fn run(&self, program: &str, _args: &[String]) -> daemon::RunResult {
            if program == "bash" {
                Ok((
                    daemon::EXIT_NEEDS_SUDO,
                    "sudo launchctl bootout system/x\n".to_owned(),
                ))
            } else {
                Ok((0, "501\n".to_owned()))
            }
        }
    }

    #[test]
    fn settings_daemon_card_shows_status_and_runs_replace() {
        let mut rt = Runtime::new(AppState::demo(), view, (700.0, 900.0), Env::new(true, 1.0));
        rt.state.show_daemon_card = true;
        rt.state.daemon_ctl = DaemonCtl {
            layout: daemon::Layout {
                exe: "/nonexistent/FileDeck.app/Contents/MacOS/filedeck".into(),
                home: "/nonexistent/home".into(),
                legacy_binary: "/nonexistent/legacy".into(),
                legacy_plist_dir: "/nonexistent/daemons".into(),
            },
            runner: Arc::new(ScriptedRunner),
            port: 1,
        };
        rt.state.refresh_daemon();
        rt.state.tab = Tab::Settings;
        rt.frame(0.0);
        for key in ["btn-daemon-start", "btn-daemon-stop", "btn-daemon-replace"] {
            assert!(rt.find(key).is_some(), "{key} missing");
        }
        let status = rt.state.daemon.clone();
        assert!(status.is_some_and(|d| !d.legacy_detected() && !d.bundled_present));

        // the helper is missing in this layout, so Replace reports it without running bash
        let (x, y) = match rt.find("btn-daemon-replace") {
            Some(pos) => pos,
            None => panic!("replace button missing"),
        };
        rt.pointer_down(x, y);
        rt.pointer_up(x, y);
        rt.frame(1.0 / 60.0);
        assert!(rt.state.last_error.is_some());
        assert!(
            rt.state
                .daemon_message
                .join(" ")
                .contains("Migration helper not found")
        );
    }

    #[test]
    fn android_manifest_has_expected_package_and_no_action_bar() {
        let manifest = include_str!("../../../android/app/src/main/AndroidManifest.xml");
        assert!(manifest.contains("dev.rune.RuneActivity"));
        assert!(manifest.contains("dev.rune.lib_name"));
        assert!(manifest.contains("fd_app"));
        assert!(
            manifest.contains(r#"android:theme="@android:style/Theme.DeviceDefault.NoActionBar""#)
        );
    }
}
