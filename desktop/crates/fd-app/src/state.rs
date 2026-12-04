//! App state and the actions the UI calls.
//!
//! Every action that needs the network or the system only queues a job
//! ([`crate::worker`]) and returns. Results arrive through [`AppState::pump`],
//! which reads the result channel without waiting. Data is fetched per tab, on
//! demand, so opening a server or a tab never waits for data it does not show.

use std::collections::{BTreeMap, BTreeSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

use fd_client::{
    Backend, CleanupGroup, DiskPressureSnapshot, DuEntry, FsEntry, MockBackend, MountInfo,
    NodeInfo, ServerClient,
};
use rune::{TextEdit, Waker};

use crate::config::{AppConfig, ConfigStore, LocalSettings, ServerConfig, normalise_address};
use crate::daemon::{self, DaemonCtl};
use crate::local::{self, Action, DeviceInfo, LocalStatus};
use crate::local_fs::{self, LocalBackend};
use crate::multiwin::{
    self, ExeSpawner, Incoming, Ipc, Peers, Spawner, TabSpec, TearOutcome, Transport,
};
use crate::worker::{Job, Jobs, Payload, Request, Response, Ticket};
use crate::workspace::{DropTarget, Dropped, Geometry, PanelId, Side, TabId, Workspace};

mod shell;
pub use shell::{Pane, PanelMenu, SortKey, ThemeMode};

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod update;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub use update::{Banner, UpdateModel, UpdateStatus};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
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
        Tab::Browse,
        Tab::Sizes,
        Tab::Pressure,
        Tab::Cleanup,
        Tab::Devices,
        Tab::Settings,
    ];

    pub fn label(self) -> &'static str {
        match self {
            Tab::Devices | Tab::AddServer => "Devices",
            Tab::Browse => "Browse",
            Tab::Sizes => "Storage",
            Tab::Pressure => "Disk pressure",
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

    /// True for a view of the files of one node: it needs a source.
    pub fn is_data(self) -> bool {
        matches!(
            self,
            Tab::Browse | Tab::Sizes | Tab::Pressure | Tab::Cleanup
        )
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum Source {
    /// The files of this device, read from its file system. No server and no daemon.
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

/// Everything one tab shows: where it looks and what it has fetched.
///
/// Each tab owns one, so two panels can show two servers, or two folders, at once.
pub struct ViewData {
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
    /// The disks of a local node, from the system.
    pub mounts: Vec<MountInfo>,
    /// The row that a press selected in Browse.
    pub selected_entry: Option<String>,
    /// Narrows the Browse list to the names that hold this text.
    pub filter: TextEdit,
    /// The address bar while the user types a path.
    pub address: TextEdit,
    pub editing_address: bool,
    /// Why the folder could not be read, when it could not.
    pub list_error: Option<String>,
    pub loaded: Flags,
    pub loading: Flags,
    pub loading_nodes: bool,
    /// The folders that Back returns to, newest last.
    pub back: Vec<String>,
    /// The folders that Forward returns to, newest last.
    pub forward: Vec<String>,
    pub sort: SortKey,
    pub sort_desc: bool,
    /// Hidden files (names that start with a dot) show in the table.
    pub show_hidden: bool,
    /// The inline filter bar is open.
    pub search_open: bool,
    /// The preview or properties pane under the table.
    pub pane: Pane,
    /// Stops the size walk of this tab. Set when the tab moves on or closes.
    walk_cancel: Option<Arc<AtomicBool>>,
}

/// What the sidebar knows of one saved server: its connection and its nodes.
#[derive(Debug, Clone, PartialEq)]
pub struct ServerLive {
    pub conn: Conn,
    pub nodes: Vec<NodeInfo>,
}

impl Default for ViewData {
    fn default() -> Self {
        Self {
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
            mounts: Vec::new(),
            selected_entry: None,
            filter: TextEdit::new(""),
            address: TextEdit::new(""),
            editing_address: false,
            list_error: None,
            loaded: Flags::default(),
            loading: Flags::default(),
            loading_nodes: false,
            back: Vec::new(),
            forward: Vec::new(),
            sort: SortKey::Name,
            sort_desc: false,
            show_hidden: true,
            search_open: false,
            pane: Pane::None,
            walk_cancel: None,
        }
    }
}

impl ViewData {
    /// Stops the running or queued size walk of this tab.
    pub(crate) fn cancel_walk(&mut self) {
        if let Some(flag) = self.walk_cancel.take() {
            flag.store(true, Ordering::SeqCst);
        }
    }

    fn reset_node_data(&mut self) {
        self.cancel_walk();
        self.entries.clear();
        self.du_entries.clear();
        self.pressure = None;
        self.cleanup.clear();
        self.selected_cleanup.clear();
        self.mounts.clear();
        self.selected_entry = None;
        self.editing_address = false;
        self.list_error = None;
        self.loaded = Flags::default();
        self.loading = Flags::default();
        self.back.clear();
        self.forward.clear();
    }

    /// True while any fetch of this tab is out.
    pub fn busy(&self) -> bool {
        self.loading_nodes
            || self.loading.list
            || self.loading.du
            || self.loading.pressure
            || self.loading.cleanup
    }
}

/// A tab that the pointer holds.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TabDrag {
    pub tab: TabId,
    pub from: PanelId,
    /// The pointer in window points.
    pub pointer: (f32, f32),
    /// False until the pointer has travelled far enough to be a drag and not a press.
    pub moved: bool,
    pub target: Option<DropTarget>,
}

/// The pointer must travel this far, in points, before a press on a tab is a drag.
const DRAG_SLOP: f32 = 6.0;

pub struct AppState {
    jobs: Jobs,
    waker_slot: Option<Arc<Mutex<Option<Waker>>>>,
    connector: Connector,
    store: ConfigStore,
    pub config: AppConfig,
    pub dark_override: Option<bool>,
    /// What this device can do with a daemon. Tests set it to see the phone look on a desktop.
    pub control: local::Control,

    /// The panels and tabs of this window.
    pub ws: Workspace,
    views: BTreeMap<TabId, ViewData>,
    blank: ViewData,
    /// The tab that the pointer holds, while a drag runs.
    pub drag: Option<TabDrag>,
    /// The menu that a panel toolbar button has open.
    pub panel_menu: Option<(PanelId, PanelMenu)>,
    /// The folded parts of the sidebar, by key.
    pub side_closed: BTreeSet<String>,
    /// Compare the names of two folder panels.
    pub compare: bool,
    /// The Jobs card at the bottom of the page is open.
    pub jobs_open: bool,
    geometry: Mutex<Geometry>,
    /// The theme the last view drew with: 0 unknown, 1 light, 2 dark.
    drawn_dark: AtomicU8,
    /// The theme that the Android shell was told last.
    pub(crate) appearance_sent: Option<bool>,
    /// What the Android shell says about "All files access".
    pub storage_access: crate::mobile::StorageAccess,
    /// The time of the last read of the access file.
    pub(crate) storage_polled: Option<f64>,
    /// Keeps frames coming while a launch or a change settles.
    pub(crate) pacing: crate::mobile::Pacing,
    /// False for the first window. A torn-off window closes when its last tab leaves.
    pub torn_off: bool,
    want_quit: bool,
    pending_out: usize,
    peers: Option<Peers>,
    ipc: Option<Ipc>,
    inbox: Receiver<Incoming>,
    inbox_tx: Sender<Incoming>,
    /// The content area of this window on the desktop: x, y, scale. Physical pixels.
    origin: Option<(i32, i32, f64)>,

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
    /// The sharing token of the Add Server form. It is not the server access token.
    pub server_agent_token: TextEdit,
    /// The sharing token that is being edited in a server card, by server id.
    pub agent_edits: BTreeMap<String, TextEdit>,
    /// The "Share this device with this server" switch of the Add Server form.
    pub server_share_local: bool,
    pub form_error: Option<String>,
    pub confirm_remove: Option<String>,

    /// The connection and the nodes of every saved server, for the sidebar.
    pub servers_live: BTreeMap<String, ServerLive>,
    /// The folder where "This Device" opens: the home folder, or the shared storage on a phone.
    pub local_home: String,
    /// The disks of this device, read at start, for the usage bar of the sidebar.
    pub device_mounts: Vec<MountInfo>,
    /// Folders of this device that the sidebar offers: Home, Downloads, the root.
    pub quick_roots: Vec<(&'static str, String)>,
    /// True when the window has system buttons over its top left corner (macOS). The top
    /// then keeps [`crate::theme::MAC_TITLEBAR`] points free. Tests set it on any host.
    pub mac_titlebar: bool,
    /// The phone drawer that holds the device and server tree.
    pub drawer_open: bool,
    /// True when the app started the daemon because a server asked for sharing.
    pub(crate) started_for_sharing: bool,
    /// A Start for sharing is out. Only a Start that succeeds sets `started_for_sharing`.
    sharing_start_pending: bool,
    /// Sharing wants a daemon change, but the first probe of the daemon has not come back.
    /// The change waits for the probe, so a daemon that already runs is never started twice
    /// or stopped by this app.
    sync_pending: bool,
    /// The in-app update of the desktop app.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub update: UpdateModel,
    /// The daemon actions that this window asked for, for tests.
    #[cfg(test)]
    pub(crate) local_log: Vec<Action>,
}

/// The shortest agent token that the sharing daemon accepts.
pub const MIN_AGENT_TOKEN: usize = 16;

/// The text for an agent token that is missing or too short, else `None`.
pub fn agent_token_problem(token: Option<&str>) -> Option<String> {
    match token.map(str::trim).filter(|t| !t.is_empty()) {
        None => Some(format!(
            "Sharing needs an agent token. It must match the server's FILEDECK_AGENT_TOKEN \
             (at least {MIN_AGENT_TOKEN} characters)."
        )),
        Some(t) if t.len() < MIN_AGENT_TOKEN => Some(format!(
            "The agent token is too short. It must match the server's FILEDECK_AGENT_TOKEN \
             (at least {MIN_AGENT_TOKEN} characters)."
        )),
        Some(_) => None,
    }
}

/// Why a phone cannot share itself.
pub const PHONE_SHARE_NOTE: &str =
    "Phones cannot run a background sharing service yet, so this device stays private.";

/// The state of the sharing pill of this device.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SharingState {
    /// Nothing runs and no server asked for sharing.
    Private,
    /// The daemon runs, so a server can reach this device.
    Shared,
    /// A server asked for sharing, but the daemon does not run.
    Waiting,
}

fn fail_text(what: &str, e: &fd_client::ClientError) -> String {
    format!("{what}: {e}")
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
        let (inbox_tx, inbox) = channel();
        let mut s = Self {
            jobs,
            waker_slot: None,
            connector,
            store,
            dark_override: config.dark,
            control: local::control(),
            config,
            ws: Workspace::new(Tab::Browse),
            views: BTreeMap::new(),
            blank: ViewData::default(),
            drag: None,
            panel_menu: None,
            side_closed: BTreeSet::new(),
            compare: false,
            jobs_open: false,
            geometry: Mutex::new(Geometry::default()),
            drawn_dark: AtomicU8::new(0),
            appearance_sent: None,
            storage_access: crate::mobile::StorageAccess::Unknown,
            storage_polled: None,
            pacing: crate::mobile::Pacing::default(),
            torn_off: false,
            want_quit: false,
            pending_out: 0,
            peers: None,
            ipc: None,
            inbox,
            inbox_tx,
            origin: None,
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
            server_agent_token: TextEdit::new(""),
            agent_edits: BTreeMap::new(),
            server_share_local: false,
            form_error: None,
            confirm_remove: None,
            servers_live: BTreeMap::new(),
            local_home: local::default_shared_path(),
            device_mounts: Vec::new(),
            quick_roots: Vec::new(),
            mac_titlebar: cfg!(target_os = "macos"),
            drawer_open: false,
            started_for_sharing: false,
            sharing_start_pending: false,
            sync_pending: false,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            update: UpdateModel::default(),
            #[cfg(test)]
            local_log: Vec::new(),
        };
        s.quick_roots = local_fs::quick_roots(&s.local_home);
        s.local_action(Action::Probe);
        // This Device opens first: it needs no server and no daemon
        s.select_source(Source::Local);
        s.fetch_device_mounts();
        for id in s
            .config
            .servers
            .iter()
            .map(|x| x.id.clone())
            .collect::<Vec<_>>()
        {
            s.fetch_server_nodes(&id);
        }
        if s.config.servers.iter().any(|x| x.share_local) {
            s.sync_sharing();
        }
        s
    }

    /// The app as it runs for a user: worker threads, saved servers, the real daemon.
    ///
    /// On a desktop it also joins the other windows (see [`crate::multiwin`]) and opens the
    /// tab that a tear-off passed on the command line.
    pub fn live() -> Self {
        let (jobs, waker_slot) = Jobs::threaded();
        let mut s = Self::new(
            live_connector(),
            ConfigStore::system(),
            jobs,
            DaemonCtl::system(),
            local::device_info(),
        );
        s.waker_slot = Some(waker_slot.clone());
        if cfg!(not(any(target_os = "android", target_os = "ios"))) {
            let args = multiwin::launch();
            s.join_windows(multiwin::run_dir(), Arc::new(ExeSpawner), &waker_slot);
            if let Some(tab) = args.open_tab {
                s.torn_off = true;
                s.open_here(tab);
            }
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                // every window can check by hand, so Settings, About is right in each one
                let first_window = !s.torn_off;
                if first_window {
                    crate::updater::cleanup_leftovers();
                }
                s.start_updates(Arc::new(crate::updater::ReleaseUpdater), first_window);
            }
        }
        s
    }

    /// Starts this window's listener and registry entry. A window that cannot start them still
    /// works, it only cannot send or receive tabs.
    pub fn join_windows(
        &mut self,
        run_dir: Option<PathBuf>,
        spawner: Arc<dyn Spawner>,
        waker: &Arc<Mutex<Option<Waker>>>,
    ) {
        self.join_windows_with(run_dir, Transport::native(), spawner, waker);
    }

    pub fn join_windows_with(
        &mut self,
        run_dir: Option<PathBuf>,
        transport: Transport,
        spawner: Arc<dyn Spawner>,
        waker: &Arc<Mutex<Option<Waker>>>,
    ) {
        let Some(run_dir) = run_dir else {
            return;
        };
        let ipc = Ipc::start(&run_dir, transport, self.inbox_tx.clone(), waker.clone()).ok();
        self.peers = Some(Peers {
            run_dir,
            own_id: ipc.as_ref().map(|i| i.id().to_owned()),
            spawner,
        });
        self.ipc = ipc;
    }

    /// Deterministic app for headless tests: mock data, inline jobs, no config file, one saved server.
    pub fn demo() -> Self {
        let mut s = Self::empty_demo();
        s.config.servers.push(ServerConfig {
            id: "server-1".to_owned(),
            name: "Demo server".to_owned(),
            address: "https://demo.example.com:8080".to_owned(),
            token: String::new(),
            agent_token: None,
            share_local: false,
        });
        s.fetch_server_nodes("server-1");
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

    // ---- views -----------------------------------------------------------

    /// The id of the tab on screen in the focused panel.
    pub fn cur_id(&self) -> TabId {
        self.ws.focused_tab().map(|t| t.id).unwrap_or(0)
    }

    /// The kind of the tab on screen in the focused panel.
    pub fn tab(&self) -> Tab {
        self.ws
            .focused_tab()
            .map(|t| t.kind)
            .unwrap_or(Tab::Devices)
    }

    /// The data of a tab.
    pub fn view_of(&self, tab: TabId) -> &ViewData {
        self.views.get(&tab).unwrap_or(&self.blank)
    }

    /// The data of the tab in the focused panel.
    pub fn cur(&self) -> &ViewData {
        self.view_of(self.cur_id())
    }

    /// The address bar text of a tab.
    pub fn address_mut(&mut self, tab: TabId) -> &mut TextEdit {
        &mut self.views.entry(tab).or_default().address
    }

    /// The filter text of a tab.
    pub fn filter_mut(&mut self, tab: TabId) -> &mut TextEdit {
        &mut self.views.entry(tab).or_default().filter
    }

    /// Opens a second panel to the right of `panel` with a look at the same place.
    pub fn split_panel(&mut self, panel: PanelId) {
        let Some(kind) = self
            .ws
            .panel(panel)
            .and_then(|p| p.active_tab())
            .map(|t| t.kind)
        else {
            return;
        };
        let before: Vec<TabId> = self
            .ws
            .panels
            .iter()
            .flat_map(|p| p.tabs.iter().map(|t| t.id))
            .collect();
        self.add_tab(panel, kind);
        let new = self
            .ws
            .panels
            .iter()
            .flat_map(|p| p.tabs.iter().map(|t| t.id))
            .find(|id| !before.contains(id));
        if let Some(id) = new {
            self.ws.split_tab(id, panel, Side::Right);
            self.ws.activate(id);
            self.ensure_visible();
        }
    }

    #[cfg(test)]
    pub(crate) fn cur_mut_for_test(&mut self) -> &mut ViewData {
        self.vm()
    }

    fn vm(&mut self) -> &mut ViewData {
        let id = self.cur_id();
        self.views.entry(id).or_default()
    }

    // ---- job plumbing -------------------------------------------------

    fn send(&mut self, tab: TabId, job: Job) {
        let generation = self.views.get(&tab).map_or(0, |v| v.generation);
        self.jobs.send(Request {
            generation,
            view: tab,
            job,
        });
        if self.jobs.is_inline() {
            self.pump();
        }
    }

    /// Takes every finished job from the worker without waiting, and every tab that another
    /// window sent. True when something changed.
    pub fn pump(&mut self) -> bool {
        let mut changed = false;
        while let Some(resp) = self.jobs.try_next() {
            self.apply(resp);
            changed = true;
        }
        while let Ok(msg) = self.inbox.try_recv() {
            self.apply_incoming(msg);
            changed = true;
        }
        changed
    }

    /// True once a torn-off window has no tab left and nothing is still on its way out.
    pub fn should_quit(&self) -> bool {
        (self.want_quit && self.pending_out == 0) || self.update_quit()
    }

    /// True when an install finished and the new app waits for this one to quit.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    fn update_quit(&self) -> bool {
        self.update.quit
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    fn update_quit(&self) -> bool {
        false
    }

    fn ticket(&self, tab: TabId) -> Option<Ticket> {
        let v = self.views.get(&tab)?;
        Some(Ticket {
            generation: v.generation,
            node: v.selected_node.clone()?,
            path: v.current_path.clone(),
        })
    }

    fn fresh(v: &ViewData, t: &Ticket) -> bool {
        t.generation == v.generation
            && v.selected_node.as_deref() == Some(t.node.as_str())
            && t.path == v.current_path
    }

    pub(crate) fn apply(&mut self, resp: Response) {
        let Response {
            generation,
            view,
            mut payload,
        } = resp;
        match payload {
            Payload::Local(status, outcome) => {
                let first = self.local.is_none();
                self.local = Some(status);
                self.local_busy = false;
                if first && std::mem::take(&mut self.sync_pending) {
                    self.sync_sharing();
                }
                if let Some(out) = outcome {
                    self.apply_daemon_outcome(out);
                }
                return;
            }
            Payload::ServerNodes(id, r) => {
                self.apply_server_nodes(&id, r);
                return;
            }
            Payload::DeviceMounts(r) => {
                if let Ok(m) = r {
                    self.device_mounts = m;
                }
                return;
            }
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            Payload::UpdateChecked(_) | Payload::UpdateStage(_) | Payload::UpdateDone(_) => {
                self.apply_update(&payload);
                return;
            }
            other => payload = other,
        }
        let Some(v) = self.views.get_mut(&view) else {
            // the tab is gone: its answer has nowhere to go
            return;
        };
        if generation != v.generation {
            return;
        }
        match payload {
            Payload::Local(..) | Payload::ServerNodes(..) | Payload::DeviceMounts(_) => {}
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            Payload::UpdateChecked(_) | Payload::UpdateStage(_) | Payload::UpdateDone(_) => {}
            Payload::DuPart(t, rows) => {
                if !Self::fresh(v, &t) {
                    return;
                }
                // the walk is still running: show what it has counted
                v.du_entries = rows;
            }
            Payload::Mounts(t, r) => {
                if t.generation != v.generation
                    || v.selected_node.as_deref() != Some(t.node.as_str())
                {
                    return;
                }
                v.loading.pressure = false;
                match r {
                    Ok(m) => {
                        v.mounts = m;
                        v.loaded.pressure = true;
                    }
                    Err(e) => self.last_error = Some(fail_text("Disk", &e)),
                }
            }
            Payload::Nodes(r) => {
                v.loading_nodes = false;
                match r {
                    Ok(nodes) => {
                        let keep = v
                            .selected_node
                            .as_ref()
                            .is_some_and(|n| nodes.iter().any(|x| &x.name == n));
                        if !keep {
                            v.selected_node = nodes.first().map(|n| n.name.clone());
                        }
                        self.status_message = format!("Loaded {} nodes", nodes.len());
                        v.nodes = nodes;
                        v.conn = Conn::Connected;
                        self.last_error = None;
                        self.ensure_loaded_in(view);
                    }
                    Err(e) => {
                        v.conn = Conn::Failed(e.to_string());
                        self.status_message = "Could not reach the server".to_owned();
                        self.last_error = Some(fail_text("Server", &e));
                    }
                }
            }
            Payload::List(t, r) => {
                if !Self::fresh(v, &t) {
                    return;
                }
                v.loading.list = false;
                match r {
                    Ok(entries) => {
                        v.entries = entries;
                        v.list_error = None;
                        v.loaded.list = true;
                    }
                    Err(e) => {
                        v.entries.clear();
                        v.list_error = Some(e.to_string());
                        self.last_error = Some(fail_text("Folder", &e));
                    }
                }
            }
            Payload::Du(t, r) => {
                if !Self::fresh(v, &t) {
                    return;
                }
                v.loading.du = false;
                match r {
                    Ok(du) => {
                        v.du_entries = du;
                        v.loaded.du = true;
                    }
                    Err(e) => self.last_error = Some(fail_text("Sizes", &e)),
                }
            }
            Payload::Pressure(t, r) => {
                if t.generation != v.generation
                    || v.selected_node.as_deref() != Some(t.node.as_str())
                {
                    return;
                }
                v.loading.pressure = false;
                match r {
                    Ok(p) => {
                        v.pressure = Some(p);
                        v.loaded.pressure = true;
                    }
                    Err(e) => self.last_error = Some(fail_text("Disk", &e)),
                }
            }
            Payload::Cleanup(t, r) => {
                if t.generation != v.generation
                    || v.selected_node.as_deref() != Some(t.node.as_str())
                {
                    return;
                }
                v.loading.cleanup = false;
                match r {
                    Ok(c) => {
                        v.cleanup = c;
                        v.loaded.cleanup = true;
                    }
                    Err(e) => self.last_error = Some(fail_text("Cleanup", &e)),
                }
            }
            Payload::Approve(_, paths, r) => {
                let local = v.backend.as_ref().is_some_and(|b| b.is_local());
                // the list is read again after a failure too: items that did move are gone
                v.selected_cleanup.clear();
                v.loaded.cleanup = false;
                v.loaded.pressure &= !local;
                match r {
                    Ok(resp) => {
                        self.status_message = format!(
                            "Queued trash job {} for {} items ({})",
                            resp.id,
                            paths.len(),
                            resp.state
                        );
                        self.last_error = None;
                    }
                    Err(e) => self.last_error = Some(fail_text("Trash job", &e)),
                }
                self.ensure_loaded_in(view);
                if local {
                    // the disk now has more room
                    self.fetch_device_mounts();
                }
            }
        }
    }

    // ---- lazy fetching ------------------------------------------------

    /// Fetches what the focused tab shows and does not have yet. Other tabs stay untouched.
    pub fn ensure_loaded(&mut self) {
        self.ensure_loaded_in(self.cur_id());
    }

    /// Fetches what every tab on screen shows and does not have yet.
    pub fn ensure_visible(&mut self) {
        let ids: Vec<TabId> = self
            .ws
            .panels
            .iter()
            .filter_map(|p| p.active_tab().map(|t| t.id))
            .collect();
        for id in ids {
            self.ensure_loaded_in(id);
        }
    }

    fn ensure_loaded_in(&mut self, tab: TabId) {
        let Some(kind) = self.ws.tab(tab).map(|t| t.kind) else {
            return;
        };
        let Some(ticket) = self.ticket(tab) else {
            return;
        };
        let Some(v) = self.views.get_mut(&tab) else {
            return;
        };
        let Some(backend) = v.backend.clone() else {
            return;
        };
        let job = match kind {
            Tab::Browse if !v.loaded.list && !v.loading.list => {
                v.loading.list = true;
                Job::List { backend, ticket }
            }
            Tab::Sizes if !v.loaded.du && !v.loading.du => {
                v.loading.du = true;
                // a new walk replaces the old one of this tab
                v.cancel_walk();
                let cancel = Arc::new(AtomicBool::new(false));
                v.walk_cancel = Some(cancel.clone());
                Job::Du {
                    backend,
                    ticket,
                    cancel,
                }
            }
            Tab::Pressure if !v.loaded.pressure && !v.loading.pressure => {
                v.loading.pressure = true;
                if backend.is_local() {
                    Job::Mounts { backend, ticket }
                } else {
                    Job::Pressure { backend, ticket }
                }
            }
            Tab::Cleanup if !v.loaded.cleanup && !v.loading.cleanup => {
                v.loading.cleanup = true;
                Job::Cleanup { backend, ticket }
            }
            _ => return,
        };
        self.send(tab, job);
    }

    /// Shows another view in the focused tab, as a link in a browser tab does. The server,
    /// node and folder stay.
    pub fn set_tab(&mut self, tab: Tab) {
        let id = self.cur_id();
        self.ws.set_kind(id, tab);
        self.confirm_remove = None;
        self.drawer_open = false;
        self.panel_menu = None;
        if tab.is_data() && self.cur().source.is_none() {
            // a view of files always looks at something: at this device until told otherwise
            self.select_source(Source::Local);
        }
        self.ensure_loaded();
    }

    /// Reloads the open view: the server list on Devices, the open tab's data elsewhere.
    pub fn refresh(&mut self) {
        // read the access file again at the next poll
        self.storage_polled = None;
        match self.tab() {
            Tab::Devices | Tab::AddServer | Tab::Settings => {
                self.local_action(Action::Probe);
                self.fetch_device_mounts();
                for id in self
                    .config
                    .servers
                    .iter()
                    .map(|x| x.id.clone())
                    .collect::<Vec<_>>()
                {
                    self.fetch_server_nodes(&id);
                }
            }
            _ => {
                let v = self.vm();
                v.cancel_walk();
                v.loaded = Flags::default();
                v.loading = Flags::default();
                v.generation += 1;
                self.ensure_loaded();
            }
        }
    }

    // ---- servers and sources ------------------------------------------

    fn endpoint_of(&self, source: &Source) -> Option<Endpoint> {
        match source {
            // This device has no endpoint: its files are read directly
            Source::Local => None,
            Source::Server(id) => {
                let s = self.config.server(id)?;
                Some(Endpoint {
                    address: s.address.clone(),
                    token: Some(s.token.clone()).filter(|t| !t.is_empty()),
                })
            }
        }
    }

    /// The backend that reads this device's files.
    fn local_backend(&self) -> Arc<dyn Backend> {
        Arc::new(LocalBackend::with_home(
            self.device.name.clone(),
            PathBuf::from(&self.local_home),
        ))
    }

    fn fetch_nodes(&mut self) {
        let tab = self.cur_id();
        let Some(v) = self.views.get_mut(&tab) else {
            return;
        };
        let Some(backend) = v.backend.clone() else {
            return;
        };
        v.loading_nodes = true;
        v.conn = Conn::Connecting;
        self.send(tab, Job::Nodes { backend });
    }

    /// Asks a saved server for its nodes, for the sidebar. No tab is involved.
    pub fn fetch_server_nodes(&mut self, id: &str) {
        let Some(endpoint) = self.endpoint_of(&Source::Server(id.to_owned())) else {
            return;
        };
        let backend = (self.connector)(&endpoint);
        let live = self
            .servers_live
            .entry(id.to_owned())
            .or_insert_with(|| ServerLive {
                conn: Conn::Connecting,
                nodes: Vec::new(),
            });
        live.conn = Conn::Connecting;
        let tab = self.cur_id();
        self.send(
            tab,
            Job::ServerNodes {
                server: id.to_owned(),
                backend,
            },
        );
    }

    fn apply_server_nodes(&mut self, id: &str, r: Result<Vec<NodeInfo>, fd_client::ClientError>) {
        if self.config.server(id).is_none() {
            // the server was removed while the call ran
            return;
        }
        let live = self
            .servers_live
            .entry(id.to_owned())
            .or_insert_with(|| ServerLive {
                conn: Conn::Idle,
                nodes: Vec::new(),
            });
        match r {
            Ok(nodes) => {
                live.conn = Conn::Connected;
                live.nodes = nodes;
            }
            Err(e) => {
                live.conn = Conn::Failed(e.to_string());
                live.nodes.clear();
                self.last_error = Some(fail_text("Server", &e));
            }
        }
    }

    /// Reads the disks of this device, for the sidebar usage bar.
    pub fn fetch_device_mounts(&mut self) {
        let backend = self.local_backend();
        let tab = self.cur_id();
        self.send(tab, Job::DeviceMounts { backend });
    }

    /// Moves "This Device" to another home folder and opens it in the focused tab.
    pub fn set_local_home(&mut self, home: &str) {
        self.local_home = home.to_owned();
        self.quick_roots = local_fs::quick_roots(home);
        self.select_source(Source::Local);
        self.fetch_device_mounts();
    }

    /// The share of the disk of this device that is used, from 0 to 1, when it is known.
    pub fn device_usage(&self) -> Option<f32> {
        local_fs::usage_of(&self.device_mounts, &self.local_home)
    }

    /// Connects the focused tab to a saved server or to this device. Returns at once, the list
    /// arrives later.
    pub fn select_source(&mut self, source: Source) {
        let path = match source {
            Source::Local => self.local_home.clone(),
            Source::Server(_) => "/".to_owned(),
        };
        self.select_source_at(source, None, path);
    }

    /// [`AppState::select_source`] that also opens a node and a folder, for a tab that moved here.
    fn select_source_at(&mut self, source: Source, node: Option<String>, path: String) {
        self.drawer_open = false;
        self.panel_menu = None;
        if source == Source::Local {
            let name = self.device.name.clone();
            let backend = self.local_backend();
            let v = self.vm();
            v.generation += 1;
            v.backend = Some(backend);
            v.source = Some(Source::Local);
            v.conn = Conn::Connected;
            v.nodes = vec![NodeInfo {
                name: name.clone(),
                online: true,
                os: Some(std::env::consts::OS.to_owned()),
                version: None,
                watched: None,
            }];
            v.selected_node = Some(name);
            v.current_path = path;
            v.reset_node_data();
            self.last_error = None;
            self.ensure_loaded();
            return;
        }
        let Some(endpoint) = self.endpoint_of(&source) else {
            self.last_error = Some("That server is no longer saved".to_owned());
            return;
        };
        let backend = (self.connector)(&endpoint);
        let v = self.vm();
        v.generation += 1;
        v.backend = Some(backend);
        v.source = Some(source.clone());
        v.nodes.clear();
        v.selected_node = node;
        v.current_path = path;
        v.reset_node_data();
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

    /// Opens a node of a saved server in the focused tab, at its root, in Browse.
    pub fn open_node(&mut self, server: &str, node: &str) {
        let same = self.cur().source == Some(Source::Server(server.to_owned()))
            && self.cur().conn == Conn::Connected;
        if same {
            self.select_node(node.to_owned());
            return;
        }
        let id = self.cur_id();
        self.ws.set_kind(id, Tab::Browse);
        self.select_source_at(
            Source::Server(server.to_owned()),
            Some(node.to_owned()),
            "/".to_owned(),
        );
    }

    /// Opens the private storage of the app, for when the shared storage is not allowed.
    pub fn open_app_storage(&mut self) {
        let Some(dir) = local_fs::app_storage_dir() else {
            return;
        };
        let _ = std::fs::create_dir_all(&dir);
        self.open_local(&dir.display().to_string());
    }

    /// Opens this device in the focused tab, at `path`, in Browse.
    pub fn open_local(&mut self, path: &str) {
        let id = self.cur_id();
        self.ws.set_kind(id, Tab::Browse);
        self.select_source_at(Source::Local, None, path.to_owned());
    }

    pub fn select_node(&mut self, name: String) {
        let v = self.vm();
        v.generation += 1;
        v.selected_node = Some(name);
        v.current_path = "/".to_owned();
        v.reset_node_data();
        self.set_tab(Tab::Browse);
    }

    pub fn open_dir(&mut self, path: String) {
        let v = self.vm();
        if v.current_path != path {
            let now = v.current_path.clone();
            v.back.push(now);
            v.forward.clear();
        }
        self.load_dir(path);
    }

    /// Shows a folder in the focused tab without touching the history.
    fn load_dir(&mut self, path: String) {
        let v = self.vm();
        v.cancel_walk();
        v.generation += 1;
        v.current_path = path;
        v.entries.clear();
        v.du_entries.clear();
        v.selected_entry = None;
        v.editing_address = false;
        v.list_error = None;
        v.loaded.list = false;
        v.loaded.du = false;
        v.loading.list = false;
        v.loading.du = false;
        self.ensure_loaded();
    }

    /// True when the focused tab shows the files of this device.
    pub fn is_local_view(&self) -> bool {
        self.cur().source == Some(Source::Local)
    }

    /// True when the path of a tab is the top of what Back climbs to.
    pub fn at_top(&self) -> bool {
        let v = self.cur();
        match v.source {
            Some(Source::Local) => v.current_path == self.local_home || v.current_path == "/",
            _ => v.current_path.trim_matches('/').is_empty(),
        }
    }

    pub fn go_up(&mut self) {
        let path = self.cur().current_path.clone();
        if self.is_local_view() {
            self.open_dir(local_fs::parent_path(&path));
            return;
        }
        let path = path.trim_end_matches('/');
        let parent = match path.rfind('/') {
            Some(0) | None => "/".to_owned(),
            Some(i) => path[..i].to_owned(),
        };
        self.open_dir(parent);
    }

    /// A press on a row of the file table. A folder opens when it is already selected, or at
    /// once on a touch screen. Anything else only selects.
    pub fn press_entry(&mut self, path: &str, is_dir: bool, open_at_once: bool) {
        let was = self.cur().selected_entry.as_deref() == Some(path);
        if is_dir && (was || open_at_once) {
            self.open_dir(path.to_owned());
            return;
        }
        self.vm().selected_entry = Some(path.to_owned());
    }

    /// Opens the address bar of the focused tab for typing.
    pub fn edit_address(&mut self) {
        let text = self.cur().current_path.clone();
        let v = self.vm();
        v.address = TextEdit::new(&text);
        v.editing_address = true;
    }

    pub fn cancel_address(&mut self) {
        self.vm().editing_address = false;
    }

    /// Goes to the path that the user typed in the address bar.
    pub fn submit_address(&mut self) {
        let typed = self.cur().address.text.trim().to_owned();
        self.vm().editing_address = false;
        if typed.is_empty() {
            return;
        }
        if self.is_local_view() && !std::path::Path::new(&typed).is_dir() {
            self.last_error = Some(format!("{typed} is not a folder on this device"));
            return;
        }
        let path = if self.is_local_view() || typed.starts_with('/') {
            typed
        } else {
            format!("/{typed}")
        };
        self.open_dir(path);
    }

    pub fn open_add_server(&mut self) {
        self.server_name = TextEdit::new("");
        self.server_address = TextEdit::new("");
        self.server_token = TextEdit::new("");
        self.server_agent_token = TextEdit::new("");
        self.server_share_local = false;
        self.form_error = None;
        self.set_tab(Tab::AddServer);
    }

    pub fn cancel_add_server(&mut self) {
        self.form_error = None;
        self.set_tab(Tab::Devices);
    }

    /// Validates the form and saves the server. The sidebar lists it and loads its nodes.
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
        let share = self.server_share_local && self.can_share();
        let agent_token = self.server_agent_token.text.trim().to_owned();
        if share && let Some(e) = agent_token_problem(Some(&agent_token)) {
            self.form_error = Some(e);
            return;
        }
        let agent_token = (!agent_token.is_empty()).then_some(agent_token);
        self.config.servers.push(ServerConfig {
            id: id.clone(),
            name,
            address,
            token: self.server_token.text.trim().to_owned(),
            agent_token,
            share_local: share,
        });
        self.form_error = None;
        self.save_config();
        let tab = self.cur_id();
        self.ws.set_kind(tab, Tab::Devices);
        self.fetch_server_nodes(&id);
        self.sync_sharing();
    }

    /// Turns the sharing of this device with one server on or off.
    pub fn set_share_local(&mut self, id: &str, on: bool) {
        if on && !self.can_share() {
            self.last_error = Some(PHONE_SHARE_NOTE.to_owned());
            return;
        }
        let Some(server) = self.config.servers.iter_mut().find(|s| s.id == id) else {
            return;
        };
        // sharing can be switched on without a token: the card then shows the error inline
        if server.share_local == on {
            return;
        }
        server.share_local = on;
        self.save_config();
        self.sync_sharing();
    }

    /// True when this device can run the sharing daemon. A phone cannot run a background one.
    pub fn can_share(&self) -> bool {
        !cfg!(any(target_os = "android", target_os = "ios")) && !self.is_mobile()
    }

    /// What the pill of this device shows. It follows the daemon that really runs, so a daemon
    /// from a LaunchAgent or from the Start button counts as shared.
    pub fn sharing_state(&self) -> SharingState {
        if !self.can_share() {
            SharingState::Private
        } else if self.local_running() {
            SharingState::Shared
        } else if self.sharing_anywhere() {
            SharingState::Waiting
        } else {
            SharingState::Private
        }
    }

    /// The agent token that the sharing daemon uses: the one of a shared server that has a
    /// valid one, else any shared server's, else any saved one. It is never the server access token.
    pub fn daemon_token(&self) -> Option<String> {
        let tokens = |shared: bool, valid: bool| {
            self.config
                .servers
                .iter()
                .filter(move |s| !shared || s.share_local)
                .filter_map(|s| s.agent_token.as_deref().map(str::trim))
                .find(|t| !t.is_empty() && (!valid || t.len() >= MIN_AGENT_TOKEN))
                .map(str::to_owned)
        };
        tokens(true, true)
            .or_else(|| tokens(true, false))
            .or_else(|| tokens(false, true))
            .or_else(|| tokens(false, false))
    }

    /// Why the sharing daemon cannot start: the agent token is missing or too short.
    pub fn sharing_token_problem(&self) -> Option<String> {
        agent_token_problem(self.daemon_token().as_deref())
    }

    /// The text of the agent token of a server card: what the user typed, else what is saved.
    pub fn agent_edit(&self, id: &str) -> TextEdit {
        self.agent_edits.get(id).cloned().unwrap_or_else(|| {
            TextEdit::new(
                self.config
                    .server(id)
                    .and_then(|s| s.agent_token.as_deref())
                    .unwrap_or(""),
            )
        })
    }

    /// The edit of the agent token of one server card. It starts from the saved token.
    pub fn agent_edit_mut(&mut self, id: &str) -> &mut TextEdit {
        let start = self.agent_edit(id);
        self.agent_edits.entry(id.to_owned()).or_insert(start)
    }

    /// Saves the agent token that is typed in a server card.
    pub fn save_agent_token(&mut self, id: &str) {
        let typed = self.agent_edit(id).text.trim().to_owned();
        let Some(server) = self.config.servers.iter_mut().find(|s| s.id == id) else {
            return;
        };
        server.agent_token = (!typed.is_empty()).then_some(typed);
        self.agent_edits.remove(id);
        self.save_config();
        self.status_message = "Agent token saved".to_owned();
        self.sync_sharing();
    }

    /// True when at least one saved server gets this device.
    pub fn sharing_anywhere(&self) -> bool {
        self.config.servers.iter().any(|s| s.share_local)
    }

    /// Makes the local daemon match the servers: it runs while a server has `share_local`.
    /// The app stops only a daemon that it started for sharing.
    fn sync_sharing(&mut self) {
        if !self.can_share() {
            return;
        }
        if self.local.is_none() {
            // the first probe is still out: wait for it
            self.sync_pending = true;
            return;
        }
        if self.sharing_anywhere() {
            // never start the daemon without a valid agent token: the card shows why
            if !self.local_running() && self.sharing_token_problem().is_none() {
                self.sharing_start_pending = true;
                self.local_action(Action::Start);
            }
        } else if self.started_for_sharing {
            self.started_for_sharing = false;
            self.local_action(Action::Stop);
        }
    }

    /// The first press asks, the second removes.
    pub fn remove_server(&mut self, id: &str) {
        if self.confirm_remove.as_deref() != Some(id) {
            self.confirm_remove = Some(id.to_owned());
            return;
        }
        self.confirm_remove = None;
        self.config.servers.retain(|s| s.id != id);
        self.servers_live.remove(id);
        if self.config.active_server.as_deref() == Some(id) {
            self.config.active_server = None;
        }
        // every tab that looks at this server goes back to this device
        let gone = Some(Source::Server(id.to_owned()));
        let lost: Vec<TabId> = self
            .views
            .iter()
            .filter(|(_, v)| v.source == gone)
            .map(|(t, _)| *t)
            .collect();
        for t in lost {
            if let Some(v) = self.views.get_mut(&t) {
                v.generation += 1;
                v.source = None;
                v.backend = None;
                v.conn = Conn::Idle;
                v.nodes.clear();
                v.selected_node = None;
                v.reset_node_data();
            }
            let kind = self.ws.tab(t).map(|x| x.kind);
            if kind.is_some_and(Tab::is_data) {
                let keep = self.ws.focused_tab().map(|t| t.id);
                self.ws.activate(t);
                self.select_source(Source::Local);
                if let Some(k) = keep {
                    self.ws.activate(k);
                }
            }
        }
        self.save_config();
        self.sync_sharing();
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

    /// Switches between the dark and the light theme.
    pub fn toggle_dark(&mut self) {
        let dark = self.drawn_dark().unwrap_or(true);
        self.set_dark(!dark);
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

    // ---- panels and tabs ----------------------------------------------

    /// Focuses a tab. Presses inside a panel call this first, so an action works on the tab
    /// that the user pressed in, not on the one that had focus before.
    pub fn focus_tab(&mut self, tab: TabId) {
        let before = self.ws.focus;
        if self.ws.activate(tab) {
            if self.ws.focus != before {
                self.panel_menu = None;
            }
            self.ensure_loaded_in(tab);
        }
    }

    /// Adds a tab to a panel. It starts at the same server, node and folder as the tab that is
    /// active there, so "new tab" is a second look at the same place.
    pub fn add_tab(&mut self, panel: PanelId, kind: Tab) {
        let from = self
            .ws
            .panel(panel)
            .and_then(|p| p.active_tab())
            .map(|t| t.id);
        let spec = from.map(|id| self.spec_of(id));
        self.panel_menu = None;
        let Some(id) = self.ws.add_tab(panel, kind) else {
            return;
        };
        self.views.entry(id).or_default();
        match spec {
            Some(spec) if spec.source.is_some() => {
                if let Some(source) = spec.source {
                    self.select_source_at(source, spec.node, spec.path);
                }
            }
            _ if kind.is_data() => self.select_source(Source::Local),
            _ => {}
        }
    }

    /// Closes a tab. The last tab of a window comes back as Devices in the first window, and
    /// closes a torn-off window.
    pub fn close_tab(&mut self, tab: TabId) {
        if self.ws.close_tab(tab).is_some() {
            if let Some(v) = self.views.get_mut(&tab) {
                v.cancel_walk();
            }
            self.views.remove(&tab);
            self.after_tab_left();
        }
    }

    fn after_tab_left(&mut self) {
        self.panel_menu = None;
        if self.ws.is_empty() {
            if self.torn_off {
                self.want_quit = true;
            } else {
                let id = self.ws.revive(Tab::Browse);
                self.views.entry(id).or_default();
                self.select_source(Source::Local);
            }
        }
        self.ensure_visible();
    }

    /// What a tab shows now, in a form another window can open.
    pub fn spec_of(&self, tab: TabId) -> TabSpec {
        let kind = self.ws.tab(tab).map_or(Tab::Devices, |t| t.kind);
        let v = self.view_of(tab);
        TabSpec {
            kind,
            source: v.source.clone(),
            node: v.selected_node.clone(),
            path: v.current_path.clone(),
        }
    }

    /// Opens a tab from another window in the focused panel.
    pub fn open_here(&mut self, spec: TabSpec) -> TabId {
        let panel = self.ws.focus;
        self.open_in(panel, None, spec)
    }

    fn open_in(&mut self, panel: PanelId, index: Option<usize>, spec: TabSpec) -> TabId {
        let id = if self.ws.is_empty() {
            self.ws.revive(spec.kind)
        } else {
            let panel = if self.ws.panel(panel).is_some() {
                panel
            } else {
                self.ws.focus
            };
            let at = index.unwrap_or(usize::MAX);
            self.ws
                .insert_tab(panel, at, spec.kind)
                .unwrap_or_else(|| self.ws.revive(spec.kind))
        };
        self.want_quit = false;
        self.views.entry(id).or_default();
        if let Some(source) = spec.source {
            self.select_source_at(source, spec.node, spec.path);
        }
        id
    }

    // ---- dragging tabs ------------------------------------------------

    /// The view calls this each frame with the panel and tab rectangles it measured.
    /// The view tells which theme it drew with.
    pub fn set_drawn_dark(&self, dark: bool) {
        let next = if dark { 2 } else { 1 };
        let prev = self.drawn_dark.swap(next, Ordering::Relaxed);
        if cfg!(target_os = "android")
            && prev != next
            && let Some(dir) = crate::config::config_dir(&crate::config::DirEnv::system())
        {
            let _ = crate::mobile::publish_appearance(&dir, dark);
        }
    }

    /// The theme the last view drew with, if a view ran.
    pub fn drawn_dark(&self) -> Option<bool> {
        match self.drawn_dark.load(Ordering::Relaxed) {
            1 => Some(false),
            2 => Some(true),
            _ => None,
        }
    }

    /// True while a fetch of any tab is out.
    pub fn any_busy(&self) -> bool {
        self.local_busy || self.views.values().any(ViewData::busy)
    }

    pub fn set_geometry(&self, g: Geometry) {
        if let Ok(mut slot) = self.geometry.lock() {
            *slot = g;
        }
    }

    pub fn geometry(&self) -> Geometry {
        match self.geometry.lock() {
            Ok(g) => g.clone(),
            Err(p) => p.into_inner().clone(),
        }
    }

    fn hit(&self, x: f32, y: f32, from: PanelId) -> Option<DropTarget> {
        self.geometry().hit(x, y, from)
    }

    /// A press on a tab starts a drag. It becomes a real drag once the pointer moves.
    pub fn tab_drag_start(&mut self, tab: TabId, x: f32, y: f32) {
        let Some(from) = self.ws.panel_of(tab) else {
            return;
        };
        self.focus_tab(tab);
        self.panel_menu = None;
        self.drag = Some(TabDrag {
            tab,
            from,
            pointer: (x, y),
            moved: false,
            target: None,
        });
    }

    /// `dx` and `dy` are how far the pointer travelled since the press.
    pub fn tab_drag_move(&mut self, x: f32, y: f32, dx: f32, dy: f32) {
        let Some(mut d) = self.drag else {
            return;
        };
        d.pointer = (x, y);
        d.moved = d.moved || dx.abs().max(dy.abs()) >= DRAG_SLOP;
        d.target = if d.moved {
            self.hit(x, y, d.from)
        } else {
            None
        };
        self.drag = Some(d);
    }

    /// Ends the drag. `screen` is the pointer on the desktop, when the system gives it.
    pub fn tab_drag_end(&mut self, x: f32, y: f32, cancelled: bool, screen: Option<(i32, i32)>) {
        let Some(d) = self.drag.take() else {
            return;
        };
        if cancelled || !d.moved {
            return;
        }
        let Some(target) = self.hit(x, y, d.from) else {
            return;
        };
        match self.ws.drop_tab(d.tab, target) {
            Dropped::Nothing => {}
            Dropped::Moved => {
                self.after_tab_left();
            }
            Dropped::Outside => self.tear_off(d.tab, screen),
        }
    }

    /// Moves a tab out of this window: into the window under `screen`, or into a new window.
    pub fn tear_off(&mut self, tab: TabId, screen: Option<(i32, i32)>) {
        let Some(peers) = self.peers.clone() else {
            self.last_error = Some("This device opens one window only".to_owned());
            return;
        };
        if self.ws.tab(tab).is_none() {
            return;
        }
        let spec = self.spec_of(tab);
        self.close_tab(tab);
        self.pending_out += 1;
        let tx = self.inbox_tx.clone();
        let waker = self.waker_slot.clone();
        let sent = spec.clone();
        let started = std::thread::Builder::new()
            .name("filedeck-tearoff".to_owned())
            .spawn(move || {
                let msg = match peers.tear_off(sent.clone(), screen) {
                    Ok(TearOutcome::Handed { .. }) => {
                        Incoming::Sent("Moved the tab to another window".to_owned())
                    }
                    Ok(TearOutcome::Spawned) => {
                        Incoming::Sent("Opened the tab in a new window".to_owned())
                    }
                    Err(why) => Incoming::Returned { tab: sent, why },
                };
                let _ = tx.send(msg);
                if let Some(slot) = waker
                    && let Ok(g) = slot.lock()
                    && let Some(w) = g.clone()
                {
                    w();
                }
            });
        if started.is_err() {
            self.pending_out -= 1;
            self.open_here(spec);
            self.last_error = Some("Could not start a window".to_owned());
        }
    }

    /// Moves the focused tab into a new window. The pop-out button and the keyboard call this.
    pub fn pop_out(&mut self, tab: TabId) {
        self.tear_off(tab, None);
    }

    fn apply_incoming(&mut self, msg: Incoming) {
        match msg {
            Incoming::Adopt { tab, at } => {
                let place = at.and_then(|p| self.local_point(p));
                let id = match place.and_then(|(x, y)| self.hit(x, y, 0)) {
                    Some(DropTarget::Strip { panel, index }) => {
                        self.open_in(panel, Some(index), tab)
                    }
                    Some(DropTarget::Split { panel, side }) => {
                        let id = self.open_in(panel, None, tab);
                        self.ws.split_tab(id, panel, side);
                        id
                    }
                    _ => self.open_here(tab),
                };
                self.ws.activate(id);
                self.ensure_visible();
                self.status_message = "A tab arrived from another window".to_owned();
            }
            Incoming::Sent(note) => {
                self.pending_out = self.pending_out.saturating_sub(1);
                self.status_message = note;
            }
            Incoming::Returned { tab, why } => {
                self.pending_out = self.pending_out.saturating_sub(1);
                self.open_here(tab);
                self.last_error = Some(why);
            }
        }
    }

    /// A desktop point (physical pixels) in this window's points, if the window knows where it is.
    fn local_point(&self, (x, y): (i32, i32)) -> Option<(f32, f32)> {
        let (ox, oy, scale) = self.origin?;
        let scale = if scale > 0.0 { scale } else { 1.0 };
        Some((
            ((f64::from(x) - f64::from(ox)) / scale) as f32,
            ((f64::from(y) - f64::from(oy)) / scale) as f32,
        ))
    }

    /// The window moved or resized. Other windows read its place from the registry.
    pub fn set_placement(&mut self, content: (i32, i32), size: (u32, u32), scale: f64) {
        self.origin = Some((content.0, content.1, scale));
        if let Some(ipc) = &self.ipc {
            let w = i32::try_from(size.0).unwrap_or(i32::MAX);
            let h = i32::try_from(size.1).unwrap_or(i32::MAX);
            ipc.set_rect([content.0, content.1, w, h]);
        }
    }

    /// Puts a message in the inbox as if another window had sent it.
    #[cfg(test)]
    pub(crate) fn push_incoming(&self, msg: Incoming) {
        let _ = self.inbox_tx.send(msg);
    }

    /// True when this window can send tabs to other windows.
    pub fn can_pop_out(&self) -> bool {
        self.peers.is_some()
    }

    /// The registry entry of this window, when it has a channel.
    pub fn window_entry(&self) -> Option<multiwin::Entry> {
        self.ipc.as_ref().map(Ipc::entry)
    }

    // ---- this device --------------------------------------------------

    pub fn local_running(&self) -> bool {
        self.local.as_ref().is_some_and(|l| l.running)
    }

    fn local_action(&mut self, action: Action) {
        // a test records Start and Stop and never starts or stops a real daemon
        #[cfg(test)]
        if matches!(action, Action::Start | Action::Stop) {
            self.local_log.push(action);
            return;
        }
        if action != Action::Probe {
            self.local_busy = true;
        }
        let job = Job::Local {
            action,
            ctl: self.daemon_ctl.clone(),
            settings: self.config.local.clone(),
            name: self.device.name.clone(),
            token: self.daemon_token(),
        };
        let tab = self.cur_id();
        self.send(tab, job);
    }

    pub(crate) fn apply_daemon_outcome(&mut self, out: daemon::Outcome) {
        let mut lines: Vec<String> = out.message.lines().map(str::to_owned).collect();
        if out.needs_sudo {
            lines.push(
                "Root rights are needed. Run the command above in Terminal, then press Replace again."
                    .to_owned(),
            );
        }
        self.daemon_message = lines;
        // only a Start that worked means that this app owns the daemon
        if std::mem::take(&mut self.sharing_start_pending) && out.ok {
            self.started_for_sharing = true;
        }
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
        let v = self.vm();
        if !v.selected_cleanup.remove(path) {
            v.selected_cleanup.insert(path.to_owned());
        }
    }

    pub fn approve_selected_cleanup(&mut self) {
        let tab = self.cur_id();
        let (Some(backend), Some(ticket)) = (self.cur().backend.clone(), self.ticket(tab)) else {
            return;
        };
        if self.cur().selected_cleanup.is_empty() {
            self.status_message = "Select at least one item first".to_owned();
            return;
        }
        let paths: Vec<String> = self.cur().selected_cleanup.iter().cloned().collect();
        self.send_approve(tab, backend, ticket, paths);
    }

    /// Deletes everything in the trash of this device for good, to free its disk space.
    pub fn empty_local_trash(&mut self) {
        let tab = self.cur_id();
        let (Some(backend), Some(ticket)) = (self.cur().backend.clone(), self.ticket(tab)) else {
            return;
        };
        let paths: Vec<String> = self
            .cur()
            .cleanup
            .iter()
            .filter(|g| g.id == local_fs::TRASH_GROUP)
            .flat_map(|g| g.items.iter().map(|i| i.path.clone()))
            .collect();
        if paths.is_empty() {
            self.status_message = "The trash is empty".to_owned();
            return;
        }
        self.send_approve(tab, backend, ticket, paths);
    }

    fn send_approve(
        &mut self,
        tab: TabId,
        backend: Arc<dyn Backend>,
        ticket: Ticket,
        paths: Vec<String>,
    ) {
        self.send(
            tab,
            Job::Approve {
                backend,
                ticket,
                paths,
            },
        );
    }
}
