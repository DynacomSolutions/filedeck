//! Background jobs for the UI.
//!
//! The UI thread never makes a network call or a system call that can block.
//! It sends a [`Request`] to a worker thread and reads the [`Response`] later
//! with `try_recv()`. Separate lanes keep a slow server from holding up the files of this
//! device. Tests use the inline mode: the job runs in the caller and the
//! result is ready at once, so headless tests stay deterministic.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};

use fd_client::{
    AdminAccountsResponse, AuthMe, Backend, CleanupGroup, ClientError, DiskHistory,
    DiskPressureSnapshot, DuEntry, EntryProps, FsEntry, GitInfo, LoginResult, MountInfo, NodeInfo,
    OpsJobStatus, PermsChange, PermsResult, SizeJobProgress, SizeJobResult, SizeJobView,
    TrashJobResponse,
};
use rune::Waker;

use crate::state::DecodedPreview;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
use crate::updater::{Stage, UpdateInfo, Updater};

/// Tells the UI which view a result belongs to, so a late answer for a view that is gone is dropped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ticket {
    /// Bumped each time the user switches server or node.
    pub generation: u64,
    pub node: String,
    pub path: String,
}

pub enum Job {
    ScanQr {
        serial: u64,
        file: rune::FileHandle,
        cancel: Arc<AtomicBool>,
    },
    Nodes {
        backend: Arc<dyn Backend>,
    },
    /// The nodes of a saved server, for the sidebar. They belong to no tab.
    ServerNodes {
        server: String,
        backend: Arc<dyn Backend>,
    },
    /// Current session / auth status for a saved server (`GET /api/auth/me`).
    AuthMe {
        server: String,
        backend: Arc<dyn Backend>,
    },
    /// Sign in with a FileDeck username and password (`POST /api/auth/login`).
    Login {
        server: String,
        backend: Arc<dyn Backend>,
        username: String,
        password: String,
    },
    /// Sign out the current session (`POST /api/auth/logout`).
    Logout {
        server: String,
        backend: Arc<dyn Backend>,
    },
    /// List accounts available for admin View-as (`GET /api/admin/accounts`).
    AdminAccounts {
        server: String,
        backend: Arc<dyn Backend>,
    },
    Mounts {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
    },
    DiskHistory {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
        mount: String,
    },
    /// The disks of this device, for the usage bar of the sidebar. They belong to no tab.
    DeviceMounts {
        backend: Arc<dyn Backend>,
    },
    List {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
    },
    Du {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
        /// Set by the tab when the walk is no longer wanted: a queued walk then never starts.
        cancel: Arc<AtomicBool>,
    },
    Pressure {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
    },
    /// The grouped storage data of a hub, for the Storage view. It belongs to no tab.
    Groups {
        backend: Arc<dyn Backend>,
        server: String,
        node: Option<String>,
        request_id: u64,
    },
    Cleanup {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
    },
    Approve {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
        paths: Vec<String>,
    },
    CleanupJobPoll {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
        id: String,
    },
    PreviewRead {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
        max_bytes: usize,
    },
    EntryProps {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
    },
    GitInfo {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
    },
    SetPerms {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
        change: PermsChange,
    },
    SizeJobStart {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
        fresh: bool,
    },
    SizeJobRestore {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
    },
    SizeJobPoll {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
        id: String,
    },
    SizeJobCancel {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
        id: String,
    },
    LocalSizeCalc {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
        cancel: Arc<AtomicBool>,
    },
    /// Asks the releases for a newer desktop app. It belongs to no tab.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    UpdateCheck {
        updater: Arc<dyn Updater>,
        running: String,
    },
    /// Downloads, verifies and installs a release. It runs in a lane of its own.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    UpdateInstall {
        updater: Arc<dyn Updater>,
        info: UpdateInfo,
    },
}

pub struct Request {
    pub generation: u64,
    /// The tab that asked. Its answer goes back to the same tab.
    pub view: u64,
    pub job: Job,
}

pub enum Payload {
    ScanQr(u64, Result<fd_client::share_link::ShareLink, String>),
    Nodes(Result<Vec<NodeInfo>, ClientError>),
    ServerNodes(String, Result<Vec<NodeInfo>, ClientError>),
    AuthMe(String, Result<AuthMe, ClientError>),
    Login(String, Result<LoginResult, ClientError>),
    Logout(String, Result<(), ClientError>),
    AdminAccounts(String, Result<AdminAccountsResponse, ClientError>),
    Mounts(Ticket, Result<Vec<MountInfo>, ClientError>),
    DiskHistory(Ticket, String, Result<DiskHistory, ClientError>),
    DeviceMounts(Result<Vec<MountInfo>, ClientError>),
    /// The sizes of a running walk so far. The final list arrives as [`Payload::Du`].
    DuPart(Ticket, Vec<DuEntry>),
    List(Ticket, Result<Vec<FsEntry>, ClientError>),
    Du(Ticket, Result<Vec<DuEntry>, ClientError>),
    Pressure(Ticket, Result<DiskPressureSnapshot, ClientError>),
    /// The groups of a hub: the server id, the node asked for, the request id, the answer.
    Groups(
        String,
        Option<String>,
        u64,
        Result<fd_client::groups::GroupsResult, ClientError>,
    ),
    Cleanup(Ticket, Result<Vec<CleanupGroup>, ClientError>),
    Approve(Ticket, Vec<String>, Result<TrashJobResponse, ClientError>),
    CleanupJob(Ticket, Result<OpsJobStatus, ClientError>),
    PreviewRead(Ticket, Box<Result<DecodedPreview, ClientError>>),
    EntryProps(Ticket, Result<EntryProps, ClientError>),
    GitInfo(Ticket, Box<Result<GitInfo, ClientError>>),
    SetPerms(Ticket, Result<PermsResult, ClientError>),
    SizeJob(Ticket, Result<SizeJobView, ClientError>),
    SizeJobRestored(Ticket, Result<Option<SizeJobView>, ClientError>),
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    UpdateChecked(Result<Option<UpdateInfo>, String>),
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    UpdateStage(Stage),
    /// The install ended. `Ok` means the new app is ready and this one must quit.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    UpdateDone(Result<(), String>),
}

pub struct Response {
    /// The generation of the request.
    pub generation: u64,
    /// The tab that asked.
    pub view: u64,
    pub payload: Payload,
}

/// Runs one job and hands every answer to `sink`. Most jobs give one answer. A size walk
/// gives its partial lists first, and the final list last.
pub fn execute_into(req: Request, sink: &mut dyn FnMut(Response)) {
    let Request {
        generation,
        view,
        job,
    } = req;
    let mut give = |payload: Payload| {
        sink(Response {
            generation,
            view,
            payload,
        });
    };
    match job {
        Job::ScanQr {
            serial,
            file,
            cancel,
        } => give(Payload::ScanQr(
            serial,
            crate::share_qr::scan_file(file, cancel),
        )),
        Job::Nodes { backend } => give(Payload::Nodes(backend.list_nodes())),
        Job::ServerNodes { server, backend } => {
            give(Payload::ServerNodes(server, backend.list_nodes()));
        }
        Job::AuthMe { server, backend } => {
            give(Payload::AuthMe(server, backend.auth_me()));
        }
        Job::Login {
            server,
            backend,
            username,
            password,
        } => {
            give(Payload::Login(server, backend.login(&username, &password)));
        }
        Job::Logout { server, backend } => {
            give(Payload::Logout(server, backend.logout()));
        }
        Job::AdminAccounts { server, backend } => {
            give(Payload::AdminAccounts(
                server,
                backend.list_admin_accounts(),
            ));
        }
        Job::DeviceMounts { backend } => give(Payload::DeviceMounts(backend.mounts(""))),
        Job::Mounts { backend, ticket } => {
            let r = backend.mounts(&ticket.node);
            give(Payload::Mounts(ticket, r));
        }
        Job::DiskHistory {
            backend,
            ticket,
            mount,
        } => {
            let result = backend.disk_history(&ticket.node, &mount);
            give(Payload::DiskHistory(ticket, mount, result));
        }
        Job::List { backend, ticket } => {
            let r = backend.list_dir(&ticket.node, &ticket.path);
            give(Payload::List(ticket, r));
        }
        Job::Du {
            backend,
            ticket,
            cancel,
        } => {
            let t = ticket.clone();
            let r =
                backend.du_stream_with(&ticket.node, &ticket.path, &cancel, &mut |rows, done| {
                    if done {
                        give(Payload::Du(t.clone(), Ok(rows)));
                    } else {
                        give(Payload::DuPart(t.clone(), rows));
                    }
                });
            if let Err(e) = r {
                give(Payload::Du(ticket, Err(e)));
            }
        }
        Job::Pressure { backend, ticket } => {
            let r = backend.disk_pressure(&ticket.node);
            give(Payload::Pressure(ticket, r));
        }
        Job::Groups {
            backend,
            server,
            node,
            request_id,
        } => {
            let r = backend.groups(node.as_deref());
            give(Payload::Groups(server, node, request_id, r));
        }
        Job::Cleanup { backend, ticket } => {
            let r = backend.cleanup_candidates(&ticket.node);
            give(Payload::Cleanup(ticket, r));
        }
        Job::Approve {
            backend,
            ticket,
            paths,
        } => {
            let r = backend.approve_trash(&ticket.node, &paths);
            give(Payload::Approve(ticket, paths, r));
        }
        Job::CleanupJobPoll {
            backend,
            ticket,
            id,
        } => {
            let r = backend.get_ops_job(&id);
            give(Payload::CleanupJob(ticket, r));
        }
        Job::PreviewRead {
            backend,
            ticket,
            max_bytes,
        } => {
            let name = ticket.path.rsplit('/').next().unwrap_or(&ticket.path);
            let r = backend
                .read_file_range(&ticket.node, &ticket.path, max_bytes)
                .map(|read| DecodedPreview::decode(name, read));
            give(Payload::PreviewRead(ticket, Box::new(r)));
        }
        Job::EntryProps { backend, ticket } => {
            let r = backend.entry_props(&ticket.node, &ticket.path);
            give(Payload::EntryProps(ticket, r));
        }
        Job::GitInfo { backend, ticket } => {
            let r = backend.git_info(&ticket.node, &ticket.path);
            give(Payload::GitInfo(ticket, Box::new(r)));
        }
        Job::SetPerms {
            backend,
            ticket,
            change,
        } => {
            let r = backend.set_perms(&ticket.node, &change);
            give(Payload::SetPerms(ticket, r));
        }
        Job::SizeJobStart {
            backend,
            ticket,
            fresh,
        } => {
            let r = backend.start_size_job(&ticket.node, &ticket.path, fresh);
            give(Payload::SizeJob(ticket, r));
        }
        Job::SizeJobRestore { backend, ticket } => {
            let r = backend.list_size_jobs(&ticket.node).map(|jobs| {
                jobs.into_iter()
                    .find(|job| job.matches_path(&ticket.path) && job.is_live())
            });
            give(Payload::SizeJobRestored(ticket, r));
        }
        Job::SizeJobPoll {
            backend,
            ticket,
            id,
        } => {
            let r = backend.get_size_job(&ticket.node, &id);
            give(Payload::SizeJob(ticket, r));
        }
        Job::SizeJobCancel {
            backend,
            ticket,
            id,
        } => {
            let r = backend.cancel_size_job(&ticket.node, &id);
            give(Payload::SizeJob(ticket, r));
        }
        Job::LocalSizeCalc {
            backend,
            ticket,
            cancel,
        } => {
            let t = ticket.clone();
            let id = format!("local-size-{}", ticket.generation);
            let mut last_rows = Vec::new();
            let r =
                backend.du_stream_with(&ticket.node, &ticket.path, &cancel, &mut |rows, done| {
                    last_rows = rows;
                    let summary = summarise_du_rows(&ticket.path, &last_rows);
                    let canceled = cancel.load(Ordering::SeqCst);
                    let state = if canceled {
                        "canceled"
                    } else if done {
                        "done"
                    } else {
                        "running"
                    };
                    let view = SizeJobView {
                        id: id.clone(),
                        kind: "size".to_owned(),
                        state: state.to_owned(),
                        path: Some(ticket.path.clone()),
                        requested_path: Some(ticket.path.clone()),
                        cancelable: true,
                        progress: SizeJobProgress {
                            bytes: summary.bytes,
                            entries: summary.files + summary.dirs,
                        },
                        result: (done && !canceled).then_some(summary),
                        error: None,
                    };
                    give(Payload::SizeJob(t.clone(), Ok(view)));
                });
            if let Err(e) = r {
                give(Payload::SizeJob(ticket, Err(e)));
            }
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        Job::UpdateCheck { updater, running } => {
            give(Payload::UpdateChecked(updater.check(&running)));
        }
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        Job::UpdateInstall { updater, info } => {
            let r = updater.install(&info, &mut |stage| give(Payload::UpdateStage(stage)));
            give(Payload::UpdateDone(r));
        }
    }
}

enum Lane {
    Net,
    /// Remote side-panel and size-job polling calls, kept off the browsing lane.
    NetJobs,
    Local,
    /// Local preview decoding, Git inspection and metadata calls, kept off local folder listing.
    LocalMeta,
    /// A download of an app update can run for minutes, so it has a lane of its own.
    #[cfg_attr(any(target_os = "android", target_os = "ios"), allow(dead_code))]
    Update,
    /// Size walks of this device. They can run for minutes, so they have a lane of their own.
    Scan,
}

fn lane_of(job: &Job) -> Lane {
    match job {
        Job::ScanQr { .. } => Lane::LocalMeta,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        Job::UpdateCheck { .. } | Job::UpdateInstall { .. } => Lane::Update,
        Job::Du { backend, .. } | Job::LocalSizeCalc { backend, .. } if backend.is_local() => {
            Lane::Scan
        }
        Job::PreviewRead { backend, .. }
        | Job::EntryProps { backend, .. }
        | Job::GitInfo { backend, .. }
        | Job::SetPerms { backend, .. }
            if backend.is_local() =>
        {
            Lane::LocalMeta
        }
        Job::List { backend, .. }
        | Job::Mounts { backend, .. }
        | Job::DeviceMounts { backend }
        | Job::Cleanup { backend, .. }
        | Job::Approve { backend, .. }
        | Job::Pressure { backend, .. }
        | Job::Nodes { backend }
            if backend.is_local() =>
        {
            Lane::Local
        }
        Job::SizeJobStart { .. }
        | Job::SizeJobRestore { .. }
        | Job::SizeJobPoll { .. }
        | Job::SizeJobCancel { .. }
        | Job::CleanupJobPoll { .. }
        | Job::PreviewRead { .. }
        | Job::EntryProps { .. }
        | Job::GitInfo { .. }
        | Job::SetPerms { .. } => Lane::NetJobs,
        _ => Lane::Net,
    }
}

enum Mode {
    Inline,
    Threaded {
        net: Sender<Request>,
        net_jobs: Sender<Request>,
        local: Sender<Request>,
        local_meta: Sender<Request>,
        scan: Sender<Request>,
        /// Only a desktop starts it.
        update: Option<Sender<Request>>,
    },
}

/// Sends jobs away and hands results back.
pub struct Jobs {
    mode: Mode,
    results: Receiver<Response>,
    results_tx: Sender<Response>,
}

fn spawn_lane(
    name: &str,
    results: Sender<Response>,
    waker: Arc<std::sync::Mutex<Option<Waker>>>,
) -> Option<Sender<Request>> {
    let (tx, rx) = channel::<Request>();
    let built = std::thread::Builder::new()
        .name(format!("filedeck-{name}"))
        .spawn(move || {
            while let Ok(req) = rx.recv() {
                let mut open = true;
                execute_into(req, &mut |resp| {
                    if results.send(resp).is_err() {
                        open = false;
                        return;
                    }
                    let wake = match waker.lock() {
                        Ok(g) => g.clone(),
                        Err(p) => p.into_inner().clone(),
                    };
                    if let Some(wake) = wake {
                        wake();
                    }
                });
                if !open {
                    break;
                }
            }
        });
    built.ok().map(|_| tx)
}

impl Jobs {
    /// Runs every job in the caller. For tests and the demo.
    pub fn inline() -> Self {
        let (results_tx, results) = channel();
        Self {
            mode: Mode::Inline,
            results,
            results_tx,
        }
    }

    /// Starts the worker threads. `waker` is set later, once the UI gives one.
    pub fn threaded() -> (Self, Arc<std::sync::Mutex<Option<Waker>>>) {
        let (results_tx, results) = channel();
        let waker: Arc<std::sync::Mutex<Option<Waker>>> = Arc::new(std::sync::Mutex::new(None));
        let net = spawn_lane("net", results_tx.clone(), waker.clone());
        let net_jobs = spawn_lane("net-jobs", results_tx.clone(), waker.clone());
        let local = spawn_lane("local", results_tx.clone(), waker.clone());
        let local_meta = spawn_lane("local-meta", results_tx.clone(), waker.clone());
        let scan = spawn_lane("scan", results_tx.clone(), waker.clone());
        let update = if cfg!(any(target_os = "android", target_os = "ios")) {
            None
        } else {
            spawn_lane("update", results_tx.clone(), waker.clone())
        };
        let mode = match (net, net_jobs, local, local_meta, scan) {
            (Some(net), Some(net_jobs), Some(local), Some(local_meta), Some(scan)) => {
                Mode::Threaded {
                    net,
                    net_jobs,
                    local,
                    local_meta,
                    scan,
                    update,
                }
            }
            // no thread could start: stay usable and run in the caller
            _ => Mode::Inline,
        };
        (
            Self {
                mode,
                results,
                results_tx,
            },
            waker,
        )
    }

    pub fn is_inline(&self) -> bool {
        matches!(self.mode, Mode::Inline)
    }

    /// Queues a job. In inline mode the result is ready for `try_next` when this returns.
    pub fn send(&self, req: Request) {
        match &self.mode {
            Mode::Inline => {
                let tx = &self.results_tx;
                execute_into(req, &mut |resp| {
                    let _ = tx.send(resp);
                });
            }
            Mode::Threaded {
                net,
                net_jobs,
                local,
                local_meta,
                scan,
                update,
            } => {
                let lane = match lane_of(&req.job) {
                    Lane::Net => net,
                    Lane::NetJobs => net_jobs,
                    Lane::Local => local,
                    Lane::LocalMeta => local_meta,
                    Lane::Scan => scan,
                    Lane::Update => update.as_ref().unwrap_or(net),
                };
                let _ = lane.send(req);
            }
        }
    }

    /// The next finished job, without waiting.
    pub fn try_next(&self) -> Option<Response> {
        self.results.try_recv().ok()
    }
}

fn summarise_du_rows(path: &str, rows: &[DuEntry]) -> SizeJobResult {
    let norm = path.trim_end_matches('/');
    if let Some(exact) = rows.iter().find(|r| r.path.trim_end_matches('/') == norm) {
        return SizeJobResult {
            bytes: exact.bytes,
            disk_bytes: exact.disk_bytes,
            files: exact.files,
            dirs: exact.dirs,
            symlinks: 0,
            truncated: exact.stale,
            mounts_skipped: 0,
            errors: 0,
        };
    }
    let mut out = SizeJobResult::default();
    for row in rows {
        out.bytes = out.bytes.saturating_add(row.bytes);
        out.disk_bytes = out.disk_bytes.saturating_add(row.disk_bytes);
        out.files = out.files.saturating_add(row.files);
        out.dirs = out.dirs.saturating_add(row.dirs);
        out.truncated |= row.stale;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use fd_client::MockBackend;
    use std::time::{Duration, Instant};

    fn ticket() -> Ticket {
        Ticket {
            generation: 1,
            node: "node-a".into(),
            path: "/".into(),
        }
    }

    #[test]
    fn inline_jobs_finish_before_send_returns() {
        let jobs = Jobs::inline();
        jobs.send(Request {
            generation: 1,
            view: 1,
            job: Job::List {
                backend: Arc::new(MockBackend::sample()),
                ticket: ticket(),
            },
        });
        let got = jobs.try_next();
        assert!(matches!(
            got.map(|r| r.payload),
            Some(Payload::List(_, Ok(entries))) if entries.len() == 2
        ));
        assert!(jobs.try_next().is_none());
    }

    #[test]
    fn threaded_jobs_answer_through_the_channel_and_wake_the_ui() {
        let (jobs, waker) = Jobs::threaded();
        assert!(!jobs.is_inline());
        let woken = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counter = woken.clone();
        if let Ok(mut slot) = waker.lock() {
            *slot = Some(Arc::new(move || {
                counter.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            }));
        }
        jobs.send(Request {
            generation: 7,
            view: 3,
            job: Job::Nodes {
                backend: Arc::new(MockBackend::sample()),
            },
        });
        let start = Instant::now();
        let got = loop {
            if let Some(r) = jobs.try_next() {
                break Some(r);
            }
            if start.elapsed() > Duration::from_secs(5) {
                break None;
            }
            std::thread::sleep(Duration::from_millis(5));
        };
        let got = got.map(|r| (r.generation, r.payload));
        assert!(matches!(
            got,
            Some((7, Payload::Nodes(Ok(nodes)))) if nodes.len() == 2
        ));
        assert!(woken.load(std::sync::atomic::Ordering::SeqCst) >= 1);
    }

    #[test]
    fn try_next_never_blocks_when_nothing_is_ready() {
        let (jobs, _) = Jobs::threaded();
        let start = Instant::now();
        assert!(jobs.try_next().is_none());
        assert!(start.elapsed() < Duration::from_millis(100));
    }
}
