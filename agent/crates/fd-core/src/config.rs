use std::path::{Path, PathBuf};

use serde::Deserialize;

use fd_groups::{GroupRule, parse_group_rules};

use crate::{ConfigError, Token};

/// Where a setting is read from: the process environment (a lookup function, so tests need no real environment).
pub type ConfigSource<'a> = &'a dyn Fn(&str) -> Option<String>;

/// The settings of the agent. The names match the TypeScript agent where one exists.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Config {
    /// `FILEDECK_NODE`, default `local`
    pub node: String,
    /// `FILEDECK_ROOT`, default `/host`, without a trailing slash (`/` stays `/`)
    pub root: String,
    /// `FILEDECK_HOST`; `None` binds every address
    pub host: Option<String>,
    /// `PORT`, default 8080
    pub port: u16,
    /// `FILEDECK_INDEX_DIR`, the state folder
    pub index_dir: Option<PathBuf>,
    /// `FILEDECK_READONLY`, clean absolute prefixes
    pub read_only: Vec<String>,
    /// `FILEDECK_PROC_MOUNTS`: a mount table to read instead of the system's own
    pub proc_mounts: Option<PathBuf>,
    /// Per-pod folders under the kubelet root on the host.
    pub kubelet_pods_dir: String,
    /// `FILEDECK_MAX_EDIT`: the largest file `/api/fs/text` returns, in bytes (default 5 MiB)
    pub max_edit: u64,
    pub token: Token,
    /// `FILEDECK_DU_WAIT_MS`: how long a `du` request waits for its scan before it answers 202 (default 10000)
    pub du_wait_ms: u64,
    /// `FILEDECK_WALK_MAX_ENTRIES`: cap on the entries of one `du` answer (default 500000)
    pub walk_max_entries: usize,
    /// `FILEDECK_INDEX_REVALIDATE_MS`: a stored folder is reused for this long when it did not change (default 30 minutes)
    pub index_revalidate_ms: u64,
    /// `FILEDECK_JOB_CONCURRENCY`: jobs that run at once (default 2)
    pub job_concurrency: usize,
    /// `FILEDECK_DU_ABANDON_MS`: a queued `du` job that no client asked about for this long is forgotten; 0 = never (default 120000)
    pub du_abandon_ms: u64,
    /// `FILEDECK_EVENTS_SOCKET`: path of the node-local Unix socket that serves change events; empty = off
    pub events_socket: String,
    /// `FILEDECK_EVENTS_SOCKET_GROUP`: group (name or number) that may use the socket; empty = the process's own group
    pub events_socket_group: String,
    /// `FILEDECK_EVENTS_JOURNAL_BYTES`: the event journal keeps at most this many bytes (default 2 GiB; 0 = memory only)
    pub events_journal_bytes: u64,
    /// `FILEDECK_EVENTS_JOURNAL_HOURS`: and at most this many hours of events (default 24)
    pub events_journal_hours: u64,
    /// `FILEDECK_EVENTS_LABELS`: path templates that give events their labels, for example `/srv/repos/{org}/{repo}`
    pub events_labels: String,
    /// `FILEDECK_SIZE_EXCLUDE`: folders whose changes never reach the folder-size store
    pub size_exclude: String,
    /// `FILEDECK_WATCH`: `off` runs no change watcher; `auto` (the default) the watcher of the platform, when there is one (FSEvents on macOS);
    /// `inotify` the interim Linux watcher: one inotify watch for each folder, so it is limited by `fs.inotify.max_user_watches`
    pub watch: String,
    /// `FILEDECK_WATCH_SETTLE_MS`: a changed folder is read again this long after its last change (default 1000)
    pub watch_settle_ms: u64,
    /// `FILEDECK_WATCH_MODIFY_MS`: a folder with a write that goes on is read again at most this often (default 30000)
    pub watch_modify_ms: u64,
    /// `FILEDECK_GROUPS_FILE`: the JSON file of storage group rules (`{ "<node>": [ { name, paths, exclude?, labels? } ] }`)
    pub groups_file: Option<PathBuf>,
    /// the rules of this node in `groups_file` (checked at start; none without a file)
    pub groups: Vec<GroupRule>,
    /// `FILEDECK_MOUNT_FILL`: discover and fill data mounts at idle (default on)
    pub mount_fill: bool,
}

/// The keys of the TOML file. Environment settings win over the file.
#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct FileConfig {
    node: Option<String>,
    root: Option<String>,
    host: Option<String>,
    port: Option<u32>,
    index_dir: Option<PathBuf>,
    read_only: Option<Vec<String>>,
    proc_mounts: Option<PathBuf>,
    max_edit: Option<u64>,
    agent_token_file: Option<PathBuf>,
    du_wait_ms: Option<u64>,
    walk_max_entries: Option<usize>,
    index_revalidate_ms: Option<u64>,
    job_concurrency: Option<usize>,
    du_abandon_ms: Option<u64>,
    events_socket: Option<String>,
    events_socket_group: Option<String>,
    events_journal_bytes: Option<u64>,
    events_journal_hours: Option<u64>,
    events_labels: Option<String>,
    size_exclude: Option<String>,
    watch: Option<String>,
    watch_settle_ms: Option<u64>,
    watch_modify_ms: Option<u64>,
    groups_file: Option<PathBuf>,
}

/// A whole number setting: the environment value when set, else the file value, else the default.
fn whole<T: std::str::FromStr>(
    name: &'static str,
    env: Option<String>,
    file: Option<T>,
    default: T,
) -> Result<T, ConfigError> {
    match env {
        Some(v) => v
            .trim()
            .parse::<T>()
            .map_err(|_| ConfigError::invalid(name, "it must be a whole number, 0 or more")),
        None => Ok(file.unwrap_or(default)),
    }
}

impl Config {
    /// Build the settings from the environment and an optional TOML file text.
    /// `file_path` is only used in messages.
    pub fn load(env: ConfigSource<'_>, file: Option<(&Path, &str)>) -> Result<Self, ConfigError> {
        let get = |k: &str| env(k).filter(|v| !v.is_empty());
        let f = match file {
            Some((path, text)) => {
                toml::from_str::<FileConfig>(text).map_err(|e| ConfigError::ConfigFile {
                    path: path.to_path_buf(),
                    reason: e.message().to_owned(),
                })?
            }
            None => FileConfig::default(),
        };

        match get("FILEDECK_MODE").as_deref() {
            None | Some("agent") => {}
            Some(other) => return Err(ConfigError::NotAgentMode(other.to_owned())),
        }
        if get("FILEDECK_AUTH").as_deref() == Some("on") {
            return Err(ConfigError::AuthNotSupported);
        }

        let node = get("FILEDECK_NODE")
            .or(f.node)
            .unwrap_or_else(|| "local".into());
        if node.chars().any(char::is_control) {
            return Err(ConfigError::invalid(
                "FILEDECK_NODE",
                "it holds a control character",
            ));
        }

        let root_raw = get("FILEDECK_ROOT")
            .or(f.root)
            .unwrap_or_else(|| "/host".into());
        if !root_raw.starts_with('/') || root_raw.contains('\0') {
            return Err(ConfigError::invalid(
                "FILEDECK_ROOT",
                format!("\"{root_raw}\" is not an absolute path"),
            ));
        }
        let root = match root_raw.trim_end_matches('/') {
            "" => "/".to_owned(),
            t => t.to_owned(),
        };

        let port = match get("PORT") {
            Some(v) => v.parse::<u32>().ok(),
            None => Some(f.port.unwrap_or(8080)),
        };
        let port = port.and_then(|p| u16::try_from(p).ok()).ok_or_else(|| {
            ConfigError::invalid("PORT", "it must be a whole number from 0 to 65535")
        })?;

        let read_only = match get("FILEDECK_READONLY") {
            Some(v) => parse_read_only(v.split(',').map(str::to_owned))?,
            None => parse_read_only(f.read_only.unwrap_or_default())?,
        };

        let max_edit = match get("FILEDECK_MAX_EDIT") {
            Some(v) => v.trim().parse::<u64>().map_err(|_| {
                ConfigError::invalid("FILEDECK_MAX_EDIT", "it must be a whole number of bytes")
            })?,
            None => f.max_edit.unwrap_or(5 * 1024 * 1024),
        };

        let token = load_token(
            get("FILEDECK_AGENT_TOKEN"),
            get("FILEDECK_AGENT_TOKEN_FILE")
                .map(PathBuf::from)
                .or(f.agent_token_file),
        )?;

        let groups_file = get("FILEDECK_GROUPS_FILE")
            .map(PathBuf::from)
            .or(f.groups_file);
        let groups = match &groups_file {
            None => Vec::new(),
            Some(path) => {
                let text = std::fs::read_to_string(path).map_err(|e| {
                    ConfigError::invalid("FILEDECK_GROUPS_FILE", format!("{}: {e}", path.display()))
                })?;
                parse_group_rules(&text, &node).map_err(|e| {
                    ConfigError::invalid("FILEDECK_GROUPS_FILE", format!("{}: {e}", path.display()))
                })?
            }
        };

        Ok(Self {
            groups_file,
            groups,
            mount_fill: match get("FILEDECK_MOUNT_FILL").as_deref() {
                None | Some("on") => true,
                Some("off") => false,
                _ => {
                    return Err(ConfigError::invalid(
                        "FILEDECK_MOUNT_FILL",
                        "it must be on or off",
                    ));
                }
            },
            node,
            root,
            host: get("FILEDECK_HOST").or(f.host),
            port,
            index_dir: get("FILEDECK_INDEX_DIR").map(PathBuf::from).or(f.index_dir),
            read_only,
            proc_mounts: get("FILEDECK_PROC_MOUNTS")
                .map(PathBuf::from)
                .or(f.proc_mounts),
            kubelet_pods_dir: get("FILEDECK_KUBELET_PODS_DIR")
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "/var/lib/kubelet/pods".to_owned()),
            max_edit,
            token,
            du_wait_ms: whole(
                "FILEDECK_DU_WAIT_MS",
                get("FILEDECK_DU_WAIT_MS"),
                f.du_wait_ms,
                10_000,
            )?,
            walk_max_entries: whole(
                "FILEDECK_WALK_MAX_ENTRIES",
                get("FILEDECK_WALK_MAX_ENTRIES"),
                f.walk_max_entries,
                500_000,
            )?,
            index_revalidate_ms: whole(
                "FILEDECK_INDEX_REVALIDATE_MS",
                get("FILEDECK_INDEX_REVALIDATE_MS"),
                f.index_revalidate_ms,
                30 * 60_000,
            )?,
            job_concurrency: whole(
                "FILEDECK_JOB_CONCURRENCY",
                get("FILEDECK_JOB_CONCURRENCY"),
                f.job_concurrency,
                2,
            )?
            .max(1),
            du_abandon_ms: whole(
                "FILEDECK_DU_ABANDON_MS",
                get("FILEDECK_DU_ABANDON_MS"),
                f.du_abandon_ms,
                120_000,
            )?,
            events_socket: get("FILEDECK_EVENTS_SOCKET")
                .or(f.events_socket)
                .unwrap_or_default(),
            events_socket_group: get("FILEDECK_EVENTS_SOCKET_GROUP")
                .or(f.events_socket_group)
                .unwrap_or_default(),
            events_journal_bytes: whole(
                "FILEDECK_EVENTS_JOURNAL_BYTES",
                get("FILEDECK_EVENTS_JOURNAL_BYTES"),
                f.events_journal_bytes,
                2 * 1024 * 1024 * 1024,
            )?,
            events_journal_hours: whole(
                "FILEDECK_EVENTS_JOURNAL_HOURS",
                get("FILEDECK_EVENTS_JOURNAL_HOURS"),
                f.events_journal_hours,
                24,
            )?,
            events_labels: get("FILEDECK_EVENTS_LABELS")
                .or(f.events_labels)
                .unwrap_or_default(),
            size_exclude: get("FILEDECK_SIZE_EXCLUDE")
                .or(f.size_exclude)
                .unwrap_or_else(|| "pg_wal,node_modules,target,.git/objects,cargo-target".into()),
            watch_settle_ms: whole(
                "FILEDECK_WATCH_SETTLE_MS",
                get("FILEDECK_WATCH_SETTLE_MS"),
                f.watch_settle_ms,
                1000,
            )?,
            watch_modify_ms: whole(
                "FILEDECK_WATCH_MODIFY_MS",
                get("FILEDECK_WATCH_MODIFY_MS"),
                f.watch_modify_ms,
                30_000,
            )?,
            watch: match get("FILEDECK_WATCH").or(f.watch).as_deref() {
                None | Some("auto" | "on") => "auto".to_owned(),
                Some(m @ ("off" | "inotify")) => m.to_owned(),
                Some(_) => {
                    return Err(ConfigError::invalid(
                        "FILEDECK_WATCH",
                        "it must be auto, off or inotify",
                    ));
                }
            },
        })
    }
}

fn load_token(env_token: Option<String>, file: Option<PathBuf>) -> Result<Token, ConfigError> {
    match (env_token, file) {
        (Some(_), Some(_)) => Err(ConfigError::TwoTokens),
        (None, None) => Err(ConfigError::NoToken),
        (Some(v), None) => {
            Token::new(&v).map_err(|r| ConfigError::invalid("FILEDECK_AGENT_TOKEN", r))
        }
        (None, Some(p)) => Token::from_file(&p),
    }
}

/// Clean absolute prefixes as the TypeScript `parseReadOnly` does: `//`, `/./` and a trailing slash go,
/// `..` is resolved, and anything that is not an absolute path is refused.
fn parse_read_only(items: impl IntoIterator<Item = String>) -> Result<Vec<String>, ConfigError> {
    let mut out = Vec::new();
    for raw in items {
        let x = raw.trim();
        if x.is_empty() {
            continue;
        }
        let bad = || {
            ConfigError::invalid(
                "FILEDECK_READONLY",
                format!(
                    "\"{x}\" is not an absolute path inside the root (use entries such as /mnt/backup)"
                ),
            )
        };
        if !x.starts_with('/') || x.contains('\0') {
            return Err(bad());
        }
        let mut parts: Vec<&str> = Vec::new();
        for seg in x.split('/') {
            match seg {
                "" | "." => {}
                ".." => {
                    parts.pop().ok_or_else(bad)?;
                }
                s => parts.push(s),
            }
        }
        out.push(format!("/{}", parts.join("/")));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::os::unix::fs::PermissionsExt;

    use super::*;

    const TOKEN: &str = "t0ken-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

    fn load(pairs: &[(&str, &str)], file: Option<&str>) -> Result<Config, ConfigError> {
        let m: HashMap<String, String> = pairs
            .iter()
            .map(|(k, v)| ((*k).into(), (*v).into()))
            .collect();
        Config::load(
            &|k| m.get(k).cloned(),
            file.map(|t| (Path::new("agent.toml"), t)),
        )
    }

    #[test]
    fn defaults_match_the_typescript_agent() {
        let c = load(&[("FILEDECK_AGENT_TOKEN", TOKEN)], None).unwrap();
        assert_eq!(
            (c.node.as_str(), c.root.as_str(), c.port),
            ("local", "/host", 8080)
        );
        assert_eq!(c.host, None);
        assert!(c.read_only.is_empty());
        assert_eq!(c.token.expose(), TOKEN);
        assert_eq!(
            (
                c.du_wait_ms,
                c.walk_max_entries,
                c.index_revalidate_ms,
                c.job_concurrency,
                c.du_abandon_ms
            ),
            (10_000, 500_000, 1_800_000, 2, 120_000)
        );
    }

    #[test]
    fn the_group_rules_of_this_node_load_from_the_file_at_start() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("groups.json");
        std::fs::write(
            &file,
            r#"{"mac":[{"name":"Apps","paths":["/Applications"]}],"other":[{"name":"x"}]}"#,
        )
        .unwrap();
        let path = file.to_str().unwrap();
        let ok = |node: &str| {
            load(
                &[
                    ("FILEDECK_AGENT_TOKEN", TOKEN),
                    ("FILEDECK_NODE", node),
                    ("FILEDECK_GROUPS_FILE", path),
                ],
                None,
            )
        };
        assert_eq!(ok("mac").unwrap().groups[0].name, "Apps");
        assert!(ok("none").unwrap().groups.is_empty());
        let none = load(&[("FILEDECK_AGENT_TOKEN", TOKEN)], None).unwrap();
        assert!(none.groups.is_empty() && none.groups_file.is_none());
        // a bad file stops the start, with the file named
        std::fs::write(&file, r#"{"mac":[{"name":"Unattributed","paths":["/a"]}]}"#).unwrap();
        let e = ok("mac").unwrap_err().to_string();
        assert!(
            e.contains("FILEDECK_GROUPS_FILE") && e.contains("reserved"),
            "{e}"
        );
        let e = load(
            &[
                ("FILEDECK_AGENT_TOKEN", TOKEN),
                ("FILEDECK_GROUPS_FILE", "/nonexistent/groups.json"),
            ],
            None,
        )
        .unwrap_err()
        .to_string();
        assert!(e.contains("FILEDECK_GROUPS_FILE"), "{e}");
    }

    #[test]
    fn size_settings_come_from_the_environment_and_must_be_whole_numbers() {
        let c = load(
            &[
                ("FILEDECK_AGENT_TOKEN", TOKEN),
                ("FILEDECK_DU_WAIT_MS", "250"),
                ("FILEDECK_JOB_CONCURRENCY", "1"),
            ],
            Some("walk_max_entries = 7"),
        )
        .unwrap();
        assert_eq!(
            (c.du_wait_ms, c.job_concurrency, c.walk_max_entries),
            (250, 1, 7)
        );
        let e = load(
            &[
                ("FILEDECK_AGENT_TOKEN", TOKEN),
                ("FILEDECK_DU_WAIT_MS", "soon"),
            ],
            None,
        );
        assert!(e.is_err());
    }

    #[test]
    fn env_wins_over_the_file() {
        let file =
            "node = \"from-file\"\nport = 9000\nroot = \"/data/\"\nread_only = [\"/a/../b\"]";
        let c = load(&[("FILEDECK_AGENT_TOKEN", TOKEN)], Some(file)).unwrap();
        assert_eq!(
            (c.node.as_str(), c.root.as_str(), c.port),
            ("from-file", "/data", 9000)
        );
        assert_eq!(c.read_only, ["/b"]);
        let c = load(
            &[
                ("FILEDECK_AGENT_TOKEN", TOKEN),
                ("FILEDECK_NODE", "n"),
                ("PORT", "1234"),
                ("FILEDECK_READONLY", "/x/, /y//z"),
            ],
            Some(file),
        )
        .unwrap();
        assert_eq!((c.node.as_str(), c.port), ("n", 1234));
        assert_eq!(c.read_only, ["/x", "/y/z"]);
    }

    #[test]
    fn root_slash_stays_a_slash() {
        let c = load(
            &[("FILEDECK_AGENT_TOKEN", TOKEN), ("FILEDECK_ROOT", "/")],
            None,
        )
        .unwrap();
        assert_eq!(c.root, "/");
    }

    #[test]
    fn refuses_bad_settings_with_a_clear_message() {
        let t = ("FILEDECK_AGENT_TOKEN", TOKEN);
        let msg = |pairs: &[(&str, &str)]| load(pairs, None).unwrap_err().to_string();
        assert!(msg(&[t, ("FILEDECK_MODE", "hub")]).contains("only as an agent"));
        assert!(msg(&[t, ("FILEDECK_AUTH", "on")]).contains("FILEDECK_AUTH=on is not supported"));
        assert!(msg(&[t, ("PORT", "70000")]).starts_with("PORT:"));
        assert!(msg(&[t, ("PORT", "abc")]).starts_with("PORT:"));
        assert!(msg(&[t, ("FILEDECK_ROOT", "relative")]).starts_with("FILEDECK_ROOT:"));
        assert!(msg(&[t, ("FILEDECK_READONLY", "mnt/backup")]).starts_with("FILEDECK_READONLY:"));
        assert!(msg(&[t, ("FILEDECK_READONLY", "/..")]).starts_with("FILEDECK_READONLY:"));
        assert!(msg(&[]).contains("no agent token"));
        assert!(msg(&[("FILEDECK_AGENT_TOKEN", "short")]).starts_with("FILEDECK_AGENT_TOKEN:"));
        assert!(msg(&[t, ("FILEDECK_AGENT_TOKEN_FILE", "/x")]).contains("both set"));
    }

    #[test]
    fn auth_other_than_on_is_off() {
        assert!(
            load(
                &[("FILEDECK_AGENT_TOKEN", TOKEN), ("FILEDECK_AUTH", "off")],
                None
            )
            .is_ok()
        );
    }

    #[test]
    fn refuses_an_unknown_key_in_the_file() {
        let e = load(&[("FILEDECK_AGENT_TOKEN", TOKEN)], Some("nod = \"x\""))
            .unwrap_err()
            .to_string();
        assert!(e.starts_with("config file agent.toml:"), "{e}");
        let e = load(&[("FILEDECK_AGENT_TOKEN", TOKEN)], Some("node = ["))
            .unwrap_err()
            .to_string();
        assert!(e.starts_with("config file agent.toml:"), "{e}");
    }

    #[test]
    fn the_error_never_shows_the_token() {
        let e = load(&[("FILEDECK_AGENT_TOKEN", TOKEN), ("PORT", "x")], None)
            .unwrap_err()
            .to_string();
        assert!(!e.contains(TOKEN));
        assert!(
            !format!(
                "{:?}",
                load(&[("FILEDECK_AGENT_TOKEN", TOKEN)], None).unwrap()
            )
            .contains(TOKEN)
        );
    }

    #[test]
    fn the_token_file_is_checked_through_the_config() {
        let d = std::env::temp_dir().join(format!("fd-core-config-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let f = d.join("token");
        std::fs::write(&f, TOKEN).unwrap();
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o644)).unwrap();
        let p = f.to_str().unwrap();
        let e = load(&[("FILEDECK_AGENT_TOKEN_FILE", p)], None)
            .unwrap_err()
            .to_string();
        assert!(e.contains("readable by group or others"), "{e}");
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            load(&[("FILEDECK_AGENT_TOKEN_FILE", p)], None)
                .unwrap()
                .token
                .expose(),
            TOKEN
        );
        let _ = std::fs::remove_dir_all(d);
    }
}
