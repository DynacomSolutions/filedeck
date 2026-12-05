//! Several FileDeck windows that move tabs between them.
//!
//! Rune runs one native window for each process and has no call that opens a
//! window while the app runs. So a tear-off starts a sibling `filedeck-desktop`
//! process with the tab in its arguments (`--open-tab <json> --window-pos x,y`).
//! The windows find each other through a small registry and a local channel:
//!
//! - Each window writes `<run dir>/windows/<id>.json`. The file holds how to
//!   reach the window, a random token and where the window is on the desktop.
//! - The channel is a Unix domain socket on macOS and Linux, and a TCP socket on
//!   `127.0.0.1` with an ephemeral port on Windows. Every message carries the
//!   token, so another local user or program cannot push a tab into a window.
//! - A message is one line of JSON and gets one line of JSON back.
//!
//! A tab that is dropped on another window goes through the channel. A tab that
//! is dropped on empty desktop starts a new process. Android and iOS have one
//! window, so this module is idle there.

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rune::Waker;
use serde::{Deserialize, Serialize};

use crate::config::SidePanelLayout;
use crate::state::{Source, Tab};

/// Longest message the channel reads.
const MAX_LINE: u64 = 256 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(3);

/// A tab, in a form that can leave one window and arrive in another.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TabSpec {
    pub kind: Tab,
    #[serde(default)]
    pub source: Option<Source>,
    #[serde(default)]
    pub node: Option<String>,
    #[serde(default = "root_path")]
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side_panel: Option<SidePanelLayout>,
}

fn root_path() -> String {
    "/".to_owned()
}

impl TabSpec {
    pub fn new(kind: Tab) -> Self {
        Self {
            kind,
            source: None,
            node: None,
            path: root_path(),
            side_panel: None,
        }
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string(self).unwrap_or_default()
    }

    pub fn from_json(text: &str) -> Result<Self, String> {
        serde_json::from_str(text).map_err(|e| format!("bad tab: {e}"))
    }
}

// ---- command line -----------------------------------------------------------

/// What a new window process is asked to open.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LaunchArgs {
    pub open_tab: Option<TabSpec>,
    /// The window's top-left in physical desktop pixels.
    pub window_pos: Option<(i32, i32)>,
}

impl LaunchArgs {
    /// Reads `--open-tab <json>` and `--window-pos <x>,<y>`. Unknown arguments are left alone.
    /// A bad value is an error so that a typo does not open a silent default window.
    pub fn parse(argv: &[String]) -> Result<Self, String> {
        let mut out = Self::default();
        let mut it = argv.iter();
        while let Some(arg) = it.next() {
            match arg.as_str() {
                "--open-tab" => {
                    let v = it.next().ok_or("--open-tab needs a value")?;
                    out.open_tab = Some(TabSpec::from_json(v)?);
                }
                "--window-pos" => {
                    let v = it.next().ok_or("--window-pos needs a value")?;
                    let (x, y) = v.split_once(',').ok_or("--window-pos needs x,y")?;
                    let x = x.trim().parse().map_err(|_| "bad --window-pos x")?;
                    let y = y.trim().parse().map_err(|_| "bad --window-pos y")?;
                    out.window_pos = Some((x, y));
                }
                _ => {}
            }
        }
        Ok(out)
    }

    pub fn to_args(&self) -> Vec<String> {
        let mut args = Vec::new();
        if let Some(tab) = &self.open_tab {
            args.push("--open-tab".to_owned());
            args.push(tab.to_json());
        }
        if let Some((x, y)) = self.window_pos {
            args.push("--window-pos".to_owned());
            args.push(format!("{x},{y}"));
        }
        args
    }
}

static LAUNCH: std::sync::OnceLock<LaunchArgs> = std::sync::OnceLock::new();

/// Called once by `main` before the window starts.
pub fn set_launch(args: LaunchArgs) {
    let _ = LAUNCH.set(args);
}

pub fn launch() -> LaunchArgs {
    LAUNCH.get().cloned().unwrap_or_default()
}

// ---- starting a window ------------------------------------------------------

/// Starts a new window. Tests give one that only records the call.
pub trait Spawner: Send + Sync {
    fn spawn(&self, args: &LaunchArgs) -> io::Result<()>;
}

/// Starts this program again as a sibling process.
pub struct ExeSpawner;

impl Spawner for ExeSpawner {
    fn spawn(&self, args: &LaunchArgs) -> io::Result<()> {
        let exe = std::env::current_exe()?;
        let mut child = std::process::Command::new(exe)
            .args(args.to_args())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()?;
        // the child lives on its own; reap it when it ends so no zombie stays
        std::thread::Builder::new()
            .name("filedeck-reap".to_owned())
            .spawn(move || {
                let _ = child.wait();
            })?;
        Ok(())
    }
}

// ---- channel ------------------------------------------------------------------

/// How to reach a window.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Endpoint {
    Unix { path: String },
    Tcp { port: u16 },
}

/// Which channel a window listens on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transport {
    Unix,
    Tcp,
}

impl Transport {
    /// Unix domain sockets where the platform has them, TCP on loopback elsewhere.
    pub fn native() -> Self {
        if cfg!(unix) { Self::Unix } else { Self::Tcp }
    }
}

enum Stream {
    #[cfg(unix)]
    Unix(std::os::unix::net::UnixStream),
    Tcp(TcpStream),
}

impl Stream {
    fn set_timeouts(&self) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Stream::Unix(s) => {
                s.set_read_timeout(Some(IO_TIMEOUT))?;
                s.set_write_timeout(Some(IO_TIMEOUT))
            }
            Stream::Tcp(s) => {
                s.set_read_timeout(Some(IO_TIMEOUT))?;
                s.set_write_timeout(Some(IO_TIMEOUT))
            }
        }
    }
}

impl Read for Stream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        match self {
            #[cfg(unix)]
            Stream::Unix(s) => s.read(buf),
            Stream::Tcp(s) => s.read(buf),
        }
    }
}

impl Write for Stream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        match self {
            #[cfg(unix)]
            Stream::Unix(s) => s.write(buf),
            Stream::Tcp(s) => s.write(buf),
        }
    }
    fn flush(&mut self) -> io::Result<()> {
        match self {
            #[cfg(unix)]
            Stream::Unix(s) => s.flush(),
            Stream::Tcp(s) => s.flush(),
        }
    }
}

enum Listener {
    #[cfg(unix)]
    Unix(std::os::unix::net::UnixListener),
    Tcp(TcpListener),
}

impl Listener {
    fn accept(&self) -> io::Result<Stream> {
        match self {
            #[cfg(unix)]
            Listener::Unix(l) => l.accept().map(|(s, _)| Stream::Unix(s)),
            Listener::Tcp(l) => l.accept().map(|(s, _)| Stream::Tcp(s)),
        }
    }
}

fn connect(endpoint: &Endpoint) -> io::Result<Stream> {
    let stream = match endpoint {
        #[cfg(unix)]
        Endpoint::Unix { path } => Stream::Unix(std::os::unix::net::UnixStream::connect(path)?),
        #[cfg(not(unix))]
        Endpoint::Unix { .. } => {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "unix sockets are not available here",
            ));
        }
        Endpoint::Tcp { port } => Stream::Tcp(TcpStream::connect_timeout(
            &SocketAddr::from((Ipv4Addr::LOCALHOST, *port)),
            IO_TIMEOUT,
        )?),
    };
    stream.set_timeouts()?;
    Ok(stream)
}

/// What one window says to another.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Message {
    Ping,
    /// Take this tab. `at` is where it was dropped, in physical desktop pixels.
    Adopt {
        tab: TabSpec,
        #[serde(default)]
        at: Option<(i32, i32)>,
    },
}

#[derive(Debug, Serialize, Deserialize)]
struct Envelope {
    token: String,
    msg: Message,
}

#[derive(Debug, Serialize, Deserialize)]
struct Reply {
    ok: bool,
    #[serde(default)]
    error: Option<String>,
}

/// What a window's listener hands to the window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Incoming {
    Adopt {
        tab: TabSpec,
        at: Option<(i32, i32)>,
    },
    /// A tab that could not leave. The window takes it back.
    Returned { tab: TabSpec, why: String },
    /// The tab left. The text is for the status bar.
    Sent(String),
}

// ---- registry -----------------------------------------------------------------

/// The file one window keeps in the registry.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub pid: u32,
    pub endpoint: Endpoint,
    pub token: String,
    /// The content area on the desktop: x, y, width, height in physical pixels.
    #[serde(default)]
    pub rect: Option<[i32; 4]>,
}

impl Entry {
    fn contains(&self, x: i32, y: i32) -> bool {
        self.rect.is_some_and(|[rx, ry, rw, rh]| {
            x >= rx
                && y >= ry
                && i64::from(x) < i64::from(rx) + i64::from(rw)
                && i64::from(y) < i64::from(ry) + i64::from(rh)
        })
    }
}

pub fn registry_dir(run_dir: &Path) -> PathBuf {
    run_dir.join("windows")
}

/// Reads every entry. Files that do not parse are ignored.
pub fn list_entries(run_dir: &Path) -> Vec<Entry> {
    let Ok(read) = std::fs::read_dir(registry_dir(run_dir)) else {
        return Vec::new();
    };
    let mut out: Vec<Entry> = read
        .filter_map(Result::ok)
        .filter(|e| e.path().extension().is_some_and(|x| x == "json"))
        .filter_map(|e| std::fs::read_to_string(e.path()).ok())
        .filter_map(|t| serde_json::from_str(&t).ok())
        .collect();
    out.sort_by(|a: &Entry, b: &Entry| a.id.cmp(&b.id));
    out
}

fn forget(run_dir: &Path, id: &str) {
    let _ = std::fs::remove_file(registry_dir(run_dir).join(format!("{id}.json")));
    #[cfg(unix)]
    let _ = std::fs::remove_file(registry_dir(run_dir).join(format!("{id}.sock")));
}

/// The folder for the registry and the sockets. `FILEDECK_RUNTIME_DIR` wins, then the user's
/// runtime folder on Linux, then a `run` folder beside `config.json`.
pub fn run_dir() -> Option<PathBuf> {
    let var = |k: &str| {
        std::env::var_os(k)
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
    };
    if let Some(dir) = var("FILEDECK_RUNTIME_DIR") {
        return Some(dir);
    }
    if cfg!(target_os = "linux")
        && let Some(dir) = var("XDG_RUNTIME_DIR")
    {
        return Some(dir.join("filedeck"));
    }
    crate::config::config_dir(&crate::config::DirEnv::system()).map(|d| d.join("run"))
}

fn random_token() -> String {
    let hash = |salt: u64| {
        let mut h = RandomState::new().build_hasher();
        h.write_u64(salt);
        h.write_u128(
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0),
        );
        h.write_u32(std::process::id());
        h.finish()
    };
    format!("{:016x}{:016x}", hash(1), hash(2))
}

static SEQ: AtomicU64 = AtomicU64::new(0);

#[cfg(unix)]
fn private_dir(path: &Path) -> io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)?;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
fn private_dir(path: &Path) -> io::Result<()> {
    std::fs::create_dir_all(path)
}

fn write_private(path: &Path, data: &str) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        f.write_all(data.as_bytes())
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, data)
    }
}

/// One window's listener and registry entry. Dropping it removes both.
pub struct Ipc {
    id: String,
    run_dir: PathBuf,
    entry: Mutex<Entry>,
    stop: Arc<AtomicBool>,
}

impl Ipc {
    /// Starts the listener thread and writes the registry entry.
    pub fn start(
        run_dir: &Path,
        transport: Transport,
        inbox: Sender<Incoming>,
        waker: Arc<Mutex<Option<Waker>>>,
    ) -> io::Result<Self> {
        let dir = registry_dir(run_dir);
        private_dir(run_dir)?;
        private_dir(&dir)?;
        let id = format!(
            "{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::SeqCst)
        );
        let (listener, endpoint) = bind(&dir, &id, transport)?;
        let token = random_token();
        let entry = Entry {
            id: id.clone(),
            pid: std::process::id(),
            endpoint,
            token: token.clone(),
            rect: None,
        };
        let stop = Arc::new(AtomicBool::new(false));
        let ipc = Self {
            id,
            run_dir: run_dir.to_owned(),
            entry: Mutex::new(entry),
            stop: stop.clone(),
        };
        ipc.write_entry()?;
        std::thread::Builder::new()
            .name("filedeck-ipc".to_owned())
            .spawn(move || serve(listener, token, stop, inbox, waker))?;
        Ok(ipc)
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn entry(&self) -> Entry {
        match self.entry.lock() {
            Ok(g) => g.clone(),
            Err(p) => p.into_inner().clone(),
        }
    }

    fn write_entry(&self) -> io::Result<()> {
        let entry = self.entry();
        let text = serde_json::to_string(&entry).map_err(io::Error::other)?;
        let path = registry_dir(&self.run_dir).join(format!("{}.json", self.id));
        // write beside the file and rename, so a reader never sees half an entry
        let tmp = registry_dir(&self.run_dir).join(format!("{}.tmp", self.id));
        write_private(&tmp, &text)?;
        std::fs::rename(&tmp, &path)
    }

    /// Records where the window is on the desktop (physical pixels). Other windows read it.
    pub fn set_rect(&self, rect: [i32; 4]) {
        if let Ok(mut g) = self.entry.lock() {
            g.rect = Some(rect);
        }
        let _ = self.write_entry();
    }
}

impl Drop for Ipc {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let entry = self.entry();
        forget(&self.run_dir, &self.id);
        // wake the listener thread so it sees the stop flag
        let _ = connect(&entry.endpoint);
    }
}

fn bind(dir: &Path, id: &str, transport: Transport) -> io::Result<(Listener, Endpoint)> {
    #[cfg(unix)]
    if transport == Transport::Unix {
        let path = dir.join(format!("{id}.sock"));
        let _ = std::fs::remove_file(&path);
        // a socket path has a small length limit; on failure use TCP instead
        if let Ok(l) = std::os::unix::net::UnixListener::bind(&path) {
            return Ok((
                Listener::Unix(l),
                Endpoint::Unix {
                    path: path.to_string_lossy().into_owned(),
                },
            ));
        }
    }
    let _ = (dir, id, transport);
    let l = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
    let port = l.local_addr()?.port();
    Ok((Listener::Tcp(l), Endpoint::Tcp { port }))
}

fn wake(waker: &Arc<Mutex<Option<Waker>>>) {
    let w = match waker.lock() {
        Ok(g) => g.clone(),
        Err(p) => p.into_inner().clone(),
    };
    if let Some(w) = w {
        w();
    }
}

fn serve(
    listener: Listener,
    token: String,
    stop: Arc<AtomicBool>,
    inbox: Sender<Incoming>,
    waker: Arc<Mutex<Option<Waker>>>,
) {
    while let Ok(stream) = listener.accept() {
        if stop.load(Ordering::SeqCst) {
            break;
        }
        // one short request at a time; the timeout keeps a silent client from holding the window
        handle(stream, &token, &inbox, &waker);
    }
}

fn handle(
    mut stream: Stream,
    token: &str,
    inbox: &Sender<Incoming>,
    waker: &Arc<Mutex<Option<Waker>>>,
) {
    if stream.set_timeouts().is_err() {
        return;
    }
    let mut line = String::new();
    let read = BufReader::new((&mut stream).take(MAX_LINE)).read_line(&mut line);
    let reply = match read {
        Err(e) => Reply {
            ok: false,
            error: Some(e.to_string()),
        },
        Ok(_) => match serde_json::from_str::<Envelope>(&line) {
            Err(e) => Reply {
                ok: false,
                error: Some(format!("bad message: {e}")),
            },
            Ok(env) if !constant_eq(env.token.as_bytes(), token.as_bytes()) => Reply {
                ok: false,
                error: Some("bad token".to_owned()),
            },
            Ok(env) => match env.msg {
                Message::Ping => Reply {
                    ok: true,
                    error: None,
                },
                Message::Adopt { tab, at } => {
                    let sent = inbox.send(Incoming::Adopt { tab, at }).is_ok();
                    if sent {
                        wake(waker);
                    }
                    Reply {
                        ok: sent,
                        error: (!sent).then(|| "window is closing".to_owned()),
                    }
                }
            },
        },
    };
    if let Ok(mut text) = serde_json::to_string(&reply) {
        text.push('\n');
        let _ = stream.write_all(text.as_bytes());
    }
}

fn constant_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Sends one message to a window and waits for its answer.
pub fn send(entry: &Entry, msg: Message) -> Result<(), String> {
    let mut stream = connect(&entry.endpoint).map_err(|e| e.to_string())?;
    let env = Envelope {
        token: entry.token.clone(),
        msg,
    };
    let mut text = serde_json::to_string(&env).map_err(|e| e.to_string())?;
    text.push('\n');
    stream
        .write_all(text.as_bytes())
        .map_err(|e| e.to_string())?;
    let mut line = String::new();
    BufReader::new((&mut stream).take(MAX_LINE))
        .read_line(&mut line)
        .map_err(|e| e.to_string())?;
    let reply: Reply = serde_json::from_str(&line).map_err(|e| e.to_string())?;
    if reply.ok {
        Ok(())
    } else {
        Err(reply.error.unwrap_or_else(|| "refused".to_owned()))
    }
}

// ---- the other windows ------------------------------------------------------------------

/// What a tear-off did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TearOutcome {
    /// Another window took the tab.
    Handed { to: String },
    /// A new window process opened with the tab.
    Spawned,
}

/// What one window uses to reach the others.
#[derive(Clone)]
pub struct Peers {
    pub run_dir: PathBuf,
    pub own_id: Option<String>,
    pub spawner: Arc<dyn Spawner>,
}

impl Peers {
    /// The other window whose content area holds the desktop point.
    pub fn window_at(&self, x: i32, y: i32) -> Option<Entry> {
        list_entries(&self.run_dir)
            .into_iter()
            .filter(|e| Some(&e.id) != self.own_id.as_ref())
            .find(|e| e.contains(x, y))
    }

    /// Moves a tab out of this window. A window under `screen` adopts it. If none does, or it
    /// does not answer, a new window starts at `screen`. Blocks, so call it off the UI thread.
    pub fn tear_off(
        &self,
        tab: TabSpec,
        screen: Option<(i32, i32)>,
    ) -> Result<TearOutcome, String> {
        if let Some((x, y)) = screen
            && let Some(entry) = self.window_at(x, y)
        {
            match send(
                &entry,
                Message::Adopt {
                    tab: tab.clone(),
                    at: screen,
                },
            ) {
                Ok(()) => return Ok(TearOutcome::Handed { to: entry.id }),
                Err(_) => {
                    // a window that does not answer is gone: drop its entry, open a new window
                    forget(&self.run_dir, &entry.id);
                }
            }
        }
        // keep the new window under the pointer, a little up and left so the strip is under it
        let pos = screen.map(|(x, y)| (x - 40, y - 24));
        self.spawner
            .spawn(&LaunchArgs {
                open_tab: Some(tab),
                window_pos: pos,
            })
            .map(|()| TearOutcome::Spawned)
            .map_err(|e| format!("could not open a new window: {e}"))
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use std::sync::mpsc::{Receiver, channel};
    use std::time::Instant;

    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let base = std::env::var_os("FILEDECK_TEST_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(std::env::temp_dir);
        let dir = base.join(format!("fd-multiwin-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    fn browse() -> TabSpec {
        TabSpec {
            kind: Tab::Browse,
            source: Some(Source::Server("server-1".to_owned())),
            node: Some("node-a".to_owned()),
            path: "/data/photos".to_owned(),
            side_panel: Some(SidePanelLayout {
                position: crate::config::SidePanelPosition::Left,
                size: 450,
                narrow_resized: true,
            }),
        }
    }

    #[derive(Default)]
    struct Recorder(Mutex<Vec<LaunchArgs>>);

    impl Spawner for Recorder {
        fn spawn(&self, args: &LaunchArgs) -> io::Result<()> {
            self.0
                .lock()
                .map_err(|_| io::Error::other("lock"))?
                .push(args.clone());
            Ok(())
        }
    }

    struct Window {
        ipc: Ipc,
        inbox: Receiver<Incoming>,
    }

    fn window(dir: &Path, transport: Transport) -> Window {
        let (tx, inbox) = channel();
        let waker = Arc::new(Mutex::new(None));
        let ipc = Ipc::start(dir, transport, tx, waker).map_err(|e| e.to_string());
        match ipc {
            Ok(ipc) => Window { ipc, inbox },
            Err(e) => panic!("cannot start a window channel: {e}"),
        }
    }

    fn next(w: &Window) -> Option<Incoming> {
        w.inbox.recv_timeout(Duration::from_secs(5)).ok()
    }

    #[test]
    fn a_tab_survives_json() {
        let tab = browse();
        assert_eq!(TabSpec::from_json(&tab.to_json()), Ok(tab));
        // older or smaller messages fill in the rest
        let small = TabSpec::from_json(r#"{"kind":"Sizes"}"#);
        assert_eq!(small.as_ref().map(|t| t.kind), Ok(Tab::Sizes));
        assert_eq!(small.as_ref().map(|t| t.side_panel), Ok(None));
        assert_eq!(small.map(|t| t.path), Ok("/".to_owned()));
        assert!(TabSpec::from_json("not json").is_err());
        assert!(TabSpec::from_json(r#"{"kind":"Nope"}"#).is_err());
    }

    #[test]
    fn launch_arguments_round_trip() {
        let args = LaunchArgs {
            open_tab: Some(browse()),
            window_pos: Some((-1200, 340)),
        };
        let argv = args.to_args();
        assert_eq!(argv[0], "--open-tab");
        assert_eq!(argv[2], "--window-pos");
        assert_eq!(argv[3], "-1200,340");
        assert_eq!(LaunchArgs::parse(&argv), Ok(args));
        assert_eq!(LaunchArgs::parse(&[]), Ok(LaunchArgs::default()));
    }

    #[test]
    fn launch_arguments_reject_bad_values_and_ignore_other_arguments() {
        let v = |a: &[&str]| a.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        assert!(LaunchArgs::parse(&v(&["--open-tab"])).is_err());
        assert!(LaunchArgs::parse(&v(&["--open-tab", "{"])).is_err());
        assert!(LaunchArgs::parse(&v(&["--window-pos", "12"])).is_err());
        assert!(LaunchArgs::parse(&v(&["--window-pos", "a,b"])).is_err());
        assert_eq!(
            LaunchArgs::parse(&v(&["--something", "--window-pos", "5, 6"])),
            Ok(LaunchArgs {
                open_tab: None,
                window_pos: Some((5, 6)),
            })
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_tab_crosses_a_unix_socket_between_two_windows() {
        let dir = scratch("u");
        if registry_dir(&dir).join("99999-99.sock").as_os_str().len() > 100 {
            // a socket path has a small limit and this test folder is too deep for it
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        let a = window(&dir, Transport::Unix);
        let b = window(&dir, Transport::Unix);
        assert!(matches!(b.ipc.entry().endpoint, Endpoint::Unix { .. }));
        assert_ne!(a.ipc.id(), b.ipc.id());
        // window A reads B from the registry and sends a tab
        let entries = list_entries(&dir);
        assert_eq!(entries.len(), 2);
        let to_b = entries.iter().find(|e| e.id == b.ipc.id());
        let Some(to_b) = to_b else {
            panic!("B is not in the registry")
        };
        assert_eq!(
            send(
                to_b,
                Message::Adopt {
                    tab: browse(),
                    at: Some((10, 20)),
                }
            ),
            Ok(())
        );
        assert_eq!(
            next(&b),
            Some(Incoming::Adopt {
                tab: browse(),
                at: Some((10, 20)),
            })
        );
        assert!(a.inbox.try_recv().is_err(), "A got nothing");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_tab_crosses_loopback_tcp_between_two_windows() {
        let dir = scratch("tcp");
        let a = window(&dir, Transport::Tcp);
        let b = window(&dir, Transport::Tcp);
        let Endpoint::Tcp { port } = b.ipc.entry().endpoint else {
            panic!("expected a TCP endpoint")
        };
        assert!(port > 0);
        assert_eq!(
            send(
                &b.ipc.entry(),
                Message::Adopt {
                    tab: browse(),
                    at: None,
                }
            ),
            Ok(())
        );
        assert_eq!(
            next(&b),
            Some(Incoming::Adopt {
                tab: browse(),
                at: None,
            })
        );
        assert_eq!(send(&a.ipc.entry(), Message::Ping), Ok(()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_message_with_the_wrong_token_is_refused() {
        let dir = scratch("token");
        let w = window(&dir, Transport::Tcp);
        let mut forged = w.ipc.entry();
        forged.token = "0".repeat(32);
        let r = send(
            &forged,
            Message::Adopt {
                tab: browse(),
                at: None,
            },
        );
        assert_eq!(r, Err("bad token".to_owned()));
        assert!(w.inbox.try_recv().is_err(), "nothing reached the window");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn garbage_on_the_channel_does_not_stop_the_window() {
        let dir = scratch("garbage");
        let w = window(&dir, Transport::Tcp);
        let Endpoint::Tcp { port } = w.ipc.entry().endpoint else {
            panic!("expected a TCP endpoint")
        };
        let mut raw = TcpStream::connect((Ipv4Addr::LOCALHOST, port));
        if let Ok(s) = raw.as_mut() {
            let _ = s.write_all(b"this is not json\n");
            let mut back = String::new();
            let _ = BufReader::new(s).read_line(&mut back);
            assert!(back.contains("\"ok\":false"), "got {back}");
        }
        // a client that sends nothing and goes away does not block the next one
        drop(TcpStream::connect((Ipv4Addr::LOCALHOST, port)));
        assert_eq!(send(&w.ipc.entry(), Message::Ping), Ok(()));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_window_leaves_the_registry_when_it_closes() {
        let dir = scratch("leave");
        let a = window(&dir, Transport::native());
        let b = window(&dir, Transport::native());
        assert_eq!(list_entries(&dir).len(), 2);
        let gone = a.ipc.entry();
        drop(a);
        let left = list_entries(&dir);
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].id, b.ipc.id());
        assert!(send(&gone, Message::Ping).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn peers(dir: &Path, own: Option<&Window>, rec: &Arc<Recorder>) -> Peers {
        Peers {
            run_dir: dir.to_owned(),
            own_id: own.map(|w| w.ipc.id().to_owned()),
            spawner: rec.clone(),
        }
    }

    #[test]
    fn a_tab_dropped_on_another_window_is_handed_over() {
        let dir = scratch("hand");
        let a = window(&dir, Transport::native());
        let b = window(&dir, Transport::native());
        // B sits at 1000,200 and is 800 x 600 on the desktop
        b.ipc.set_rect([1000, 200, 800, 600]);
        a.ipc.set_rect([0, 0, 900, 700]);
        let rec = Arc::new(Recorder::default());
        let out = peers(&dir, Some(&a), &rec).tear_off(browse(), Some((1200, 300)));
        assert_eq!(
            out,
            Ok(TearOutcome::Handed {
                to: b.ipc.id().to_owned()
            })
        );
        assert_eq!(
            next(&b),
            Some(Incoming::Adopt {
                tab: browse(),
                at: Some((1200, 300)),
            })
        );
        assert!(
            rec.0.lock().map(|g| g.is_empty()).unwrap_or(false),
            "no new window"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_tab_dropped_on_empty_desktop_opens_a_new_window_there() {
        let dir = scratch("spawn");
        let a = window(&dir, Transport::native());
        a.ipc.set_rect([0, 0, 900, 700]);
        let rec = Arc::new(Recorder::default());
        // the point is inside A itself: A is never its own target
        let out = peers(&dir, Some(&a), &rec).tear_off(browse(), Some((100, 100)));
        assert_eq!(out, Ok(TearOutcome::Spawned));
        let out = peers(&dir, Some(&a), &rec).tear_off(browse(), Some((3000, 500)));
        assert_eq!(out, Ok(TearOutcome::Spawned));
        let out = peers(&dir, Some(&a), &rec).tear_off(browse(), None);
        assert_eq!(out, Ok(TearOutcome::Spawned));
        let calls = rec.0.lock().map(|g| g.clone()).unwrap_or_default();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[1].open_tab, Some(browse()));
        assert_eq!(calls[1].window_pos, Some((2960, 476)));
        assert_eq!(calls[2].window_pos, None);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_window_that_does_not_answer_is_dropped_and_the_tab_opens_a_new_window() {
        let dir = scratch("stale");
        let gone = window(&dir, Transport::native());
        gone.ipc.set_rect([1000, 200, 800, 600]);
        let entry = gone.ipc.entry();
        // keep the registry file but stop the listener, as a crashed process does
        let saved = std::fs::read_to_string(registry_dir(&dir).join(format!("{}.json", entry.id)));
        drop(gone);
        if let Ok(text) = saved {
            let _ = std::fs::write(registry_dir(&dir).join(format!("{}.json", entry.id)), text);
        }
        assert_eq!(list_entries(&dir).len(), 1);
        let rec = Arc::new(Recorder::default());
        let out = peers(&dir, None, &rec).tear_off(browse(), Some((1200, 300)));
        assert_eq!(out, Ok(TearOutcome::Spawned));
        assert!(
            list_entries(&dir).is_empty(),
            "the dead entry is cleaned up"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_spawn_failure_is_reported() {
        struct Broken;
        impl Spawner for Broken {
            fn spawn(&self, _: &LaunchArgs) -> io::Result<()> {
                Err(io::Error::other("no exe"))
            }
        }
        let dir = scratch("broken");
        let peers = Peers {
            run_dir: dir.clone(),
            own_id: None,
            spawner: Arc::new(Broken),
        };
        let out = peers.tear_off(browse(), None);
        assert!(matches!(out, Err(e) if e.contains("no exe")));
        let _ = Instant::now();
    }

    #[cfg(unix)]
    #[test]
    fn the_registry_is_private_to_the_user() {
        use std::os::unix::fs::PermissionsExt;
        let dir = scratch("perm");
        let w = window(&dir, Transport::native());
        let mode = |p: &Path| std::fs::metadata(p).map(|m| m.permissions().mode() & 0o777);
        assert_eq!(mode(&registry_dir(&dir)).ok(), Some(0o700));
        let file = registry_dir(&dir).join(format!("{}.json", w.ipc.id()));
        assert_eq!(mode(&file).ok(), Some(0o600));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
