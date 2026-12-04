//! Sharing this device with servers, one background `filedeckd` for each server.
//!
//! A server sees this device only while sharing is on for that server. Each shared server gets
//! its own `filedeckd` process with its own agent token, its own listen port and its own state
//! folder (the size store and the event journal). So two servers never share a database or a
//! port, and one can stop while the other keeps running.
//!
//! [`ShareHost`] is the seam: [`ProcessHost`] starts real processes, and tests use a fake.

use std::collections::{BTreeMap, BTreeSet};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use crate::daemon::Layout;

/// The first listen port that a sharing service tries.
pub const FIRST_PORT: u16 = 8080;
/// How many ports above [`FIRST_PORT`] a sharing service may use.
const PORT_SPAN: u16 = 200;

/// Everything one sharing service needs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShareSpec {
    pub server_id: String,
    /// The node name of this device, as the server lists it.
    pub node: String,
    /// The folder that this device shares.
    pub root: String,
    /// The state folder of this service. It is never shared with another server.
    pub data_dir: PathBuf,
    /// The agent token of this server (`FILEDECK_AGENT_TOKEN`).
    pub token: String,
    /// The port that this server used before, so its address in the node list stays valid.
    pub preferred_port: Option<u16>,
}

/// What a sharing service does now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShareRun {
    Running { port: u16 },
    Failed(String),
}

/// Starts and stops the sharing services. Every call is quick and never waits for a network.
pub trait ShareHost: Send + Sync {
    /// Starts the service of one server, or restarts it when it already runs. Returns its port.
    fn start(&self, spec: &ShareSpec) -> Result<u16, String>;
    /// Stops the service of one server only.
    fn stop(&self, server_id: &str);
    /// Stops every service.
    fn stop_all(&self);
    /// The state of the service of one server, `None` when none was started.
    fn poll(&self, server_id: &str) -> Option<ShareRun>;
}

/// The folder that holds the state of one server's service.
pub fn data_dir(root: &Path, server_id: &str) -> PathBuf {
    let safe: String = server_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    root.join("sharing").join(safe)
}

/// The environment of one `filedeckd`. The service listens on every interface, so it never
/// starts without an agent token of at least 16 characters: a share with no token would be open
/// to the whole network.
pub fn share_env(spec: &ShareSpec, port: u16) -> Result<Vec<(&'static str, String)>, String> {
    let token = spec.token.trim();
    if let Some(e) = crate::state::agent_token_problem(Some(token)) {
        return Err(e);
    }
    Ok(vec![
        ("FILEDECK_NODE", spec.node.clone()),
        ("FILEDECK_ROOT", spec.root.clone()),
        ("FILEDECK_INDEX_DIR", spec.data_dir.display().to_string()),
        ("PORT", port.to_string()),
        ("FILEDECK_AGENT_TOKEN", token.to_owned()),
    ])
}

/// Settings that the parent may hold, and that must never reach a sharing service.
const SCRUBBED: [&str; 4] = [
    "FILEDECK_AGENT_TOKEN_FILE",
    "FILEDECK_CONFIG",
    "FILEDECK_EVENTS_SOCKET",
    "FILEDECK_HOST",
];

/// The first free port: the preferred one, then from [`FIRST_PORT`] upward. A port that another
/// service of this app holds is never given out twice.
pub fn pick_port(
    preferred: Option<u16>,
    taken: &BTreeSet<u16>,
    free: impl Fn(u16) -> bool,
) -> Option<u16> {
    preferred
        .into_iter()
        .chain(FIRST_PORT..FIRST_PORT.saturating_add(PORT_SPAN))
        .find(|p| !taken.contains(p) && free(*p))
}

fn port_is_free(port: u16) -> bool {
    TcpListener::bind(("0.0.0.0", port)).is_ok()
}

struct Slot {
    child: Child,
    port: u16,
}

/// Runs each sharing service as a child process of the app.
pub struct ProcessHost {
    layout: Layout,
    slots: Mutex<BTreeMap<String, Slot>>,
}

impl ProcessHost {
    pub fn new(layout: Layout) -> Self {
        Self {
            layout,
            slots: Mutex::new(BTreeMap::new()),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, Slot>> {
        match self.slots.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        }
    }

    fn program(&self) -> PathBuf {
        let bundled = self.layout.bundled_daemon();
        if bundled.is_file() {
            bundled
        } else {
            PathBuf::from(if cfg!(windows) {
                "filedeckd.exe"
            } else {
                "filedeckd"
            })
        }
    }
}

fn end(mut slot: Slot) {
    let _ = slot.child.kill();
    let _ = slot.child.wait();
}

impl ShareHost for ProcessHost {
    fn start(&self, spec: &ShareSpec) -> Result<u16, String> {
        let mut slots = self.lock();
        // a restart: the old process goes first, so its port and its state folder are free
        if let Some(old) = slots.remove(&spec.server_id) {
            end(old);
        }
        let taken: BTreeSet<u16> = slots.values_mut().map(|s| s.port).collect();
        let port = pick_port(spec.preferred_port, &taken, port_is_free)
            .ok_or_else(|| "No free port for the sharing service.".to_owned())?;
        let env = share_env(spec, port)?;
        std::fs::create_dir_all(&spec.data_dir).map_err(|e| {
            format!(
                "Cannot create the sharing folder {}: {e}",
                spec.data_dir.display()
            )
        })?;
        let program = self.program();
        let mut cmd = Command::new(&program);
        for key in SCRUBBED {
            cmd.env_remove(key);
        }
        let child = cmd
            .envs(env)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| {
                format!(
                    "Could not start {}: {e}. Install filedeckd next to the app.",
                    program.display()
                )
            })?;
        slots.insert(spec.server_id.clone(), Slot { child, port });
        Ok(port)
    }

    fn stop(&self, server_id: &str) {
        if let Some(slot) = self.lock().remove(server_id) {
            end(slot);
        }
    }

    fn stop_all(&self) {
        let all = std::mem::take(&mut *self.lock());
        for (_, slot) in all {
            end(slot);
        }
    }

    fn poll(&self, server_id: &str) -> Option<ShareRun> {
        let mut slots = self.lock();
        let slot = slots.get_mut(server_id)?;
        Some(match slot.child.try_wait() {
            Ok(None) => ShareRun::Running { port: slot.port },
            Ok(Some(status)) => ShareRun::Failed(format!(
                "The sharing service stopped ({status}). Check the agent token and the port."
            )),
            Err(e) => ShareRun::Failed(format!("Cannot read the sharing service: {e}")),
        })
    }
}

impl Drop for ProcessHost {
    fn drop(&mut self) {
        self.stop_all();
    }
}

/// A host that never starts anything: a phone, or a test that must not spawn a process.
#[derive(Debug, Default)]
pub struct NoHost;

impl ShareHost for NoHost {
    fn start(&self, _: &ShareSpec) -> Result<u16, String> {
        Err("This device cannot run a background sharing service.".to_owned())
    }
    fn stop(&self, _: &str) {}
    fn stop_all(&self) {}
    fn poll(&self, _: &str) -> Option<ShareRun> {
        None
    }
}

#[cfg(test)]
pub(crate) mod fake {
    use super::*;

    /// A host that records what the app asks for and starts nothing.
    #[derive(Default)]
    pub struct FakeHost {
        pub log: Mutex<Vec<String>>,
        pub live: Mutex<BTreeMap<String, ShareRun>>,
        pub specs: Mutex<Vec<ShareSpec>>,
        pub fail: Mutex<BTreeSet<String>>,
    }

    impl FakeHost {
        pub fn calls(&self) -> Vec<String> {
            self.log.lock().map(|l| l.clone()).unwrap_or_default()
        }
        pub fn running(&self) -> Vec<String> {
            let live = self.live.lock().map(|l| l.clone()).unwrap_or_default();
            live.into_iter()
                .filter(|(_, r)| matches!(r, ShareRun::Running { .. }))
                .map(|(id, _)| id)
                .collect()
        }
        pub fn specs(&self) -> Vec<ShareSpec> {
            self.specs.lock().map(|l| l.clone()).unwrap_or_default()
        }
        /// Makes every start of this server fail.
        pub fn fail_start(&self, id: &str) {
            if let Ok(mut f) = self.fail.lock() {
                f.insert(id.to_owned());
            }
        }
        /// A running service dies by itself.
        pub fn crash(&self, id: &str, why: &str) {
            if let Ok(mut l) = self.live.lock() {
                l.insert(id.to_owned(), ShareRun::Failed(why.to_owned()));
            }
        }
    }

    impl ShareHost for FakeHost {
        fn start(&self, spec: &ShareSpec) -> Result<u16, String> {
            if let Ok(mut l) = self.log.lock() {
                l.push(format!("start {}", spec.server_id));
            }
            if let Ok(mut s) = self.specs.lock() {
                s.push(spec.clone());
            }
            if self.fail.lock().is_ok_and(|f| f.contains(&spec.server_id)) {
                return Err("port busy".to_owned());
            }
            let mut live = self.live.lock().map_err(|e| e.to_string())?;
            let taken: BTreeSet<u16> = live
                .iter()
                .filter(|(id, _)| **id != spec.server_id)
                .filter_map(|(_, r)| match r {
                    ShareRun::Running { port } => Some(*port),
                    ShareRun::Failed(_) => None,
                })
                .collect();
            let port = pick_port(spec.preferred_port, &taken, |_| true).unwrap_or(FIRST_PORT);
            live.insert(spec.server_id.clone(), ShareRun::Running { port });
            Ok(port)
        }
        fn stop(&self, server_id: &str) {
            if let Ok(mut l) = self.log.lock() {
                l.push(format!("stop {server_id}"));
            }
            if let Ok(mut live) = self.live.lock() {
                live.remove(server_id);
            }
        }
        fn stop_all(&self) {
            if let Ok(mut l) = self.log.lock() {
                l.push("stop-all".to_owned());
            }
            if let Ok(mut live) = self.live.lock() {
                live.clear();
            }
        }
        fn poll(&self, server_id: &str) -> Option<ShareRun> {
            self.live.lock().ok()?.get(server_id).cloned()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(token: &str) -> ShareSpec {
        ShareSpec {
            server_id: "server-1".into(),
            node: "dev".into(),
            root: "/srv".into(),
            data_dir: PathBuf::from("/d/sharing/server-1"),
            token: token.into(),
            preferred_port: None,
        }
    }

    #[test]
    fn the_service_never_starts_without_a_valid_agent_token() {
        assert!(share_env(&spec(""), 8080).is_err());
        assert!(share_env(&spec("   "), 8080).is_err());
        assert!(share_env(&spec("short"), 8080).is_err());
        let env = share_env(&spec(" 0123456789abcdef "), 8081).unwrap_or_default();
        assert!(env.contains(&("FILEDECK_AGENT_TOKEN", "0123456789abcdef".to_owned())));
        assert!(env.contains(&("PORT", "8081".to_owned())));
        assert!(env.contains(&("FILEDECK_INDEX_DIR", "/d/sharing/server-1".to_owned())));
        assert!(env.contains(&("FILEDECK_ROOT", "/srv".to_owned())));
        assert!(env.contains(&("FILEDECK_NODE", "dev".to_owned())));
    }

    #[test]
    fn each_server_gets_its_own_state_folder() {
        let root = Path::new("/cfg");
        assert_ne!(data_dir(root, "server-1"), data_dir(root, "server-2"));
        assert_eq!(
            data_dir(root, "server-1"),
            Path::new("/cfg/sharing/server-1")
        );
        // an id never leaves the sharing folder
        let odd = data_dir(root, "../etc/x");
        assert!(odd.starts_with("/cfg/sharing"), "{odd:?}");
        assert!(!odd.to_string_lossy().contains(".."), "{odd:?}");
    }

    #[test]
    fn ports_are_unique_and_the_old_one_is_kept_when_it_is_free() {
        let none = BTreeSet::new();
        assert_eq!(pick_port(None, &none, |_| true), Some(8080));
        assert_eq!(pick_port(Some(8123), &none, |_| true), Some(8123));
        let taken: BTreeSet<u16> = [8080, 8081].into();
        assert_eq!(pick_port(None, &taken, |_| true), Some(8082));
        assert_eq!(pick_port(Some(8080), &taken, |_| true), Some(8082));
        assert_eq!(pick_port(None, &none, |p| p >= 8090), Some(8090));
        assert_eq!(pick_port(None, &none, |_| false), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_process_host_stops_only_the_server_it_is_told_to_and_all_on_drop() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("fd-share-fake-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::create_dir_all(dir.join("bin"));
        // a stand-in filedeckd: it records its environment and then sleeps
        let bin = dir.join("bin/filedeckd");
        let script = "#!/bin/sh\nprintf '%s %s %s\\n' \"$PORT\" \"$FILEDECK_INDEX_DIR\" \
                      \"$FILEDECK_AGENT_TOKEN\" >> \"$FILEDECK_INDEX_DIR/env.txt\"\nexec sleep 30\n";
        assert!(std::fs::write(&bin, script).is_ok());
        assert!(std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).is_ok());
        let host = ProcessHost::new(Layout {
            exe: dir.join("bin/filedeck"),
            home: PathBuf::new(),
        });
        let mk = |id: &str, token: &str| ShareSpec {
            server_id: id.into(),
            node: "dev".into(),
            root: "/srv".into(),
            data_dir: dir.join("sharing").join(id),
            token: token.into(),
            preferred_port: None,
        };
        let a = host.start(&mk("a", "aaaaaaaaaaaaaaaa"));
        let b = host.start(&mk("b", "bbbbbbbbbbbbbbbb"));
        let (pa, pb) = match (&a, &b) {
            (Ok(pa), Ok(pb)) => (*pa, *pb),
            _ => panic!("start failed: {a:?} {b:?}"),
        };
        assert_ne!(pa, pb, "two services never share a port");
        assert!(matches!(host.poll("a"), Some(ShareRun::Running { .. })));
        assert!(matches!(host.poll("b"), Some(ShareRun::Running { .. })));
        // a token that is too short starts nothing and leaves the others alone
        assert!(host.start(&mk("c", "short")).is_err());
        assert_eq!(host.poll("c"), None);
        host.stop("a");
        assert_eq!(host.poll("a"), None);
        assert!(matches!(host.poll("b"), Some(ShareRun::Running { .. })));
        // each service wrote into its own folder, with its own token
        let seen = |id: &str| std::fs::read_to_string(dir.join("sharing").join(id).join("env.txt"));
        for _ in 0..50 {
            if seen("b").is_ok() {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(40));
        }
        assert!(seen("b").is_ok_and(|t| t.contains("bbbbbbbbbbbbbbbb") && !t.contains("aaaa")));
        drop(host);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_fake_host_gives_each_server_its_own_port() {
        let host = fake::FakeHost::default();
        let mut a = spec("0123456789abcdef");
        a.server_id = "a".into();
        let mut b = a.clone();
        b.server_id = "b".into();
        assert_eq!(host.start(&a), Ok(8080));
        assert_eq!(host.start(&b), Ok(8081));
        host.stop("a");
        assert_eq!(host.running(), vec!["b".to_owned()]);
    }
}
