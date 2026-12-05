//! Where the bundled `filedeckd` lives, and the command-line modes of the app.
//!
//! The app bundle ships `filedeckd` next to the app binary
//! (`FileDeck.app/Contents/MacOS/filedeckd`) and a migration helper in
//! `Contents/Resources`. This module finds both. The app starts and stops the daemon itself, one
//! for each shared server (see [`crate::sharing`]). The migration helper has no UI. The owner runs
//! it once from the command line (`--migrate-daemon`). It compiles on every target.

use std::path::{Path, PathBuf};
use std::process::Command;

/// Paths that the daemon manager reads. Tests build their own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layout {
    pub exe: PathBuf,
    pub home: PathBuf,
}

impl Layout {
    pub fn system() -> Self {
        Self {
            exe: std::env::current_exe().unwrap_or_default(),
            home: std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(PathBuf::from)
                .unwrap_or_default(),
        }
    }

    fn exe_dir(&self) -> PathBuf {
        self.exe.parent().map(Path::to_path_buf).unwrap_or_default()
    }

    /// `FileDeck.app/Contents/MacOS/filedeckd`, the sibling of the app binary.
    pub fn bundled_daemon(&self) -> PathBuf {
        self.exe_dir().join("filedeckd")
    }

    /// `FileDeck.app/Contents/Resources/migrate-macos-daemon.sh`.
    pub fn migration_script(&self) -> PathBuf {
        self.exe_dir()
            .join("..")
            .join("Resources")
            .join("migrate-macos-daemon.sh")
    }

    /// The `.app` folder that holds the running binary, when there is one.
    pub fn app_bundle(&self) -> Option<PathBuf> {
        let contents = self.exe_dir().parent()?.to_path_buf();
        let app = contents.parent()?.to_path_buf();
        let is_app = app.extension().is_some_and(|e| e == "app");
        (is_app && contents.file_name().is_some_and(|n| n == "Contents")).then_some(app)
    }
}

/// Arguments for the migration helper: the bundle that holds this binary.
fn migration_args(layout: &Layout) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(app) = layout.app_bundle() {
        out.push("--app".to_owned());
        out.push(app.display().to_string());
    }
    out
}

/// A command-line mode of `filedeck-desktop` that is not the window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliAction {
    /// `--daemon [args]`: run the bundled `filedeckd` with the other arguments.
    Daemon(Vec<String>),
    /// `--migrate-daemon [args]`: run the migration helper with the other arguments.
    Migrate(Vec<String>),
}

pub fn cli_action(argv: &[String]) -> Option<CliAction> {
    let (first, rest) = argv.split_first()?;
    match first.as_str() {
        "--daemon" => Some(CliAction::Daemon(rest.to_vec())),
        "--migrate-daemon" => Some(CliAction::Migrate(rest.to_vec())),
        _ => None,
    }
}

/// Runs a CLI action and returns the process exit code. `--daemon` replaces
/// this process on Unix, so it only returns on failure.
pub fn run_cli(action: CliAction, layout: &Layout) -> i32 {
    match action {
        CliAction::Daemon(rest) => {
            let bin = layout.bundled_daemon();
            if !bin.is_file() {
                eprintln!("filedeck: bundled daemon not found at {}", bin.display());
                return 2;
            }
            exec_or_wait(Command::new(bin).args(rest))
        }
        CliAction::Migrate(rest) => {
            let script = layout.migration_script();
            if !script.is_file() {
                eprintln!(
                    "filedeck: migration helper not found at {}",
                    script.display()
                );
                return 2;
            }
            // the caller's own --app wins over the detected bundle
            let own_app = rest.iter().any(|r| r == "--app");
            let mut cmd = Command::new("bash");
            cmd.arg(script);
            if !own_app {
                cmd.args(migration_args(layout));
            }
            cmd.args(rest);
            match cmd.status() {
                Ok(s) => s.code().unwrap_or(1),
                Err(e) => {
                    eprintln!("filedeck: cannot run the migration helper: {e}");
                    2
                }
            }
        }
    }
}

#[cfg(unix)]
fn exec_or_wait(cmd: &mut Command) -> i32 {
    use std::os::unix::process::CommandExt;
    let err = cmd.exec();
    eprintln!("filedeck: cannot start the bundled daemon: {err}");
    2
}

#[cfg(not(unix))]
fn exec_or_wait(cmd: &mut Command) -> i32 {
    match cmd.status() {
        Ok(s) => s.code().unwrap_or(1),
        Err(e) => {
            eprintln!("filedeck: cannot start the bundled daemon: {e}");
            2
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("fd-daemon-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            let _ = std::fs::create_dir_all(&dir);
            Self(dir)
        }
        fn touch(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            if let Some(parent) = p.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::write(&p, b"x");
            p
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn bundle(s: &Scratch) -> Layout {
        s.touch("FileDeck.app/Contents/MacOS/filedeck");
        s.touch("FileDeck.app/Contents/MacOS/filedeckd");
        s.touch("FileDeck.app/Contents/Resources/migrate-macos-daemon.sh");
        Layout {
            exe: s.0.join("FileDeck.app/Contents/MacOS/filedeck"),
            home: s.0.join("home"),
        }
    }

    #[test]
    fn locates_bundled_daemon_script_and_app() {
        let s = Scratch::new("paths");
        let l = bundle(&s);
        assert_eq!(
            l.bundled_daemon(),
            s.0.join("FileDeck.app/Contents/MacOS/filedeckd")
        );
        assert!(l.migration_script().is_file());
        assert_eq!(l.app_bundle(), Some(s.0.join("FileDeck.app")));
        let loose = Layout {
            exe: PathBuf::from("/usr/bin/filedeck-desktop"),
            ..l
        };
        assert_eq!(loose.app_bundle(), None);
    }

    #[test]
    fn parses_cli_flags() {
        let v = |a: &[&str]| a.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        assert_eq!(cli_action(&[]), None);
        assert_eq!(cli_action(&v(&["--other"])), None);
        assert_eq!(
            cli_action(&v(&["--daemon", "--config", "/x.toml"])),
            Some(CliAction::Daemon(v(&["--config", "/x.toml"])))
        );
        assert_eq!(
            cli_action(&v(&["--migrate-daemon", "--dry-run"])),
            Some(CliAction::Migrate(v(&["--dry-run"])))
        );
    }

    #[test]
    fn run_cli_reports_missing_pieces() {
        let l = Layout {
            exe: PathBuf::from("/nonexistent/FileDeck.app/Contents/MacOS/filedeck"),
            home: PathBuf::new(),
        };
        assert_eq!(run_cli(CliAction::Daemon(Vec::new()), &l), 2);
        assert_eq!(run_cli(CliAction::Migrate(Vec::new()), &l), 2);
    }
}
