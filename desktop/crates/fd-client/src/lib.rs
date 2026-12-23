//! Typed client for the HTTP API of a FileDeck server.
//!
//! Uses `ureq` with pure-Rust `rustls` so the client builds cleanly on macOS,
//! Linux and Android (`aarch64-linux-android` / `x86_64-linux-android`) with no
//! OpenSSL dependency.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use thiserror::Error;
pub mod auth;
pub mod groups;
pub mod inspect;
pub mod share_link;

pub use auth::{
    AdminAccount, AdminAccountsResponse, AuthMe, LoginResult, OpsJobCounts, OpsJobProgress,
    OpsJobStatus, SESSION_COOKIE_NAME, VIEW_AS_HEADER, ViewAsTarget, is_insecure_remote_http,
};
pub use inspect::{
    EntryProps, FileRead, GitCommit, GitCounts, GitFileInfo, GitInfo, GitRemote, GitRepoInfo,
    GitSummary, PermsChange, PermsResult, SizeJobProgress, SizeJobResult, SizeJobView,
};

#[derive(Debug, Error)]
pub enum ClientError {
    #[error("HTTP request failed: {0}")]
    Http(String),
    #[error("HTTP {status}: {message}")]
    Status { status: u16, message: String },
    #[error("invalid response JSON: {0}")]
    Json(#[from] serde_json::Error),
    #[error("The authenticated response could not be decoded.")]
    AuthenticatedDecode,
    #[error(
        "This hub does not advertise support for dot-only device names. Update the hub to open this device."
    )]
    DotNodeUnsupported,
    /// A read of this device's own files failed. The text names the path and the cause.
    #[error("{0}")]
    Local(String),
}

impl ClientError {
    pub fn status_code(&self) -> Option<u16> {
        match self {
            Self::Status { status, .. } => Some(*status),
            _ => None,
        }
    }

    pub fn is_unauthorized(&self) -> bool {
        self.status_code() == Some(401)
    }

    pub fn is_forbidden(&self) -> bool {
        self.status_code() == Some(403)
    }
}

fn transport_error(error: ureq::Error) -> ClientError {
    use std::io::ErrorKind;

    let message = match error {
        ureq::Error::Io(error) => match error.kind() {
            ErrorKind::ConnectionRefused => "The server refused the connection.",
            ErrorKind::TimedOut => "The request timed out.",
            // Rustls wraps TLS handshake errors in an InvalidData I/O error.
            ErrorKind::InvalidData => "The TLS connection failed.",
            _ => "The request could not be completed.",
        },
        ureq::Error::Timeout(_) => "The request timed out.",
        ureq::Error::Tls(_)
        | ureq::Error::TlsRequired
        | ureq::Error::Rustls(_)
        | ureq::Error::Pem(_) => "The TLS connection failed.",
        _ => "The request could not be completed.",
    };
    ClientError::Http(message.to_owned())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeInfo {
    pub name: String,
    #[serde(default)]
    pub online: bool,
    #[serde(default)]
    pub os: Option<String>,
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub watched: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MountInfo {
    pub path: String,
    #[serde(default)]
    pub fs_type: Option<String>,
    #[serde(default)]
    pub total_bytes: u64,
    #[serde(default)]
    pub free_bytes: u64,
    #[serde(default)]
    pub used_bytes: Option<u64>,
    #[serde(default)]
    pub walked_bytes: Option<u64>,
    #[serde(default)]
    pub walked_at: Option<i64>,
    #[serde(default)]
    pub unaccounted_bytes: Option<u64>,
    #[serde(default)]
    pub alert: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Deserialize)]
pub struct DiskHistory {
    pub points: Vec<DiskPoint>,
    pub delta: Option<i64>,
    pub alert: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct DiskPoint {
    pub time: u64,
    pub total: u64,
    pub used: u64,
    pub free: u64,
}

impl MountInfo {
    pub fn high(&self) -> bool {
        self.alert.as_deref() == Some("high")
    }

    pub fn used(&self) -> u64 {
        self.used_bytes
            .unwrap_or_else(|| self.total_bytes.saturating_sub(self.free_bytes))
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsEntry {
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub is_dir: bool,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub mtime_ms: i64,
    #[serde(default)]
    pub size_scanned_at: Option<i64>,
}

impl FsEntry {
    pub fn display_size(&self) -> Option<u64> {
        (!self.is_dir || self.size_scanned_at.is_some()).then_some(self.size)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DuEntry {
    pub path: String,
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub disk_bytes: u64,
    #[serde(default)]
    pub files: u64,
    #[serde(default)]
    pub dirs: u64,
    #[serde(default)]
    pub stale: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DiskPressureItem {
    pub name: String,
    #[serde(default)]
    pub util: f64,
    #[serde(default)]
    pub psi_full_10: f64,
    #[serde(default)]
    pub read_mb_s: f64,
    #[serde(default)]
    pub write_mb_s: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DiskPressureSnapshot {
    pub node: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub disks: Vec<DiskPressureItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CleanupItem {
    pub path: String,
    pub bytes: u64,
    pub links: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CleanupGroup {
    pub id: String,
    pub category: String,
    pub reason: String,
    pub items: Vec<CleanupItem>,
    pub total_bytes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrashJobRequest {
    pub kind: String,
    pub node: String,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TrashJobResponse {
    pub id: String,
    pub state: String,
}

/// Abstract backend so the Rune UI can run against either a live server or a
/// deterministic in-memory mock during headless tests.
pub trait Backend: Send + Sync {
    fn list_nodes(&self) -> Result<Vec<NodeInfo>, ClientError>;
    fn list_dir(&self, node: &str, path: &str) -> Result<Vec<FsEntry>, ClientError>;
    fn du(&self, node: &str, path: &str) -> Result<Vec<DuEntry>, ClientError>;
    fn disk_pressure(&self, node: &str) -> Result<DiskPressureSnapshot, ClientError>;
    fn cleanup_candidates(&self, node: &str) -> Result<Vec<CleanupGroup>, ClientError>;
    fn approve_trash(&self, node: &str, paths: &[String]) -> Result<TrashJobResponse, ClientError>;

    /// The grouped storage data of the hub (`GET /api/groups`), for one node or for all. A
    /// backend with no hub behind it has none.
    fn groups(&self, _node: Option<&str>) -> Result<groups::GroupsResult, ClientError> {
        Ok(groups::GroupsResult::default())
    }

    /// True for a backend that reads the device the app runs on, with no server in between.
    fn is_local(&self) -> bool {
        false
    }

    /// Stops the size walks that this backend still runs. A server walks on its own side.
    fn cancel_scans(&self) {}

    /// The disks and mounts of a node, with their size and free space. A server reports its
    /// disk load through [`Backend::disk_pressure`] instead, so the default is an empty list.
    fn mounts(&self, _node: &str) -> Result<Vec<MountInfo>, ClientError> {
        Ok(Vec::new())
    }

    fn disk_history(&self, _node: &str, _mount: &str) -> Result<DiskHistory, ClientError> {
        Ok(DiskHistory::default())
    }

    /// [`Backend::du`] that hands over the sizes it has so far, so the UI can draw bars while a
    /// long walk runs. `emit` gets the rows known so far and `true` when the list is final.
    /// The default makes one call and emits once.
    fn du_stream(
        &self,
        node: &str,
        path: &str,
        emit: &mut dyn FnMut(Vec<DuEntry>, bool),
    ) -> Result<(), ClientError> {
        let rows = self.du(node, path)?;
        emit(rows, true);
        Ok(())
    }

    /// [`Backend::du_stream`] with a flag that the caller sets to stop the walk. A queued walk
    /// whose flag is already set does nothing. A server walks on its own side, so the default
    /// ignores the flag.
    fn du_stream_with(
        &self,
        node: &str,
        path: &str,
        cancel: &AtomicBool,
        emit: &mut dyn FnMut(Vec<DuEntry>, bool),
    ) -> Result<(), ClientError> {
        if cancel.load(Ordering::SeqCst) {
            return Ok(());
        }
        self.du_stream(node, path, emit)
    }

    /// Reads up to `max_bytes` from the start of a file for previewing.
    fn read_file_range(
        &self,
        _node: &str,
        _path: &str,
        _max_bytes: usize,
    ) -> Result<FileRead, ClientError> {
        Err(ClientError::Local(
            "File preview is not available on this backend.".to_owned(),
        ))
    }

    /// Direct download URL for a remote file, when backed by a server.
    fn file_download_url(&self, _node: &str, _path: &str) -> Option<String> {
        None
    }

    /// Detailed metadata and Unix permissions for a file or folder.
    fn entry_props(&self, _node: &str, _path: &str) -> Result<EntryProps, ClientError> {
        Err(ClientError::Local(
            "Detailed properties are not available on this backend.".to_owned(),
        ))
    }

    /// Applies mode, owner or group changes to a file or folder.
    fn set_perms(&self, _node: &str, _change: &PermsChange) -> Result<PermsResult, ClientError> {
        Err(ClientError::Local(
            "Changing permissions is not available on this backend.".to_owned(),
        ))
    }

    /// Read-only Git repository and file state for `path`.
    fn git_info(&self, _node: &str, _path: &str) -> Result<GitInfo, ClientError> {
        Ok(GitInfo::default())
    }

    /// Starts (or joins) a folder size calculation job on the node.
    fn start_size_job(
        &self,
        _node: &str,
        _path: &str,
        _fresh: bool,
    ) -> Result<SizeJobView, ClientError> {
        Err(ClientError::Local(
            "Folder size jobs are not available on this backend.".to_owned(),
        ))
    }

    /// Lists active and recent folder size jobs on the node so the UI can restore running ones.
    fn list_size_jobs(&self, _node: &str) -> Result<Vec<SizeJobView>, ClientError> {
        Ok(Vec::new())
    }

    /// Fetches the current status of a folder size job by id.
    fn get_size_job(&self, _node: &str, _id: &str) -> Result<SizeJobView, ClientError> {
        Err(ClientError::Local(
            "Folder size jobs are not available on this backend.".to_owned(),
        ))
    }

    /// Requests cancellation of a running folder size job.
    fn cancel_size_job(&self, _node: &str, _id: &str) -> Result<SizeJobView, ClientError> {
        Err(ClientError::Local(
            "Folder size jobs are not available on this backend.".to_owned(),
        ))
    }

    /// Reads the current account/auth state of the hub (`GET /api/auth/me`).
    fn auth_me(&self) -> Result<AuthMe, ClientError> {
        Ok(AuthMe {
            auth: false,
            ..AuthMe::default()
        })
    }

    /// Signs in with a FileDeck username and password (`POST /api/auth/login`).
    fn login(&self, _username: &str, _password: &str) -> Result<LoginResult, ClientError> {
        Err(ClientError::Local(
            "Account sign-in is not available on this backend.".to_owned(),
        ))
    }

    /// Signs out of the active account session (`POST /api/auth/logout`).
    fn logout(&self) -> Result<(), ClientError> {
        Ok(())
    }

    /// Lists virtual and system accounts for administrator View-as (`GET /api/admin/accounts`).
    fn list_admin_accounts(&self) -> Result<AdminAccountsResponse, ClientError> {
        Ok(AdminAccountsResponse::default())
    }

    /// Queues a server-side cleanup trash job via `POST /api/cleanup`.
    fn cleanup_trash(&self, node: &str, paths: &[String]) -> Result<TrashJobResponse, ClientError> {
        self.approve_trash(node, paths)
    }

    /// Reads the progress and state of a hub bulk operation job (`GET /api/ops/jobs/:id`).
    fn get_ops_job(&self, _id: &str) -> Result<OpsJobStatus, ClientError> {
        Err(ClientError::Local(
            "Operation job status is not available on this backend.".to_owned(),
        ))
    }
}

/// How long one request may take. A hung server must not hold the worker thread for ever.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

/// Live HTTP client talking to one FileDeck server.
#[derive(Clone)]
pub struct ServerClient {
    base_url: String,
    token: Option<String>,
    session_cookie: Option<String>,
    view_as: Option<String>,
    agent: ureq::Agent,
}

impl std::fmt::Debug for ServerClient {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ServerClient")
            .field("base_url", &self.base_url)
            .field("view_as", &self.view_as)
            .finish_non_exhaustive()
    }
}

/// Maps known FileDeck JSON error strings onto safe user-facing messages so arbitrary untrusted
/// response bodies (which could echo credentials) are never reflected into error text.
fn safe_known_error(status: u16, body: &str) -> Option<&'static str> {
    let json = serde_json::from_str::<serde_json::Value>(body).ok()?;
    if status == 401
        && json.get("code").and_then(serde_json::Value::as_str) == Some("share_token_inactive")
    {
        return Some(share_link::SHARE_INACTIVE);
    }
    let err = json.get("error").and_then(serde_json::Value::as_str)?;
    let lower = err.to_ascii_lowercase();
    match (status, lower.as_str()) {
        (401, "signed out") => Some("Sign in required for this server."),
        (401, "sign-in failed") => Some("Incorrect username or password."),
        (403, "sign-in needs https") => Some("Sign-in requires HTTPS (or localhost)."),
        (403, "administrators only") => Some("Administrator account required."),
        (403, "no access to this machine") => Some("This account has no access to this node."),
        (429, "too many attempts") => Some("Too many sign-in attempts. Wait and try again."),
        (403, s) if s.contains("view-as") || s.contains("visibility") => {
            Some("Blocked in View-as mode (visibility only).")
        }
        (403, s) if s.contains("read-only") => Some("This source is read-only for your account."),
        _ => None,
    }
}

fn status_error(status: u16, body: String, authenticated: bool) -> ClientError {
    let message = if let Some(known) = safe_known_error(status, &body) {
        known.to_owned()
    } else if authenticated {
        "The server refused the authenticated request.".to_owned()
    } else {
        body
    };
    ClientError::Status { status, message }
}

impl ServerClient {
    pub fn new(base_url: impl Into<String>, token: Option<String>) -> Self {
        Self::with_auth(base_url, token, None, None)
    }

    pub fn with_auth(
        base_url: impl Into<String>,
        token: Option<String>,
        session_cookie: Option<String>,
        view_as: Option<String>,
    ) -> Self {
        let trimmed = base_url.into().trim_end_matches('/').to_owned();
        let token = token.filter(|t| !t.trim().is_empty());
        let session_cookie = session_cookie.filter(|c| !c.trim().is_empty());
        let view_as = view_as.filter(|v| !v.trim().is_empty());
        let mut config = ureq::Agent::config_builder()
            .timeout_global(Some(REQUEST_TIMEOUT))
            .http_status_as_error(false);
        if token.is_some() || session_cookie.is_some() {
            // The redirect policy for Authorization does not cover X-Filedeck-Token or cookies.
            config = config.max_redirects(0);
        }
        Self {
            base_url: trimmed,
            token,
            session_cookie,
            view_as,
            agent: config.build().into(),
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    fn is_authenticated(&self) -> bool {
        self.session_cookie.is_some() || self.token.is_some()
    }

    fn apply_headers<B>(
        &self,
        mut req: ureq::RequestBuilder<B>,
        include_view_as: bool,
    ) -> ureq::RequestBuilder<B> {
        // Session cookies take precedence over API tokens: sending both would cause the server's
        // `apiTokenAuth` middleware to intercept the request and restrict it to the token allowlist.
        if let Some(cookie) = &self.session_cookie {
            req = req.header("Cookie", &format!("{SESSION_COOKIE_NAME}={cookie}"));
            if include_view_as && let Some(target) = &self.view_as {
                req = req.header(VIEW_AS_HEADER, target);
            }
        } else if let Some(tok) = &self.token {
            req = req.header("X-Filedeck-Token", tok);
        }
        req
    }

    fn get_json<T: for<'de> Deserialize<'de>>(&self, path: &str) -> Result<T, ClientError> {
        self.get_json_with_policy(path, true)
    }

    fn get_json_with_policy<T: for<'de> Deserialize<'de>>(
        &self,
        path: &str,
        allow_redirects: bool,
    ) -> Result<T, ClientError> {
        self.get_json_opts(path, allow_redirects, true)
    }

    fn get_json_opts<T: for<'de> Deserialize<'de>>(
        &self,
        path: &str,
        allow_redirects: bool,
        include_view_as: bool,
    ) -> Result<T, ClientError> {
        let url = format!("{}{path}", self.base_url);
        let mut req = self.agent.get(&url);
        if !allow_redirects {
            req = req.config().max_redirects(0).build();
        }
        req = self.apply_headers(req, include_view_as);
        let resp = req.call().map_err(transport_error)?;
        self.decode_response(resp)
    }

    fn node_route(&self, node: &str) -> Result<(String, bool), ClientError> {
        let dot_node = matches!(node, "." | "..");
        let route = if dot_node {
            // An older hub can interpret the marker as a literal node name.
            let info = self.get_json_with_policy::<HubInfo>("/api/info", false)?;
            if !info.dot_node_routes {
                return Err(ClientError::DotNodeUnsupported);
            }
            format!("/api/dot-nodes/@{node}")
        } else {
            format!("/api/nodes/{}", encode_component(node))
        };
        Ok((route, dot_node))
    }

    fn get_node_json<T: for<'de> Deserialize<'de>>(
        &self,
        node: &str,
        rest: &str,
    ) -> Result<T, ClientError> {
        let (route, dot_node) = self.node_route(node)?;
        self.get_json_with_policy(&format!("{route}{rest}"), !dot_node)
    }

    fn post_node_json<B: Serialize, T: for<'de> Deserialize<'de>>(
        &self,
        node: &str,
        rest: &str,
        payload: &B,
    ) -> Result<T, ClientError> {
        let (route, _) = self.node_route(node)?;
        self.post_json(&format!("{route}{rest}"), payload)
    }

    fn post_node_empty<T: for<'de> Deserialize<'de>>(
        &self,
        node: &str,
        rest: &str,
    ) -> Result<T, ClientError> {
        let (route, _) = self.node_route(node)?;
        let url = format!("{}{route}{rest}", self.base_url);
        let req = self.apply_headers(self.agent.post(&url), true);
        let resp = req.send_empty().map_err(transport_error)?;
        self.decode_response(resp)
    }

    fn get_node_bytes_range(
        &self,
        node: &str,
        rest: &str,
        max_bytes: usize,
    ) -> Result<FileRead, ClientError> {
        use std::io::Read;

        let (route, dot_node) = self.node_route(node)?;
        let url = format!("{}{route}{rest}", self.base_url);
        let mut req = self.agent.get(&url);
        if dot_node {
            req = req.config().max_redirects(0).build();
        }
        req = self.apply_headers(req, true);
        if max_bytes > 0 {
            req = req.header("Range", &format!("bytes=0-{}", max_bytes - 1));
        }
        let mut resp = req.call().map_err(transport_error)?;
        let status = resp.status().as_u16();
        if resp.status().is_redirection() {
            return Err(ClientError::Status {
                status,
                message: "Unexpected redirect".to_owned(),
            });
        }
        if status >= 400 {
            let auth = self.is_authenticated();
            let body = if auth && !matches!(status, 401 | 403 | 429) {
                String::new()
            } else {
                resp.body_mut()
                    .with_config()
                    .limit(4096)
                    .read_to_string()
                    .unwrap_or_default()
            };
            return Err(status_error(status, body, auth));
        }
        let range_total = resp
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.rsplit('/').next())
            .and_then(|n| n.parse::<u64>().ok());
        let content_len = resp
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|n| n.parse::<u64>().ok());
        let limit = (max_bytes as u64).saturating_add(1);
        let mut bytes = Vec::new();
        resp.body_mut()
            .as_reader()
            .take(limit)
            .read_to_end(&mut bytes)
            .map_err(|e| ClientError::Http(e.to_string()))?;
        let extra = bytes.len() > max_bytes;
        if extra {
            bytes.truncate(max_bytes);
        }
        let total_size = range_total.or(content_len).unwrap_or(bytes.len() as u64);
        let truncated = extra || total_size > bytes.len() as u64;
        Ok(FileRead {
            bytes,
            truncated,
            total_size,
        })
    }

    fn post_json<B: Serialize, T: for<'de> Deserialize<'de>>(
        &self,
        path: &str,
        payload: &B,
    ) -> Result<T, ClientError> {
        let url = format!("{}{path}", self.base_url);
        let req = self.apply_headers(
            self.agent
                .post(&url)
                .header("Content-Type", "application/json"),
            true,
        );
        let resp = req.send_json(payload).map_err(transport_error)?;
        self.decode_response(resp)
    }

    fn decode_response<T: for<'de> Deserialize<'de>>(
        &self,
        mut resp: ureq::http::Response<ureq::Body>,
    ) -> Result<T, ClientError> {
        let status = resp.status().as_u16();
        let auth = self.is_authenticated();
        if resp.status().is_redirection() {
            return Err(ClientError::Status {
                status,
                message: "Unexpected redirect".to_owned(),
            });
        }
        if status >= 400 && auth {
            let body = if matches!(status, 401 | 403 | 429) {
                resp.body_mut()
                    .with_config()
                    .limit(4096)
                    .read_to_string()
                    .unwrap_or_default()
            } else {
                String::new()
            };
            return Err(status_error(status, body, true));
        }
        let body = resp.body_mut().read_to_string().map_err(|e| {
            if auth {
                ClientError::AuthenticatedDecode
            } else {
                transport_error(e)
            }
        })?;
        if status >= 400 {
            return Err(status_error(status, body, false));
        }
        serde_json::from_str(&body).map_err(|e| {
            if auth {
                ClientError::AuthenticatedDecode
            } else {
                ClientError::Json(e)
            }
        })
    }
}

#[derive(Deserialize)]
struct HubInfo {
    #[serde(default, rename = "dotNodeRoutes")]
    dot_node_routes: bool,
}

#[derive(Deserialize)]
struct NodesEnvelope {
    #[serde(default)]
    nodes: Vec<NodeInfo>,
}

#[derive(Deserialize)]
struct ListEnvelope {
    #[serde(default)]
    entries: Vec<ListEntry>,
}

#[derive(Deserialize)]
struct ListEntry {
    #[serde(flatten)]
    entry: FsEntry,
    #[serde(rename = "type")]
    kind: Option<String>,
    #[serde(rename = "linkDir", default)]
    link_dir: bool,
    mtime: Option<f64>,
}

impl From<ListEntry> for FsEntry {
    fn from(mut row: ListEntry) -> Self {
        row.entry.is_dir |= row.kind.as_deref() == Some("dir") || row.link_dir;
        if let Some(mtime) = row.mtime {
            row.entry.mtime_ms = mtime as i64;
        }
        row.entry
    }
}

#[derive(Deserialize)]
struct StoredSize {
    path: String,
    bytes: u64,
    #[serde(rename = "scannedAt")]
    scanned_at: Option<i64>,
}

#[derive(Deserialize)]
struct StoredSizes {
    path: String,
    entries: Vec<StoredSize>,
}

fn apply_stored_sizes(entries: &mut [FsEntry], stored: StoredSizes) {
    let prefix = format!("{}/", stored.path.trim_end_matches('/'));
    let sizes: HashMap<_, _> = stored
        .entries
        .iter()
        .filter_map(|row| {
            let name = row.path.strip_prefix(&prefix)?;
            let at = row.scanned_at.filter(|at| *at > 0)?;
            (!name.is_empty() && !name.contains('/')).then_some((name, (row.bytes, at)))
        })
        .collect();
    for entry in entries.iter_mut().filter(|e| e.is_dir) {
        if let Some(&(bytes, at)) = sizes.get(entry.name.as_str()) {
            entry.size = bytes;
            entry.size_scanned_at = Some(at);
        }
    }
}

#[derive(Deserialize)]
struct DuEnvelope {
    #[serde(default)]
    entries: Vec<DuEntry>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AgentMount {
    mountpoint: String,
    fstype: String,
    total: u64,
    free: u64,
    used: Option<u64>,
    walked_bytes: Option<u64>,
    walked_at: Option<i64>,
    unaccounted_bytes: Option<u64>,
    alert: Option<String>,
}

#[derive(Deserialize)]
struct MountsEnvelope {
    mounts: Vec<AgentMount>,
}

impl Backend for ServerClient {
    fn groups(&self, node: Option<&str>) -> Result<groups::GroupsResult, ClientError> {
        match node {
            Some(node) => self.get_json(&format!("/api/groups?node={}", percent_encode(node))),
            None => self.get_json("/api/groups"),
        }
    }

    fn list_nodes(&self) -> Result<Vec<NodeInfo>, ClientError> {
        let env: NodesEnvelope = self.get_json("/api/nodes")?;
        Ok(env.nodes)
    }

    fn list_dir(&self, node: &str, path: &str) -> Result<Vec<FsEntry>, ClientError> {
        let encoded_path = percent_encode(path);
        let env: ListEnvelope =
            self.get_node_json(node, &format!("/api/fs/list?path={encoded_path}"))?;
        let mut entries: Vec<_> = env.entries.into_iter().map(FsEntry::from).collect();
        if entries.iter().any(|e| e.is_dir)
            && let Ok(stored) = self.get_node_json(
                node,
                &format!("/api/du?path={encoded_path}&cachedOnly=1&children=1"),
            )
        {
            apply_stored_sizes(&mut entries, stored);
        }
        Ok(entries)
    }

    fn du(&self, node: &str, path: &str) -> Result<Vec<DuEntry>, ClientError> {
        let encoded_path = percent_encode(path);
        let env: DuEnvelope = self.get_node_json(
            node,
            &format!("/api/du?path={encoded_path}&depth=1&cachedOnly=1"),
        )?;
        Ok(env.entries)
    }

    fn mounts(&self, node: &str) -> Result<Vec<MountInfo>, ClientError> {
        let env: MountsEnvelope = self.get_node_json(node, "/api/mounts")?;
        Ok(env
            .mounts
            .into_iter()
            .map(|m| MountInfo {
                path: m.mountpoint,
                fs_type: Some(m.fstype),
                total_bytes: m.total,
                free_bytes: m.free,
                used_bytes: m.used,
                walked_bytes: m.walked_bytes,
                walked_at: m.walked_at,
                unaccounted_bytes: m.unaccounted_bytes,
                alert: m.alert,
            })
            .collect())
    }

    fn disk_history(&self, node: &str, mount: &str) -> Result<DiskHistory, ClientError> {
        let until = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis();
        self.get_json(&format!(
            "/api/v1/disk-history?node={}&mount={}&since={}&until={until}&step=14400",
            encode_component(node),
            encode_component(mount),
            until.saturating_sub(86_400_000),
        ))
    }

    fn disk_pressure(&self, node: &str) -> Result<DiskPressureSnapshot, ClientError> {
        self.get_json(&format!(
            "/api/v1/disk-pressure?node={}",
            encode_component(node)
        ))
    }

    fn cleanup_candidates(&self, node: &str) -> Result<Vec<CleanupGroup>, ClientError> {
        self.get_node_json(node, "/api/v1/mac/cleanup-candidates")
    }

    fn approve_trash(&self, node: &str, paths: &[String]) -> Result<TrashJobResponse, ClientError> {
        let body = TrashJobRequest {
            kind: "trash".to_owned(),
            node: node.to_owned(),
            paths: paths.to_vec(),
        };
        self.post_json("/api/ops/jobs", &body)
    }

    fn read_file_range(
        &self,
        node: &str,
        path: &str,
        max_bytes: usize,
    ) -> Result<FileRead, ClientError> {
        let encoded = percent_encode(path);
        self.get_node_bytes_range(node, &format!("/api/fs/read?path={encoded}"), max_bytes)
    }

    fn file_download_url(&self, node: &str, path: &str) -> Option<String> {
        let encoded = percent_encode(path);
        let route = if matches!(node, "." | "..") {
            format!("/api/dot-nodes/@{node}")
        } else {
            format!("/api/nodes/{}", encode_component(node))
        };
        Some(format!(
            "{}{route}/api/fs/download?path={encoded}",
            self.base_url
        ))
    }

    fn entry_props(&self, node: &str, path: &str) -> Result<EntryProps, ClientError> {
        let encoded = percent_encode(path);
        self.get_node_json(node, &format!("/api/fs/props?path={encoded}"))
    }

    fn set_perms(&self, node: &str, change: &PermsChange) -> Result<PermsResult, ClientError> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum PermsReply {
            Job(Box<SizeJobView>),
            Immediate(PermsResult),
        }
        match self.post_node_json::<_, PermsReply>(node, "/api/fs/perms", change)? {
            PermsReply::Immediate(result) => Ok(result),
            PermsReply::Job(job) => {
                if job.state == "failed" {
                    Err(ClientError::Local(
                        job.error
                            .unwrap_or_else(|| "Permission change failed.".to_owned()),
                    ))
                } else {
                    Ok(PermsResult {
                        changed: 0,
                        skipped: 0,
                        errors: 0,
                        queued: true,
                    })
                }
            }
        }
    }

    fn git_info(&self, node: &str, path: &str) -> Result<GitInfo, ClientError> {
        let encoded = percent_encode(path);
        self.get_node_json(node, &format!("/api/git/info?path={encoded}"))
    }

    fn start_size_job(
        &self,
        node: &str,
        path: &str,
        fresh: bool,
    ) -> Result<SizeJobView, ClientError> {
        #[derive(Serialize)]
        struct StartSizeBody<'a> {
            path: &'a str,
            fresh: bool,
        }
        self.post_node_json(node, "/api/jobs/size", &StartSizeBody { path, fresh })
    }

    fn list_size_jobs(&self, node: &str) -> Result<Vec<SizeJobView>, ClientError> {
        #[derive(Deserialize)]
        struct JobsEnvelope {
            #[serde(default)]
            jobs: Vec<SizeJobView>,
        }
        let env: JobsEnvelope = self.get_node_json(node, "/api/jobs?followedSizes=1")?;
        Ok(env
            .jobs
            .into_iter()
            .filter(|job| job.kind == "size")
            .collect())
    }

    fn get_size_job(&self, node: &str, id: &str) -> Result<SizeJobView, ClientError> {
        self.get_node_json(node, &format!("/api/jobs/{}", encode_component(id)))
    }

    fn cancel_size_job(&self, node: &str, id: &str) -> Result<SizeJobView, ClientError> {
        self.post_node_empty(node, &format!("/api/jobs/{}/cancel", encode_component(id)))
    }

    fn auth_me(&self) -> Result<AuthMe, ClientError> {
        self.get_json_opts("/api/auth/me", false, false)
    }

    fn login(&self, username: &str, password: &str) -> Result<LoginResult, ClientError> {
        #[derive(Serialize)]
        struct LoginBody<'a> {
            name: &'a str,
            password: &'a str,
        }
        let url = format!("{}/api/auth/login", self.base_url);
        let req = self
            .agent
            .post(&url)
            .config()
            .max_redirects(0)
            .build()
            .header("Content-Type", "application/json");
        let mut resp = req
            .send_json(&LoginBody {
                name: username,
                password,
            })
            .map_err(transport_error)?;
        let status = resp.status().as_u16();
        if resp.status().is_redirection() {
            return Err(ClientError::Status {
                status,
                message: "Unexpected redirect".to_owned(),
            });
        }
        if status >= 400 {
            let body = resp
                .body_mut()
                .with_config()
                .limit(4096)
                .read_to_string()
                .unwrap_or_default();
            return Err(status_error(status, body, true));
        }
        let cookie_values: Vec<String> = resp
            .headers()
            .get_all("set-cookie")
            .iter()
            .filter_map(|v| v.to_str().ok().map(str::to_owned))
            .collect();
        let session_cookie = auth::extract_session_cookie(cookie_values.iter().map(String::as_str))
            .ok_or_else(|| {
                ClientError::Local(
                    "The server accepted sign-in but did not return a session cookie.".to_owned(),
                )
            })?;
        let body = resp
            .body_mut()
            .read_to_string()
            .map_err(|_| ClientError::AuthenticatedDecode)?;
        let me: AuthMe =
            serde_json::from_str(&body).map_err(|_| ClientError::AuthenticatedDecode)?;
        Ok(LoginResult { me, session_cookie })
    }

    fn logout(&self) -> Result<(), ClientError> {
        let url = format!("{}/api/auth/logout", self.base_url);
        let mut req = self.agent.post(&url).config().max_redirects(0).build();
        if let Some(cookie) = &self.session_cookie {
            req = req.header("Cookie", &format!("{SESSION_COOKIE_NAME}={cookie}"));
        }
        let mut resp = req.send_empty().map_err(transport_error)?;
        let status = resp.status().as_u16();
        if status >= 400 && status != 401 {
            let body = resp
                .body_mut()
                .with_config()
                .limit(4096)
                .read_to_string()
                .unwrap_or_default();
            return Err(status_error(status, body, self.is_authenticated()));
        }
        Ok(())
    }

    fn list_admin_accounts(&self) -> Result<AdminAccountsResponse, ClientError> {
        self.get_json_opts("/api/admin/accounts", false, false)
    }

    fn cleanup_trash(&self, node: &str, paths: &[String]) -> Result<TrashJobResponse, ClientError> {
        #[derive(Serialize)]
        struct CleanupBody<'a> {
            node: &'a str,
            paths: &'a [String],
        }
        self.post_json("/api/cleanup", &CleanupBody { node, paths })
    }

    fn get_ops_job(&self, id: &str) -> Result<OpsJobStatus, ClientError> {
        self.get_json(&format!("/api/ops/jobs/{}", encode_component(id)))
    }
}

fn encode_component(input: &str) -> String {
    encode_uri(input, false)
}

fn percent_encode(input: &str) -> String {
    encode_uri(input, true)
}

fn encode_uri(input: &str, keep_slash: bool) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char);
            }
            b'/' if keep_slash => out.push('/'),
            _ => {
                out.push_str(&format!("%{b:02X}"));
            }
        }
    }
    out
}

/// Formats byte sizes in human-readable IEC units (KiB, MiB, GiB, TiB).
pub fn format_bytes(bytes: u64) -> String {
    const UNITS: &[&str] = &["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
    let mut value = bytes as f64;
    let mut idx = 0usize;
    while value >= 1024.0 && idx + 1 < UNITS.len() {
        value /= 1024.0;
        idx += 1;
    }
    if idx == 0 {
        format!("{bytes} B")
    } else {
        format!("{value:.1} {}", UNITS[idx])
    }
}

/// Deterministic mock backend for offline previews and headless UI tests.
#[derive(Debug, Default, Clone)]
pub struct MockBackend {
    pub nodes: Vec<NodeInfo>,
    pub entries: Vec<FsEntry>,
    pub du_entries: Vec<DuEntry>,
    pub pressure: Option<DiskPressureSnapshot>,
    pub cleanup: Vec<CleanupGroup>,
    pub mounts: Vec<MountInfo>,
    pub groups: groups::GroupsResult,
    /// When set, `groups` fails with this HTTP status.
    pub groups_status: Option<u16>,
    pub file_contents: HashMap<String, Vec<u8>>,
    pub props: HashMap<String, EntryProps>,
    pub git: HashMap<String, GitInfo>,
    pub size_jobs: Vec<SizeJobView>,
    pub auth_me: AuthMe,
    pub admin_accounts: AdminAccountsResponse,
    pub ops_jobs: HashMap<String, OpsJobStatus>,
}

impl MockBackend {
    pub fn sample() -> Self {
        Self {
            nodes: vec![
                NodeInfo {
                    name: "node-a".to_owned(),
                    online: true,
                    os: Some("linux".to_owned()),
                    version: Some("0.10.0".to_owned()),
                    watched: Some(true),
                },
                NodeInfo {
                    name: "node-b".to_owned(),
                    online: true,
                    os: Some("darwin".to_owned()),
                    version: Some("0.10.0".to_owned()),
                    watched: Some(true),
                },
            ],
            entries: vec![
                FsEntry {
                    name: "Projects".to_owned(),
                    path: "/Projects".to_owned(),
                    is_dir: true,
                    size: 0,
                    mtime_ms: 1_733_000_000_000,
                    size_scanned_at: None,
                },
                FsEntry {
                    name: "notes.md".to_owned(),
                    path: "/notes.md".to_owned(),
                    is_dir: false,
                    size: 4096,
                    mtime_ms: 1_733_000_000_000,
                    size_scanned_at: None,
                },
            ],
            du_entries: vec![
                DuEntry {
                    path: "/".to_owned(),
                    bytes: 120 * 1024 * 1024 * 1024,
                    disk_bytes: 120 * 1024 * 1024 * 1024,
                    files: 12_400,
                    dirs: 840,
                    stale: false,
                },
                DuEntry {
                    path: "/Projects".to_owned(),
                    bytes: 80 * 1024 * 1024 * 1024,
                    disk_bytes: 80 * 1024 * 1024 * 1024,
                    files: 9_100,
                    dirs: 520,
                    stale: false,
                },
                DuEntry {
                    path: "/Caches".to_owned(),
                    bytes: 24 * 1024 * 1024 * 1024,
                    disk_bytes: 24 * 1024 * 1024 * 1024,
                    files: 2_300,
                    dirs: 190,
                    stale: true,
                },
            ],
            pressure: Some(DiskPressureSnapshot {
                node: "node-a".to_owned(),
                state: "ok".to_owned(),
                disks: vec![DiskPressureItem {
                    name: "nvme0n1".to_owned(),
                    util: 14.2,
                    psi_full_10: 0.3,
                    read_mb_s: 42.5,
                    write_mb_s: 18.0,
                }],
            }),
            mounts: Vec::new(),
            groups: groups::GroupsResult::default(),
            groups_status: None,
            file_contents: HashMap::from([(
                "/notes.md".to_owned(),
                b"# Notes\n\nSample file preview content.\n".to_vec(),
            )]),
            props: HashMap::from([
                (
                    "/notes.md".to_owned(),
                    EntryProps {
                        name: "notes.md".to_owned(),
                        path: "/notes.md".to_owned(),
                        kind: "file".to_owned(),
                        size: 4096,
                        disk_bytes: 4096,
                        mtime: 1_733_000_000_000,
                        atime: 1_733_000_000_000,
                        ctime: 1_733_000_000_000,
                        mode: 0o100644,
                        uid: 1000,
                        gid: 1000,
                        owner: Some("thomas".to_owned()),
                        group: Some("staff".to_owned()),
                        nlink: 1,
                        ino: 42,
                        link_target: None,
                        link_dir: false,
                    },
                ),
                (
                    "/Projects".to_owned(),
                    EntryProps {
                        name: "Projects".to_owned(),
                        path: "/Projects".to_owned(),
                        kind: "dir".to_owned(),
                        size: 0,
                        disk_bytes: 4096,
                        mtime: 1_733_000_000_000,
                        atime: 1_733_000_000_000,
                        ctime: 1_733_000_000_000,
                        mode: 0o040755,
                        uid: 1000,
                        gid: 1000,
                        owner: Some("thomas".to_owned()),
                        group: Some("staff".to_owned()),
                        nlink: 2,
                        ino: 41,
                        link_target: None,
                        link_dir: false,
                    },
                ),
            ]),
            git: HashMap::new(),
            size_jobs: Vec::new(),
            auth_me: AuthMe {
                auth: false,
                ..AuthMe::default()
            },
            admin_accounts: AdminAccountsResponse::default(),
            ops_jobs: HashMap::new(),
            cleanup: vec![CleanupGroup {
                id: "derived-data".to_owned(),
                category: "build-cache".to_owned(),
                reason: "Regenerable compiler cache".to_owned(),
                items: vec![CleanupItem {
                    path: "/Caches/DerivedData".to_owned(),
                    bytes: 12 * 1024 * 1024 * 1024,
                    links: 0,
                }],
                total_bytes: 12 * 1024 * 1024 * 1024,
            }],
        }
    }
}

impl Backend for MockBackend {
    fn groups(&self, node: Option<&str>) -> Result<groups::GroupsResult, ClientError> {
        if let Some(status) = self.groups_status {
            return Err(ClientError::Status {
                status,
                message: String::new(),
            });
        }
        let mut all = self.groups.clone();
        if let Some(node) = node {
            all.nodes.retain(|n| n.node == node);
        }
        Ok(all)
    }

    fn list_nodes(&self) -> Result<Vec<NodeInfo>, ClientError> {
        Ok(self.nodes.clone())
    }

    fn list_dir(&self, _node: &str, _path: &str) -> Result<Vec<FsEntry>, ClientError> {
        Ok(self.entries.clone())
    }

    fn du(&self, _node: &str, _path: &str) -> Result<Vec<DuEntry>, ClientError> {
        Ok(self.du_entries.clone())
    }

    fn mounts(&self, _node: &str) -> Result<Vec<MountInfo>, ClientError> {
        Ok(self.mounts.clone())
    }

    fn disk_pressure(&self, node: &str) -> Result<DiskPressureSnapshot, ClientError> {
        Ok(self.pressure.clone().unwrap_or(DiskPressureSnapshot {
            node: node.to_owned(),
            state: "ok".to_owned(),
            disks: Vec::new(),
        }))
    }

    fn cleanup_candidates(&self, _node: &str) -> Result<Vec<CleanupGroup>, ClientError> {
        Ok(self.cleanup.clone())
    }

    fn approve_trash(
        &self,
        _node: &str,
        paths: &[String],
    ) -> Result<TrashJobResponse, ClientError> {
        Ok(TrashJobResponse {
            id: format!("trash-{}", paths.len()),
            state: "queued".to_owned(),
        })
    }

    fn read_file_range(
        &self,
        _node: &str,
        path: &str,
        max_bytes: usize,
    ) -> Result<FileRead, ClientError> {
        let data = self.file_contents.get(path).cloned().unwrap_or_default();
        let total_size = data.len() as u64;
        let truncated = data.len() > max_bytes;
        let bytes = if truncated {
            data[..max_bytes].to_vec()
        } else {
            data
        };
        Ok(FileRead {
            bytes,
            truncated,
            total_size,
        })
    }

    fn file_download_url(&self, node: &str, path: &str) -> Option<String> {
        Some(format!(
            "https://mock.local/api/nodes/{}/api/fs/download?path={}",
            encode_component(node),
            percent_encode(path)
        ))
    }

    fn entry_props(&self, _node: &str, path: &str) -> Result<EntryProps, ClientError> {
        if let Some(props) = self.props.get(path) {
            return Ok(props.clone());
        }
        let name = path
            .rsplit('/')
            .find(|part| !part.is_empty())
            .unwrap_or("/")
            .to_owned();
        let entry = self.entries.iter().find(|e| e.path == path);
        Ok(EntryProps {
            name,
            path: path.to_owned(),
            kind: if entry.is_none_or(|e| e.is_dir) {
                "dir"
            } else {
                "file"
            }
            .to_owned(),
            size: entry.map_or(0, |e| e.size),
            disk_bytes: entry.map_or(0, |e| e.size),
            mtime: entry.map_or(0, |e| e.mtime_ms),
            atime: 0,
            ctime: 0,
            mode: if entry.is_none_or(|e| e.is_dir) {
                0o755
            } else {
                0o644
            },
            uid: 1000,
            gid: 1000,
            owner: Some("user".to_owned()),
            group: Some("staff".to_owned()),
            nlink: 1,
            ino: 1,
            link_target: None,
            link_dir: false,
        })
    }

    fn set_perms(&self, _node: &str, _change: &PermsChange) -> Result<PermsResult, ClientError> {
        Ok(PermsResult {
            changed: 1,
            skipped: 0,
            errors: 0,
            queued: false,
        })
    }

    fn git_info(&self, _node: &str, path: &str) -> Result<GitInfo, ClientError> {
        Ok(self.git.get(path).cloned().unwrap_or_default())
    }

    fn start_size_job(
        &self,
        _node: &str,
        path: &str,
        _fresh: bool,
    ) -> Result<SizeJobView, ClientError> {
        if let Some(existing) = self.size_jobs.iter().find(|job| job.matches_path(path)) {
            return Ok(existing.clone());
        }
        let bytes = self
            .du_entries
            .iter()
            .find(|e| e.path == path)
            .map_or(0, |e| e.bytes);
        let files = self
            .du_entries
            .iter()
            .find(|e| e.path == path)
            .map_or(0, |e| e.files);
        let dirs = self
            .du_entries
            .iter()
            .find(|e| e.path == path)
            .map_or(0, |e| e.dirs);
        Ok(SizeJobView {
            id: format!("size-{}", path.trim_matches('/')),
            kind: "size".to_owned(),
            state: "done".to_owned(),
            path: Some(path.to_owned()),
            requested_path: Some(path.to_owned()),
            cancelable: true,
            progress: SizeJobProgress {
                bytes,
                entries: files + dirs,
            },
            result: Some(SizeJobResult {
                bytes,
                disk_bytes: bytes,
                files,
                dirs,
                symlinks: 0,
                truncated: false,
                mounts_skipped: 0,
                errors: 0,
            }),
            error: None,
        })
    }

    fn list_size_jobs(&self, _node: &str) -> Result<Vec<SizeJobView>, ClientError> {
        Ok(self.size_jobs.clone())
    }

    fn get_size_job(&self, _node: &str, id: &str) -> Result<SizeJobView, ClientError> {
        self.size_jobs
            .iter()
            .find(|job| job.id == id)
            .cloned()
            .ok_or_else(|| ClientError::Status {
                status: 404,
                message: "Job not found".to_owned(),
            })
    }

    fn cancel_size_job(&self, _node: &str, id: &str) -> Result<SizeJobView, ClientError> {
        let mut job = self
            .size_jobs
            .iter()
            .find(|job| job.id == id)
            .cloned()
            .unwrap_or(SizeJobView {
                id: id.to_owned(),
                kind: "size".to_owned(),
                state: "canceled".to_owned(),
                path: None,
                requested_path: None,
                cancelable: true,
                progress: SizeJobProgress::default(),
                result: None,
                error: None,
            });
        job.state = "canceled".to_owned();
        Ok(job)
    }

    fn auth_me(&self) -> Result<AuthMe, ClientError> {
        Ok(self.auth_me.clone())
    }

    fn login(&self, username: &str, password: &str) -> Result<LoginResult, ClientError> {
        if username.trim().is_empty() || password.is_empty() {
            return Err(ClientError::Status {
                status: 401,
                message: "Incorrect username or password.".to_owned(),
            });
        }
        Ok(LoginResult {
            me: AuthMe {
                auth: true,
                kind: Some("virt".to_owned()),
                name: Some(username.trim().to_owned()),
                admin: self.auth_me.admin,
                shared: false,
                method: Some("password".to_owned()),
            },
            session_cookie: format!("mock-session-{}", username.trim()),
        })
    }

    fn logout(&self) -> Result<(), ClientError> {
        Ok(())
    }

    fn list_admin_accounts(&self) -> Result<AdminAccountsResponse, ClientError> {
        Ok(self.admin_accounts.clone())
    }

    fn get_ops_job(&self, id: &str) -> Result<OpsJobStatus, ClientError> {
        if let Some(job) = self.ops_jobs.get(id) {
            return Ok(job.clone());
        }
        Ok(OpsJobStatus {
            id: id.to_owned(),
            op: "trash".to_owned(),
            state: "done".to_owned(),
            counts: OpsJobCounts {
                total: 1,
                done: 1,
                skipped: 0,
                failed: 0,
            },
            progress: OpsJobProgress::default(),
            error: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    fn mock_http(
        listener: TcpListener,
        response: String,
    ) -> std::thread::JoinHandle<std::io::Result<String>> {
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept()?;
            exchange_http(&mut stream, &response)
        })
    }

    fn exchange_http(stream: &mut std::net::TcpStream, response: &str) -> std::io::Result<String> {
        stream.set_read_timeout(Some(std::time::Duration::from_secs(5)))?;
        let mut reader = BufReader::new(&mut *stream);
        let mut request = String::new();
        loop {
            let mut line = String::new();
            if reader.read_line(&mut line)? == 0 || line == "\r\n" {
                break;
            }
            request.push_str(&line);
        }
        stream.write_all(response.as_bytes())?;
        Ok(request)
    }

    fn mock_json(
        listener: TcpListener,
        bodies: Vec<&'static str>,
    ) -> std::thread::JoinHandle<std::io::Result<Vec<String>>> {
        std::thread::spawn(move || {
            bodies
                .into_iter()
                .map(|body| {
                    let (mut stream, _) = listener.accept()?;
                    exchange_http(
                        &mut stream,
                        &format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                            body.len()
                        ),
                    )
                })
                .collect()
        })
    }

    #[test]
    fn authenticated_request_does_not_redirect_the_token_to_another_origin()
    -> Result<(), Box<dyn std::error::Error>> {
        let destination = TcpListener::bind("127.0.0.1:0")?;
        destination.set_nonblocking(true)?;
        let origin = TcpListener::bind("127.0.0.1:0")?;
        let base = format!("http://{}", origin.local_addr()?);
        let redirect = mock_http(
            origin,
            format!(
                "HTTP/1.1 302 Found\r\nLocation: http://{}/api/nodes\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                destination.local_addr()?
            ),
        );
        let client = ServerClient::new(base, Some("test-credential".to_owned()));
        assert!(matches!(
            client.list_nodes(),
            Err(ClientError::Status { status: 302, .. })
        ));
        let request = redirect.join().map_err(|_| "mock server panicked")??;
        assert!(
            request
                .to_ascii_lowercase()
                .contains("x-filedeck-token: test-credential\r\n")
        );
        assert!(
            matches!(destination.accept(), Err(error) if error.kind() == std::io::ErrorKind::WouldBlock)
        );
        Ok(())
    }

    #[test]
    fn authenticated_errors_use_safe_text() -> Result<(), Box<dyn std::error::Error>> {
        let token = "test-credential";
        for (status, expected, post) in [
            (403, "The server refused the authenticated request.", false),
            (401, share_link::SHARE_INACTIVE, true),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0")?;
            let client = ServerClient::new(
                format!("http://{}", listener.local_addr()?),
                Some(token.to_owned()),
            );
            let body = format!(r#"{{"code":"share_token_inactive","error":"Echo: {token}"}}"#);
            let wire = mock_http(
                listener,
                format!(
                    "HTTP/1.1 {status} Refused\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                ),
            );
            let result: Result<serde_json::Value, _> = if post {
                client.post_json("/api/test", &serde_json::json!({}))
            } else {
                client.get_json("/api/test")
            };
            assert!(
                matches!(result, Err(ClientError::Status { status: code, message })
                if code == status && message == expected)
            );
            let request = wire.join().map_err(|_| "mock server panicked")??;
            assert!(request.to_ascii_lowercase().contains(token));
        }
        Ok(())
    }

    #[test]
    fn transport_errors_use_fixed_text_for_get_and_post() -> Result<(), Box<dyn std::error::Error>>
    {
        use std::io::{Error, ErrorKind};

        for (error, expected) in [
            (
                ureq::Error::Io(Error::new(ErrorKind::ConnectionRefused, "private address")),
                "The server refused the connection.",
            ),
            (
                ureq::Error::Timeout(ureq::Timeout::Global),
                "The request timed out.",
            ),
            (
                ureq::Error::Io(Error::new(ErrorKind::InvalidData, "private certificate")),
                "The TLS connection failed.",
            ),
            (
                ureq::Error::Tls("private certificate"),
                "The TLS connection failed.",
            ),
        ] {
            assert_eq!(
                transport_error(error).to_string(),
                format!("HTTP request failed: {expected}")
            );
        }

        let client = ServerClient::new("http:/private-url", Some("private-header".to_owned()));
        for result in [
            client.get_json::<serde_json::Value>("/api/test"),
            client.post_json("/api/test", &serde_json::json!({})),
        ] {
            let Err(error) = result else {
                return Err("Request with an invalid URL succeeded.".into());
            };
            assert_eq!(
                error.to_string(),
                "HTTP request failed: The request could not be completed."
            );
        }
        Ok(())
    }

    #[test]
    fn unauthenticated_body_read_errors_use_fixed_text() -> Result<(), Box<dyn std::error::Error>> {
        for method in ["GET", "POST"] {
            let listener = TcpListener::bind("127.0.0.1:0")?;
            let client = ServerClient::new(format!("http://{}", listener.local_addr()?), None);
            let wire = mock_http(
                listener,
                "HTTP/1.1 200 OK\r\nContent-Length: 100\r\nConnection: close\r\n\r\nprivate body"
                    .to_owned(),
            );
            let result: Result<serde_json::Value, _> = if method == "POST" {
                client.post_json("/api/test", &serde_json::json!({}))
            } else {
                client.get_json("/api/test")
            };
            let request = wire.join().map_err(|_| "mock server panicked")??;
            assert!(request.starts_with(method));
            let Err(error) = result else {
                return Err("The client accepted a truncated response.".into());
            };
            assert_eq!(
                error.to_string(),
                "HTTP request failed: The request could not be completed."
            );
        }
        Ok(())
    }

    #[test]
    fn authenticated_decode_errors_hide_the_response() -> Result<(), Box<dyn std::error::Error>> {
        let token = "fds_IIIIIIIIIIIIIIIIIIIIII.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let client = ServerClient::new(
            format!("http://{}", listener.local_addr()?),
            Some(token.to_owned()),
        );
        let body = format!(r#"{{"nodes":"{token}"}}"#);
        let wire = mock_http(
            listener,
            format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            ),
        );
        let Err(error) = client.list_nodes() else {
            return Err("Malformed response succeeded.".into());
        };
        assert_eq!(
            error.to_string(),
            "The authenticated response could not be decoded."
        );
        assert!(!format!("{error:?}").contains(token));
        let request = wire.join().map_err(|_| "mock server panicked")??;
        assert!(request.contains(token));
        Ok(())
    }

    #[test]
    fn remote_mounts_use_the_hub_list_and_keep_its_rows() -> Result<(), Box<dyn std::error::Error>>
    {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let client = ServerClient::new(format!("http://{}/filedeck", listener.local_addr()?), None);
        let wire = mock_json(
            listener,
            vec![
                r#"{"mounts":[
            {"device":"/dev/disk3s1s1","mountpoint":"/","fstype":"apfs","total":1000,"free":500,"used":400,"walkedBytes":100,"walkedAt":1700000000000,"unaccountedBytes":300,"alert":"high"},
            {"device":"/dev/disk3s5","mountpoint":"/System/Volumes/Data","fstype":"apfs","total":1000,"free":500},
            {"device":"remote","mountpoint":"/network/share","fstype":"fuse.sshfs","total":200,"free":150},
            {"device":"tmpfs","mountpoint":"/var/lib/kubelet/pods","fstype":"tmpfs","total":800,"free":600,"used":200,"runtime":true,"group":true,"count":1000,"sampled":true}
        ]}"#,
                r#"{"points":[{"time":1700000000000,"total":1000,"used":400,"free":500}],"delta":-12,"alert":"high"}"#,
            ],
        );
        let mounts = client.mounts("MacBook / test")?;
        assert_eq!(mounts[0].used(), 400);
        assert_eq!(mounts[0].walked_bytes, Some(100));
        assert_eq!(mounts[0].walked_at, Some(1_700_000_000_000));
        assert_eq!(mounts[0].unaccounted_bytes, Some(300));
        assert!(mounts[0].high());
        assert!(!mounts[1].high());
        assert_eq!(mounts[1].used(), 500);
        assert_eq!(mounts[1].unaccounted_bytes, None);
        assert_eq!(
            mounts
                .iter()
                .map(|m| (m.path.as_str(), m.total_bytes, m.free_bytes))
                .collect::<Vec<_>>(),
            [
                ("/", 1000, 500),
                ("/System/Volumes/Data", 1000, 500),
                ("/network/share", 200, 150),
                ("/var/lib/kubelet/pods", 800, 600)
            ]
        );
        let history = client.disk_history("MacBook / test", "/a b")?;
        assert_eq!(history.delta, Some(-12));
        assert_eq!(history.points[0].used, 400);
        assert_eq!(history.alert.as_deref(), Some("high"));
        let requests = wire.join().map_err(|_| "mock server panicked")??;
        assert_eq!(
            requests[0].lines().next(),
            Some("GET /filedeck/api/nodes/MacBook%20%2F%20test/api/mounts HTTP/1.1")
        );
        assert!(requests[1].starts_with(
            "GET /filedeck/api/v1/disk-history?node=MacBook%20%2F%20test&mount=%2Fa%20b&since="
        ));
        Ok(())
    }

    #[test]
    fn node_names_use_one_safe_segment_on_the_wire() -> Result<(), Box<dyn std::error::Error>> {
        for (node, segment, query) in [
            (
                "Studio / α",
                "Studio%20%2F%20%CE%B1",
                "Studio%20%2F%20%CE%B1",
            ),
            ("%2F", "%252F", "%252F"),
            (".", "dot-nodes/@.", "."),
            ("..", "dot-nodes/@..", ".."),
            ("@.", "nodes/%40.", "%40."),
            ("@..", "nodes/%40..", "%40.."),
        ] {
            let segment = if segment.contains('/') {
                segment.to_owned()
            } else {
                format!("nodes/{segment}")
            };
            for (route, body) in [
                (
                    format!("/api/{segment}/api/fs/list?path=/"),
                    r#"{"entries":[{"name":"child","path":"/child","type":"dir","size":4096}]}"#,
                ),
                (
                    format!("/api/{segment}/api/du?path=/&depth=1&cachedOnly=1"),
                    "{}",
                ),
                (
                    format!("/api/{segment}/api/v1/mac/cleanup-candidates"),
                    "[]",
                ),
                (format!("/api/v1/disk-pressure?node={query}"), "{}"),
            ] {
                let listener = TcpListener::bind("127.0.0.1:0")?;
                let client =
                    ServerClient::new(format!("http://{}/filedeck", listener.local_addr()?), None);
                let checks_capability = route.starts_with("/api/dot-nodes/");
                let listing = route.contains("/api/fs/list");
                let mut bodies = Vec::new();
                let mut expected = Vec::new();
                let capability = r#"{"mode":"hub","dotNodeRoutes":true}"#;
                if checks_capability {
                    bodies.push(capability);
                    expected.push("/api/info".to_owned());
                }
                bodies.push(body);
                expected.push(route.clone());
                if listing {
                    if checks_capability {
                        bodies.push(capability);
                        expected.push("/api/info".to_owned());
                    }
                    bodies.push(
                        r#"{"path":"/","entries":[{"path":"/child","bytes":123,"scannedAt":42}]}"#,
                    );
                    expected.push(format!(
                        "/api/{segment}/api/du?path=/&cachedOnly=1&children=1"
                    ));
                }
                let server = mock_json(listener, bodies);
                if listing {
                    let entries = client.list_dir(node, "/")?;
                    assert_eq!(entries[0].display_size(), Some(123));
                } else if route.contains("/api/du") {
                    client.du(node, "/")?;
                } else if route.contains("/cleanup-candidates") {
                    client.cleanup_candidates(node)?;
                } else {
                    // This mock omits pressure fields. The assertion checks the request.
                    let _ = client.disk_pressure(node);
                }
                let requests = server.join().map_err(|_| "mock server panicked")??;
                let expected: Vec<_> = expected
                    .iter()
                    .map(|route| format!("GET /filedeck{route} HTTP/1.1"))
                    .collect();
                let requests: Vec<_> = requests.iter().filter_map(|r| r.lines().next()).collect();
                assert_eq!(requests, expected);
            }
        }
        Ok(())
    }

    #[test]
    fn dot_node_probe_preserves_auth_and_json_errors() -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let client = ServerClient::new(format!("http://{}", listener.local_addr()?), None);
        let server = mock_http(
            listener,
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_owned(),
        );
        assert!(matches!(
            client.list_dir(".", "/"),
            Err(ClientError::Status { status: 401, .. })
        ));
        assert_eq!(
            server
                .join()
                .map_err(|_| "mock server panicked")??
                .lines()
                .next(),
            Some("GET /api/info HTTP/1.1")
        );

        let listener = TcpListener::bind("127.0.0.1:0")?;
        let client = ServerClient::new(format!("http://{}", listener.local_addr()?), None);
        let server = mock_json(listener, vec![r#"{"dotNodeRoutes":"true"}"#]);
        assert!(matches!(
            client.list_dir("..", "/"),
            Err(ClientError::Json(_))
        ));
        let requests = server.join().map_err(|_| "mock server panicked")??;
        assert_eq!(requests[0].lines().next(), Some("GET /api/info HTTP/1.1"));
        Ok(())
    }

    #[test]
    fn old_hub_refuses_dot_names_and_still_opens_literal_at_names()
    -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let client = ServerClient::new(format!("http://{}", listener.local_addr()?), None);
        let server = mock_json(
            listener,
            vec![
                r#"{"nodes":[{"name":"."},{"name":"@."},{"name":".."},{"name":"@.."}]}"#,
                r#"{"mode":"hub","version":"0.11.0"}"#,
                r#"{"mode":"hub","version":"0.11.0"}"#,
                "{}",
                "{}",
            ],
        );
        assert_eq!(client.list_nodes()?.len(), 4);
        for node in [".", ".."] {
            assert!(matches!(
                client.list_dir(node, "/"),
                Err(ClientError::DotNodeUnsupported)
            ));
        }
        for node in ["@.", "@.."] {
            client.list_dir(node, "/")?;
        }
        let requests = server.join().map_err(|_| "mock server panicked")??;
        let targets = requests
            .iter()
            .filter_map(|request| request.lines().next())
            .collect::<Vec<_>>();
        assert_eq!(
            targets,
            [
                "GET /api/nodes HTTP/1.1",
                "GET /api/info HTTP/1.1",
                "GET /api/info HTTP/1.1",
                "GET /api/nodes/%40./api/fs/list?path=/ HTTP/1.1",
                "GET /api/nodes/%40../api/fs/list?path=/ HTTP/1.1",
            ]
        );
        Ok(())
    }

    #[test]
    fn format_bytes_uses_iec_units() {
        assert_eq!(format_bytes(512), "512 B");
        assert_eq!(format_bytes(2048), "2.0 KiB");
        assert_eq!(format_bytes(5 * 1024 * 1024), "5.0 MiB");
        assert_eq!(format_bytes(3 * 1024 * 1024 * 1024), "3.0 GiB");
    }

    #[test]
    fn percent_encode_preserves_slashes_and_escapes_spaces() {
        assert_eq!(
            percent_encode("/Users/test/My Folder"),
            "/Users/test/My%20Folder"
        );
    }

    #[test]
    fn mock_backend_returns_sample_data() {
        let mock = MockBackend::sample();
        assert_eq!(mock.list_nodes().map(|n| n.len()).unwrap_or(0), 2);
        assert_eq!(mock.du("node-a", "/").map(|d| d.len()).unwrap_or(0), 3);
        let resp = mock.approve_trash("node-a", &["/Caches/DerivedData".to_owned()]);
        assert!(resp.is_ok());
    }

    #[test]
    fn listing_uses_wire_folder_type_and_stored_zero_bytes() -> serde_json::Result<()> {
        let listing: ListEnvelope = serde_json::from_str(
            r#"{
            "entries": [
                {"name":"empty","path":"/alias/empty","type":"dir","size":4096,"mtime":2.5},
                {"name":"unknown","path":"/alias/unknown","type":"dir","size":4096}
            ]
        }"#,
        )?;
        let mut entries: Vec<_> = listing.entries.into_iter().map(FsEntry::from).collect();
        let stored = serde_json::from_str(
            r#"{
            "path":"/resolved","entries":[{"path":"/resolved/empty","bytes":0,"scannedAt":42}]
        }"#,
        )?;
        apply_stored_sizes(&mut entries, stored);
        assert_eq!(entries[0].display_size(), Some(0));
        assert_eq!(entries[0].size_scanned_at, Some(42));
        assert_eq!(entries[1].display_size(), None);
        Ok(())
    }

    const MACBOOK_GROUPS: &str = include_str!("../tests/fixtures/groups-macbook.json");

    #[test]
    fn groups_parse_the_hub_answer_and_sum_to_the_used_bytes()
    -> Result<(), Box<dyn std::error::Error>> {
        let all: groups::GroupsResult = serde_json::from_str(MACBOOK_GROUPS)?;
        let drive = &all.nodes[0].drives[0];
        assert_eq!(all.nodes[0].node, "macbook-m3-max");
        assert_eq!(drive.groups.len(), 15);
        assert_eq!(drive.used_bytes, Some(372_116_357_120));
        assert_eq!(drive.capacity_bytes, Some(494_384_795_648));
        assert_eq!(drive.group_bytes(), 372_116_357_120);
        assert_eq!(all.total_bytes(), 372_116_357_120);
        assert_eq!(drive.label(), "disk0");
        assert!(drive.groups.iter().any(|g| g.unattributed));
        Ok(())
    }

    #[test]
    fn the_mock_backend_gives_groups_for_one_node_or_all() -> Result<(), Box<dyn std::error::Error>>
    {
        let mut mock = MockBackend::sample();
        mock.groups = serde_json::from_str(MACBOOK_GROUPS)?;
        assert_eq!(mock.groups(None)?.nodes.len(), 1);
        assert_eq!(mock.groups(Some("macbook-m3-max"))?.nodes.len(), 1);
        assert!(mock.groups(Some("other"))?.nodes.is_empty());
        Ok(())
    }

    #[test]
    fn the_server_client_asks_the_hub_for_groups_by_node() -> Result<(), Box<dyn std::error::Error>>
    {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let base = format!("http://{}", listener.local_addr()?);
        let server = mock_json(listener, vec![MACBOOK_GROUPS, MACBOOK_GROUPS]);
        let client = ServerClient::new(base, Some("test-credential".to_owned()));
        assert_eq!(client.groups(None)?.nodes.len(), 1);
        assert_eq!(
            client.groups(Some("mac book"))?.total_bytes(),
            372_116_357_120
        );
        let requests = server.join().map_err(|_| "server thread")??;
        assert!(
            requests[0].starts_with("GET /api/groups HTTP/1.1"),
            "{}",
            requests[0]
        );
        assert!(
            requests[1].starts_with("GET /api/groups?node=mac%20book HTTP/1.1"),
            "{}",
            requests[1]
        );
        Ok(())
    }

    #[test]
    fn d17_symlink_to_directory_is_marked_as_dir() -> Result<(), Box<dyn std::error::Error>> {
        let json = r#"{"entries":[{"name":"docs-link","path":"/srv/docs-link","type":"symlink","linkDir":true,"size":0,"mtime":1700000000000},{"name":"file-link","path":"/srv/file-link","type":"symlink","linkDir":false,"size":12,"mtime":1700000000000}]}"#;
        let env: ListEnvelope = serde_json::from_str(json)?;
        let entries: Vec<FsEntry> = env.entries.into_iter().map(FsEntry::from).collect();
        assert_eq!(entries.len(), 2);
        assert!(entries[0].is_dir, "symlink with linkDir=true must be a dir");
        assert!(!entries[1].is_dir, "symlink with linkDir=false is a file");
        Ok(())
    }

    #[test]
    fn d21_recursive_perms_job_sets_queued_flag() -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let base = format!("http://{}", listener.local_addr()?);
        let body = r#"{"id":"job-1","kind":"perms","state":"running","path":"/srv/app","cancelable":true,"progress":{}}"#;
        let server = mock_json(listener, vec![body]);
        let client = ServerClient::new(base, Some("test-credential".to_owned()));
        let res = client.set_perms(
            "hq0",
            &PermsChange {
                path: "/srv/app".to_owned(),
                mode: Some(0o755),
                owner: None,
                group: None,
                recursive: true,
                scope: None,
            },
        )?;
        let _ = server.join().map_err(|_| "server thread")??;
        assert!(res.queued);
        assert_eq!(res.changed, 0);
        Ok(())
    }

    #[test]
    fn d05_login_logout_and_auth_me_use_session_cookie() -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let base = format!("http://{}", listener.local_addr()?);
        let login_body = r#"{"auth":true,"kind":"virt","name":"alice","admin":true}"#;
        let wire = mock_http(
            listener,
            format!(
                "HTTP/1.1 200 OK\r\nSet-Cookie: __Host-filedeck=sess-secret-123; Path=/; HttpOnly; Secure\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{login_body}",
                login_body.len()
            ),
        );
        let client = ServerClient::new(base, None);
        let res = client.login("alice", "correct-horse")?;
        assert_eq!(res.session_cookie, "sess-secret-123");
        assert!(res.me.auth);
        assert!(res.me.admin);
        assert_eq!(res.me.name.as_deref(), Some("alice"));
        let req = wire.join().map_err(|_| "server thread")??;
        assert!(req.starts_with("POST /api/auth/login HTTP/1.1"));

        // Follow-up authenticated requests use Cookie (not X-Filedeck-Token) and omit View-as on auth/admin.
        let listener2 = TcpListener::bind("127.0.0.1:0")?;
        let base2 = format!("http://{}", listener2.local_addr()?);
        let wire2 = mock_json(
            listener2,
            vec![
                r#"{"auth":true,"kind":"virt","name":"alice","admin":true}"#,
                r#"{"accounts":[{"name":"bob","admin":false}],"system":[{"name":"root","admin":true}]}"#,
                r#"{"nodes":[{"name":"hq0","online":true}]}"#,
                r#"{"ok":true}"#,
            ],
        );
        let authed = ServerClient::with_auth(
            base2,
            Some("legacy-api-token".to_owned()),
            Some("sess-secret-123".to_owned()),
            Some("virt:bob".to_owned()),
        );
        let me = authed.auth_me()?;
        assert!(me.can_view_as());
        let accts = authed.list_admin_accounts()?;
        assert_eq!(accts.view_as_targets().len(), 2);
        let nodes = authed.list_nodes()?;
        assert_eq!(nodes.len(), 1);
        authed.logout()?;

        let reqs = wire2.join().map_err(|_| "server thread")??;
        let lower0 = reqs[0].to_ascii_lowercase();
        assert!(lower0.contains("cookie: __host-filedeck=sess-secret-123\r\n"));
        assert!(!lower0.contains("x-filedeck-token:"));
        assert!(!lower0.contains("x-filedeck-view-as:"));

        let lower1 = reqs[1].to_ascii_lowercase();
        assert!(lower1.starts_with("get /api/admin/accounts"));
        assert!(lower1.contains("cookie: __host-filedeck=sess-secret-123\r\n"));
        assert!(!lower1.contains("x-filedeck-view-as:"));

        let lower2 = reqs[2].to_ascii_lowercase();
        assert!(lower2.starts_with("get /api/nodes"));
        assert!(lower2.contains("cookie: __host-filedeck=sess-secret-123\r\n"));
        assert!(lower2.contains("x-filedeck-view-as: virt:bob\r\n"));

        let lower3 = reqs[3].to_ascii_lowercase();
        assert!(lower3.starts_with("post /api/auth/logout"));
        assert!(lower3.contains("cookie: __host-filedeck=sess-secret-123\r\n"));
        Ok(())
    }

    #[test]
    fn d05_and_w03_known_auth_and_view_as_errors_are_mapped_safely()
    -> Result<(), Box<dyn std::error::Error>> {
        for (status, raw, expected) in [
            (
                403,
                r#"{"error":"sign-in needs HTTPS"}"#,
                "Sign-in requires HTTPS (or localhost).",
            ),
            (
                401,
                r#"{"error":"sign-in failed"}"#,
                "Incorrect username or password.",
            ),
            (
                403,
                r#"{"error":"view-as cannot read file content"}"#,
                "Blocked in View-as mode (visibility only).",
            ),
        ] {
            let err = status_error(status, raw.to_owned(), true);
            assert!(matches!(
                err,
                ClientError::Status {
                    status: code,
                    ref message
                } if code == status && message == expected
            ));
        }
        Ok(())
    }

    #[test]
    fn d19_cleanup_trash_and_ops_job_status_hit_server_routes()
    -> Result<(), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let base = format!("http://{}", listener.local_addr()?);
        let wire = mock_json(
            listener,
            vec![
                r#"{"id":"op-1","state":"queued"}"#,
                r#"{"id":"op-2","state":"queued"}"#,
                r#"{"id":"op-2","op":"trash","state":"done","counts":{"total":1,"done":1,"skipped":0,"failed":0},"progress":{"bytes":100,"totalBytes":100,"entries":1,"totalEntries":1,"current":""}}"#,
            ],
        );
        let client = ServerClient::with_auth(base, None, Some("sess-1".to_owned()), None);
        let r1 = client.approve_trash("hq0", &["/var/cache/a".to_owned()])?;
        assert_eq!(r1.id, "op-1");
        let r2 = client.cleanup_trash("hq0", &["/var/cache/b".to_owned()])?;
        assert_eq!(r2.id, "op-2");
        let st = client.get_ops_job("op-2")?;
        assert_eq!(st.state, "done");
        assert_eq!(st.counts.done, 1);

        let reqs = wire.join().map_err(|_| "server thread")??;
        assert!(reqs[0].starts_with("POST /api/ops/jobs HTTP/1.1"));
        assert!(reqs[1].starts_with("POST /api/cleanup HTTP/1.1"));
        assert!(reqs[2].starts_with("GET /api/ops/jobs/op-2 HTTP/1.1"));
        Ok(())
    }
}
