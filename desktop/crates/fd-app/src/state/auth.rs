//! Account sign-in (D05), insecure HTTP confirmation (D14), and visibility-only View-as (W03).

use fd_client::{
    AdminAccountsResponse, AuthMe, ClientError, LoginResult, ViewAsTarget, is_insecure_remote_http,
};
use rune::TextEdit;

use crate::state::{AppState, Conn, Source, fail_text};
use crate::worker::Job;

/// Account authentication status for one saved FileDeck server.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum AuthStatus {
    #[default]
    Unknown,
    AuthOff,
    SignedOut,
    SignedIn(AuthMe),
    Error(String),
}

/// Per-server account and visibility-only View-as state.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ServerAuthState {
    pub status: AuthStatus,
    pub admin_accounts: Option<AdminAccountsResponse>,
    pub loading_accounts: bool,
    pub accounts_error: Option<String>,
    pub view_as: Option<ViewAsTarget>,
    pub view_as_picker_open: bool,
}

impl ServerAuthState {
    pub fn is_admin(&self) -> bool {
        matches!(&self.status, AuthStatus::SignedIn(me) if me.can_view_as())
    }

    pub fn username(&self) -> Option<&str> {
        match &self.status {
            AuthStatus::SignedIn(me) => me.name.as_deref(),
            _ => None,
        }
    }

    pub fn needs_sign_in(&self) -> bool {
        matches!(self.status, AuthStatus::SignedOut)
    }
}

/// A credential-bearing action paused pending explicit confirmation for non-localhost `http://`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PendingHttpAction {
    AddServer { address: String },
    SignIn { server_id: String, address: String },
    SaveAgentToken { server_id: String, address: String },
}

impl PendingHttpAction {
    pub fn address(&self) -> &str {
        match self {
            Self::AddServer { address }
            | Self::SignIn { address, .. }
            | Self::SaveAgentToken { address, .. } => address,
        }
    }

    pub fn summary(&self) -> &'static str {
        match self {
            Self::AddServer { .. } => "save server tokens and connect to",
            Self::SignIn { .. } => "send your username and password to",
            Self::SaveAgentToken { .. } => "save a sharing token for",
        }
    }
}

impl AppState {
    pub fn server_auth(&self, id: &str) -> Option<&ServerAuthState> {
        self.servers_auth.get(id)
    }

    pub fn server_needs_sign_in(&self, id: &str) -> bool {
        self.servers_auth
            .get(id)
            .is_some_and(ServerAuthState::needs_sign_in)
    }

    pub fn server_view_as(&self, id: &str) -> Option<&ViewAsTarget> {
        self.servers_auth.get(id).and_then(|a| a.view_as.as_ref())
    }

    pub fn is_source_view_as(&self, source: &Option<Source>) -> bool {
        match source {
            Some(Source::Server(id)) => self.server_view_as(id).is_some(),
            _ => false,
        }
    }

    /// The active View-as target to display in the global banner: prefers the focused tab's server,
    /// otherwise any saved server currently in View-as mode.
    pub fn active_view_as(&self) -> Option<(String, String, ViewAsTarget)> {
        if let Some(Source::Server(id)) = &self.cur().source
            && let Some(target) = self.server_view_as(id)
        {
            let name = self.server_name_of(&Source::Server(id.clone()));
            return Some((id.clone(), name, target.clone()));
        }
        for s in &self.config.servers {
            if let Some(target) = self.server_view_as(&s.id) {
                return Some((s.id.clone(), s.name.clone(), target.clone()));
            }
        }
        None
    }

    /// Queries `/api/auth/me` for one saved server.
    pub fn fetch_server_auth(&mut self, id: &str) {
        let Some(endpoint) = self.endpoint_of(&Source::Server(id.to_owned())) else {
            return;
        };
        let backend = (self.connector)(&endpoint);
        let tab = self.cur_id();
        self.send(
            tab,
            Job::AuthMe {
                server: id.to_owned(),
                backend,
            },
        );
    }

    pub(super) fn apply_auth_me(&mut self, id: &str, result: Result<AuthMe, ClientError>) {
        if self.config.server(id).is_none() {
            return;
        }
        match result {
            Ok(me) => {
                let entry = self.servers_auth.entry(id.to_owned()).or_default();
                if !me.auth {
                    entry.status = AuthStatus::AuthOff;
                    entry.view_as = None;
                    entry.view_as_picker_open = false;
                    entry.admin_accounts = None;
                } else {
                    let can_view_as = me.can_view_as();
                    entry.status = AuthStatus::SignedIn(me);
                    if !can_view_as {
                        entry.view_as = None;
                        entry.view_as_picker_open = false;
                        entry.admin_accounts = None;
                    }
                }
            }
            Err(e) if e.is_unauthorized() => {
                self.mark_server_unauthorized(id);
            }
            Err(e) => {
                let entry = self.servers_auth.entry(id.to_owned()).or_default();
                entry.status = AuthStatus::Error(e.to_string());
            }
        }
    }

    /// Records a 401 response for `id`, clearing expired session credentials and View-as state.
    pub(super) fn mark_server_unauthorized(&mut self, id: &str) {
        if let Some(server) = self.config.servers.iter_mut().find(|s| s.id == id)
            && server.session_cookie.is_some()
        {
            server.session_cookie = None;
            self.save_config();
        }
        let entry = self.servers_auth.entry(id.to_owned()).or_default();
        entry.status = AuthStatus::SignedOut;
        entry.view_as = None;
        entry.view_as_picker_open = false;
        entry.admin_accounts = None;
        entry.accounts_error = None;
    }

    /// Opens the account sign-in dialog for a saved server.
    pub fn open_sign_in(&mut self, server_id: &str) {
        if self.config.server(server_id).is_none() {
            return;
        }
        self.drawer_open = false;
        self.panel_menu = None;
        self.sign_in_server = Some(server_id.to_owned());
        self.sign_in_user = TextEdit::new("");
        self.sign_in_pass = TextEdit::new("");
        self.sign_in_error = None;
        self.sign_in_busy = false;
    }

    /// Closes the account sign-in dialog and wipes the password buffer.
    pub fn cancel_sign_in(&mut self) {
        self.sign_in_server = None;
        self.sign_in_user = TextEdit::new("");
        self.sign_in_pass = TextEdit::new("");
        self.sign_in_error = None;
        self.sign_in_busy = false;
    }

    /// Validates the sign-in form and checks D14 non-localhost HTTP before sending credentials.
    pub fn submit_sign_in(&mut self) {
        if self.sign_in_busy {
            return;
        }
        let Some(server_id) = self.sign_in_server.clone() else {
            return;
        };
        if self.sign_in_user.text.trim().is_empty() || self.sign_in_pass.text.is_empty() {
            self.sign_in_error = Some("Enter both a username and a password.".to_owned());
            return;
        }
        let Some(address) = self.config.server(&server_id).map(|s| s.address.clone()) else {
            self.cancel_sign_in();
            return;
        };
        if is_insecure_remote_http(&address) {
            self.pending_http_confirm = Some(PendingHttpAction::SignIn { server_id, address });
            return;
        }
        self.commit_sign_in(&server_id);
    }

    pub(super) fn commit_sign_in(&mut self, server_id: &str) {
        let username = self.sign_in_user.text.trim().to_owned();
        let password = self.sign_in_pass.text.clone();
        if username.is_empty() || password.is_empty() {
            self.sign_in_error = Some("Enter both a username and a password.".to_owned());
            return;
        }
        let Some(endpoint) = self.endpoint_of(&Source::Server(server_id.to_owned())) else {
            self.cancel_sign_in();
            return;
        };
        let backend = (self.connector)(&endpoint);
        self.sign_in_busy = true;
        self.sign_in_error = None;
        let tab = self.cur_id();
        self.send(
            tab,
            Job::Login {
                server: server_id.to_owned(),
                backend,
                username,
                password,
            },
        );
    }

    pub(super) fn apply_login(&mut self, id: &str, result: Result<LoginResult, ClientError>) {
        self.sign_in_busy = false;
        if self.config.server(id).is_none() {
            return;
        }
        match result {
            Ok(res) => {
                if let Some(server) = self.config.servers.iter_mut().find(|s| s.id == id) {
                    server.session_cookie =
                        (!res.session_cookie.is_empty()).then_some(res.session_cookie);
                }
                self.save_config();
                self.sign_in_server = None;
                self.sign_in_user = TextEdit::new("");
                self.sign_in_pass = TextEdit::new("");
                self.sign_in_error = None;
                let who = res.me.display_name();
                let entry = self.servers_auth.entry(id.to_owned()).or_default();
                entry.status = AuthStatus::SignedIn(res.me);
                entry.view_as = None;
                entry.view_as_picker_open = false;
                entry.admin_accounts = None;
                entry.accounts_error = None;
                self.status_message = match who {
                    Some(u) => format!("Signed in as {u}"),
                    None => "Signed in".to_owned(),
                };
                self.last_error = None;
                self.rebuild_server_views(id);
                self.fetch_server_auth(id);
            }
            Err(e) => {
                self.sign_in_error = Some(e.to_string());
            }
        }
    }

    /// Signs out of a saved server, clears its stored session cookie, and resets active views.
    pub fn sign_out(&mut self, server_id: &str) {
        let Some(endpoint) = self.endpoint_of(&Source::Server(server_id.to_owned())) else {
            return;
        };
        let backend = (self.connector)(&endpoint);
        if let Some(server) = self.config.servers.iter_mut().find(|s| s.id == server_id) {
            server.session_cookie = None;
        }
        self.save_config();
        let entry = self.servers_auth.entry(server_id.to_owned()).or_default();
        entry.status = AuthStatus::SignedOut;
        entry.view_as = None;
        entry.view_as_picker_open = false;
        entry.admin_accounts = None;
        entry.accounts_error = None;
        let tab = self.cur_id();
        self.send(
            tab,
            Job::Logout {
                server: server_id.to_owned(),
                backend,
            },
        );
        self.status_message = "Signed out".to_owned();
        self.rebuild_server_views(server_id);
    }

    pub(super) fn apply_logout(&mut self, id: &str, result: Result<(), ClientError>) {
        if self.config.server(id).is_none() {
            return;
        }
        if let Err(e) = result
            && !e.is_unauthorized()
        {
            self.last_error = Some(fail_text("Sign out", &e));
        }
        self.fetch_server_auth(id);
    }

    /// Confirms the pending non-localhost `http://` warning and completes the deferred action.
    pub fn confirm_http_warning(&mut self) {
        let Some(action) = self.pending_http_confirm.take() else {
            return;
        };
        match action {
            PendingHttpAction::AddServer { .. } => self.commit_submit_server(),
            PendingHttpAction::SignIn { server_id, .. } => self.commit_sign_in(&server_id),
            PendingHttpAction::SaveAgentToken { server_id, .. } => {
                self.commit_save_agent_token(&server_id)
            }
        }
    }

    /// Cancels the pending non-localhost `http://` warning without sending or saving credentials.
    pub fn cancel_http_warning(&mut self) {
        self.pending_http_confirm = None;
        self.status_message = "Cancelled insecure HTTP connection".to_owned();
    }

    /// Opens or closes the inline View-as account picker for a signed-in admin server.
    pub fn toggle_view_as_picker(&mut self, server_id: &str) {
        let is_admin = self
            .servers_auth
            .get(server_id)
            .is_some_and(ServerAuthState::is_admin);
        if !is_admin {
            return;
        }
        let need_fetch = {
            let entry = self.servers_auth.entry(server_id.to_owned()).or_default();
            entry.view_as_picker_open = !entry.view_as_picker_open;
            entry.view_as_picker_open && entry.admin_accounts.is_none() && !entry.loading_accounts
        };
        if need_fetch {
            self.fetch_admin_accounts(server_id);
        }
    }

    pub fn fetch_admin_accounts(&mut self, server_id: &str) {
        let Some(endpoint) = self.endpoint_of(&Source::Server(server_id.to_owned())) else {
            return;
        };
        let backend = (self.connector)(&endpoint);
        let entry = self.servers_auth.entry(server_id.to_owned()).or_default();
        entry.loading_accounts = true;
        entry.accounts_error = None;
        let tab = self.cur_id();
        self.send(
            tab,
            Job::AdminAccounts {
                server: server_id.to_owned(),
                backend,
            },
        );
    }

    pub(super) fn apply_admin_accounts(
        &mut self,
        id: &str,
        result: Result<AdminAccountsResponse, ClientError>,
    ) {
        if self.config.server(id).is_none() {
            return;
        }
        match result {
            Ok(accounts) => {
                let entry = self.servers_auth.entry(id.to_owned()).or_default();
                entry.loading_accounts = false;
                entry.accounts_error = None;
                entry.admin_accounts = Some(accounts);
            }
            Err(e) if e.is_unauthorized() => {
                self.mark_server_unauthorized(id);
            }
            Err(e) => {
                let entry = self.servers_auth.entry(id.to_owned()).or_default();
                entry.loading_accounts = false;
                entry.accounts_error = Some(e.to_string());
            }
        }
    }

    /// Enters visibility-only View-as mode for `target` on `server_id`.
    pub fn start_view_as(&mut self, server_id: &str, target: ViewAsTarget) {
        if !self
            .servers_auth
            .get(server_id)
            .is_some_and(ServerAuthState::is_admin)
        {
            return;
        }
        let label = target.label();
        let entry = self.servers_auth.entry(server_id.to_owned()).or_default();
        entry.view_as = Some(target);
        entry.view_as_picker_open = false;
        self.status_message = format!("Viewing as {label} (visibility only)");
        self.rebuild_server_views(server_id);
    }

    /// Leaves View-as mode on `server_id` and restores normal admin views.
    pub fn exit_view_as(&mut self, server_id: &str) {
        if let Some(entry) = self.servers_auth.get_mut(server_id) {
            entry.view_as = None;
            entry.view_as_picker_open = false;
        }
        self.status_message = "Exited View-as mode".to_owned();
        self.rebuild_server_views(server_id);
    }

    /// Rebuilds backends and clears cached listings/previews for every tab pointing at `server_id`.
    pub(super) fn rebuild_server_views(&mut self, server_id: &str) {
        let Some(endpoint) = self.endpoint_of(&Source::Server(server_id.to_owned())) else {
            return;
        };
        let target = Some(Source::Server(server_id.to_owned()));
        let affected: Vec<_> = self
            .views
            .iter()
            .filter(|(_, v)| v.source == target)
            .map(|(&tid, _)| tid)
            .collect();
        for tid in affected {
            let backend = (self.connector)(&endpoint);
            if let Some(v) = self.views.get_mut(&tid) {
                v.generation += 1;
                v.backend = Some(backend.clone());
                v.conn = Conn::Connecting;
                v.loading_nodes = true;
                v.reset_node_data();
            }
            self.send(tid, Job::Nodes { backend });
        }
        if self.storage.server.as_deref() == Some(server_id) {
            self.storage.result = None;
            self.storage.selected = None;
            self.storage.error = None;
            self.storage.loading = false;
            self.storage.loaded_for = None;
            self.storage.request_id = self.storage.request_id.wrapping_add(1);
        }
        self.fetch_server_nodes(server_id);
        self.ensure_visible();
    }
}
