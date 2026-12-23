//! Saved servers and local device settings.
//!
//! FileDeck works like Syncthing: this device runs its own daemon and connects
//! to any number of remote FileDeck servers. The list of servers lives in one
//! JSON file in the app config folder. No server address is built in.

use std::path::{Path, PathBuf};

use fd_client::share_link::is_share_token;
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Deserializer, Serialize};
use std::io::Write;

pub const CONFIG_FILE: &str = "config.json";
pub const DEFAULT_PORT: u16 = 8080;
const SEALED_SHARE: &str = "sealed-share-v1:";

/// One remote FileDeck server the user added.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerConfig {
    pub id: String,
    pub name: String,
    pub address: String,
    /// The hub API token. It goes to the server in `X-Filedeck-Token`, and nowhere else.
    #[serde(default)]
    pub token: String,
    /// The token of the sharing daemon of this device (`FILEDECK_AGENT_TOKEN`). It is not the
    /// hub API token, and it is only needed when this device is shared with this server.
    #[serde(default)]
    pub agent_token: Option<String>,
    /// Share this device with this server. Off until the user turns it on: a device is
    /// browsable on its own, and only a server that has this flag gets the local daemon.
    #[serde(default)]
    pub share_local: bool,
    /// The port of the sharing service for this server. It is kept, so the address that the
    /// server lists for this device stays valid after a restart.
    #[serde(default)]
    pub share_port: Option<u16>,
}

impl std::fmt::Debug for ServerConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ServerConfig")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("address", &self.address)
            .field("share_local", &self.share_local)
            .finish_non_exhaustive()
    }
}

fn credential_key(config: &Path, create: bool) -> Result<LessSafeKey, String> {
    let file = config.with_file_name("sharing-key");
    let problem = "Cannot open the sharing token key.";
    let bytes = match std::fs::read(&file) {
        Ok(bytes) => bytes,
        Err(e) if create && e.kind() == std::io::ErrorKind::NotFound => {
            let random = SystemRandom::new();
            let mut key = [0; 32];
            random.fill(&mut key).map_err(|_| problem)?;
            // Create the final key file directly with `create_new(true)` and mode 0600 so
            // Android SELinux (which forbids `hard_link` for apps) can save sharing tokens.
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            match options.open(&file) {
                Ok(mut output) => {
                    if output
                        .write_all(&key)
                        .and_then(|()| output.sync_all())
                        .is_err()
                    {
                        drop(output);
                        let _ = std::fs::remove_file(&file);
                        return Err(problem.to_owned());
                    }
                    key.to_vec()
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    std::fs::read(&file).map_err(|_| problem)?
                }
                Err(_) => return Err(problem.to_owned()),
            }
        }
        Err(_) => return Err(problem.to_owned()),
    };
    UnboundKey::new(&AES_256_GCM, &bytes)
        .map(LessSafeKey::new)
        .map_err(|_| problem.to_owned())
}

fn seal_token(key: &LessSafeKey, address: &str, token: &str) -> Result<String, String> {
    let problem = "Cannot encrypt the sharing token.";
    let mut nonce = [0; NONCE_LEN];
    SystemRandom::new().fill(&mut nonce).map_err(|_| problem)?;
    let mut encrypted = token.as_bytes().to_vec();
    key.seal_in_place_append_tag(
        Nonce::assume_unique_for_key(nonce),
        Aad::from(address),
        &mut encrypted,
    )
    .map_err(|_| problem)?;
    Ok(format!(
        "{SEALED_SHARE}{}{}",
        hex::encode(nonce),
        hex::encode(encrypted)
    ))
}

fn open_token(key: &LessSafeKey, address: &str, sealed: &str) -> Result<String, String> {
    let problem = "Cannot decrypt the sharing token.";
    let mut bytes = hex::decode(sealed).map_err(|_| problem)?;
    let (nonce, encrypted) = bytes.split_at_mut_checked(NONCE_LEN).ok_or(problem)?;
    let nonce = Nonce::try_assume_unique_for_key(nonce).map_err(|_| problem)?;
    let data = key
        .open_in_place(nonce, Aad::from(address), encrypted)
        .map_err(|_| problem)?;
    let token = std::str::from_utf8(data).map_err(|_| problem)?;
    if !is_share_token(token) {
        return Err(problem.to_owned());
    }
    Ok(token.to_owned())
}

/// Settings of the daemon that runs on this device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LocalSettings {
    /// The folder this device shares and indexes. Empty means the default for the platform.
    #[serde(default)]
    pub shared_path: String,
    #[serde(default = "default_port")]
    pub port: u16,
}

fn default_port() -> u16 {
    DEFAULT_PORT
}

impl Default for LocalSettings {
    fn default() -> Self {
        Self {
            shared_path: String::new(),
            port: DEFAULT_PORT,
        }
    }
}

/// A folder that the user starred. The sidebar lists it under Bookmarks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bookmark {
    pub source: crate::state::Source,
    /// The node of a server. `None` for this device.
    #[serde(default)]
    pub node: Option<String>,
    pub path: String,
}

impl Bookmark {
    /// The name that the sidebar shows: the last part of the path, or the node.
    pub fn label(&self) -> String {
        let leaf = self.path.trim_end_matches(['/', '\\']);
        match leaf.rsplit(['/', '\\']).next() {
            Some(name) if !name.is_empty() => name.to_owned(),
            _ => self.node.clone().unwrap_or_else(|| "/".to_owned()),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SidePanelPosition {
    Left,
    #[default]
    Right,
    Top,
    Bottom,
}

impl SidePanelPosition {
    pub(crate) const ALL: [Self; 4] = [Self::Left, Self::Right, Self::Top, Self::Bottom];

    pub(crate) fn label(self, narrow: bool) -> &'static str {
        match (self, narrow) {
            (Self::Left, true) => "Left (stacks on top)",
            (Self::Right, true) => "Right (stacks below)",
            (Self::Left, false) => "Left",
            (Self::Right, false) => "Right",
            (Self::Top, _) => "Top",
            (Self::Bottom, _) => "Bottom",
        }
    }

    pub(crate) fn effective(self, narrow: bool) -> Self {
        match (self, narrow) {
            (Self::Left, true) => Self::Top,
            (Self::Right, true) => Self::Bottom,
            _ => self,
        }
    }
}

/// One remembered share of the available space, measured in tenths of a percent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct SidePanelLayout {
    pub position: SidePanelPosition,
    pub size: u16,
    pub(crate) narrow_resized: bool,
}

impl Default for SidePanelLayout {
    fn default() -> Self {
        Self {
            position: SidePanelPosition::Right,
            size: 400,
            narrow_resized: false,
        }
    }
}

impl<'de> Deserialize<'de> for SidePanelLayout {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        let mut layout = Self::default();
        if let Some(position) = value
            .get("position")
            .and_then(|position| SidePanelPosition::deserialize(position).ok())
        {
            layout.position = position;
        }
        if let Some(size) = value
            .get("size")
            .and_then(serde_json::Value::as_u64)
            .filter(|&size| size > 0)
        {
            layout.size = Self::visible_size(size.min(u64::from(u16::MAX)) as u16, false);
            layout.narrow_resized = value
                .get("narrow_resized")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or(false);
        }
        Ok(layout)
    }
}

impl SidePanelLayout {
    pub(crate) fn visible_size(size: u16, narrow: bool) -> u16 {
        if narrow {
            size.clamp(400, 700)
        } else {
            size.clamp(150, 800)
        }
    }

    pub(crate) fn size_for(self, narrow: bool) -> u16 {
        let size = if narrow && !self.narrow_resized {
            self.size.max(580)
        } else {
            self.size
        };
        Self::visible_size(size, narrow)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AppConfig {
    #[serde(default)]
    pub servers: Vec<ServerConfig>,
    #[serde(default)]
    pub active_server: Option<String>,
    #[serde(default)]
    pub local: LocalSettings,
    #[serde(default)]
    pub dark: Option<bool>,
    #[serde(default)]
    pub bookmarks: Vec<Bookmark>,
    #[serde(default)]
    pub side_panel: SidePanelLayout,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sidebar_width: Option<u32>,
}

impl AppConfig {
    pub fn server(&self, id: &str) -> Option<&ServerConfig> {
        self.servers.iter().find(|s| s.id == id)
    }

    /// A fresh id that no saved server uses.
    pub fn next_id(&self) -> String {
        let mut n = self.servers.len() + 1;
        loop {
            let id = format!("server-{n}");
            if self.server(&id).is_none() {
                return id;
            }
            n += 1;
        }
    }
}

/// Turns what the user typed into a base URL, or says why it cannot work.
///
/// A missing scheme gets `http://` for this machine and `https://` for any other host.
pub fn normalise_address(input: &str) -> Result<String, String> {
    let text = input.trim();
    if text.is_empty() {
        return Err("Enter the server address".to_owned());
    }
    if text.chars().any(char::is_whitespace) {
        return Err("The address cannot contain spaces".to_owned());
    }
    let (scheme, rest) = match text.split_once("://") {
        Some((scheme, rest)) => {
            let scheme = scheme.to_ascii_lowercase();
            if scheme != "http" && scheme != "https" {
                return Err("Use an http:// or https:// address".to_owned());
            }
            (scheme, rest)
        }
        None => {
            let host = text.split(['/', ':']).next().unwrap_or("");
            let local = host == "localhost" || host.starts_with("127.") || host == "[::1]";
            (if local { "http" } else { "https" }.to_owned(), text)
        }
    };
    let rest = rest.trim_end_matches('/');
    let host = rest.split('/').next().unwrap_or("");
    if host.is_empty() || host.starts_with(':') {
        return Err("The address needs a host name".to_owned());
    }
    Ok(format!("{scheme}://{rest}"))
}

/// The environment the config folder is found from. Tests pass their own.
#[derive(Debug, Clone, Default)]
pub struct DirEnv {
    pub config_dir: Option<PathBuf>,
    pub xdg_config_home: Option<PathBuf>,
    pub home: Option<PathBuf>,
    pub appdata: Option<PathBuf>,
}

impl DirEnv {
    pub fn system() -> Self {
        let var = |k: &str| {
            std::env::var_os(k)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        };
        Self {
            config_dir: var("FILEDECK_CONFIG_DIR"),
            xdg_config_home: var("XDG_CONFIG_HOME"),
            home: var("HOME").or_else(|| var("USERPROFILE")),
            appdata: var("APPDATA"),
        }
    }
}

/// The folder for `config.json`: `FILEDECK_CONFIG_DIR`, then the platform app data folder.
pub fn config_dir(env: &DirEnv) -> Option<PathBuf> {
    if let Some(dir) = &env.config_dir {
        return Some(dir.clone());
    }
    if cfg!(target_os = "android") {
        return Some(PathBuf::from(
            "/data/data/solutions.dynacom.filedeck/files/filedeck",
        ));
    }
    if cfg!(target_vendor = "apple") {
        let home = env.home.as_ref()?;
        return Some(home.join("Library/Application Support/FileDeck"));
    }
    if cfg!(windows) {
        return env.appdata.as_ref().map(|d| d.join("FileDeck"));
    }
    if let Some(xdg) = &env.xdg_config_home {
        return Some(xdg.join("filedeck"));
    }
    env.home.as_ref().map(|h| h.join(".config/filedeck"))
}

/// Reads and writes the config file. A store without a path keeps everything in memory.
#[derive(Debug, Clone, Default)]
pub struct ConfigStore {
    path: Option<PathBuf>,
}

/// Outcome of loading [`AppConfig`] at startup.
pub struct LoadedConfig {
    pub config: AppConfig,
    /// Non-fatal or fatal load message to display to the user.
    pub error: Option<String>,
    /// True when `config.json` existed but could not be read or parsed, so saves must be
    /// blocked to avoid wiping the user's file.
    pub block_saves: bool,
}

impl ConfigStore {
    pub fn memory() -> Self {
        Self { path: None }
    }

    pub fn at(dir: &Path) -> Self {
        Self {
            path: Some(dir.join(CONFIG_FILE)),
        }
    }

    pub fn system() -> Self {
        match config_dir(&DirEnv::system()) {
            Some(dir) => Self::at(&dir),
            None => Self::memory(),
        }
    }

    pub fn path(&self) -> Option<&Path> {
        self.path.as_deref()
    }

    /// The saved config, or the default when the file is missing or damaged.
    pub fn load(&self) -> AppConfig {
        self.load_startup().config
    }

    /// Reads the saved config for startup without wiping servers on key or parse errors.
    pub fn load_startup(&self) -> LoadedConfig {
        let Some(path) = &self.path else {
            return LoadedConfig {
                config: AppConfig::default(),
                error: None,
                block_saves: false,
            };
        };
        let text = match std::fs::read_to_string(path) {
            Ok(text) => text,
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                ) =>
            {
                return LoadedConfig {
                    config: AppConfig::default(),
                    error: None,
                    block_saves: false,
                };
            }
            Err(error) => {
                return LoadedConfig {
                    config: AppConfig::default(),
                    error: Some(format!("Cannot read {}: {error}", path.display())),
                    block_saves: true,
                };
            }
        };
        let mut config: AppConfig = match serde_json::from_str(&text) {
            Ok(config) => config,
            Err(error) => {
                return LoadedConfig {
                    config: AppConfig::default(),
                    error: Some(format!(
                        "Invalid settings in {} at line {}, column {}",
                        path.display(),
                        error.line(),
                        error.column()
                    )),
                    block_saves: true,
                };
            }
        };
        let mut token_error = None;
        if config
            .servers
            .iter()
            .any(|s| s.token.starts_with(SEALED_SHARE))
        {
            match credential_key(path, false) {
                Ok(key) => {
                    for server in &mut config.servers {
                        if let Some(sealed) = server.token.strip_prefix(SEALED_SHARE) {
                            match open_token(&key, &server.address, sealed) {
                                Ok(token) => server.token = token,
                                Err(err) => {
                                    server.token.clear();
                                    if token_error.is_none() {
                                        token_error = Some(err);
                                    }
                                }
                            }
                        }
                    }
                }
                Err(err) => {
                    for server in &mut config.servers {
                        if server.token.starts_with(SEALED_SHARE) {
                            server.token.clear();
                        }
                    }
                    token_error = Some(err);
                }
            }
        }
        LoadedConfig {
            config,
            error: token_error,
            block_saves: false,
        }
    }

    /// Reads the saved config and reports failures to callers that hold a usable copy.
    pub(crate) fn try_load(&self) -> Result<AppConfig, String> {
        let Some(path) = &self.path else {
            return Ok(AppConfig::default());
        };
        let text = std::fs::read_to_string(path)
            .map_err(|error| format!("Cannot read {}: {error}", path.display()))?;
        let mut config: AppConfig = serde_json::from_str(&text).map_err(|error| {
            format!(
                "Invalid settings in {} at line {}, column {}",
                path.display(),
                error.line(),
                error.column()
            )
        })?;
        if config
            .servers
            .iter()
            .any(|s| s.token.starts_with(SEALED_SHARE))
        {
            let key = credential_key(path, false)?;
            for server in &mut config.servers {
                if let Some(sealed) = server.token.strip_prefix(SEALED_SHARE) {
                    server.token = open_token(&key, &server.address, sealed)?;
                }
            }
        }
        Ok(config)
    }

    /// Writes the config. The caller keeps working in memory when this fails.
    pub fn save(&self, config: &AppConfig) -> Result<(), String> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)
                .map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
        }
        let mut stored = config.clone();
        if stored.servers.iter().any(|s| is_share_token(&s.token)) {
            let key = credential_key(path, true)?;
            for server in &mut stored.servers {
                if is_share_token(&server.token) {
                    server.token = seal_token(&key, &server.address, &server.token)?;
                }
            }
        }
        let json = serde_json::to_string_pretty(&stored).map_err(|e| e.to_string())?;
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, json).map_err(|e| format!("Cannot write {}: {e}", tmp.display()))?;
        std::fs::rename(&tmp, path).map_err(|e| format!("Cannot save {}: {e}", path.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("fd-config-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn address_gets_a_scheme_and_loses_trailing_slashes() {
        assert_eq!(
            normalise_address("server.example.com:8080/").as_deref(),
            Ok("https://server.example.com:8080")
        );
        assert_eq!(
            normalise_address(" localhost:8080 ").as_deref(),
            Ok("http://localhost:8080")
        );
        assert_eq!(
            normalise_address("HTTP://10.0.0.5:8080").as_deref(),
            Ok("http://10.0.0.5:8080")
        );
        assert!(normalise_address("").is_err());
        assert!(normalise_address("ftp://host").is_err());
        assert!(normalise_address("a b").is_err());
        assert!(normalise_address("https://").is_err());
    }

    #[test]
    fn config_dir_follows_the_override_then_xdg_then_home() {
        let env = DirEnv {
            config_dir: Some("/x/override".into()),
            xdg_config_home: Some("/x/xdg".into()),
            home: Some("/x/home".into()),
            appdata: None,
        };
        assert_eq!(config_dir(&env), Some(PathBuf::from("/x/override")));
        if cfg!(all(
            unix,
            not(target_vendor = "apple"),
            not(target_os = "android")
        )) {
            let env = DirEnv {
                config_dir: None,
                ..env.clone()
            };
            assert_eq!(config_dir(&env), Some(PathBuf::from("/x/xdg/filedeck")));
            let env = DirEnv {
                xdg_config_home: None,
                ..env
            };
            assert_eq!(
                config_dir(&env),
                Some(PathBuf::from("/x/home/.config/filedeck"))
            );
        }
    }

    #[test]
    fn config_round_trips_and_survives_a_damaged_file() {
        let dir = scratch("round");
        let store = ConfigStore::at(&dir);
        assert_eq!(store.load(), AppConfig::default());
        let config = AppConfig {
            servers: vec![ServerConfig {
                id: "server-1".into(),
                name: "Office".into(),
                address: "https://office.example.com:8080".into(),
                token: "secret".into(),
                agent_token: None,
                share_local: true,
                share_port: None,
            }],
            active_server: Some("server-1".into()),
            local: LocalSettings {
                shared_path: "/data".into(),
                port: 9090,
            },
            dark: Some(false),
            bookmarks: vec![Bookmark {
                source: crate::state::Source::Local,
                node: None,
                path: "/home/a/Projects".into(),
            }],
            side_panel: SidePanelLayout {
                position: SidePanelPosition::Left,
                size: 512,
                narrow_resized: true,
            },
            sidebar_width: Some(360),
        };
        assert_eq!(store.save(&config), Ok(()));
        assert_eq!(store.load(), config);
        assert_eq!(config.next_id(), "server-2");
        if let Some(path) = store.path() {
            let _ = std::fs::write(path, "{ not json");
        }
        assert_eq!(store.load(), AppConfig::default());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn older_configs_get_the_right_side_panel_at_forty_percent() {
        let config: AppConfig =
            serde_json::from_str("{}").unwrap_or_else(|e| panic!("valid older config: {e}"));
        assert_eq!(config.side_panel, SidePanelLayout::default());
    }

    #[test]
    fn malformed_pane_preferences_preserve_other_settings() {
        let mut json = serde_json::json!({
            "servers": [{"id":"a","name":"Office","address":"https://office.example.com"}],
            "active_server": "a",
            "local": {"shared_path":"/data","port":9090},
            "dark": true,
            "bookmarks": [{"source":"Local","path":"/data"}]
        });
        let expected: AppConfig = serde_json::from_value(json.clone())
            .unwrap_or_else(|e| panic!("valid base config: {e}"));
        for (pane, position, size) in [
            (
                serde_json::json!({"position":"centre","size":450}),
                SidePanelPosition::Right,
                450,
            ),
            (
                serde_json::json!({"position":"left","size":-1}),
                SidePanelPosition::Left,
                400,
            ),
            (
                serde_json::json!({"size":0,"narrow_resized":true}),
                SidePanelPosition::Right,
                400,
            ),
            (
                serde_json::json!({"size":"huge"}),
                SidePanelPosition::Right,
                400,
            ),
            (serde_json::json!({"size":1}), SidePanelPosition::Right, 150),
            (
                serde_json::json!({"size":999999}),
                SidePanelPosition::Right,
                800,
            ),
            (serde_json::json!([]), SidePanelPosition::Right, 400),
        ] {
            json["side_panel"] = pane;
            let config: AppConfig = serde_json::from_value(json.clone())
                .unwrap_or_else(|e| panic!("pane errors must not reject config: {e}"));
            assert_eq!(
                config,
                AppConfig {
                    side_panel: SidePanelLayout {
                        position,
                        size,
                        narrow_resized: false
                    },
                    ..expected.clone()
                }
            );
        }
    }

    #[test]
    fn agent_token_defaults_to_none_and_stays_apart_from_the_api_token() {
        let old = r#"{"servers":[{"id":"s","name":"O","address":"https://o.example.com","token":"api"}]}"#;
        let config: AppConfig = serde_json::from_str(old).unwrap_or_default();
        assert_eq!(config.servers[0].agent_token, None);
        assert_eq!(config.servers[0].token, "api");
        let set = r#"{"servers":[{"id":"s","name":"O","address":"https://o.example.com","agent_token":"0123456789abcdef"}]}"#;
        let config: AppConfig = serde_json::from_str(set).unwrap_or_default();
        assert_eq!(
            config.servers[0].agent_token.as_deref(),
            Some("0123456789abcdef")
        );
        assert!(config.servers[0].token.is_empty());
    }

    #[test]
    fn share_local_is_off_when_a_saved_file_does_not_name_it() {
        let old =
            r#"{"servers":[{"id":"server-1","name":"Office","address":"https://o.example.com"}]}"#;
        let config: AppConfig = serde_json::from_str(old).unwrap_or_default();
        assert_eq!(config.servers.len(), 1);
        assert!(!config.servers[0].share_local);
    }

    #[test]
    fn an_unwritable_folder_reports_an_error_and_a_memory_store_is_silent() {
        let dir = scratch("blocked");
        let _ = std::fs::create_dir_all(&dir);
        let blocker = dir.join("file");
        let _ = std::fs::write(&blocker, "x");
        // a folder cannot be made below a regular file
        let store = ConfigStore::at(&blocker.join("sub"));
        assert!(store.save(&AppConfig::default()).is_err());
        assert_eq!(ConfigStore::memory().save(&AppConfig::default()), Ok(()));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
