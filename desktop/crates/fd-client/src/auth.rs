//! Account authentication, visibility-only View-as, cleanup job status, and URL transport checks.

use std::net::{Ipv4Addr, Ipv6Addr};

use serde::{Deserialize, Serialize};

/// Session cookie issued by `POST /api/auth/login` and accepted on authenticated requests.
pub const SESSION_COOKIE_NAME: &str = "__Host-filedeck";

/// Request header for visibility-only admin View-as mode.
pub const VIEW_AS_HEADER: &str = "X-FileDeck-View-As";

/// Response from `GET /api/auth/me` or `POST /api/auth/login`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthMe {
    #[serde(default)]
    pub auth: bool,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub admin: bool,
    #[serde(default)]
    pub shared: bool,
    #[serde(default)]
    pub method: Option<String>,
}

impl AuthMe {
    /// True when the session belongs to a full administrator account (not a share token).
    pub fn can_view_as(&self) -> bool {
        self.auth && self.admin && !self.shared
    }

    /// Short display label for the signed-in account.
    pub fn display_name(&self) -> Option<String> {
        let name = self.name.as_deref()?.trim();
        if name.is_empty() {
            return None;
        }
        Some(name.to_owned())
    }
}

/// Successful `POST /api/auth/login` reply containing account metadata and the session cookie value.
#[derive(Clone, PartialEq, Eq)]
pub struct LoginResult {
    pub me: AuthMe,
    pub session_cookie: String,
}

impl std::fmt::Debug for LoginResult {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoginResult")
            .field("me", &self.me)
            .finish_non_exhaustive()
    }
}

/// Account selected for visibility-only View-as mode (`X-FileDeck-View-As: <kind>:<name>`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ViewAsTarget {
    pub kind: String,
    pub name: String,
}

impl ViewAsTarget {
    pub fn new(kind: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            kind: kind.into(),
            name: name.into(),
        }
    }

    /// Wire header value sent in `X-FileDeck-View-As`.
    pub fn header_value(&self) -> String {
        format!("{}:{}", self.kind, self.name)
    }

    /// Human-readable label shown in the View-as banner and picker.
    pub fn label(&self) -> String {
        let kind_label = match self.kind.as_str() {
            "sys" => "system",
            "virt" => "virtual",
            other => other,
        };
        format!("{} ({kind_label})", self.name)
    }
}

/// One account row returned by `GET /api/admin/accounts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminAccount {
    pub name: String,
    #[serde(default)]
    pub admin: bool,
}

/// Response from `GET /api/admin/accounts`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdminAccountsResponse {
    #[serde(default)]
    pub accounts: Vec<AdminAccount>,
    #[serde(default)]
    pub system: Vec<AdminAccount>,
}

impl AdminAccountsResponse {
    /// Flattens virtual and system accounts into View-as targets, excluding the current admin if
    /// desired by callers or keeping them sorted by kind and name.
    pub fn view_as_targets(&self) -> Vec<ViewAsTarget> {
        let mut out = Vec::with_capacity(self.accounts.len() + self.system.len());
        for acct in &self.accounts {
            out.push(ViewAsTarget::new("virt", &acct.name));
        }
        for acct in &self.system {
            out.push(ViewAsTarget::new("sys", &acct.name));
        }
        out
    }
}

/// Item counts for a hub bulk operation job (`GET /api/ops/jobs/:id`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpsJobCounts {
    #[serde(default)]
    pub total: u64,
    #[serde(default)]
    pub done: u64,
    #[serde(default)]
    pub skipped: u64,
    #[serde(default)]
    pub failed: u64,
}

/// Byte/entry progress for a hub bulk operation job (`GET /api/ops/jobs/:id`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpsJobProgress {
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub total_bytes: u64,
    #[serde(default)]
    pub entries: u64,
    #[serde(default)]
    pub total_entries: u64,
    #[serde(default)]
    pub current: String,
}

/// Status of a hub bulk operation job (`GET /api/ops/jobs/:id`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpsJobStatus {
    pub id: String,
    #[serde(default)]
    pub op: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub counts: OpsJobCounts,
    #[serde(default)]
    pub progress: OpsJobProgress,
    #[serde(default)]
    pub error: Option<String>,
}

impl OpsJobStatus {
    pub fn is_live(&self) -> bool {
        matches!(
            self.state.as_str(),
            "queued" | "running" | "paused" | "waiting"
        )
    }
}

/// Returns `true` when `address` uses plaintext `http://` to a host other than loopback
/// (`localhost`, `127.0.0.0/8`, or `[::1]`).
///
/// Used before sending credentials or access tokens so the user sees an explicit security warning
/// and must confirm before plaintext transmission over the network.
pub fn is_insecure_remote_http(address: &str) -> bool {
    let trimmed = address.trim();
    let Some(rest) = trimmed
        .get(..7)
        .filter(|prefix| prefix.eq_ignore_ascii_case("http://"))
        .map(|_| &trimmed[7..])
    else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    if host_port.is_empty() {
        return false;
    }
    let host = if let Some(bracketed) = host_port.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or("")
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    let host_lower = host.to_ascii_lowercase();
    if host_lower == "localhost" {
        return false;
    }
    if let Ok(v4) = host_lower.parse::<Ipv4Addr>() {
        return !v4.is_loopback();
    }
    if let Ok(v6) = host_lower.parse::<Ipv6Addr>() {
        return !v6.is_loopback();
    }
    !host_lower.is_empty()
}

/// Extracts the raw `__Host-filedeck` cookie value from HTTP `Set-Cookie` header values.
pub fn extract_session_cookie<'a, I>(headers: I) -> Option<String>
where
    I: IntoIterator<Item = &'a str>,
{
    let prefix = format!("{SESSION_COOKIE_NAME}=");
    for header in headers {
        let first = header.split(';').next().unwrap_or("").trim();
        if let Some(value) = first.strip_prefix(&prefix) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_owned());
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn insecure_remote_http_detects_non_loopback_hosts() {
        assert!(!is_insecure_remote_http("https://files.example.com"));
        assert!(!is_insecure_remote_http("HTTPS://192.168.1.50:8443"));
        assert!(!is_insecure_remote_http("http://localhost:8080"));
        assert!(!is_insecure_remote_http("http://LOCALHOST/filedeck"));
        assert!(!is_insecure_remote_http("http://127.0.0.1:3000"));
        assert!(!is_insecure_remote_http("http://127.0.1.1:8080"));
        assert!(!is_insecure_remote_http("http://[::1]:8080/api"));

        assert!(is_insecure_remote_http("http://192.168.1.10:8080"));
        assert!(is_insecure_remote_http("http://files.example.com"));
        assert!(is_insecure_remote_http("HTTP://10.0.0.5/filedeck"));
        assert!(is_insecure_remote_http("http://[2001:db8::1]:8080"));
        assert!(is_insecure_remote_http("http://user:pass@nas.local:8080"));
    }

    #[test]
    fn extract_session_cookie_reads_host_cookie_value() {
        let headers = [
            "other=123; Path=/",
            "__Host-filedeck=tok-abc.123; Max-Age=2592000; Path=/; HttpOnly; Secure; SameSite=Lax",
        ];
        assert_eq!(
            extract_session_cookie(headers),
            Some("tok-abc.123".to_owned())
        );
        assert_eq!(extract_session_cookie(["__Host-filedeck=; Path=/"]), None);
        assert_eq!(extract_session_cookie(["other=abc"]), None);
    }

    #[test]
    fn view_as_target_formats_header_and_label() {
        let virt = ViewAsTarget::new("virt", "alice");
        assert_eq!(virt.header_value(), "virt:alice");
        assert_eq!(virt.label(), "alice (virtual)");

        let sys = ViewAsTarget::new("sys", "bob");
        assert_eq!(sys.header_value(), "sys:bob");
        assert_eq!(sys.label(), "bob (system)");
    }
}
