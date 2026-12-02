//! macOS part of the local daemon: LaunchAgent control and legacy daemon migration for `FileDeck.app`.
//!
//! The app bundle ships `filedeckd` next to the app binary
//! (`FileDeck.app/Contents/MacOS/filedeckd`) and a migration helper in
//! `Contents/Resources`. This module finds both, detects the old standalone
//! daemon, and starts, stops or replaces daemons through `launchctl` and the
//! helper script. It compiles on every target. Everything that touches the
//! system goes through [`Layout`] and [`Runner`], so tests run on Linux.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

/// Label of the LaunchAgent that runs the bundled daemon.
pub const AGENT_LABEL: &str = "solutions.dynacom.filedeck.agent";
/// Binary of the old standalone daemon.
pub const LEGACY_BINARY: &str = "/Library/Application Support/dynacom-filedeck/bin/filedeckd";
/// Folder with the old system LaunchDaemon plists.
pub const LEGACY_PLIST_DIR: &str = "/Library/LaunchDaemons";
/// Default listen port of `filedeckd`.
pub const DEFAULT_PORT: u16 = 8080;
/// Exit code of the migration script when root rights are needed.
pub const EXIT_NEEDS_SUDO: i32 = 10;

/// Paths that the daemon manager reads. Tests build their own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layout {
    pub exe: PathBuf,
    pub home: PathBuf,
    pub legacy_binary: PathBuf,
    pub legacy_plist_dir: PathBuf,
}

impl Layout {
    pub fn system() -> Self {
        Self {
            exe: std::env::current_exe().unwrap_or_default(),
            home: std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .map(PathBuf::from)
                .unwrap_or_default(),
            legacy_binary: PathBuf::from(LEGACY_BINARY),
            legacy_plist_dir: PathBuf::from(LEGACY_PLIST_DIR),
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

    /// `~/Library/LaunchAgents/solutions.dynacom.filedeck.agent.plist`.
    pub fn agent_plist(&self) -> PathBuf {
        self.home
            .join("Library")
            .join("LaunchAgents")
            .join(format!("{AGENT_LABEL}.plist"))
    }
}

/// Plists in `dir` that belong to the old daemon (`*filedeck*.plist`), sorted.
pub fn legacy_plists(dir: &Path) -> Vec<PathBuf> {
    let Ok(read) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut found: Vec<PathBuf> = read
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.file_name().and_then(|n| n.to_str()).is_some_and(|n| {
                n.to_ascii_lowercase().contains("filedeck") && n.ends_with(".plist")
            })
        })
        .collect();
    found.sort();
    found
}

/// Who answers on the daemon port.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Owner {
    Stopped,
    Bundled,
    Legacy,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DaemonStatus {
    pub legacy_binary: bool,
    pub legacy_plists: Vec<PathBuf>,
    pub bundled_present: bool,
    pub agent_plist: bool,
    pub healthy: bool,
}

impl DaemonStatus {
    pub fn legacy_detected(&self) -> bool {
        self.legacy_binary || !self.legacy_plists.is_empty()
    }

    /// A healthy port with a legacy install means the legacy daemon (the
    /// migration removes the legacy plist, so the two cannot overlap long).
    pub fn owner(&self) -> Owner {
        match (self.healthy, self.legacy_detected(), self.agent_plist) {
            (false, _, _) => Owner::Stopped,
            (true, true, _) => Owner::Legacy,
            (true, false, true) => Owner::Bundled,
            (true, false, false) => Owner::Other,
        }
    }

    /// Plain lines for the Settings card.
    pub fn lines(&self) -> Vec<String> {
        let legacy = if self.legacy_detected() {
            let mut what = Vec::new();
            if self.legacy_binary {
                what.push(LEGACY_BINARY.to_owned());
            }
            what.extend(self.legacy_plists.iter().map(|p| p.display().to_string()));
            format!("Legacy standalone daemon: detected ({})", what.join(", "))
        } else {
            "Legacy standalone daemon: not found".to_owned()
        };
        let app = match (self.bundled_present, self.owner()) {
            (false, _) => "FileDeck.app daemon: bundled filedeckd not found (run the packaged app)",
            (true, Owner::Bundled) => "FileDeck.app daemon: running",
            (true, Owner::Legacy) => {
                "FileDeck.app daemon: not running (the legacy daemon holds the port)"
            }
            (true, Owner::Other) => "FileDeck.app daemon: port answered by another process",
            (true, Owner::Stopped) => "FileDeck.app daemon: stopped",
        };
        let agent = if self.agent_plist {
            "LaunchAgent: installed"
        } else {
            "LaunchAgent: not installed"
        };
        vec![legacy, app.to_owned(), agent.to_owned()]
    }
}

/// True when something on `127.0.0.1:port` answers `GET /healthz` with 200.
pub fn health_ok(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let wait = Some(Duration::from_millis(500));
    if stream.set_read_timeout(wait).is_err() || stream.set_write_timeout(wait).is_err() {
        return false;
    }
    let req = "GET /healthz HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut head = [0_u8; 32];
    let mut got = 0;
    while got < head.len() {
        match stream.read(&mut head[got..]) {
            Ok(0) | Err(_) => break,
            Ok(n) => got += n,
        }
    }
    let head = String::from_utf8_lossy(&head[..got]);
    head.starts_with("HTTP/1.") && head.split_whitespace().nth(1) == Some("200")
}

pub fn probe(layout: &Layout, healthy: bool) -> DaemonStatus {
    DaemonStatus {
        legacy_binary: layout.legacy_binary.is_file(),
        legacy_plists: legacy_plists(&layout.legacy_plist_dir),
        bundled_present: layout.bundled_daemon().is_file(),
        agent_plist: layout.agent_plist().is_file(),
        healthy,
    }
}

/// Exit code and combined output of one command.
pub type RunResult = Result<(i32, String), String>;

/// Runs system commands. Tests replace it.
pub trait Runner: Send + Sync {
    fn run(&self, program: &str, args: &[String]) -> RunResult;
}

#[derive(Debug, Default)]
pub struct SystemRunner;

impl Runner for SystemRunner {
    fn run(&self, program: &str, args: &[String]) -> RunResult {
        let out = Command::new(program)
            .args(args)
            .output()
            .map_err(|e| format!("cannot run {program}: {e}"))?;
        let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
        text.push_str(&String::from_utf8_lossy(&out.stderr));
        Ok((out.status.code().unwrap_or(-1), text))
    }
}

/// Result of a Start, Stop or Replace action, shown in the card.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Outcome {
    pub ok: bool,
    pub needs_sudo: bool,
    pub message: String,
}

impl Outcome {
    pub fn ok(message: impl Into<String>) -> Self {
        Self {
            ok: true,
            needs_sudo: false,
            message: message.into(),
        }
    }
    pub fn err(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            needs_sudo: false,
            message: message.into(),
        }
    }
}

/// Last `n` non-empty lines of `text`.
fn tail(text: &str, n: usize) -> String {
    let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
    lines[lines.len().saturating_sub(n)..].join("\n")
}

fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| (*s).to_owned()).collect()
}

/// Everything the Settings card needs to act on the daemon.
#[derive(Clone)]
pub struct DaemonCtl {
    pub layout: Layout,
    pub runner: Arc<dyn Runner>,
    pub port: u16,
}

impl DaemonCtl {
    pub fn system() -> Self {
        Self {
            layout: Layout::system(),
            runner: Arc::new(SystemRunner),
            port: std::env::var("PORT")
                .ok()
                .and_then(|p| p.parse().ok())
                .unwrap_or(DEFAULT_PORT),
        }
    }

    pub fn status(&self) -> DaemonStatus {
        probe(&self.layout, health_ok(self.port))
    }

    fn gui_domain(&self) -> Result<String, String> {
        let (code, out) = self.runner.run("id", &args(&["-u"]))?;
        let uid = out.trim();
        if code != 0 || uid.is_empty() || !uid.chars().all(|c| c.is_ascii_digit()) {
            return Err(format!("cannot read the user id: {}", tail(&out, 1)));
        }
        Ok(format!("gui/{uid}"))
    }

    /// Starts the bundled daemon through its LaunchAgent.
    pub fn start_bundled(&self) -> Outcome {
        if !self.layout.bundled_daemon().is_file() {
            return Outcome::err(
                "The bundled filedeckd is missing. Use the packaged FileDeck.app.",
            );
        }
        let plist = self.layout.agent_plist();
        if !plist.is_file() {
            return Outcome::err(
                "The LaunchAgent is not installed. Press Install or Replace daemon first.",
            );
        }
        let domain = match self.gui_domain() {
            Ok(d) => d,
            Err(e) => return Outcome::err(e),
        };
        let target = format!("{domain}/{AGENT_LABEL}");
        // kickstart works when the agent is loaded; bootstrap loads it first otherwise
        let kick = args(&["kickstart", "-k", &target]);
        if let Ok((0, _)) = self.runner.run("launchctl", &kick) {
            return Outcome::ok("Bundled daemon started.");
        }
        let boot = args(&["bootstrap", &domain, &plist.display().to_string()]);
        match self.runner.run("launchctl", &boot) {
            Ok((0, _)) => Outcome::ok("Bundled daemon loaded and started."),
            Ok((code, out)) => Outcome::err(format!(
                "launchctl bootstrap failed ({code}): {}",
                tail(&out, 3)
            )),
            Err(e) => Outcome::err(e),
        }
    }

    /// Stops the bundled daemon. KeepAlive means `bootout` is the only clean stop.
    pub fn stop_bundled(&self) -> Outcome {
        let domain = match self.gui_domain() {
            Ok(d) => d,
            Err(e) => return Outcome::err(e),
        };
        let target = format!("{domain}/{AGENT_LABEL}");
        match self.runner.run("launchctl", &args(&["bootout", &target])) {
            Ok((0, _)) => Outcome::ok("Bundled daemon stopped."),
            Ok((code, out)) => Outcome::err(format!(
                "launchctl bootout failed ({code}): {}",
                tail(&out, 3)
            )),
            Err(e) => Outcome::err(e),
        }
    }

    /// Runs the migration helper. `dry_run` only prints the plan.
    pub fn replace_legacy(&self, dry_run: bool) -> Outcome {
        let script = self.layout.migration_script();
        if !script.is_file() {
            return Outcome::err(format!(
                "Migration helper not found at {}. Use the packaged FileDeck.app.",
                script.display()
            ));
        }
        let mut argv = vec![script.display().to_string()];
        argv.extend(migration_args(&self.layout, dry_run));
        match self.runner.run("bash", &argv) {
            Ok((0, out)) => Outcome::ok(tail(&out, 8)),
            Ok((EXIT_NEEDS_SUDO, out)) => Outcome {
                ok: false,
                needs_sudo: true,
                message: tail(&out, 8),
            },
            Ok((code, out)) => {
                Outcome::err(format!("Migration failed ({code}): {}", tail(&out, 8)))
            }
            Err(e) => Outcome::err(e),
        }
    }
}

/// Arguments for the migration helper: the bundle that holds this binary and the dry-run flag.
fn migration_args(layout: &Layout, dry_run: bool) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(app) = layout.app_bundle() {
        out.push("--app".to_owned());
        out.push(app.display().to_string());
    }
    if dry_run {
        out.push("--dry-run".to_owned());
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
                cmd.args(migration_args(layout, false));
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
    use std::sync::Mutex;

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

    /// Records calls and answers from a script of (exit code, output).
    struct Fake {
        calls: Mutex<Vec<String>>,
        answers: Mutex<Vec<(i32, String)>>,
    }

    impl Fake {
        fn new(answers: &[(i32, &str)]) -> Arc<Self> {
            Arc::new(Self {
                calls: Mutex::new(Vec::new()),
                answers: Mutex::new(
                    answers
                        .iter()
                        .rev()
                        .map(|(c, o)| (*c, (*o).to_owned()))
                        .collect(),
                ),
            })
        }
        fn calls(&self) -> Vec<String> {
            self.calls.lock().map(|c| c.clone()).unwrap_or_default()
        }
    }

    impl Runner for Fake {
        fn run(&self, program: &str, args: &[String]) -> RunResult {
            if let Ok(mut c) = self.calls.lock() {
                c.push(format!("{program} {}", args.join(" ")));
            }
            let next = self.answers.lock().ok().and_then(|mut a| a.pop());
            next.ok_or_else(|| "no answer scripted".to_owned())
        }
    }

    fn bundle(s: &Scratch) -> Layout {
        s.touch("FileDeck.app/Contents/MacOS/filedeck");
        s.touch("FileDeck.app/Contents/MacOS/filedeckd");
        s.touch("FileDeck.app/Contents/Resources/migrate-macos-daemon.sh");
        Layout {
            exe: s.0.join("FileDeck.app/Contents/MacOS/filedeck"),
            home: s.0.join("home"),
            legacy_binary: s
                .0
                .join("Library/Application Support/dynacom-filedeck/bin/filedeckd"),
            legacy_plist_dir: s.0.join("Library/LaunchDaemons"),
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
        assert!(
            l.agent_plist()
                .ends_with("Library/LaunchAgents/solutions.dynacom.filedeck.agent.plist")
        );
        let loose = Layout {
            exe: PathBuf::from("/usr/bin/filedeck-desktop"),
            ..l
        };
        assert_eq!(loose.app_bundle(), None);
    }

    #[test]
    fn detects_legacy_and_agent_state() {
        let s = Scratch::new("detect");
        let l = bundle(&s);
        let clean = probe(&l, false);
        assert!(!clean.legacy_detected());
        assert!(clean.bundled_present);
        assert_eq!(clean.owner(), Owner::Stopped);

        s.touch("Library/LaunchDaemons/com.example.other.plist");
        let plist = s.touch("Library/LaunchDaemons/solutions.dynacom.filedeck.agent.plist");
        s.touch("Library/Application Support/dynacom-filedeck/bin/filedeckd");
        let legacy = probe(&l, true);
        assert_eq!(legacy.legacy_plists, vec![plist]);
        assert!(legacy.legacy_binary);
        assert_eq!(legacy.owner(), Owner::Legacy);
        assert!(legacy.lines()[0].contains("detected"));

        let _ = std::fs::remove_file(&legacy.legacy_plists[0]);
        let _ = std::fs::remove_file(&l.legacy_binary);
        s.touch("home/Library/LaunchAgents/solutions.dynacom.filedeck.agent.plist");
        let mine = probe(&l, true);
        assert_eq!(mine.owner(), Owner::Bundled);
        assert!(mine.lines()[1].contains("running"));
        assert!(mine.lines()[2].contains("installed"));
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
            legacy_binary: PathBuf::new(),
            legacy_plist_dir: PathBuf::new(),
        };
        assert_eq!(run_cli(CliAction::Daemon(Vec::new()), &l), 2);
        assert_eq!(run_cli(CliAction::Migrate(Vec::new()), &l), 2);
    }

    #[test]
    fn start_needs_plist_then_kickstarts() {
        let s = Scratch::new("start");
        let l = bundle(&s);
        let fake = Fake::new(&[(0, "501\n"), (0, "")]);
        let ctl = DaemonCtl {
            layout: l.clone(),
            runner: fake.clone(),
            port: 1,
        };
        assert!(!ctl.start_bundled().ok, "no plist yet");
        assert!(fake.calls().is_empty());

        s.touch("home/Library/LaunchAgents/solutions.dynacom.filedeck.agent.plist");
        let out = ctl.start_bundled();
        assert!(out.ok, "{out:?}");
        assert_eq!(
            fake.calls(),
            vec![
                "id -u".to_owned(),
                "launchctl kickstart -k gui/501/solutions.dynacom.filedeck.agent".to_owned()
            ]
        );
    }

    #[test]
    fn start_bootstraps_when_not_loaded_and_stop_boots_out() {
        let s = Scratch::new("boot");
        let l = bundle(&s);
        s.touch("home/Library/LaunchAgents/solutions.dynacom.filedeck.agent.plist");
        let fake = Fake::new(&[
            (0, "501\n"),
            (113, "not found"),
            (0, ""),
            (0, "501\n"),
            (0, ""),
        ]);
        let ctl = DaemonCtl {
            layout: l,
            runner: fake.clone(),
            port: 1,
        };
        assert!(ctl.start_bundled().ok);
        assert!(ctl.stop_bundled().ok);
        let calls = fake.calls();
        assert!(calls[2].starts_with("launchctl bootstrap gui/501 "));
        assert_eq!(
            calls[4],
            "launchctl bootout gui/501/solutions.dynacom.filedeck.agent"
        );
    }

    #[test]
    fn replace_maps_exit_codes() {
        let s = Scratch::new("replace");
        let l = bundle(&s);
        let app = s.0.join("FileDeck.app").display().to_string();
        let fake = Fake::new(&[
            (0, "done\nhealthy\n"),
            (EXIT_NEEDS_SUDO, "run: sudo launchctl bootout x\n"),
            (1, "boom"),
        ]);
        let ctl = DaemonCtl {
            layout: l,
            runner: fake.clone(),
            port: 1,
        };
        let ok = ctl.replace_legacy(true);
        assert!(ok.ok && ok.message.contains("healthy"));
        let sudo = ctl.replace_legacy(false);
        assert!(!sudo.ok && sudo.needs_sudo && sudo.message.contains("sudo launchctl"));
        let bad = ctl.replace_legacy(false);
        assert!(!bad.ok && !bad.needs_sudo && bad.message.contains("boom"));
        let calls = fake.calls();
        assert!(
            calls[0].ends_with(&format!("--app {app} --dry-run")),
            "{calls:?}"
        );
        assert!(calls[1].ends_with(&format!("--app {app}")));
    }

    #[test]
    fn health_probe_reads_status_line() {
        use std::net::TcpListener;
        let Ok(listener) = TcpListener::bind("127.0.0.1:0") else {
            return;
        };
        let Ok(addr) = listener.local_addr() else {
            return;
        };
        let handle = std::thread::spawn(move || {
            if let Ok((mut conn, _)) = listener.accept() {
                let mut buf = [0_u8; 256];
                let _ = conn.read(&mut buf);
                let _ = conn.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\nok");
            }
        });
        assert!(health_ok(addr.port()));
        let _ = handle.join();
        assert!(!health_ok(addr.port()), "listener is gone");
    }
}
