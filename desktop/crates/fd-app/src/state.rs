//! App state and the actions the UI calls.
//!
//! Every action that needs the network or the system only queues a job
//! ([`crate::worker`]) and returns. Results arrive through [`AppState::pump`],
//! which reads the result channel without waiting. Data is fetched per tab, on
//! demand, so opening a server or a tab never waits for data it does not show.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

use fd_client::{
    Backend, CleanupGroup, DiskPressureSnapshot, DuEntry, FsEntry, MockBackend, NodeInfo,
    ServerClient,
};
use rune::{TextEdit, Waker};

use crate::config::{AppConfig, ConfigStore, LocalSettings, ServerConfig, normalise_address};
use crate::daemon::{self, DaemonCtl};
use crate::local::{self, Action, DeviceInfo, LocalStatus};
use crate::worker::{Job, Jobs, Payload, Request, Response, Ticket};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tab {
    Devices,
    Browse,
    Sizes,
    Pressure,
    Cleanup,
    Settings,
    /// The form that adds a server. It is not in the navigation: Devices stays lit.
    AddServer,
}

impl Tab {
    /// The tabs in the navigation, in order.
    pub const ALL: [Tab; 6] = [
        Tab::Devices,
        Tab::Browse,
        Tab::Sizes,
        Tab::Pressure,
        Tab::Cleanup,
        Tab::Settings,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Tab::Devices | Tab::AddServer => "Devices",
            Tab::Browse => "Browse",
            Tab::Sizes => "Sizes",
            Tab::Pressure => "Disk",
            Tab::Cleanup => "Cleanup",
            Tab::Settings => "Settings",
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Tab::Devices | Tab::AddServer => "tab-devices",
            Tab::Browse => "tab-browse",
            Tab::Sizes => "tab-sizes",
            Tab::Pressure => "tab-pressure",
            Tab::Cleanup => "tab-cleanup",
            Tab::Settings => "tab-settings",
        }
    }

    /// The navigation entry that shows as active for this view.
    pub fn nav(self) -> Tab {
        match self {
            Tab::AddServer => Tab::Devices,
            other => other,
        }
    }
}

/// Where the files on screen come from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Source {
    /// The daemon on this device.
    Local,
    /// A saved remote server, by id.
    Server(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Conn {
    Idle,
    Connecting,
    Connected,
    Failed(String),
}

/// What a connector needs to reach one server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoint {
    pub address: String,
    pub token: Option<String>,
}

/// Makes the HTTP backend for an endpoint. Tests give one that returns a mock.
pub type Connector = Arc<dyn Fn(&Endpoint) -> Arc<dyn Backend> + Send + Sync>;

pub fn live_connector() -> Connector {
    Arc::new(|e: &Endpoint| Arc::new(ServerClient::new(e.address.clone(), e.token.clone())))
}

pub fn mock_connector() -> Connector {
    Arc::new(|_: &Endpoint| Arc::new(MockBackend::sample()))
}

/// Which parts of the selected node are on screen.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Flags {
    pub list: bool,
    pub du: bool,
    pub pressure: bool,
    pub cleanup: bool,
}

pub struct AppState {
    jobs: Jobs,
    waker_slot: Option<Arc<Mutex<Option<Waker>>>>,
    connector: Connector,
    store: ConfigStore,
    pub config: AppConfig,
    pub tab: Tab,
    pub dark_override: Option<bool>,

    pub source: Option<Source>,
    pub conn: Conn,
    backend: Option<Arc<dyn Backend>>,
    generation: u64,
    pub nodes: Vec<NodeInfo>,
    pub selected_node: Option<String>,
    pub current_path: String,
    pub entries: Vec<FsEntry>,
    pub du_entries: Vec<DuEntry>,
    pub pressure: Option<DiskPressureSnapshot>,
    pub cleanup: Vec<CleanupGroup>,
    pub selected_cleanup: BTreeSet<String>,
    pub loaded: Flags,
    pub loading: Flags,
    pub loading_nodes: bool,

    pub status_message: String,
    pub last_error: Option<String>,
    /// Set when the settings file cannot be written. Network results never clear it.
    pub config_error: Option<String>,

    pub device: DeviceInfo,
    pub local: Option<LocalStatus>,
    pub local_busy: bool,
    pub daemon_ctl: DaemonCtl,
    /// The macOS legacy daemon migration block. On by default on macOS only.
    pub show_daemon_card: bool,
    pub daemon_message: Vec<String>,
    pub shared_path: TextEdit,

    pub server_name: TextEdit,
    pub server_address: TextEdit,
    pub server_token: TextEdit,
    pub form_error: Option<String>,
    pub confirm_remove: Option<String>,
}

impl AppState {
    pub fn new(
        connector: Connector,
        store: ConfigStore,
        jobs: Jobs,
        daemon_ctl: DaemonCtl,
        device: DeviceInfo,
    ) -> Self {
        let config = store.load();
        let shared = local::effective_path(&config.local);
        let mut s = Self {
            jobs,
            waker_slot: None,
            connector,
            store,
            tab: Tab::Devices,
            dark_override: config.dark,
            config,
            source: None,
            conn: Conn::Idle,
            backend: None,
            generation: 0,
            nodes: Vec::new(),
            selected_node: None,
            current_path: "/".to_owned(),
            entries: Vec::new(),
            du_entries: Vec::new(),
            pressure: None,
            cleanup: Vec::new(),
            selected_cleanup: BTreeSet::new(),
            loaded: Flags::default(),
            loading: Flags::default(),
            loading_nodes: false,
            status_message: "Ready".to_owned(),
            last_error: None,
            config_error: None,
            device,
            local: None,
            local_busy: false,
            daemon_ctl,
            show_daemon_card: cfg!(target_os = "macos"),
            daemon_message: Vec::new(),
            shared_path: TextEdit::new(&shared),
            server_name: TextEdit::new(""),
            server_address: TextEdit::new(""),
            server_token: TextEdit::new(""),
            form_error: None,
            confirm_remove: None,
        };
        s.local_action(Action::Probe);
        if let Some(id) = s.config.active_server.clone()
            && s.config.server(&id).is_some()
        {
            s.select_server(&id);
        }
        s
    }

    /// The app as it runs for a user: worker threads, saved servers, the real daemon.
    pub fn live() -> Self {
        let (jobs, waker_slot) = Jobs::threaded();
        let mut s = Self::new(
            live_connector(),
            ConfigStore::system(),
            jobs,
            DaemonCtl::system(),
            local::device_info(),
        );
        s.waker_slot = Some(waker_slot);
        s
    }

    /// Deterministic app for headless tests: mock data, inline jobs, no config file, one saved server.
    pub fn demo() -> Self {
        let mut s = Self::empty_demo();
        s.config.servers.push(ServerConfig {
            id: "server-1".to_owned(),
            name: "Demo server".to_owned(),
            address: "https://demo.example.com:8080".to_owned(),
            token: String::new(),
        });
        s.select_server("server-1");
        s
    }

    /// Like [`AppState::demo`] but with no saved server, the first-run state.
    pub fn empty_demo() -> Self {
        let mut daemon_ctl = DaemonCtl::system();
        // nothing listens on port 1, so tests never see a real daemon
        daemon_ctl.port = 1;
        Self::new(
            mock_connector(),
            ConfigStore::memory(),
            Jobs::inline(),
            daemon_ctl,
            DeviceInfo {
                name: "test-device".to_owned(),
                platform: "Linux".to_owned(),
            },
        )
    }

    /// Called once by the UI with the function that wakes its loop.
    pub fn set_waker(&mut self, waker: Waker) {
        if let Some(slot) = &self.waker_slot
            && let Ok(mut guard) = slot.lock()
        {
            *guard = Some(waker);
        }
    }

    // ---- job plumbing -------------------------------------------------

    fn send(&mut self, job: Job) {
        self.jobs.send(Request {
            generation: self.generation,
            job,
        });
        if self.jobs.is_inline() {
            self.pump();
        }
    }

    /// Takes every finished job from the worker without waiting. True when something changed.
    pub fn pump(&mut self) -> bool {
        let mut changed = false;
        while let Some(resp) = self.jobs.try_next() {
            self.apply(resp);
            changed = true;
        }
        changed
    }

    fn ticket(&self) -> Option<Ticket> {
        Some(Ticket {
            generation: self.generation,
            node: self.selected_node.clone()?,
            path: self.current_path.clone(),
        })
    }

    fn fresh(&self, t: &Ticket) -> bool {
        t.generation == self.generation
            && self.selected_node.as_deref() == Some(t.node.as_str())
            && t.path == self.current_path
    }

    fn fail(&mut self, what: &str, e: &fd_client::ClientError) {
        self.last_error = Some(format!("{what}: {e}"));
    }

    pub(crate) fn apply(&mut self, resp: Response) {
        let Response {
            generation,
            payload,
        } = resp;
        match payload {
            Payload::Local(status, outcome) => {
                self.local = Some(status);
                self.local_busy = false;
                if let Some(out) = outcome {
                    self.apply_daemon_outcome(out);
                }
                return;
            }
            _ if generation != self.generation => return,
            _ => {}
        }
        match payload {
            Payload::Local(..) => {}
            Payload::Nodes(r) => {
                self.loading_nodes = false;
                match r {
                    Ok(nodes) => {
                        let keep = self
                            .selected_node
                            .as_ref()
                            .is_some_and(|n| nodes.iter().any(|x| &x.name == n));
                        if !keep {
                            self.selected_node = nodes.first().map(|n| n.name.clone());
                        }
                        self.status_message = format!("Loaded {} nodes", nodes.len());
                        self.nodes = nodes;
                        self.conn = Conn::Connected;
                        self.last_error = None;
                        self.ensure_loaded();
                    }
                    Err(e) => {
                        self.conn = Conn::Failed(e.to_string());
                        self.status_message = "Could not reach the server".to_owned();
                        self.fail("Server", &e);
                    }
                }
            }
            Payload::List(t, r) => {
                if !self.fresh(&t) {
                    return;
                }
                self.loading.list = false;
                match r {
                    Ok(entries) => {
                        self.entries = entries;
                        self.loaded.list = true;
                    }
                    Err(e) => self.fail("Folder", &e),
                }
            }
            Payload::Du(t, r) => {
                if !self.fresh(&t) {
                    return;
                }
                self.loading.du = false;
                match r {
                    Ok(du) => {
                        self.du_entries = du;
                        self.loaded.du = true;
                    }
                    Err(e) => self.fail("Sizes", &e),
                }
            }
            Payload::Pressure(t, r) => {
                if t.generation != self.generation
                    || self.selected_node.as_deref() != Some(t.node.as_str())
                {
                    return;
                }
                self.loading.pressure = false;
                match r {
                    Ok(p) => {
                        self.pressure = Some(p);
                        self.loaded.pressure = true;
                    }
                    Err(e) => self.fail("Disk", &e),
                }
            }
            Payload::Cleanup(t, r) => {
                if t.generation != self.generation
                    || self.selected_node.as_deref() != Some(t.node.as_str())
                {
                    return;
                }
                self.loading.cleanup = false;
                match r {
                    Ok(c) => {
                        self.cleanup = c;
                        self.loaded.cleanup = true;
                    }
                    Err(e) => self.fail("Cleanup", &e),
                }
            }
            Payload::Approve(_, paths, r) => match r {
                Ok(resp) => {
                    self.status_message = format!(
                        "Queued trash job {} for {} items ({})",
                        resp.id,
                        paths.len(),
                        resp.state
                    );
                    self.selected_cleanup.clear();
                    self.last_error = None;
                    self.loaded.cleanup = false;
                    self.ensure_loaded();
                }
                Err(e) => self.fail("Trash job", &e),
            },
        }
    }

    // ---- lazy fetching ------------------------------------------------

    /// Fetches what the open tab shows and does not have yet. Other tabs stay untouched.
    pub fn ensure_loaded(&mut self) {
        let (Some(backend), Some(ticket)) = (self.backend.clone(), self.ticket()) else {
            return;
        };
        match self.tab {
            Tab::Browse if !self.loaded.list && !self.loading.list => {
                self.loading.list = true;
                self.send(Job::List { backend, ticket });
            }
            Tab::Sizes if !self.loaded.du && !self.loading.du => {
                self.loading.du = true;
                self.send(Job::Du { backend, ticket });
            }
            Tab::Pressure if !self.loaded.pressure && !self.loading.pressure => {
                self.loading.pressure = true;
                self.send(Job::Pressure { backend, ticket });
            }
            Tab::Cleanup if !self.loaded.cleanup && !self.loading.cleanup => {
                self.loading.cleanup = true;
                self.send(Job::Cleanup { backend, ticket });
            }
            _ => {}
        }
    }

    pub fn set_tab(&mut self, tab: Tab) {
        self.tab = tab;
        self.confirm_remove = None;
        self.ensure_loaded();
    }

    fn reset_node_data(&mut self) {
        self.entries.clear();
        self.du_entries.clear();
        self.pressure = None;
        self.cleanup.clear();
        self.selected_cleanup.clear();
        self.loaded = Flags::default();
        self.loading = Flags::default();
    }

    /// Reloads the open view: the server list on Devices, the open tab's data elsewhere.
    pub fn refresh(&mut self) {
        match self.tab {
            Tab::Devices | Tab::AddServer | Tab::Settings => {
                self.local_action(Action::Probe);
                self.fetch_nodes();
            }
            _ => {
                self.loaded = Flags::default();
                self.loading = Flags::default();
                self.generation += 1;
                self.ensure_loaded();
            }
        }
    }

    // ---- servers and sources ------------------------------------------

    fn endpoint_of(&self, source: &Source) -> Option<Endpoint> {
        match source {
            Source::Local => Some(Endpoint {
                address: format!("http://127.0.0.1:{}", self.daemon_ctl.port),
                token: None,
            }),
            Source::Server(id) => {
                let s = self.config.server(id)?;
                Some(Endpoint {
                    address: s.address.clone(),
                    token: Some(s.token.clone()).filter(|t| !t.is_empty()),
                })
            }
        }
    }

    fn fetch_nodes(&mut self) {
        let Some(backend) = self.backend.clone() else {
            return;
        };
        self.loading_nodes = true;
        self.conn = Conn::Connecting;
        self.send(Job::Nodes { backend });
    }

    /// Connects to a saved server or to this device. Returns at once, the list arrives later.
    pub fn select_source(&mut self, source: Source) {
        let Some(endpoint) = self.endpoint_of(&source) else {
            self.last_error = Some("That server is no longer saved".to_owned());
            return;
        };
        self.generation += 1;
        self.backend = Some((self.connector)(&endpoint));
        self.source = Some(source.clone());
        self.nodes.clear();
        self.selected_node = None;
        self.current_path = "/".to_owned();
        self.reset_node_data();
        self.last_error = None;
        if let Source::Server(id) = &source
            && self.config.active_server.as_deref() != Some(id.as_str())
        {
            self.config.active_server = Some(id.clone());
            self.save_config();
        }
        self.fetch_nodes();
    }

    pub fn select_server(&mut self, id: &str) {
        self.select_source(Source::Server(id.to_owned()));
    }

    pub fn select_node(&mut self, name: String) {
        self.generation += 1;
        self.selected_node = Some(name);
        self.current_path = "/".to_owned();
        self.reset_node_data();
        self.tab = Tab::Browse;
        self.ensure_loaded();
    }

    pub fn open_dir(&mut self, path: String) {
        self.generation += 1;
        self.current_path = path;
        self.entries.clear();
        self.du_entries.clear();
        self.loaded.list = false;
        self.loaded.du = false;
        self.loading.list = false;
        self.loading.du = false;
        self.ensure_loaded();
    }

    pub fn go_up(&mut self) {
        let path = self.current_path.trim_end_matches('/');
        let parent = match path.rfind('/') {
            Some(0) | None => "/".to_owned(),
            Some(i) => path[..i].to_owned(),
        };
        self.open_dir(parent);
    }

    pub fn open_add_server(&mut self) {
        self.server_name = TextEdit::new("");
        self.server_address = TextEdit::new("");
        self.server_token = TextEdit::new("");
        self.form_error = None;
        self.set_tab(Tab::AddServer);
    }

    pub fn cancel_add_server(&mut self) {
        self.form_error = None;
        self.set_tab(Tab::Devices);
    }

    /// Validates the form, saves the server and connects to it.
    pub fn submit_server(&mut self) {
        let address = match normalise_address(&self.server_address.text) {
            Ok(a) => a,
            Err(e) => {
                self.form_error = Some(e);
                return;
            }
        };
        if self.config.servers.iter().any(|s| s.address == address) {
            self.form_error = Some("That server is already saved".to_owned());
            return;
        }
        let name = self.server_name.text.trim().to_owned();
        let name = if name.is_empty() {
            address
                .split("://")
                .nth(1)
                .unwrap_or(&address)
                .split(['/', ':'])
                .next()
                .unwrap_or("Server")
                .to_owned()
        } else {
            name
        };
        let id = self.config.next_id();
        self.config.servers.push(ServerConfig {
            id: id.clone(),
            name,
            address,
            token: self.server_token.text.trim().to_owned(),
        });
        self.form_error = None;
        self.save_config();
        self.tab = Tab::Devices;
        self.select_server(&id);
    }

    /// The first press asks, the second removes.
    pub fn remove_server(&mut self, id: &str) {
        if self.confirm_remove.as_deref() != Some(id) {
            self.confirm_remove = Some(id.to_owned());
            return;
        }
        self.confirm_remove = None;
        self.config.servers.retain(|s| s.id != id);
        if self.config.active_server.as_deref() == Some(id) {
            self.config.active_server = None;
        }
        if self.source == Some(Source::Server(id.to_owned())) {
            self.generation += 1;
            self.source = None;
            self.backend = None;
            self.conn = Conn::Idle;
            self.nodes.clear();
            self.selected_node = None;
            self.reset_node_data();
        }
        self.save_config();
        self.status_message = "Server removed".to_owned();
    }

    pub fn server_name_of(&self, source: &Source) -> String {
        match source {
            Source::Local => self.device.name.clone(),
            Source::Server(id) => self
                .config
                .server(id)
                .map(|s| s.name.clone())
                .unwrap_or_else(|| "Server".to_owned()),
        }
    }

    pub fn save_config(&mut self) {
        self.config_error = self
            .store
            .save(&self.config)
            .err()
            .map(|e| format!("Settings not saved: {e}"));
    }

    pub fn config_path(&self) -> Option<String> {
        self.store.path().map(|p| p.display().to_string())
    }

    pub fn set_dark(&mut self, dark: bool) {
        self.dark_override = Some(dark);
        self.config.dark = Some(dark);
        self.save_config();
    }

    // ---- this device --------------------------------------------------

    pub fn local_running(&self) -> bool {
        self.local.as_ref().is_some_and(|l| l.running)
    }

    fn local_action(&mut self, action: Action) {
        if action != Action::Probe {
            self.local_busy = true;
        }
        let job = Job::Local {
            action,
            ctl: self.daemon_ctl.clone(),
            settings: self.config.local.clone(),
            name: self.device.name.clone(),
        };
        self.send(job);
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
            self.last_error = Some("Daemon action failed, see This Device".to_owned());
        }
    }

    pub fn start_daemon(&mut self) {
        self.local_action(Action::Start);
    }

    pub fn stop_daemon(&mut self) {
        self.local_action(Action::Stop);
    }

    pub fn replace_legacy_daemon(&mut self) {
        self.local_action(Action::ReplaceLegacy);
    }

    pub fn refresh_daemon(&mut self) {
        self.local_action(Action::Probe);
    }

    /// Saves the folder this device shares. The daemon reads it at its next start.
    pub fn save_shared_path(&mut self) {
        let path = self.shared_path.text.trim().to_owned();
        if !local::valid_shared_path(&path) {
            self.last_error = Some("Use a full folder path that starts with /".to_owned());
            return;
        }
        self.config.local = LocalSettings {
            shared_path: path,
            ..self.config.local.clone()
        };
        self.save_config();
        self.status_message = "Shared folder saved. Restart the daemon to use it.".to_owned();
    }

    pub fn shared_path_in_use(&self) -> String {
        local::effective_path(&self.config.local)
    }

    // ---- cleanup ------------------------------------------------------

    pub fn toggle_cleanup_item(&mut self, path: &str) {
        if !self.selected_cleanup.remove(path) {
            self.selected_cleanup.insert(path.to_owned());
        }
    }

    pub fn approve_selected_cleanup(&mut self) {
        let (Some(backend), Some(ticket)) = (self.backend.clone(), self.ticket()) else {
            return;
        };
        if self.selected_cleanup.is_empty() {
            self.status_message = "Select at least one item first".to_owned();
            return;
        }
        let paths: Vec<String> = self.selected_cleanup.iter().cloned().collect();
        self.send(Job::Approve {
            backend,
            ticket,
            paths,
        });
    }
}
