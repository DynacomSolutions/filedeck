//! FileDeck add links carry a server or device address and an optional sharing token.

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
use std::time::{SystemTime, UNIX_EPOCH};
use url::Url;

const PREFIX: &str = "filedeck://add?";
const DEVICES: &str = "/devices/~";
const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareLink {
    name: String,
    url: String,
    base_url: String,
    node: Option<String>,
    credential: Option<ShareCredential>,
}

pub const SHARE_INACTIVE: &str = "This sharing token has expired or been revoked.";

#[derive(Clone, PartialEq, Eq)]
pub struct ShareCredential {
    pub token: String,
    pub expires_at: u64,
}

impl std::fmt::Debug for ShareCredential {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ShareCredential")
            .field("expires_at", &self.expires_at)
            .finish_non_exhaustive()
    }
}

impl ShareCredential {
    pub fn expired(&self) -> bool {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .is_ok_and(|now| now.as_millis() >= u128::from(self.expires_at))
    }
}

pub fn is_share_token(value: &str) -> bool {
    let valid = |part: &str, length| {
        part.len() == length
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    };
    value.strip_prefix("fds_").is_some_and(|s| {
        s.split_once('.').map_or_else(
            || valid(s, 43),
            |(id, secret)| valid(id, 22) && valid(secret, 43),
        )
    })
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum LinkError {
    #[error("Use a name with 1 to 128 UTF-8 bytes and no control characters.")]
    Name,
    #[error(
        "Use an HTTP or HTTPS address with a host and without credentials, a query or a fragment."
    )]
    Address,
    #[error("This FileDeck QR version is unsupported.")]
    Version,
    #[error("This QR code does not contain a valid FileDeck link or HTTPS address.")]
    Format,
}

impl ShareLink {
    /// Build a link from a saved server, optionally targeting one of its nodes.
    pub fn new(name: &str, address: &str, node: Option<&str>) -> Result<Self, LinkError> {
        validate_name(name)?;
        if let Some(node) = node {
            validate_name(node)?;
        }
        Ok(Self::at(name, Self::canonical_base_url(address)?, node))
    }

    /// Canonical URL for the connection, including its base path.
    pub fn canonical_base_url(address: &str) -> Result<String, LinkError> {
        let url = parse_url(address)?;
        Ok(url.as_str().trim_end_matches('/').to_owned())
    }

    fn at(name: &str, base_url: String, node: Option<&str>) -> Self {
        let url = match node {
            Some(node) => format!(
                "{base_url}{DEVICES}{}",
                utf8_percent_encode(node, COMPONENT)
            ),
            None => format!("{base_url}/"),
        };
        Self {
            name: name.to_owned(),
            url,
            base_url,
            node: node.map(str::to_owned),
            credential: None,
        }
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    pub fn node(&self) -> Option<&str> {
        self.node.as_deref()
    }

    pub fn credential(&self) -> Option<&ShareCredential> {
        self.credential.as_ref()
    }

    pub fn encode(&self) -> String {
        let version = if self.credential.is_some() { 2 } else { 1 };
        let mut payload = format!(
            "{PREFIX}v={version}&name={}&url={}",
            utf8_percent_encode(&self.name, COMPONENT),
            utf8_percent_encode(&self.url, COMPONENT)
        );
        if let Some(credential) = &self.credential {
            payload.push_str(&format!(
                "&token={}&expires={}",
                credential.token, credential.expires_at
            ));
        }
        payload
    }

    pub fn decode(payload: &str) -> Result<Self, LinkError> {
        let (name, address, credential) = if let Some(query) = payload.strip_prefix(PREFIX) {
            let (mut version, mut name, mut address, mut token, mut expires) =
                (None, None, None, None, None);
            for item in query.split('&') {
                let (key, value) = item.split_once('=').ok_or(LinkError::Format)?;
                let dest = match key {
                    "v" => &mut version,
                    "name" => &mut name,
                    "url" => &mut address,
                    "token" => &mut token,
                    "expires" => &mut expires,
                    _ => return Err(LinkError::Format),
                };
                if dest.replace(decode_component(value)?).is_some() {
                    return Err(LinkError::Format);
                }
            }
            let credential = match version.as_deref() {
                Some("1") if token.is_none() && expires.is_none() => None,
                Some("2") => {
                    let token = token
                        .filter(|t| is_share_token(t))
                        .ok_or(LinkError::Format)?;
                    let expiry = expires
                        .filter(|s| !s.starts_with('0') && s.bytes().all(|b| b.is_ascii_digit()))
                        .ok_or(LinkError::Format)?;
                    let expires_at = expiry
                        .parse::<u64>()
                        .ok()
                        .filter(|n| (1..=8_640_000_000_000_000).contains(n))
                        .ok_or(LinkError::Format)?;
                    Some(ShareCredential { token, expires_at })
                }
                Some("1") => return Err(LinkError::Format),
                _ => return Err(LinkError::Version),
            };
            (
                Some(name.ok_or(LinkError::Format)?),
                address.ok_or(LinkError::Format)?,
                credential,
            )
        } else {
            (None, payload.to_owned(), None)
        };
        let url = parse_url(&address)?;
        if name.is_none() && url.scheme() != "https" {
            return Err(LinkError::Format);
        }
        if credential.is_some()
            && url.scheme() != "https"
            && !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        {
            return Err(LinkError::Address);
        }
        let target = url
            .path()
            .rsplit_once(DEVICES)
            .filter(|(_, suffix)| !suffix.contains('/'));
        let node = target
            .map(|(_, suffix)| decode_component(suffix))
            .transpose()?;
        let base_url = match target {
            Some((base, _)) => format!("{}{base}", url.origin().ascii_serialization()),
            None => url.as_str().trim_end_matches('/').to_owned(),
        };
        let fallback = node
            .as_deref()
            .or_else(|| url.host_str())
            .ok_or(LinkError::Address)?;
        let mut link = Self::new(
            name.as_deref().unwrap_or(fallback),
            &base_url,
            node.as_deref(),
        )?;
        link.credential = credential;
        Ok(link)
    }
}

fn validate_name(name: &str) -> Result<(), LinkError> {
    if name.is_empty() || name.len() > 128 || name.chars().any(char::is_control) {
        return Err(LinkError::Name);
    }
    Ok(())
}

fn parse_url(address: &str) -> Result<Url, LinkError> {
    let (_, rest) = address.split_once("://").ok_or(LinkError::Address)?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty()
        || authority.contains('@')
        || address.contains('\\')
        || address.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(LinkError::Address);
    }
    let url = Url::parse(address).map_err(|_| LinkError::Address)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(LinkError::Address);
    }
    Ok(url)
}

fn decode_component(value: &str) -> Result<String, LinkError> {
    let bytes = value.as_bytes();
    for (i, &byte) in bytes.iter().enumerate() {
        if byte == b'%'
            && !bytes
                .get(i + 1..i + 3)
                .is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit))
        {
            return Err(LinkError::Format);
        }
    }
    percent_decode_str(value)
        .decode_utf8()
        .map(|value| value.into_owned())
        .map_err(|_| LinkError::Format)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_servers_and_devices() -> Result<(), LinkError> {
        let hub = "https://hub.example:8080";
        let server = ShareLink::new("Officína + R&D", hub, None)?;
        assert_eq!(server.url(), "https://hub.example:8080/");
        assert!(server.encode().contains("Offic%C3%ADna%20%2B%20R%26D"));
        assert_eq!(ShareLink::decode(&server.encode())?, server);
        for node in [".", "..", "node / 🐧", "%2F", "~"] {
            let share = ShareLink::new(node, hub, Some(node))?;
            assert_eq!(ShareLink::decode(&share.encode())?, share);
            assert_eq!(ShareLink::decode(share.url())?, share);
            assert_eq!(share.base_url(), hub);
        }
        assert_eq!(ShareLink::decode(hub)?.name(), "hub.example");
        Ok(())
    }

    #[test]
    fn preserves_base_paths_in_tagged_links_and_https_fallback() -> Result<(), LinkError> {
        for base in [
            "https://hub.example/filedeck",
            "https://hub.example/a%2Fb/file%20deck",
            "https://hub.example/devices/~bridge",
        ] {
            let server = ShareLink::new("Hub", base, None)?;
            assert_eq!(server.url(), format!("{base}/"));
            assert_eq!(ShareLink::decode(&server.encode())?, server);
            let fallback = ShareLink::decode(server.url())?;
            assert_eq!(fallback.base_url(), base);
            assert_eq!(fallback.node(), None);
            let device = ShareLink::new("Studio", base, Some("Studio / α"))?;
            assert_eq!(
                device.url(),
                format!("{base}/devices/~Studio%20%2F%20%CE%B1")
            );
            assert_eq!(ShareLink::decode(&device.encode())?, device);
            assert_eq!(ShareLink::decode(device.url())?.base_url(), base);
        }
        assert_eq!(
            ShareLink::decode("https://hub.example/filedeck")?.base_url(),
            "https://hub.example/filedeck"
        );
        Ok(())
    }

    #[test]
    fn round_trips_share_tokens_with_public_identifiers() -> Result<(), LinkError> {
        let token = format!("fds_{}.{}", "A".repeat(22), "B".repeat(43));
        let payload = format!(
            "{PREFIX}v=2&name=Hub&url=https%3A%2F%2Fhub.example%2F&token={token}&expires=1"
        );
        let link = ShareLink::decode(&payload)?;
        assert_eq!(
            link.credential().map(|grant| grant.token.as_str()),
            Some(token.as_str())
        );
        assert_eq!(link.encode(), payload);
        assert!(!is_share_token(&format!("{token}.")));
        Ok(())
    }

    #[test]
    fn rejects_invalid_links() {
        let address = "https://hub.example";
        for name in ["", "line\nfeed", "x\u{85}", &"é".repeat(65)] {
            assert_eq!(ShareLink::new(name, address, None), Err(LinkError::Name));
        }
        assert!(ShareLink::new(&"é".repeat(64), address, None).is_ok());
        for address in [
            "https://user:pass@hub.example",
            "https://@hub.example",
            "https://hub.example/?",
            "https://hub.example/#",
            "https:///hub.example",
            "file:///etc",
        ] {
            assert!(ShareLink::new("Hub", address, None).is_err(), "{address}");
        }
        for payload in [
            "filedeck://add?v=2&name=Hub&url=https%3A%2F%2Fhub.example%2F",
            "filedeck://add?v=1&name=%FF&url=https%3A%2F%2Fhub.example%2F",
            "filedeck://add?v=1&name=%GG&url=https%3A%2F%2Fhub.example%2F",
            "filedeck://add?v=1&name=Hub&name=Other&url=https%3A%2F%2Fhub.example%2F",
            "filedeck://add?v=1&name=Hub&url=https%3A%2F%2Fhub.example%2Fdevices%2F~",
            "http://hub.example",
        ] {
            assert!(ShareLink::decode(payload).is_err(), "{payload}");
        }
    }
}
