//! Background jobs for the UI.
//!
//! The UI thread never makes a network call or a system call that can block.
//! It sends a [`Request`] to a worker thread and reads the [`Response`] later
//! with `try_recv()`. Two lanes keep a slow server from holding up the local
//! daemon card. Tests use the inline mode: the job runs in the caller and the
//! result is ready at once, so headless tests stay deterministic.

use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender, channel};

use fd_client::{
    Backend, CleanupGroup, ClientError, DiskPressureSnapshot, DuEntry, FsEntry, NodeInfo,
    TrashJobResponse,
};
use rune::Waker;

use crate::config::LocalSettings;
use crate::daemon::{DaemonCtl, Outcome};
use crate::local::{self, Action, LocalStatus};

/// Tells the UI which view a result belongs to, so a late answer for a view that is gone is dropped.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Ticket {
    /// Bumped each time the user switches server or node.
    pub generation: u64,
    pub node: String,
    pub path: String,
}

pub enum Job {
    Nodes {
        backend: Arc<dyn Backend>,
    },
    List {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
    },
    Du {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
    },
    Pressure {
        backend: Arc<dyn Backend>,
        ticket: Ticket,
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
    Local {
        action: Action,
        ctl: DaemonCtl,
        settings: LocalSettings,
        name: String,
    },
}

pub struct Request {
    pub generation: u64,
    /// The tab that asked. Its answer goes back to the same tab.
    pub view: u64,
    pub job: Job,
}

pub enum Payload {
    Nodes(Result<Vec<NodeInfo>, ClientError>),
    List(Ticket, Result<Vec<FsEntry>, ClientError>),
    Du(Ticket, Result<Vec<DuEntry>, ClientError>),
    Pressure(Ticket, Result<DiskPressureSnapshot, ClientError>),
    Cleanup(Ticket, Result<Vec<CleanupGroup>, ClientError>),
    Approve(Ticket, Vec<String>, Result<TrashJobResponse, ClientError>),
    Local(LocalStatus, Option<Outcome>),
}

pub struct Response {
    /// The generation of the request. `Local` answers carry 0 and are never stale.
    pub generation: u64,
    /// The tab that asked.
    pub view: u64,
    pub payload: Payload,
}

/// Runs one job to its end. Blocks for as long as the network or system call takes.
pub fn execute(req: Request) -> Response {
    let Request {
        generation,
        view,
        job,
    } = req;
    let payload = match job {
        Job::Nodes { backend } => Payload::Nodes(backend.list_nodes()),
        Job::List { backend, ticket } => {
            let r = backend.list_dir(&ticket.node, &ticket.path);
            Payload::List(ticket, r)
        }
        Job::Du { backend, ticket } => {
            let r = backend.du(&ticket.node, &ticket.path);
            Payload::Du(ticket, r)
        }
        Job::Pressure { backend, ticket } => {
            let r = backend.disk_pressure(&ticket.node);
            Payload::Pressure(ticket, r)
        }
        Job::Cleanup { backend, ticket } => {
            let r = backend.cleanup_candidates(&ticket.node);
            Payload::Cleanup(ticket, r)
        }
        Job::Approve {
            backend,
            ticket,
            paths,
        } => {
            let r = backend.approve_trash(&ticket.node, &paths);
            Payload::Approve(ticket, paths, r)
        }
        Job::Local {
            action,
            ctl,
            settings,
            name,
        } => {
            let (status, outcome) = local::run(action, &ctl, &settings, &name);
            Payload::Local(status, outcome)
        }
    };
    Response {
        generation,
        view,
        payload,
    }
}

enum Lane {
    Net,
    Local,
}

fn lane_of(job: &Job) -> Lane {
    match job {
        Job::Local { .. } => Lane::Local,
        _ => Lane::Net,
    }
}

enum Mode {
    Inline,
    Threaded {
        net: Sender<Request>,
        local: Sender<Request>,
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
                let resp = execute(req);
                if results.send(resp).is_err() {
                    break;
                }
                let wake = match waker.lock() {
                    Ok(g) => g.clone(),
                    Err(p) => p.into_inner().clone(),
                };
                if let Some(wake) = wake {
                    wake();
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
        let local = spawn_lane("local", results_tx.clone(), waker.clone());
        let mode = match (net, local) {
            (Some(net), Some(local)) => Mode::Threaded { net, local },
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
                let _ = self.results_tx.send(execute(req));
            }
            Mode::Threaded { net, local } => {
                let lane = match lane_of(&req.job) {
                    Lane::Net => net,
                    Lane::Local => local,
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
