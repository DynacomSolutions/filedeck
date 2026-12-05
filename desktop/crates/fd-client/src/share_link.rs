//! FileDeck add links carry the name and public address of a server or device.

use percent_encoding::{AsciiSet, NON_ALPHANUMERIC, percent_decode_str, utf8_percent_encode};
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
    origin: String,
    node: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum LinkError {
    #[error("Use a name with 1 to 128 UTF-8 bytes and no control characters.")]
    Name,
    #[error(
        "Use an HTTP or HTTPS address with a host and without credentials, a query or a fragment."
    )]
    Address,
    #[error("The address must identify a server or a device.")]
    Path,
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
        let url = parse_url(address)?;
        Ok(Self::at(name, url.origin().ascii_serialization(), node))
    }

    fn at(name: &str, origin: String, node: Option<&str>) -> Self {
        let url = match node {
            Some(node) => format!("{origin}{DEVICES}{}", utf8_percent_encode(node, COMPONENT)),
            None => format!("{origin}/"),
        };
        Self {
            name: name.to_owned(),
            url,
            origin,
            node: node.map(str::to_owned),
        }
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn url(&self) -> &str {
        &self.url
    }

    pub fn origin(&self) -> &str {
        &self.origin
    }

    pub fn node(&self) -> Option<&str> {
        self.node.as_deref()
    }

    pub fn encode(&self) -> String {
        format!(
            "{PREFIX}v=1&name={}&url={}",
            utf8_percent_encode(&self.name, COMPONENT),
            utf8_percent_encode(&self.url, COMPONENT)
        )
    }

    pub fn decode(payload: &str) -> Result<Self, LinkError> {
        let (name, address) = if let Some(query) = payload.strip_prefix(PREFIX) {
            let (mut version, mut name, mut address) = (None, None, None);
            for item in query.split('&') {
                let (key, value) = item.split_once('=').ok_or(LinkError::Format)?;
                let dest = match key {
                    "v" => &mut version,
                    "name" => &mut name,
                    "url" => &mut address,
                    _ => return Err(LinkError::Format),
                };
                if dest.replace(decode_component(value)?).is_some() {
                    return Err(LinkError::Format);
                }
            }
            if version.as_deref() != Some("1") {
                return Err(LinkError::Version);
            }
            (
                Some(name.ok_or(LinkError::Format)?),
                address.ok_or(LinkError::Format)?,
            )
        } else {
            (None, payload.to_owned())
        };
        let url = parse_url(&address)?;
        if name.is_none() && url.scheme() != "https" {
            return Err(LinkError::Format);
        }
        let node = match url.path() {
            "/" => None,
            path => {
                let segment = path
                    .strip_prefix(DEVICES)
                    .filter(|segment| !segment.contains('/'));
                match segment {
                    Some(segment) => Some(decode_component(segment)?),
                    None if name.is_none() => None,
                    None => return Err(LinkError::Path),
                }
            }
        };
        let fallback = node
            .as_deref()
            .or_else(|| url.host_str())
            .ok_or(LinkError::Address)?;
        Self::new(
            name.as_deref().unwrap_or(fallback),
            &address,
            node.as_deref(),
        )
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
            assert_eq!(share.origin(), hub);
        }
        assert_eq!(ShareLink::decode(hub)?.name(), "hub.example");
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
            "filedeck://add?v=1&name=Hub&url=https%3A%2F%2Fhub.example%2Fother",
            "filedeck://add?v=1&name=Hub&url=https%3A%2F%2Fhub.example%2Fdevices%2F~",
            "http://hub.example",
        ] {
            assert!(ShareLink::decode(payload).is_err(), "{payload}");
        }
    }
}
