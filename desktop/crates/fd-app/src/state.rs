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
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};

use fd_client::share_link::{SHARE_INACTIVE, ShareLink};
use fd_client::{
    Backend, CleanupGroup, ClientError, DiskHistory, DiskPressureSnapshot, DuEntry, FsEntry,
    MockBackend, MountInfo, NodeInfo, OpsJobCounts, OpsJobProgress, OpsJobStatus, ServerClient,
    ViewAsTarget, is_insecure_remote_http,
};
use rune::{TextEdit, Waker};

use crate::config::{
    AppConfig, ConfigStore, LocalSettings, ServerConfig, SidePanelLayout, normalise_address,
};
use crate::local::{self, DeviceInfo};
use crate::local_fs::{self, LocalBackend};
use crate::multiwin::{
    self, ExeSpawner, Incoming, Ipc, Peers, Spawner, TabSpec, TearOutcome, Transport,
};
use crate::share_qr::SharePanel;
use crate::sharing::{self, ShareHost, ShareRun, ShareSpec, SharingLock, SharingStateFile};
use crate::worker::{Job, Jobs, Payload, Request, Response, Ticket};
use crate::workspace::{DropTarget, Dropped, Geometry, PanelId, Side, TabId, Workspace};

mod auth;
mod share_links;
mod shell;
mod side_panel;
pub use auth::{AuthStatus, PendingHttpAction, ServerAuthState};
pub use shell::{Pane, PanelMenu, SortKey, ThemeMode};
pub use side_panel::{
    DecodedPreview, HEX_DUMP_MAX_BYTES, LoadState, PREVIEW_IMAGE_MAX_BYTES, PREVIEW_TEXT_MAX_BYTES,
    PreviewBody, PreviewContent, PreviewImage, PropsTab, SidePanelData, format_hex_dump,
    looks_like_text,
};

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod update;
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub use update::{Banner, UpdateModel, UpdateStatus};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum Tab {
    Devices,
    Browse,
    /// The folder size list of a node (the file panel's size view). Not the web Storage view.
    Sizes,
    /// The Storage view of the web app: the groups of the server in a sunburst.
    Storage,
    Pressure,
    Cleanup,
    /// The Job status view (web `jobs`).
    Jobs,
    /// The Node health view (web `nodes`).
    Nodes,
    /// The Live events view (web `events`).
    Events,
    Settings,
    /// The form that adds a server. It is not in the navigation: Devices stays lit.
    AddServer,
}

impl Tab {
    /// The tabs in the navigation, in order.
    pub const ALL: [Tab; 10] = [
        Tab::Browse,
        Tab::Storage,
        Tab::Sizes,
        Tab::Jobs,
        Tab::Pressure,
        Tab::Nodes,
        Tab::Events,
        Tab::Cleanup,
        Tab::Devices,
        Tab::Settings,
    ];

    /// The view buttons of the sidebar, in the order of the web `VIEW_ORDER`
    /// (web/src/ViewPanel.tsx). A test reads that constant and compares.
    pub const VIEW_ORDER: [Tab; 1] = [Tab::Storage];

    pub fn label(self) -> &'static str {
        match self {
            Tab::Devices | Tab::AddServer => "Devices",
            Tab::Browse => "Browse",
            Tab::Sizes => "Folder sizes",
            Tab::Storage => "Storage",
            Tab::Pressure => "Live disks",
            Tab::Cleanup => "Cleanup",
            Tab::Jobs => "Job status",
            Tab::Nodes => "Node health",
            Tab::Events => "Live events",
            Tab::Settings => "Settings",
        }
    }

    pub fn key(self) -> &'static str {
        match self {
            Tab::Devices | Tab::AddServer => "tab-devices",
            Tab::Browse => "tab-browse",
            Tab::Sizes => "tab-sizes",
            Tab::Storage => "tab-storage",
            Tab::Pressure => "tab-pressure",
            Tab::Cleanup => "tab-cleanup",
            Tab::Jobs => "tab-jobs",
            Tab::Nodes => "tab-nodes",
            Tab::Events => "tab-events",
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

/// Which section of Settings is shown on a phone viewport (mo-3wghse).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum SettingsSection {
    #[default]
    Appearance,
    ShareDevice,
    About,
}

impl SettingsSection {
    pub fn label(self) -> &'static str {
        match self {
            Self::Appearance => "Appearance",
            Self::ShareDevice => "Share this device",
            Self::About => "About",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Conn {
    Idle,
    Connecting,
    Connected,
    Failed(String),
}

/// What a connector needs to reach one server.
#[derive(Clone, PartialEq, Eq)]
pub struct Endpoint {
    pub address: String,
    pub token: Option<String>,
    pub session_cookie: Option<String>,
    pub view_as: Option<String>,
}

impl std::fmt::Debug for Endpoint {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Endpoint")
            .field("address", &self.address)
            .field("view_as", &self.view_as)
            .finish_non_exhaustive()
    }
}

/// Makes the HTTP backend for an endpoint. Tests give one that returns a mock.
pub type Connector = Arc<dyn Fn(&Endpoint) -> Arc<dyn Backend> + Send + Sync>;

pub fn live_connector() -> Connector {
    Arc::new(|e: &Endpoint| {
        Arc::new(ServerClient::with_auth(
            e.address.clone(),
            e.token.clone(),
            e.session_cookie.clone(),
            e.view_as.clone(),
        ))
    })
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
    pub mounts: bool,
    pub cleanup: bool,
}

/// Everything one tab shows: where it looks and what it has fetched.
///
/// Each tab owns one, so two panels can show two servers, or two folders, at once.
pub struct ViewData {
    pub source: Option<Source>,
    pub conn: Conn,
    backend: Option<Arc<dyn Backend>>,
    pub(crate) generation: u64,
    pub nodes: Vec<NodeInfo>,
    pub selected_node: Option<String>,
    pub current_path: String,
    pub entries: Vec<FsEntry>,
    pub du_entries: Vec<DuEntry>,
    pub pressure: Option<DiskPressureSnapshot>,
    pub cleanup: Vec<CleanupGroup>,
    pub selected_cleanup: BTreeSet<String>,
    /// Error shown inside the Cleanup view when loading or submitting fails.
    pub cleanup_error: Option<String>,
    /// Confirmation banner/dialog open before moving selected cleanup items to trash.
    pub cleanup_confirm_open: bool,
    /// Latest server-side cleanup trash job status, polled while live.
    pub cleanup_job: Option<OpsJobStatus>,
    pub(crate) cleanup_job_poll_at: Option<Instant>,
    pub(crate) cleanup_job_poll_in_flight: bool,
    /// The disks of this device or the selected server node.
    pub mounts: Vec<MountInfo>,
    pub disk_history_mount: Option<String>,
    pub disk_history: Option<Result<DiskHistory, ClientError>>,
    /// The row that a press selected in Browse.
    pub selected_entry: Option<String>,
    /// Narrows the Browse list to the names that hold this text.
    pub filter: TextEdit,
    /// The address bar while the user types a path.
    pub address: TextEdit,
    pub editing_address: bool,
    /// Why the folder could not be read, when it could not.
    pub list_error: Option<String>,
    /// Why the size scan could not start, when Android refused the storage. Other failures
    /// go to the footer.
    pub du_error: Option<String>,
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
    /// The explicitly opened side panel content.
    pub pane: Pane,
    pub side_panel: SidePanelLayout,
    preview_closed_for: Option<String>,
    pub(crate) share_panel: Option<Result<SharePanel, String>>,
    pub(crate) show_licences: bool,
    required_node: Option<String>,
    /// Stops the size walk of this tab. Set when the tab moves on or closes.
    walk_cancel: Option<Arc<AtomicBool>>,
    /// Loaded preview content, properties, permissions, git info and size jobs.
    pub side_data: SidePanelData,
    /// Cached filtered and sorted row indices for the Browse table.
    pub(crate) shown_cache: std::cell::RefCell<Option<shell::ShownCache>>,
}

/// The two sub-tabs of the Storage view, matching the web `STORAGE_TABS`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum StorageTab {
    #[default]
    Map,
    Disk,
}

/// The Storage view of the web app: the mode, the node and the slice that are picked, and the
/// answer of the server (web `StorageView` and `useSWR` of `/api/groups`).
#[derive(Debug, Clone, Default)]
pub struct StorageState {
    pub tab: StorageTab,
    pub mode: crate::storage::Mode,
    /// The node of the selector. `None` is "All nodes".
    pub node: Option<String>,
    /// The id of the picked slice.
    pub selected: Option<String>,
    /// The server that answered, and what it said.
    pub server: Option<String>,
    pub result: Option<fd_client::groups::GroupsResult>,
    pub error: Option<String>,
    pub loading: bool,
    /// The node that the loaded answer is for.
    pub loaded_for: Option<Option<String>>,
    /// When the last request went out.
    pub fetched_at: Option<Instant>,
    /// Monotonic id for the latest `/api/groups` request so late replies are dropped.
    pub request_id: u64,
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
            cleanup_error: None,
            cleanup_confirm_open: false,
            cleanup_job: None,
            cleanup_job_poll_at: None,
            cleanup_job_poll_in_flight: false,
            mounts: Vec::new(),
            disk_history_mount: None,
            disk_history: None,
            selected_entry: None,
            filter: TextEdit::new(""),
            address: TextEdit::new(""),
            editing_address: false,
            list_error: None,
            du_error: None,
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
            side_panel: SidePanelLayout::default(),
            preview_closed_for: None,
            share_panel: None,
            show_licences: false,
            required_node: None,
            walk_cancel: None,
            side_data: SidePanelData::default(),
            shown_cache: std::cell::RefCell::new(None),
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
        self.cleanup_error = None;
        self.cleanup_confirm_open = false;
        self.cleanup_job = None;
        self.cleanup_job_poll_at = None;
        self.cleanup_job_poll_in_flight = false;
        self.mounts.clear();
        self.disk_history_mount = None;
        self.disk_history = None;
        self.selected_entry = None;
        self.preview_closed_for = None;
        self.editing_address = false;
        self.list_error = None;
        self.du_error = None;
        self.loaded = Flags::default();
        self.loading = Flags::default();
        self.back.clear();
        self.forward.clear();
        self.side_data.reset_for(None, false, None, self.generation);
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
    /// The pane dimensions at the start of a divider drag.
    pub(crate) pane_resize: Option<crate::side_panel::PaneResize>,
    /// The live width during a sidebar drag, before the setting is saved.
    pub(crate) sidebar_drag_width: Option<f32>,
    /// The menu that a panel toolbar button has open.
    pub panel_menu: Option<(PanelId, PanelMenu)>,
    /// The folded parts of the sidebar, by key.
    pub side_closed: BTreeSet<String>,
    /// Compare the names of two folder panels.
    pub compare: bool,
    /// The Jobs card at the bottom of the page is open.
    pub jobs_open: bool,
    /// The Storage view: what it shows and what the server last answered.
    pub storage: StorageState,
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
    /// Set when the settings file cannot be written or could not be loaded at startup.
    /// Network results never clear it.
    pub config_error: Option<String>,
    /// True when `config.json` existed at startup but could not be read or parsed.
    /// While set, `save_config` refuses to overwrite the file on disk.
    config_save_blocked: bool,

    pub device: DeviceInfo,
    /// Starts and stops the sharing services, one for each shared server.
    shares: Arc<dyn ShareHost>,
    /// What the sharing service of each server does now, by server id.
    pub share_runs: BTreeMap<String, ShareRun>,
    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    pub(crate) tray: Option<crate::tray::SharingTray>,
    /// The role of this process for the sharing services: owner, or follower of another process.
    sharing_role: SharingRole,
    /// The config folder. It holds the lock file and the state file of the sharing services.
    /// `None` when settings stay in memory: then no service can start (fail closed).
    pub(crate) share_root: Option<PathBuf>,
    /// What the owner wrote to the state file last, so it writes only a change.
    published: Option<BTreeMap<String, ShareRun>>,
    /// The size and the time of `config.json` when this process last looked at it.
    config_stamp: Option<(SystemTime, u64)>,
    /// When this process last looked at the files of the other processes.
    others_at: Option<Instant>,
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
    imported_link: Option<ShareLink>,
    pub(crate) qr_credentials_cleared: bool,
    qr_serial: u64,
    qr_scan: Option<(TabId, u64, Arc<AtomicBool>)>,
    #[cfg(target_os = "ios")]
    ios_qr_picker: Option<u64>,
    #[cfg(target_os = "ios")]
    ios_share_copy: Option<String>,
    pub confirm_remove: Option<String>,

    /// The connection and the nodes of every saved server, for the sidebar.
    pub servers_live: BTreeMap<String, ServerLive>,
    /// Per-server account auth and visibility-only View-as state.
    pub servers_auth: BTreeMap<String, ServerAuthState>,
    /// Server id currently open in the account sign-in dialog, if any.
    pub sign_in_server: Option<String>,
    pub sign_in_user: TextEdit,
    pub sign_in_pass: TextEdit,
    pub sign_in_busy: bool,
    pub sign_in_error: Option<String>,
    /// Credential action awaiting explicit user confirmation for non-localhost `http://`.
    pub pending_http_confirm: Option<PendingHttpAction>,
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
    /// Active section in phone Settings dropdown (mo-3wghse).
    pub(crate) settings_section: SettingsSection,
    /// True when the phone Settings section dropdown is open.
    pub(crate) settings_menu_open: bool,
    /// The in-app update of the desktop app.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    pub update: UpdateModel,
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

/// The role of this process for the sharing services.
enum SharingRole {
    /// No other process to compete with, for settings in memory and for tests. It acts as owner.
    Standalone,
    /// Holds the OS lock. Only this process starts `filedeckd`, and it publishes their state.
    /// The lock is only held, never read: it frees itself when it drops.
    Owner(#[allow(dead_code)] SharingLock),
    /// Another process owns the services. This one starts nothing and shows the published state.
    Follower,
    /// The app is quitting. This process starts nothing and never takes the lock again.
    Gone,
}

/// How often a process looks at the files of the other processes.
/// How often the Storage view asks the server again, as the web `storageRefreshMs`.
pub(crate) const STORAGE_EVERY: Duration = Duration::from_secs(60);
pub(crate) const OTHERS_EVERY: Duration = Duration::from_millis(500);
pub(crate) const CLEANUP_JOB_POLL_INTERVAL: Duration = Duration::from_millis(400);

/// The state of the sharing pill of this device.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SharingState {
    /// No sharing service runs, so no server sees this device.
    Private,
    /// At least one sharing service runs, so a server can reach this device.
    Shared,
}

fn fail_text(what: &str, e: &fd_client::ClientError) -> String {
    format!("{what}: {e}")
}

impl AppState {
    pub fn new(
        connector: Connector,
        store: ConfigStore,
        jobs: Jobs,
        shares: Arc<dyn ShareHost>,
        device: DeviceInfo,
    ) -> Self {
        let loaded_cfg = store.load_startup();
        let config = loaded_cfg.config;
        let startup_config_error = loaded_cfg.error;
        let config_save_blocked = loaded_cfg.block_saves;
        let shared = local::effective_path(&config.local);
        let store_dir = store
            .path()
            .and_then(std::path::Path::parent)
            .map(PathBuf::from);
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
            pane_resize: None,
            sidebar_drag_width: None,
            panel_menu: None,
            side_closed: BTreeSet::new(),
            compare: false,
            jobs_open: false,
            storage: StorageState::default(),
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
            config_error: startup_config_error,
            config_save_blocked,
            device,
            shares,
            share_runs: BTreeMap::new(),
            #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
            tray: None,
            sharing_role: SharingRole::Standalone,
            share_root: store_dir,
            published: None,
            config_stamp: None,
            others_at: None,
            shared_path: TextEdit::new(&shared),
            server_name: TextEdit::new(""),
            server_address: TextEdit::new(""),
            server_token: TextEdit::new(""),
            server_agent_token: TextEdit::new(""),
            agent_edits: BTreeMap::new(),
            server_share_local: false,
            form_error: None,
            imported_link: None,
            qr_credentials_cleared: false,
            qr_serial: 0,
            qr_scan: None,
            #[cfg(target_os = "ios")]
            ios_qr_picker: None,
            #[cfg(target_os = "ios")]
            ios_share_copy: None,
            confirm_remove: None,
            servers_live: BTreeMap::new(),
            servers_auth: BTreeMap::new(),
            sign_in_server: None,
            sign_in_user: TextEdit::new(""),
            sign_in_pass: TextEdit::new(""),
            sign_in_busy: false,
            sign_in_error: None,
            pending_http_confirm: None,
            local_home: local::default_shared_path(),
            device_mounts: Vec::new(),
            quick_roots: Vec::new(),
            mac_titlebar: cfg!(target_os = "macos"),
            drawer_open: false,
            settings_section: SettingsSection::Appearance,
            settings_menu_open: false,
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            update: UpdateModel::default(),
        };
        s.quick_roots = local_fs::quick_roots(&s.local_home);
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
            s.fetch_server_auth(&id);
        }
        s
    }

    /// The app as it runs for a user: worker threads, saved servers, the real sharing services.
    ///
    /// On a desktop it also joins the other windows (see [`crate::multiwin`]) and opens the
    /// tab that a tear-off passed on the command line.
    pub fn live() -> Self {
        let (jobs, waker_slot) = Jobs::threaded();
        let mut s = Self::new(
            live_connector(),
            ConfigStore::system(),
            jobs,
            Self::real_shares(),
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
        // one process owns the sharing services (an OS lock decides): any window, torn-off or not,
        // and a second app start are only followers when another process holds the lock
        s.start_sharing();
        s
    }

    /// The host that starts the sharing services of a desktop. A phone gets one that starts nothing.
    fn real_shares() -> Arc<dyn ShareHost> {
        if local::control() == local::Control::None {
            Arc::new(sharing::NoHost)
        } else {
            Arc::new(sharing::ProcessHost::new(crate::daemon::Layout::system()))
        }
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
            session_cookie: None,
            share_local: false,
            share_port: None,
        });
        s.fetch_server_nodes("server-1");
        s.fetch_server_auth("server-1");
        s.select_server("server-1");
        s
    }

    /// Like [`AppState::demo`] but with no saved server, the first-run state.
    pub fn empty_demo() -> Self {
        Self::new(
            mock_connector(),
            ConfigStore::memory(),
            Jobs::inline(),
            // tests never start a real service
            Arc::new(sharing::NoHost),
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
        &mut self.view_mut(tab).address
    }

    /// The filter text of a tab.
    pub fn filter_mut(&mut self, tab: TabId) -> &mut TextEdit {
        &mut self.view_mut(tab).filter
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

    pub(crate) fn cur_mut(&mut self) -> &mut ViewData {
        self.vm()
    }

    fn vm(&mut self) -> &mut ViewData {
        self.view_mut(self.cur_id())
    }

    fn view_mut(&mut self, id: TabId) -> &mut ViewData {
        let side_panel = self.config.side_panel;
        self.views.entry(id).or_insert_with(|| ViewData {
            side_panel,
            ..ViewData::default()
        })
    }

    pub(crate) fn toggle_licences(&mut self) {
        let view = self.vm();
        view.show_licences = !view.show_licences;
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
        let mut changed = self.refresh_sharing();
        changed |= self.poll_others();
        let now = Instant::now();
        self.poll_size_jobs(now);
        self.poll_cleanup_jobs(now);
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
            Payload::ScanQr(serial, result) => {
                self.apply_qr_scan(view, serial, result);
                return;
            }
            Payload::PreviewRead(ticket, result) => {
                self.apply_preview_read(view, ticket, *result);
                return;
            }
            Payload::EntryProps(ticket, result) => {
                self.apply_entry_props(view, ticket, result);
                return;
            }
            Payload::GitInfo(ticket, result) => {
                self.apply_git_info(view, ticket, *result);
                return;
            }
            Payload::SetPerms(ticket, result) => {
                self.apply_set_perms(view, ticket, result);
                return;
            }
            Payload::SizeJob(ticket, result) => {
                self.apply_size_job(view, ticket, result);
                return;
            }
            Payload::SizeJobRestored(ticket, result) => {
                self.apply_size_job_restored(view, ticket, result);
                return;
            }
            Payload::ServerNodes(id, r) => {
                self.apply_server_nodes(&id, r);
                return;
            }
            Payload::AuthMe(id, r) => {
                self.apply_auth_me(&id, r);
                return;
            }
            Payload::Login(id, r) => {
                self.apply_login(&id, r);
                return;
            }
            Payload::Logout(id, r) => {
                self.apply_logout(&id, r);
                return;
            }
            Payload::AdminAccounts(id, r) => {
                self.apply_admin_accounts(&id, r);
                return;
            }
            Payload::Groups(server, node, request_id, r) => {
                let st = &mut self.storage;
                if request_id != st.request_id
                    || st.server.as_deref() != Some(server.as_str())
                    || st.node != node
                {
                    return;
                }
                st.loading = false;
                let mut unauthorized = false;
                match r {
                    Ok(g) => {
                        st.result = Some(g);
                        st.error = None;
                        st.loaded_for = Some(node);
                    }
                    Err(e) => {
                        unauthorized = e.is_unauthorized();
                        st.error = Some(crate::storage_view::groups_failure_text(&e));
                    }
                }
                if unauthorized {
                    self.mark_server_unauthorized(&server);
                }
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
        let view_server_id = match self.views.get(&view).and_then(|v| v.source.as_ref()) {
            Some(Source::Server(id)) => Some(id.clone()),
            _ => None,
        };
        let Some(v) = self.views.get_mut(&view) else {
            // the tab is gone: its answer has nowhere to go
            return;
        };
        if generation != v.generation {
            return;
        }
        match payload {
            Payload::ServerNodes(..)
            | Payload::AuthMe(..)
            | Payload::Login(..)
            | Payload::Logout(..)
            | Payload::AdminAccounts(..)
            | Payload::Groups(..)
            | Payload::DeviceMounts(_)
            | Payload::ScanQr(..)
            | Payload::PreviewRead(..)
            | Payload::EntryProps(..)
            | Payload::GitInfo(..)
            | Payload::SetPerms(..)
            | Payload::SizeJob(..)
            | Payload::SizeJobRestored(..) => {}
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
                if v.source == Some(Source::Local) {
                    v.loading.pressure = false;
                    match r {
                        Ok(m) => {
                            v.mounts = m;
                            v.loaded.pressure = true;
                        }
                        Err(e) => self.last_error = Some(fail_text("Disk", &e)),
                    }
                } else {
                    v.loading.mounts = false;
                    // Retry on refresh or a node change. An older server can lack this route.
                    v.loaded.mounts = true;
                    v.mounts = r.unwrap_or_default();
                }
            }
            Payload::DiskHistory(t, mount, result) => {
                if v.selected_node.as_deref() == Some(t.node.as_str())
                    && v.disk_history_mount.as_deref() == Some(mount.as_str())
                {
                    v.disk_history = Some(result);
                }
            }
            Payload::Nodes(r) => {
                v.loading_nodes = false;
                match r {
                    Ok(nodes) => {
                        if let Some(required) = &v.required_node
                            && !nodes.iter().any(|node| &node.name == required)
                        {
                            v.nodes = nodes;
                            v.selected_node = None;
                            v.conn = Conn::Connected;
                            self.last_error =
                                Some(format!("This server does not list the device {required}."));
                            return;
                        }
                        if let Some(required) = v.required_node.take() {
                            v.selected_node = Some(required);
                        }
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
                        let unauthorized = e.is_unauthorized();
                        v.conn = Conn::Failed(e.to_string());
                        self.status_message = if unauthorized {
                            "Sign-in required".to_owned()
                        } else {
                            "Could not reach the server".to_owned()
                        };
                        self.last_error = Some(fail_text("Server", &e));
                        if unauthorized && let Some(id) = view_server_id {
                            self.mark_server_unauthorized(&id);
                        }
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
                        let unauthorized = e.is_unauthorized();
                        v.entries.clear();
                        v.list_error = Some(e.to_string());
                        self.last_error = Some(fail_text("Folder", &e));
                        if unauthorized && let Some(id) = view_server_id {
                            self.mark_server_unauthorized(&id);
                        }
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
                        v.du_error = None;
                        v.loaded.du = true;
                    }
                    Err(e) if local_fs::is_storage_denied(&e.to_string()) => {
                        // the panel explains this and offers the permission: no raw footer
                        v.du_entries.clear();
                        v.du_error = Some(e.to_string());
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
                        v.cleanup_error = None;
                        v.loaded.cleanup = true;
                    }
                    Err(e) => {
                        let unauthorized = e.is_unauthorized();
                        v.cleanup_error = Some(e.to_string());
                        self.last_error = Some(fail_text("Cleanup", &e));
                        if unauthorized && let Some(id) = view_server_id {
                            self.mark_server_unauthorized(&id);
                        }
                    }
                }
            }
            Payload::Approve(_ticket, paths, r) => {
                let local = v.backend.as_ref().is_some_and(|b| b.is_local());
                // the list is read again after a failure too: items that did move are gone
                v.selected_cleanup.clear();
                v.cleanup_confirm_open = false;
                v.loaded.cleanup = false;
                v.loaded.pressure &= !local;
                match r {
                    Ok(resp) => {
                        v.cleanup_error = None;
                        if !local {
                            let live = matches!(resp.state.as_str(), "queued" | "running");
                            v.cleanup_job = Some(OpsJobStatus {
                                id: resp.id.clone(),
                                op: "trash".to_owned(),
                                state: resp.state.clone(),
                                counts: OpsJobCounts {
                                    total: paths.len() as u64,
                                    ..OpsJobCounts::default()
                                },
                                progress: OpsJobProgress::default(),
                                error: None,
                            });
                            v.cleanup_job_poll_in_flight = false;
                            v.cleanup_job_poll_at =
                                live.then(|| Instant::now() + CLEANUP_JOB_POLL_INTERVAL);
                        }
                        self.status_message = format!(
                            "Queued trash job {} for {} items ({})",
                            resp.id,
                            paths.len(),
                            resp.state
                        );
                        self.last_error = None;
                    }
                    Err(e) => {
                        let unauthorized = e.is_unauthorized();
                        v.cleanup_error = Some(e.to_string());
                        self.last_error = Some(fail_text("Trash job", &e));
                        if unauthorized && let Some(id) = view_server_id {
                            self.mark_server_unauthorized(&id);
                        }
                    }
                }
                self.ensure_loaded_in(view);
                if local {
                    // the disk now has more room
                    self.fetch_device_mounts();
                }
            }
            Payload::CleanupJob(t, r) => {
                if t.generation != v.generation
                    || v.selected_node.as_deref() != Some(t.node.as_str())
                {
                    return;
                }
                v.cleanup_job_poll_in_flight = false;
                match r {
                    Ok(job) => {
                        let live = job.is_live();
                        let state = job.state.clone();
                        let err_msg = job.error.clone();
                        v.cleanup_job = Some(job);
                        if live {
                            v.cleanup_job_poll_at =
                                Some(Instant::now() + CLEANUP_JOB_POLL_INTERVAL);
                        } else {
                            v.cleanup_job_poll_at = None;
                            if let Some(err) = err_msg {
                                v.cleanup_error = Some(err);
                            }
                            self.status_message = format!("Trash job {state}");
                            v.loaded.cleanup = false;
                            self.ensure_loaded_in(view);
                        }
                    }
                    Err(e) => {
                        v.cleanup_job_poll_at = None;
                        v.cleanup_error = Some(e.to_string());
                    }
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
        if kind == Tab::Storage {
            self.ensure_storage();
            return;
        }
        let Some(ticket) = self.ticket(tab) else {
            return;
        };
        let view_as = self
            .views
            .get(&tab)
            .is_some_and(|v| self.is_source_view_as(&v.source));
        let Some(v) = self.views.get_mut(&tab) else {
            return;
        };
        if kind == Tab::Cleanup && view_as {
            v.cleanup.clear();
            v.selected_cleanup.clear();
            v.cleanup_error = None;
            v.cleanup_confirm_open = false;
            v.loaded.cleanup = true;
            v.loading.cleanup = false;
            return;
        }
        let Some(backend) = v.backend.clone() else {
            return;
        };
        let sidebar_mounts = if kind.is_data()
            && !backend.is_local()
            && !v.loaded.mounts
            && !v.loading.mounts
            && v.nodes.iter().any(|n| n.name == ticket.node && n.online)
        {
            v.loading.mounts = true;
            Some(Job::Mounts {
                backend: backend.clone(),
                ticket: ticket.clone(),
            })
        } else {
            None
        };
        let job = match kind {
            Tab::Browse if !v.loaded.list && !v.loading.list => {
                v.loading.list = true;
                Some(Job::List { backend, ticket })
            }
            Tab::Sizes if !v.loaded.du && !v.loading.du => {
                v.loading.du = true;
                // a new walk replaces the old one of this tab
                v.cancel_walk();
                let cancel = Arc::new(AtomicBool::new(false));
                v.walk_cancel = Some(cancel.clone());
                Some(Job::Du {
                    backend,
                    ticket,
                    cancel,
                })
            }
            Tab::Pressure if !v.loaded.pressure && !v.loading.pressure => {
                v.loading.pressure = true;
                if backend.is_local() {
                    Some(Job::Mounts { backend, ticket })
                } else {
                    Some(Job::Pressure { backend, ticket })
                }
            }
            Tab::Cleanup if !v.loaded.cleanup && !v.loading.cleanup => {
                v.loading.cleanup = true;
                Some(Job::Cleanup { backend, ticket })
            }
            _ => None,
        };
        if let Some(job) = job {
            self.send(tab, job);
        }
        if let Some(job) = sidebar_mounts {
            self.send(tab, job);
        }
    }

    /// Shows another view in the focused tab, as a link in a browser tab does. The server,
    /// node and folder stay.
    pub fn set_tab(&mut self, tab: Tab) {
        let id = self.cur_id();
        if self.tab() == Tab::AddServer && tab != Tab::AddServer {
            self.cancel_qr_scan();
        }
        self.vm().share_panel = None;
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

    /// A view button of the sidebar, as the web `openView` works: the view opens as a panel
    /// beside the focused one, or the panel that already shows it takes the focus.
    pub fn open_view(&mut self, tab: Tab) {
        self.drawer_open = false;
        self.panel_menu = None;
        let open = self
            .ws
            .panels
            .iter()
            .find_map(|p| p.tabs.iter().find(|t| t.kind == tab).map(|t| t.id));
        if let Some(id) = open {
            self.ws.activate(id);
            self.ensure_visible();
            return;
        }
        let at = self.ws.focus;
        // the panel that you start from keeps the tab that it shows
        let kept = self.ws.panel(at).and_then(|p| p.active_tab()).map(|t| t.id);
        let before: Vec<TabId> = self
            .ws
            .panels
            .iter()
            .flat_map(|p| p.tabs.iter().map(|t| t.id))
            .collect();
        self.add_tab(at, tab);
        let new = self
            .ws
            .panels
            .iter()
            .flat_map(|p| p.tabs.iter().map(|t| t.id))
            .find(|id| !before.contains(id));
        if let Some(id) = new {
            self.ws.split_tab(id, at, Side::Right);
            if let Some(k) = kept {
                self.ws.activate(k);
            }
            self.ws.activate(id);
            self.ensure_visible();
            self.ensure_loaded();
        }
    }

    /// How many panels show a folder. A view panel does not count (web `folderLeaves`).
    pub fn folder_panels(&self) -> usize {
        self.ws
            .panels
            .iter()
            .filter(|p| p.active_tab().is_some_and(|t| t.kind == Tab::Browse))
            .count()
    }

    /// Reloads the open view: the server list on Devices, the open tab's data elsewhere.
    pub fn refresh(&mut self) {
        // read the access file again at the next poll
        self.storage_polled = None;
        if self.tab() == Tab::Storage {
            self.refresh_storage();
            return;
        }
        match self.tab() {
            Tab::Devices | Tab::AddServer | Tab::Settings => {
                self.refresh_sharing();
                self.sync_with_others();
                self.fetch_device_mounts();
                for id in self
                    .config
                    .servers
                    .iter()
                    .map(|x| x.id.clone())
                    .collect::<Vec<_>>()
                {
                    self.fetch_server_nodes(&id);
                    self.fetch_server_auth(&id);
                }
            }
            _ => {
                let v = self.vm();
                v.cancel_walk();
                v.loaded = Flags::default();
                v.loading = Flags::default();
                v.generation += 1;
                v.disk_history_mount = None;
                v.disk_history = None;
                let generation = v.generation;
                v.side_data.reset_for(None, false, None, generation);
                self.ensure_loaded();
                self.sync_side_panel();
            }
        }
    }

    // ---- servers and sources ------------------------------------------

    pub(super) fn endpoint_of(&self, source: &Source) -> Option<Endpoint> {
        match source {
            // This device has no endpoint: its files are read directly
            Source::Local => None,
            Source::Server(id) => {
                let s = self.config.server(id)?;
                let view_as = self
                    .servers_auth
                    .get(id)
                    .and_then(|a| a.view_as.as_ref())
                    .map(ViewAsTarget::header_value);
                Some(Endpoint {
                    address: s.address.clone(),
                    token: Some(s.token.clone()).filter(|t| !t.is_empty()),
                    session_cookie: s.session_cookie.clone().filter(|c| !c.is_empty()),
                    view_as,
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

    /// The server that the Storage view reads: the first saved server.
    pub fn storage_server(&self) -> Option<String> {
        self.config.servers.first().map(|s| s.id.clone())
    }

    /// Asks the server for the groups of the picked node, when the Storage view has not got them.
    /// Returns `true` only when a request actually went out.
    pub fn ensure_storage(&mut self) -> bool {
        let Some(id) = self.storage_server() else {
            return false;
        };
        let want = self.storage.node.clone();
        let st = &self.storage;
        if st.loading
            || (st.server.as_deref() == Some(id.as_str())
                && st.loaded_for.as_ref() == Some(&want)
                && st.error.is_none())
        {
            return false;
        }
        let Some(endpoint) = self.endpoint_of(&Source::Server(id.clone())) else {
            return false;
        };
        let backend = (self.connector)(&endpoint);
        if self.storage.server.as_deref() != Some(id.as_str()) {
            self.storage.result = None;
            self.storage.selected = None;
            self.storage.error = None;
            self.storage.loaded_for = None;
        }
        self.storage.server = Some(id.clone());
        self.storage.loading = true;
        self.storage.fetched_at = Some(Instant::now());
        self.storage.request_id = self.storage.request_id.wrapping_add(1);
        let request_id = self.storage.request_id;
        let tab = self.cur_id();
        self.send(
            tab,
            Job::Groups {
                backend,
                server: id,
                node: want,
                request_id,
            },
        );
        true
    }

    /// Asks the server again. The old answer stays on screen until the new one comes.
    /// Returns `true` only when a request actually went out.
    pub fn refresh_storage(&mut self) -> bool {
        self.storage.loaded_for = None;
        self.ensure_storage()
    }

    fn storage_tab_shown(&self) -> bool {
        self.ws
            .panels
            .iter()
            .any(|p| p.active_tab().is_some_and(|t| t.kind == Tab::Storage))
    }

    /// When to wake an idle window so the 60 s Storage refresh fires on mobile too.
    pub(crate) fn storage_wake_after(&self) -> Option<Duration> {
        if !self.storage_tab_shown() || self.storage.loading || self.storage_server().is_none() {
            return None;
        }
        let at = self.storage.fetched_at?;
        Some(STORAGE_EVERY.saturating_sub(at.elapsed()))
    }

    /// The web asks again every 60 s. Returns `true` only when a request actually went out.
    pub fn poll_storage(&mut self) -> bool {
        let Some(at) = self.storage.fetched_at else {
            return false;
        };
        if !self.storage_tab_shown() || self.storage.loading || at.elapsed() < STORAGE_EVERY {
            return false;
        }
        self.refresh_storage()
    }

    /// Picks the node of the Storage selector, and asks the server again.
    pub fn set_storage_node(&mut self, node: Option<String>) {
        self.storage.node = node;
        self.storage.selected = None;
        self.storage.loading = false;
        self.storage.error = None;
        // the data of the old node must not show under the new node
        self.storage.result = None;
        self.storage.loaded_for = None;
        self.storage.request_id = self.storage.request_id.wrapping_add(1);
        self.ensure_storage();
    }

    pub fn set_storage_mode(&mut self, mode: crate::storage::Mode) {
        self.storage.mode = mode;
    }

    pub fn set_storage_tab(&mut self, tab: StorageTab) {
        self.storage.tab = tab;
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
                let unauthorized = e.is_unauthorized();
                live.conn = Conn::Failed(e.to_string());
                live.nodes.clear();
                self.last_error = Some(fail_text("Server", &e));
                if unauthorized {
                    self.mark_server_unauthorized(id);
                }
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
        self.select_endpoint(source, node, path, false);
    }

    fn select_endpoint(
        &mut self,
        source: Source,
        node: Option<String>,
        path: String,
        require_node: bool,
    ) {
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
            v.required_node = None;
            v.current_path = path;
            v.reset_node_data();
            self.last_error = None;
            self.ensure_loaded();
            self.sync_side_panel();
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
        v.required_node = if require_node { node.clone() } else { None };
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
        self.sync_side_panel();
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

    fn open_imported_node(&mut self, server: String, node: String) {
        let id = self.cur_id();
        self.ws.set_kind(id, Tab::Browse);
        self.select_endpoint(Source::Server(server), Some(node), "/".to_owned(), true);
    }

    /// Reads again every view of this device that is on screen, and starts its scan. The user
    /// comes back from Settings with the permission on: nothing needs a restart or a press.
    pub fn reload_local_views(&mut self) {
        let ids: Vec<TabId> = self
            .views
            .iter()
            .filter(|(_, v)| v.source == Some(Source::Local))
            .map(|(id, _)| *id)
            .collect();
        for &id in &ids {
            if let Some(v) = self.views.get_mut(&id) {
                v.cancel_walk();
                v.loaded = Default::default();
                v.loading = Default::default();
                v.list_error = None;
                v.du_error = None;
                v.generation += 1;
                let generation = v.generation;
                v.side_data.reset_for(None, false, None, generation);
            }
        }
        self.last_error = None;
        self.ensure_visible();
        for id in ids {
            self.sync_side_panel_tab(id);
        }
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
        v.required_node = None;
        v.current_path = "/".to_owned();
        v.reset_node_data();
        self.set_tab(Tab::Browse);
        self.sync_side_panel();
    }

    pub(crate) fn open_mount(&mut self, path: String) {
        self.ws.set_kind(self.cur_id(), Tab::Browse);
        self.drawer_open = false;
        self.open_dir(path);
    }

    pub(crate) fn toggle_disk_history(&mut self, mount: &str) {
        let tab = self.cur_id();
        let Some(ticket) = self.ticket(tab) else {
            return;
        };
        let v = self.vm();
        let Some(backend) = v.backend.clone() else {
            return;
        };
        v.disk_history = None;
        if v.disk_history_mount.as_deref() == Some(mount) {
            v.disk_history_mount = None;
            return;
        }
        v.disk_history_mount = Some(mount.to_owned());
        self.send(
            tab,
            Job::DiskHistory {
                backend,
                ticket,
                mount: mount.to_owned(),
            },
        );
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
        v.preview_closed_for = None;
        v.editing_address = false;
        v.list_error = None;
        v.du_error = None;
        v.loaded.list = false;
        v.loaded.du = false;
        v.loading.list = false;
        v.loading.du = false;
        v.loading.mounts = false;
        let generation = v.generation;
        v.side_data.reset_for(None, false, None, generation);
        self.ensure_loaded();
        self.sync_side_panel();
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
        let v = self.vm();
        v.selected_entry = Some(path.to_owned());
        if !was {
            v.preview_closed_for = None;
        }
        self.sync_side_panel();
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
        self.imported_link = None;
        self.cancel_qr_scan();
        self.qr_credentials_cleared = false;
        self.set_tab(Tab::AddServer);
    }

    pub fn cancel_add_server(&mut self) {
        self.form_error = None;
        self.imported_link = None;
        self.set_tab(Tab::Devices);
    }

    /// Validates the form and saves the server. If credentials are sent over non-localhost
    /// `http://`, asks for explicit confirmation first (D14).
    pub fn submit_server(&mut self) {
        if self.qr_scan_active(self.cur_id()) {
            return;
        }
        let imported = self
            .imported_link
            .as_ref()
            .filter(|link| self.server_address.text.trim() == link.url());
        let scanned = self.imported_link.as_ref().and_then(ShareLink::credential);
        if let Some(credential) = scanned {
            if imported.is_none() && self.server_token.text.trim() == credential.token {
                self.form_error = Some(
                    "Scan a sharing token for this address or clear the access token.".to_owned(),
                );
                return;
            }
            if credential.expired() && self.server_token.text.trim() == credential.token {
                self.form_error = Some(SHARE_INACTIVE.to_owned());
                return;
            }
        }
        let base = imported.map_or(self.server_address.text.as_str(), ShareLink::base_url);
        let address = match normalise_address(base) {
            Ok(a) => a,
            Err(e) => {
                self.form_error = Some(e);
                return;
            }
        };
        let share = self.server_share_local && self.can_share();
        let agent_token = self.server_agent_token.text.trim();
        if share && let Some(e) = agent_token_problem(Some(agent_token)) {
            self.form_error = Some(e);
            return;
        }
        let has_credentials = !self.server_token.text.trim().is_empty() || !agent_token.is_empty();
        if has_credentials && is_insecure_remote_http(&address) {
            self.form_error = None;
            self.pending_http_confirm = Some(PendingHttpAction::AddServer { address });
            return;
        }
        self.commit_submit_server();
    }

    pub(super) fn commit_submit_server(&mut self) {
        if self.qr_scan_active(self.cur_id()) {
            return;
        }
        let imported = self
            .imported_link
            .as_ref()
            .filter(|link| self.server_address.text.trim() == link.url());
        let scanned = self.imported_link.as_ref().and_then(ShareLink::credential);
        if let Some(credential) = scanned {
            if imported.is_none() && self.server_token.text.trim() == credential.token {
                self.form_error = Some(
                    "Scan a sharing token for this address or clear the access token.".to_owned(),
                );
                return;
            }
            if credential.expired() && self.server_token.text.trim() == credential.token {
                self.form_error = Some(SHARE_INACTIVE.to_owned());
                return;
            }
        }
        let node = imported.and_then(ShareLink::node).map(str::to_owned);
        let base = imported.map_or(self.server_address.text.as_str(), ShareLink::base_url);
        let address = match normalise_address(base) {
            Ok(a) => a,
            Err(e) => {
                self.form_error = Some(e);
                return;
            }
        };
        if let Some(saved) = self
            .config
            .servers
            .iter_mut()
            .find(|s| s.address == address)
        {
            if imported.and_then(ShareLink::credential).is_some()
                && !self.server_token.text.trim().is_empty()
            {
                let id = saved.id.clone();
                saved.token = self.server_token.text.trim().to_owned();
                self.form_error = None;
                self.imported_link = None;
                self.save_config();
                self.set_tab(Tab::Devices);
                self.fetch_server_nodes(&id);
                self.fetch_server_auth(&id);
                if let Some(node) = node {
                    self.open_imported_node(id, node);
                }
                return;
            }
            if let Some(node) = &node {
                let id = saved.id.clone();
                self.form_error = None;
                self.imported_link = None;
                self.open_imported_node(id, node.clone());
                return;
            }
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
            session_cookie: None,
            share_local: share,
            share_port: None,
        });
        self.form_error = None;
        self.imported_link = None;
        self.save_config();
        let tab = self.cur_id();
        self.ws.set_kind(tab, Tab::Devices);
        self.fetch_server_nodes(&id);
        self.fetch_server_auth(&id);
        self.sync_sharing();
        if let Some(node) = node {
            self.open_imported_node(id, node);
        }
    }

    /// Turns the sharing of this device with one server on or off. Sharing is automatic: on
    /// starts the sharing service of this server, off stops that service only.
    pub fn set_share_local(&mut self, id: &str, on: bool) {
        if on && !self.can_share() {
            self.last_error = Some(PHONE_SHARE_NOTE.to_owned());
            return;
        }
        let Some(server) = self.config.servers.iter_mut().find(|s| s.id == id) else {
            return;
        };
        if server.share_local == on {
            return;
        }
        server.share_local = on;
        self.save_config();
        self.sync_sharing();
    }

    /// True when this device can run the sharing services. A phone cannot run a background one.
    pub fn can_share(&self) -> bool {
        !cfg!(any(target_os = "android", target_os = "ios")) && !self.is_mobile()
    }

    /// Settings sections applicable on this platform (mo-ikbf2c, mo-3wghse).
    pub fn settings_sections(&self) -> Vec<SettingsSection> {
        let mut out = vec![SettingsSection::Appearance];
        if self.can_share() {
            out.push(SettingsSection::ShareDevice);
        }
        out.push(SettingsSection::About);
        out
    }

    /// Active settings section, falling back to Appearance if ShareDevice is not applicable.
    pub fn active_settings_section(&self) -> SettingsSection {
        if self.settings_section == SettingsSection::ShareDevice && !self.can_share() {
            SettingsSection::Appearance
        } else {
            self.settings_section
        }
    }

    pub fn set_settings_section(&mut self, section: SettingsSection) {
        self.settings_section = section;
        self.settings_menu_open = false;
    }

    /// What the pill of this device shows. It follows the services that really run.
    pub fn sharing_state(&self) -> SharingState {
        if self.can_share() && !self.shared_with().is_empty() {
            SharingState::Shared
        } else {
            SharingState::Private
        }
    }

    /// The saved servers whose sharing service runs now, in list order.
    pub fn shared_with(&self) -> Vec<&ServerConfig> {
        self.config
            .servers
            .iter()
            .filter(|s| {
                s.share_local
                    && matches!(self.share_runs.get(&s.id), Some(ShareRun::Running { .. }))
            })
            .collect()
    }

    /// The port that the sharing service of one server listens on, when it runs.
    pub fn share_port_of(&self, id: &str) -> Option<u16> {
        match self.share_runs.get(id) {
            Some(ShareRun::Running { port }) => Some(*port),
            _ => None,
        }
    }

    /// Why the sharing of one server failed: a token that is missing or too short, or a service
    /// that did not start or stopped. `None` while it works or when sharing is off.
    pub fn share_error_of(&self, id: &str) -> Option<String> {
        let server = self.config.server(id)?;
        if !server.share_local || !self.can_share() {
            return None;
        }
        match self.share_runs.get(id) {
            Some(ShareRun::Failed(e)) => Some(e.clone()),
            _ => agent_token_problem(server.agent_token.as_deref()),
        }
    }

    /// Every server whose sharing failed, with the reason, for the Settings card.
    pub fn share_errors(&self) -> Vec<(String, String)> {
        self.config
            .servers
            .iter()
            .filter_map(|s| self.share_error_of(&s.id).map(|e| (s.name.clone(), e)))
            .collect()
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

    /// Saves the agent token that is typed in a server card. A service that runs with the old
    /// token restarts with the new one. Prompts before sending over non-localhost `http://` (D14).
    pub fn save_agent_token(&mut self, id: &str) {
        let typed = self.agent_edit(id).text.trim().to_owned();
        let Some(address) = self.config.server(id).map(|s| s.address.clone()) else {
            return;
        };
        if !typed.is_empty() && is_insecure_remote_http(&address) {
            self.pending_http_confirm = Some(PendingHttpAction::SaveAgentToken {
                server_id: id.to_owned(),
                address,
            });
            return;
        }
        self.commit_save_agent_token(id);
    }

    pub(super) fn commit_save_agent_token(&mut self, id: &str) {
        let typed = self.agent_edit(id).text.trim().to_owned();
        let Some(server) = self.config.servers.iter_mut().find(|s| s.id == id) else {
            return;
        };
        let new = (!typed.is_empty()).then_some(typed);
        let changed = server.agent_token != new;
        server.agent_token = new;
        self.agent_edits.remove(id);
        self.save_config();
        self.status_message = "Agent token saved".to_owned();
        if changed {
            self.restart_share(id);
        } else {
            self.sync_sharing();
        }
    }

    /// True when at least one saved server gets this device.
    pub fn sharing_anywhere(&self) -> bool {
        self.config.servers.iter().any(|s| s.share_local)
    }

    /// True when this process may start sharing services: it is the owner, or nothing competes.
    pub fn owns_sharing(&self) -> bool {
        matches!(
            self.sharing_role,
            SharingRole::Standalone | SharingRole::Owner(_)
        )
    }

    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    pub(crate) fn sync_tray(&mut self) {
        let owner = self.owns_sharing();
        if let Some(tray) = &mut self.tray {
            tray.sync(owner, &self.config.servers, &self.share_runs);
        }
    }

    /// Takes part in the election at app start: the process that gets the lock owns the services
    /// and starts one for each server with sharing on and a valid agent token. A process that
    /// does not get it starts nothing and shows the state that the owner publishes.
    pub fn start_sharing(&mut self) {
        if matches!(self.sharing_role, SharingRole::Standalone)
            && self.can_share()
            && let Some(dir) = self.share_root.clone()
        {
            self.sharing_role = match SharingLock::acquire(&dir) {
                Some(lock) => SharingRole::Owner(lock),
                None => SharingRole::Follower,
            };
            self.config_stamp = self.config_file_stamp();
        }
        if self.owns_sharing() {
            self.sync_sharing();
        } else {
            self.read_published();
        }
    }

    /// Makes the services match the servers: a service runs for exactly the servers that have
    /// sharing on. A service that runs is left alone, and a service of a server that is gone or
    /// switched off stops. Other servers are never touched. Only the owner does it.
    fn sync_sharing(&mut self) {
        if !self.can_share() || !self.owns_sharing() {
            return;
        }
        let wanted: Vec<String> = self
            .config
            .servers
            .iter()
            .filter(|s| s.share_local)
            .map(|s| s.id.clone())
            .collect();
        let stale: Vec<String> = self
            .share_runs
            .keys()
            .filter(|id| !wanted.contains(id))
            .cloned()
            .collect();
        for id in stale {
            self.shares.stop(&id);
            self.share_runs.remove(&id);
        }
        self.remove_orphan_share_dirs();
        for id in wanted {
            if !matches!(self.share_runs.get(&id), Some(ShareRun::Running { .. })) {
                self.start_share(&id);
            }
        }
        self.publish_sharing();
    }

    /// Removes the state folder of every server that is gone. Best effort: a folder that stays
    /// behind costs only disk space.
    fn remove_orphan_share_dirs(&self) {
        let Some(root) = &self.share_root else {
            return;
        };
        let keep: BTreeSet<PathBuf> = self
            .config
            .servers
            .iter()
            .map(|s| sharing::data_dir(root, &s.id))
            .collect();
        let Ok(entries) = std::fs::read_dir(root.join("sharing")) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() && !keep.contains(&path) {
                let _ = std::fs::remove_dir_all(&path);
            }
        }
    }

    /// Starts the service of one server. It fails closed: without a valid agent token, or
    /// without a config folder for its state, nothing starts, the card of this server shows
    /// why, and the other servers keep running. Only the owner starts services.
    fn start_share(&mut self, id: &str) {
        if !self.owns_sharing() {
            return;
        }
        let Some(server) = self.config.server(id).cloned() else {
            return;
        };
        let token = server.agent_token.clone().unwrap_or_default();
        if let Some(e) = agent_token_problem(Some(&token)) {
            self.shares.stop(id);
            self.share_runs.insert(id.to_owned(), ShareRun::Failed(e));
            return;
        }
        let Some(root) = self.share_root.clone() else {
            self.shares.stop(id);
            self.share_runs.insert(
                id.to_owned(),
                ShareRun::Failed(
                    "No settings folder is available, so sharing stays off.".to_owned(),
                ),
            );
            return;
        };
        let spec = ShareSpec {
            server_id: id.to_owned(),
            node: self.device.name.clone(),
            root: local::effective_path(&self.config.local),
            data_dir: sharing::data_dir(&root, id),
            token: token.trim().to_owned(),
            preferred_port: server.share_port,
        };
        match self.shares.start(&spec) {
            Ok(port) => {
                self.share_runs
                    .insert(id.to_owned(), ShareRun::Running { port });
                if server.share_port != Some(port)
                    && let Some(s) = self.config.servers.iter_mut().find(|s| s.id == id)
                {
                    s.share_port = Some(port);
                    self.save_config();
                }
            }
            Err(e) => {
                self.share_runs.insert(id.to_owned(), ShareRun::Failed(e));
            }
        }
    }

    /// Stops and starts the service of one server, for a new token.
    fn restart_share(&mut self, id: &str) {
        if self.owns_sharing()
            && self.config.server(id).is_some_and(|s| s.share_local)
            && self.can_share()
        {
            self.shares.stop(id);
            self.share_runs.remove(id);
        }
        self.sync_sharing();
    }

    /// Restarts every running service, for a new shared folder.
    fn restart_all_shares(&mut self) {
        if !self.owns_sharing() {
            return;
        }
        let running: Vec<String> = self
            .share_runs
            .iter()
            .filter(|(_, r)| matches!(r, ShareRun::Running { .. }))
            .map(|(id, _)| id.clone())
            .collect();
        for id in running {
            self.start_share(&id);
        }
        // a service that failed before gets another try with the new folder
        self.sync_sharing();
    }

    /// Reads the state of the services again: a service that stopped by itself shows its error.
    /// Quick: it only asks the child processes. A follower has none, it reads the state file.
    pub fn refresh_sharing(&mut self) -> bool {
        if !self.owns_sharing() {
            return false;
        }
        let mut changed = false;
        let running: Vec<String> = self
            .share_runs
            .iter()
            .filter(|(_, r)| matches!(r, ShareRun::Running { .. }))
            .map(|(id, _)| id.clone())
            .collect();
        for id in running {
            if let Some(now) = self.shares.poll(&id)
                && self.share_runs.get(&id) != Some(&now)
            {
                self.share_runs.insert(id, now);
                changed = true;
            }
        }
        self.publish_sharing();
        changed
    }

    /// The owner writes what its services do, when it changed, for the other processes.
    fn publish_sharing(&mut self) {
        if !matches!(self.sharing_role, SharingRole::Owner(_)) {
            return;
        }
        let Some(dir) = &self.share_root else {
            return;
        };
        if self.published.as_ref() == Some(&self.share_runs) {
            return;
        }
        // a write that fails is not tried again until the state changes: no write at each frame
        let _ = SharingStateFile::from_runs(&self.share_runs).write(dir);
        self.published = Some(self.share_runs.clone());
    }

    /// A follower takes the published state. True when it changed what the window shows.
    fn read_published(&mut self) -> bool {
        let Some(dir) = &self.share_root else {
            return false;
        };
        let runs = SharingStateFile::read(dir).to_runs();
        if runs == self.share_runs {
            return false;
        }
        self.share_runs = runs;
        true
    }

    /// The size and the time of the settings file, `None` when there is none.
    fn config_file_stamp(&self) -> Option<(SystemTime, u64)> {
        let meta = std::fs::metadata(self.store.path()?).ok()?;
        Some((meta.modified().ok()?, meta.len()))
    }

    /// Looks at the files of the other processes, at most twice a second. See
    /// [`AppState::sync_with_others`].
    fn poll_others(&mut self) -> bool {
        let now = Instant::now();
        if self
            .others_at
            .is_some_and(|t| now.duration_since(t) < OTHERS_EVERY)
        {
            return false;
        }
        self.others_at = Some(now);
        self.sync_with_others()
    }

    /// Joins this process with the other processes of the app:
    ///
    /// - a follower tries to take the lock, so it takes over when the owner has left;
    /// - every process takes the changes that another process saved to `config.json`, and the
    ///   owner then starts, stops or restarts the services to match;
    /// - a follower shows the state that the owner published.
    ///
    /// True when something changed on screen.
    pub fn sync_with_others(&mut self) -> bool {
        if matches!(
            self.sharing_role,
            SharingRole::Standalone | SharingRole::Gone
        ) {
            return false;
        }
        let Some(dir) = self.share_root.clone() else {
            return false;
        };
        let mut changed = false;
        if matches!(self.sharing_role, SharingRole::Follower)
            && let Some(lock) = SharingLock::acquire(&dir)
        {
            // the owner left: this process takes over. What the old owner wrote is not true now.
            self.sharing_role = SharingRole::Owner(lock);
            self.share_runs.clear();
            self.published = None;
            changed = true;
        }
        changed |= self.adopt_config_from_others();
        if matches!(self.sharing_role, SharingRole::Follower) {
            changed |= self.read_published();
        } else if changed {
            self.sync_sharing();
        }
        changed
    }

    /// Takes the servers and the shared folder that another process saved. The owner then makes
    /// the services match, so a switch that was turned off in a torn-off window stops its
    /// service here at once.
    fn adopt_config_from_others(&mut self) -> bool {
        let stamp = self.config_file_stamp();
        if stamp == self.config_stamp {
            return false;
        }
        self.config_stamp = stamp;
        if stamp.is_none() {
            return false;
        }
        let saved = match self.store.try_load() {
            Ok(saved) => saved,
            Err(error) => {
                eprintln!("filedeck: keeping current settings: {error}");
                return false;
            }
        };
        let side_panel_changed = saved.side_panel != self.config.side_panel;
        self.config.side_panel = saved.side_panel;
        if saved.servers == self.config.servers && saved.local == self.config.local {
            return side_panel_changed;
        }
        let old = std::mem::replace(&mut self.config.servers, saved.servers);
        let old_path = local::effective_path(&self.config.local);
        self.config.local = saved.local;
        let gone: Vec<String> = old
            .iter()
            .filter(|s| self.config.server(&s.id).is_none())
            .map(|s| s.id.clone())
            .collect();
        for id in &gone {
            self.forget_server(id);
        }
        self.shared_path = TextEdit::new(local::effective_path(&self.config.local));
        if self.owns_sharing() {
            // a service whose token changed restarts with the new one
            for s in &self.config.servers {
                if s.share_local
                    && old
                        .iter()
                        .any(|o| o.id == s.id && o.agent_token != s.agent_token)
                {
                    self.shares.stop(&s.id);
                    self.share_runs.remove(&s.id);
                }
            }
            if old_path != local::effective_path(&self.config.local) {
                self.restart_all_shares();
            }
            self.sync_sharing();
        }
        true
    }

    /// Stops every sharing service. The app calls it when it quits, so no process stays behind.
    /// The owner also gives the lock back and removes the state file.
    pub fn shutdown_sharing(&mut self) {
        #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
        {
            self.tray = None;
        }
        self.shares.stop_all();
        self.share_runs.clear();
        if matches!(self.sharing_role, SharingRole::Owner(_)) {
            if let Some(dir) = &self.share_root {
                SharingStateFile::clear(dir);
            }
            self.published = None;
        }
        // the lock goes with the old role: a window that is still open never restarts a service
        self.sharing_role = SharingRole::Gone;
    }

    /// Drops everything that this window keeps for a server that is gone: its live state, its
    /// token edit, and every tab that looks at it goes back to this device.
    fn forget_server(&mut self, id: &str) {
        self.servers_live.remove(id);
        self.servers_auth.remove(id);
        self.agent_edits.remove(id);
        if self.sign_in_server.as_deref() == Some(id) {
            self.cancel_sign_in();
        }
        if matches!(
            &self.pending_http_confirm,
            Some(PendingHttpAction::SignIn { server_id, .. })
                | Some(PendingHttpAction::SaveAgentToken { server_id, .. })
                if server_id == id
        ) {
            self.pending_http_confirm = None;
        }
        if self.config.active_server.as_deref() == Some(id) {
            self.config.active_server = None;
        }
        if self.storage.server.as_deref() == Some(id) {
            self.storage.server = None;
            self.storage.result = None;
            self.storage.selected = None;
            self.storage.error = None;
            self.storage.loading = false;
            self.storage.loaded_for = None;
            self.storage.fetched_at = None;
            self.storage.request_id = self.storage.request_id.wrapping_add(1);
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
    }

    /// The first press asks, the second removes.
    pub fn remove_server(&mut self, id: &str) {
        if self.confirm_remove.as_deref() != Some(id) {
            self.confirm_remove = Some(id.to_owned());
            return;
        }
        self.confirm_remove = None;
        self.config.servers.retain(|s| s.id != id);
        self.store.delete_server_secrets(id);
        self.forget_server(id);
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
        if self.config_save_blocked {
            return;
        }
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
        self.view_mut(id);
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
            if self.qr_scan_active(tab) {
                self.cancel_qr_scan();
            }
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
                self.view_mut(id);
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
            side_panel: Some(v.side_panel),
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
        let view = self.view_mut(id);
        if let Some(layout) = spec.side_panel {
            view.side_panel = layout;
        }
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

    /// How many views have a fetch out: the count on the header Jobs button.
    pub fn running_jobs(&self) -> usize {
        self.views.values().filter(|v| v.busy()).count()
    }

    /// True while a fetch of any tab is out.
    pub fn any_busy(&self) -> bool {
        self.views.values().any(ViewData::busy)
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

    /// Saves the folder this device shares. Every running sharing service restarts with it.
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
        self.restart_all_shares();
        self.status_message = "Shared folder saved".to_owned();
    }

    pub fn shared_path_in_use(&self) -> String {
        local::effective_path(&self.config.local)
    }

    // ---- cleanup ------------------------------------------------------

    /// Opens the Cleanup view for a saved server and optional node.
    pub fn open_server_cleanup(&mut self, server: &str, node: Option<&str>) {
        if self.server_view_as(server).is_some() {
            self.status_message = "Cleanup is disabled in View-as mode.".to_owned();
            return;
        }
        let target_node = node.map(str::to_owned).or_else(|| {
            self.servers_live
                .get(server)
                .and_then(|live| {
                    live.nodes
                        .iter()
                        .find(|n| n.online)
                        .or_else(|| live.nodes.first())
                })
                .map(|n| n.name.clone())
        });
        let tab = self.cur_id();
        self.ws.set_kind(tab, Tab::Cleanup);
        let same = self.cur().source == Some(Source::Server(server.to_owned()))
            && self.cur().conn == Conn::Connected;
        if same {
            if let Some(n) = target_node
                && self.cur().selected_node.as_deref() != Some(n.as_str())
            {
                self.select_cleanup_node(n);
            } else {
                self.ensure_loaded();
            }
            return;
        }
        self.select_source_at(
            Source::Server(server.to_owned()),
            target_node,
            "/".to_owned(),
        );
    }

    /// Switches the target node while staying on the Cleanup tab (D19).
    pub fn select_cleanup_node(&mut self, node: String) {
        let v = self.vm();
        if v.selected_node.as_deref() == Some(node.as_str()) && v.loaded.cleanup {
            return;
        }
        v.generation += 1;
        v.selected_node = Some(node);
        v.reset_node_data();
        self.ensure_loaded();
    }

    pub fn toggle_cleanup_item(&mut self, path: &str) {
        if self.is_source_view_as(&self.cur().source) {
            return;
        }
        let v = self.vm();
        if !v.selected_cleanup.remove(path) {
            v.selected_cleanup.insert(path.to_owned());
        }
        v.cleanup_confirm_open = false;
    }

    /// Toggles all items in one cleanup group (selects all if any unselected, else clears them).
    pub fn toggle_cleanup_group(&mut self, group_id: &str) {
        if self.is_source_view_as(&self.cur().source) {
            return;
        }
        let v = self.vm();
        let paths: Vec<String> = v
            .cleanup
            .iter()
            .find(|g| g.id == group_id)
            .map(|g| g.items.iter().map(|i| i.path.clone()).collect())
            .unwrap_or_default();
        if paths.is_empty() {
            return;
        }
        let all_selected = paths.iter().all(|p| v.selected_cleanup.contains(p));
        if all_selected {
            for p in &paths {
                v.selected_cleanup.remove(p);
            }
        } else {
            for p in paths {
                v.selected_cleanup.insert(p);
            }
        }
        v.cleanup_confirm_open = false;
    }

    pub fn clear_cleanup_selection(&mut self) {
        let v = self.vm();
        v.selected_cleanup.clear();
        v.cleanup_confirm_open = false;
    }

    /// Opens the inline confirmation prompt before moving selected items to trash.
    pub fn request_cleanup_confirm(&mut self) {
        if self.is_source_view_as(&self.cur().source) {
            self.status_message = "Cleanup is disabled in View-as mode.".to_owned();
            return;
        }
        if self.cur().selected_cleanup.is_empty() {
            self.status_message = "Select at least one item first".to_owned();
            return;
        }
        self.vm().cleanup_confirm_open = true;
    }

    pub fn cancel_cleanup_confirm(&mut self) {
        self.vm().cleanup_confirm_open = false;
    }

    pub fn confirm_cleanup_trash(&mut self) {
        self.vm().cleanup_confirm_open = false;
        self.approve_selected_cleanup();
    }

    pub fn approve_selected_cleanup(&mut self) {
        if self.is_source_view_as(&self.cur().source) {
            self.status_message = "Cleanup is disabled in View-as mode.".to_owned();
            return;
        }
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

    /// Polls any live server-side cleanup trash jobs whose poll interval has elapsed.
    pub(crate) fn poll_cleanup_jobs(&mut self, now: Instant) {
        let mut due = Vec::new();
        for (&tab, v) in &self.views {
            if v.cleanup_job_poll_in_flight {
                continue;
            }
            let Some(job) = v.cleanup_job.as_ref().filter(|j| j.is_live()) else {
                continue;
            };
            let Some(next_at) = v.cleanup_job_poll_at else {
                continue;
            };
            if now < next_at {
                continue;
            }
            let (Some(backend), Some(node)) = (v.backend.clone(), v.selected_node.clone()) else {
                continue;
            };
            if backend.is_local() {
                continue;
            }
            due.push((
                tab,
                backend,
                Ticket {
                    generation: v.generation,
                    node,
                    path: v.current_path.clone(),
                },
                job.id.clone(),
            ));
        }
        for (tab, backend, ticket, job_id) in due {
            if let Some(v) = self.views.get_mut(&tab) {
                v.cleanup_job_poll_in_flight = true;
                v.cleanup_job_poll_at = None;
            }
            self.send(
                tab,
                Job::CleanupJobPoll {
                    backend,
                    ticket,
                    id: job_id,
                },
            );
        }
    }

    /// Soonest remaining delay until a live cleanup trash job should be polled.
    pub(crate) fn cleanup_wake_after(&self) -> Option<Duration> {
        let now = Instant::now();
        self.views
            .values()
            .filter_map(|v| {
                if v.cleanup_job_poll_in_flight {
                    return None;
                }
                v.cleanup_job.as_ref().filter(|j| j.is_live())?;
                let at = v.cleanup_job_poll_at?;
                Some(at.saturating_duration_since(now))
            })
            .min()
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
