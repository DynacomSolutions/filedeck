//! "This Device": the FileDeck daemon that runs on the device itself.
//!
//! On macOS the bundled `filedeckd` runs as a LaunchAgent (see [`crate::daemon`]).
//! On other desktops the app starts `filedeckd` as a child process. Phones and
//! tablets cannot run a background daemon, so they only show the device and its
//! storage folder.

use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use crate::config::LocalSettings;
use crate::daemon::{DaemonCtl, DaemonStatus, Outcome};

/// What kind of daemon control this device has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Control {
    /// macOS: the LaunchAgent that the app installs.
    LaunchAgent,
    /// Linux and Windows: a child process of the app.
    Process,
    /// Android and iOS: no background daemon.
    None,
}

pub fn control() -> Control {
    if cfg!(any(target_os = "android", target_os = "ios")) {
        Control::None
    } else if cfg!(target_os = "macos") {
        Control::LaunchAgent
    } else {
        Control::Process
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeviceInfo {
    pub name: String,
    pub platform: String,
}

pub fn platform_label() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macOS",
        "linux" => "Linux",
        "windows" => "Windows",
        "android" => "Android",
        "ios" => "iOS",
        other => other,
    }
}

fn first_line(text: &str) -> Option<String> {
    let line = text.lines().next()?.trim();
    (!line.is_empty()).then(|| line.to_owned())
}

fn run_line(program: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(program).args(args).output().ok()?;
    if !out.status.success() {
        return None;
    }
    first_line(&String::from_utf8_lossy(&out.stdout))
}

/// The name of this device. Reads files and env first, then asks the system.
pub fn device_name() -> String {
    let from_env = ["FILEDECK_NODE", "HOSTNAME", "COMPUTERNAME"]
        .iter()
        .find_map(|k| std::env::var(k).ok().and_then(|v| first_line(&v)));
    let found = from_env
        .or_else(|| {
            // Android denies these reads to an app (SELinux logs an avc denial each time), and
            // `getprop` names the model instead.
            if cfg!(target_os = "android") {
                return None;
            }
            ["/etc/hostname", "/proc/sys/kernel/hostname"]
                .iter()
                .find_map(|p| std::fs::read_to_string(p).ok().and_then(|t| first_line(&t)))
        })
        .or_else(|| {
            if cfg!(target_os = "android") {
                run_line("getprop", &["ro.product.model"])
            } else if cfg!(target_vendor = "apple") {
                run_line("hostname", &[])
            } else {
                None
            }
        });
    found.unwrap_or_else(|| format!("{} device", platform_label()))
}

pub fn device_info() -> DeviceInfo {
    DeviceInfo {
        name: device_name(),
        platform: platform_label().to_owned(),
    }
}

/// The folder this device shares when the user has not chosen one.
pub fn default_shared_path() -> String {
    if cfg!(target_os = "android") {
        return "/storage/emulated/0".to_owned();
    }
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"));
    match home {
        Some(h) if !h.is_empty() => PathBuf::from(h).display().to_string(),
        _ => "/".to_owned(),
    }
}

/// The folder in use: the saved one, or the platform default.
pub fn effective_path(settings: &LocalSettings) -> String {
    let saved = settings.shared_path.trim();
    if saved.is_empty() {
        default_shared_path()
    } else {
        saved.to_owned()
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalStatus {
    pub running: bool,
    pub detail: DaemonStatus,
}

/// Reads the daemon state. Blocks for a short network probe, so only the worker calls it.
pub fn probe(ctl: &DaemonCtl) -> LocalStatus {
    let detail = ctl.status();
    LocalStatus {
        running: detail.healthy,
        detail,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Probe,
    Start,
    Stop,
}

static CHILD: Mutex<Option<Child>> = Mutex::new(None);

/// The environment that `filedeckd` gets. The daemon listens on every interface, so it never
/// starts without an agent token: a share with no token would be open to the whole network.
pub fn daemon_env(
    settings: &LocalSettings,
    name: &str,
    index: &Path,
    port: u16,
    token: Option<&str>,
) -> Result<Vec<(&'static str, String)>, String> {
    let token = token.map(str::trim).unwrap_or("");
    if let Some(e) = crate::state::agent_token_problem(Some(token)) {
        return Err(e);
    }
    Ok(vec![
        ("FILEDECK_NODE", name.to_owned()),
        ("FILEDECK_ROOT", effective_path(settings)),
        ("FILEDECK_INDEX_DIR", index.display().to_string()),
        ("PORT", port.to_string()),
        ("FILEDECK_AGENT_TOKEN", token.to_owned()),
    ])
}

fn spawn_daemon(
    ctl: &DaemonCtl,
    settings: &LocalSettings,
    name: &str,
    token: Option<&str>,
) -> Outcome {
    let mut guard = match CHILD.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    if let Some(child) = guard.as_mut()
        && matches!(child.try_wait(), Ok(None))
    {
        return Outcome::ok("The daemon is already running.");
    }
    let bundled = ctl.layout.bundled_daemon();
    let program: PathBuf = if bundled.is_file() {
        bundled
    } else {
        PathBuf::from(if cfg!(windows) {
            "filedeckd.exe"
        } else {
            "filedeckd"
        })
    };
    let index = crate::config::config_dir(&crate::config::DirEnv::system())
        .map(|d| d.join("index"))
        .unwrap_or_else(|| PathBuf::from("filedeck-index"));
    let env = match daemon_env(settings, name, &index, ctl.port, token) {
        Ok(env) => env,
        Err(e) => return Outcome::err(e),
    };
    let _ = std::fs::create_dir_all(&index);
    let spawned = Command::new(&program)
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
    match spawned {
        Ok(child) => {
            *guard = Some(child);
            Outcome::ok("Daemon started.")
        }
        Err(e) => Outcome::err(format!(
            "Could not start {}: {e}. Install filedeckd next to the app.",
            program.display()
        )),
    }
}

fn kill_daemon() -> Outcome {
    let mut guard = match CHILD.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    match guard.take() {
        Some(mut child) => {
            let _ = child.kill();
            let _ = child.wait();
            Outcome::ok("Daemon stopped.")
        }
        None => Outcome::err("This app did not start the daemon, so it cannot stop it."),
    }
}

/// Runs one action. Blocks, so only the worker calls it.
pub fn run(
    action: Action,
    ctl: &DaemonCtl,
    settings: &LocalSettings,
    name: &str,
    token: Option<&str>,
) -> (LocalStatus, Option<Outcome>) {
    let outcome = match (action, control()) {
        (Action::Probe, _) => None,
        // without an installed LaunchAgent, macOS runs the daemon as a child process
        (Action::Start, Control::LaunchAgent) if ctl.layout.agent_plist().is_file() => {
            Some(ctl.start_bundled())
        }
        (Action::Stop, Control::LaunchAgent) if ctl.layout.agent_plist().is_file() => {
            Some(ctl.stop_bundled())
        }
        (Action::Start, Control::LaunchAgent | Control::Process) => {
            Some(spawn_daemon(ctl, settings, name, token))
        }
        (Action::Stop, Control::LaunchAgent | Control::Process) => Some(kill_daemon()),
        (_, Control::None) => Some(Outcome::err(
            "This device cannot run a background daemon. Use a server to reach your files.",
        )),
    };
    // a fresh process needs a moment to open its port
    if matches!(action, Action::Start) && !matches!(control(), Control::None) {
        for _ in 0..10 {
            if ctl.status().healthy {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(150));
        }
    }
    (probe(ctl), outcome)
}

/// Shortens a path for a card, keeping the end that matters.
pub fn short_path(path: &str, max: usize) -> String {
    let count = path.chars().count();
    if count <= max {
        return path.to_owned();
    }
    let keep: String = path.chars().skip(count - max.saturating_sub(1)).collect();
    format!("…{keep}")
}

/// True when `path` looks like a folder path the daemon can use as its root.
pub fn valid_shared_path(path: &str) -> bool {
    let p = path.trim();
    !p.is_empty() && Path::new(p).is_absolute()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn effective_path_prefers_the_saved_folder() {
        let saved = LocalSettings {
            shared_path: " /srv/data ".into(),
            ..LocalSettings::default()
        };
        assert_eq!(effective_path(&saved), "/srv/data");
        assert_eq!(
            effective_path(&LocalSettings::default()),
            default_shared_path()
        );
    }

    #[test]
    fn the_daemon_never_starts_without_an_access_token() {
        let index = Path::new("/tmp/idx");
        let s = LocalSettings::default();
        assert!(daemon_env(&s, "dev", index, 8080, None).is_err());
        assert!(daemon_env(&s, "dev", index, 8080, Some("  ")).is_err());
        let env =
            daemon_env(&s, "dev", index, 8080, Some(" 0123456789abcdef ")).unwrap_or_default();
        assert!(env.contains(&("FILEDECK_AGENT_TOKEN", "0123456789abcdef".to_owned())));
        assert!(daemon_env(&s, "dev", index, 8080, Some("short")).is_err());
        assert!(env.contains(&("PORT", "8080".to_owned())));
    }

    #[test]
    fn short_path_keeps_the_tail() {
        assert_eq!(short_path("/a/b", 10), "/a/b");
        assert_eq!(short_path("/very/long/path/name", 8), "…th/name");
    }

    #[test]
    fn shared_path_must_be_absolute() {
        assert!(valid_shared_path("/srv"));
        assert!(!valid_shared_path(""));
        assert!(!valid_shared_path("relative/dir"));
    }

    #[test]
    fn device_info_is_never_empty() {
        let info = device_info();
        assert!(!info.name.is_empty());
        assert!(!info.platform.is_empty());
    }
}
