//! "This Device": the device itself, its name and the folder that it shares.
//!
//! On a desktop the app starts a `filedeckd` child process for each server that gets this
//! device (see [`crate::sharing`]). Phones and tablets cannot run a background daemon, so they
//! only show the device and its storage folder.

use std::path::{Path, PathBuf};
use std::process::Command;

use crate::config::LocalSettings;

/// What kind of daemon control this device has.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Control {
    /// A desktop: one child process of the app for each shared server.
    Process,
    /// Android and iOS: no background daemon.
    None,
}

pub fn control() -> Control {
    if cfg!(any(target_os = "android", target_os = "ios")) {
        Control::None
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
