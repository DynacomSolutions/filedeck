//! What a change watcher needs from the store: the pending folders (durable, so a restart keeps them), the re-read of one changed folder,
//! the saved event ids of a replayable watcher, and the "vouched" test that lets `du` answer from the stored rows at once.
//!
//! A folder is vouched for only when ALL hold (the TS rule, `size-store.ts` `vouches`):
//!  1. this process is the writer;
//!  2. the watcher covers the folder, holds no change for it (`quiet`), and no change is being applied (`taken`) or walked (an active walk);
//!  3. the folder is still the stored one: inode, device and mtime match a fresh `lstat`;
//!  4. a full walk that began at or after the watcher became ready, ended cleanly and was on the same device validates the folder or an
//!     ancestor (`validated`), and began after every stale mark on the folder, above it or below it;
//!  5. nothing is pending or dirty on the folder, below it or above it, and no row of the chain or the subtree is untrusted.

use std::collections::HashSet;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};

use rusqlite::types::Value;
use rusqlite::{Connection, params, params_from_iter};

use crate::error::StoreError;
use crate::store::{Store, now_ms};
use crate::vpath::{below, overlaps, parent_of, resolve_read};
use crate::walk::{Ctl, Mode};

/// A pending row that only remembers its last run (the TS store's `PENDING_IDLE`).
pub const PENDING_IDLE: i64 = 9_007_199_254_740_991;
const PENDING_LIVE: i64 = 8_640_000_000_000_000;
/// Rows one backlog step changes.
const BATCH: i64 = 10_000;

/// What the store asks of a change watcher.
pub trait WatchView: Send + Sync {
    /// the watcher keeps the stored sizes of this folder current
    fn covers(&self, virtual_path: &str) -> bool;
    /// no change of the folder, of a folder above it or of anything below it waits in the watcher
    fn quiet(&self, virtual_path: &str) -> bool;
    /// rows older than this (ms) were not watched all their life; `i64::MAX` while the watcher is not ready
    fn watched_since(&self) -> i64;
    /// the oldest writer epoch whose validations count; `None` = this process's own first epoch
    fn chain_min(&self) -> Option<i64>;
}

/// One folder that changed.
#[derive(Debug, Clone)]
pub struct PendingItem {
    pub path: String,
    pub due_at: i64,
    /// a write that is still going on: the folder is re-read at most every `modify_ms`
    pub modify: bool,
}

/// What a replayable watcher saved for one volume.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SavedId {
    pub volume: String,
    pub uuid: String,
    pub event_id: u64,
    /// when it was saved, ms since the epoch (set by the store when it writes; read back by `saved_ids`)
    pub at: i64,
}

#[derive(Default)]
pub(crate) struct Taken {
    pub set: HashSet<String>,
    pub walks: Vec<(u64, String)>,
    pub next: u64,
    pub last_prune: i64,
}

pub(crate) struct WatchState {
    pub view: RwLock<Option<Arc<dyn WatchView>>>,
    pub taken: Mutex<Taken>,
    pub first_epoch: AtomicI64,
}

impl Default for WatchState {
    fn default() -> Self {
        Self {
            view: RwLock::new(None),
            taken: Mutex::new(Taken::default()),
            first_epoch: AtomicI64::new(0),
        }
    }
}

/// An active walk or re-read: the folder counts as busy until it is dropped.
pub(crate) struct ActiveWalk<'a> {
    store: &'a Store,
    id: u64,
}

impl Drop for ActiveWalk<'_> {
    fn drop(&mut self) {
        let mut t = lock(&self.store.watch_state.taken);
        t.walks.retain(|(i, _)| *i != self.id);
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn marks(n: usize) -> String {
    vec!["?"; n].join(",")
}

fn chain_of(virtual_path: &str) -> Vec<String> {
    let mut chain = Vec::new();
    let mut a = virtual_path.to_owned();
    while !a.is_empty() {
        chain.push(a.clone());
        a = parent_of(&a);
    }
    chain
}

impl Store {
    /// Set by the agent when a change watcher runs.
    pub fn set_watch(&self, view: Arc<dyn WatchView>) {
        if let Ok(mut v) = self.watch_state.view.write() {
            *v = Some(view);
        }
        self.watch_state
            .first_epoch
            .store(self.epoch(), Ordering::SeqCst);
    }

    pub fn watch_view(&self) -> Option<Arc<dyn WatchView>> {
        self.watch_state.view.read().ok().and_then(|v| v.clone())
    }

    /// The watcher keeps the stored sizes of `virtual_path` current.
    pub fn covers(&self, virtual_path: &str) -> bool {
        self.watch_view().is_some_and(|v| v.covers(virtual_path))
    }

    pub fn missed_coverage(&self, path: &str, scanned_at: i64) -> bool {
        self.watch_view().is_some_and(|v| {
            let since = v.watched_since();
            since != i64::MAX && scanned_at < since && v.covers(path)
        })
    }

    /// Rows older than this were not watched all their life.
    pub(crate) fn ready_at(&self) -> i64 {
        self.watch_view().map_or(i64::MAX, |v| v.watched_since())
    }

    pub(crate) fn begin_walk(&self, virtual_path: &str) -> ActiveWalk<'_> {
        let mut t = lock(&self.watch_state.taken);
        t.next += 1;
        let id = t.next;
        t.walks.push((id, virtual_path.to_owned()));
        ActiveWalk { store: self, id }
    }

    // ---- pending folders ----

    /// Remember changed folders on disk, and the event ids the watcher has handled up to them, in one transaction. A folder already
    /// waiting keeps its earlier due time; a `modify` event waits until `modify_ms` after the folder's last run.
    pub fn note_pending(
        &self,
        items: &[PendingItem],
        modify_ms: i64,
        ids: &[SavedId],
    ) -> Result<(), StoreError> {
        let w = self.writer_conn();
        w.execute_batch("BEGIN IMMEDIATE")?;
        let r: rusqlite::Result<()> = (|| {
            {
                let mut st = w.prepare_cached(
                    "INSERT INTO pending (path, due_at) VALUES (?1, ?2) ON CONFLICT(path) DO UPDATE SET due_at = CASE WHEN due_at = ?3 THEN excluded.due_at ELSE MIN(due_at, excluded.due_at) END",
                )?;
                for i in items.iter().filter(|i| !i.modify) {
                    st.execute(params![i.path, i.due_at, PENDING_IDLE])?;
                }
            }
            {
                // a modify event on a folder that ran lately waits for last_run + modify_ms (the SELECT is the new row's due time)
                let mut st = w.prepare_cached(
                    "INSERT INTO pending (path, due_at) SELECT ?1, MAX(?2, COALESCE((SELECT last_run FROM pending WHERE path = ?1), 0) + ?3) WHERE true ON CONFLICT(path) DO UPDATE SET due_at = CASE WHEN due_at = ?4 THEN excluded.due_at ELSE MIN(due_at, excluded.due_at) END",
                )?;
                for i in items.iter().filter(|i| i.modify) {
                    st.execute(params![i.path, i.due_at, modify_ms, PENDING_IDLE])?;
                }
            }
            save_ids(&w, ids)
        })();
        finish(&w, r)
    }

    /// Save the event ids of a replayable watcher, with no folder to note.
    pub fn save_ids(&self, ids: &[SavedId]) -> Result<(), StoreError> {
        let w = self.writer_conn();
        w.execute_batch("BEGIN IMMEDIATE")?;
        let r = save_ids(&w, ids);
        finish(&w, r)
    }

    /// What a replayable watcher saved: one row per volume.
    pub fn saved_ids(&self) -> Result<Vec<SavedId>, StoreError> {
        self.read(|c| {
            let mut st =
                c.prepare("SELECT volume, uuid, event_id, at FROM fd_watch ORDER BY volume")?;
            let rows = st.query_map([], |r| {
                Ok(SavedId {
                    volume: r.get(0)?,
                    uuid: r.get(1)?,
                    event_id: u64::try_from(r.get::<_, i64>(2)?).unwrap_or(0),
                    at: r.get(3)?,
                })
            })?;
            rows.collect()
        })
    }

    /// Forget the saved id of a volume (it cannot be replayed any more).
    pub fn forget_id(&self, volume: &str) -> Result<(), StoreError> {
        let w = self.writer_conn();
        w.execute("DELETE FROM fd_watch WHERE volume = ?", [volume])?;
        Ok(())
    }

    pub fn meta(&self, key: &str) -> Result<Option<i64>, StoreError> {
        self.read(|c| {
            c.query_row(
                "SELECT value FROM fd_watch_meta WHERE key = ?",
                [key],
                |r| r.get(0),
            )
            .map(Some)
            .or_else(|e| match e {
                rusqlite::Error::QueryReturnedNoRows => Ok(None),
                e => Err(e),
            })
        })
    }

    pub fn set_meta(&self, key: &str, value: i64) -> Result<(), StoreError> {
        let w = self.writer_conn();
        w.execute(
            "INSERT INTO fd_watch_meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2",
            params![key, value],
        )?;
        Ok(())
    }

    /// How many folders wait to be read again.
    pub fn pending_count(&self) -> i64 {
        self.read(|c| {
            c.query_row(
                "SELECT COUNT(*) FROM pending WHERE due_at < ?",
                [PENDING_LIVE],
                |r| r.get(0),
            )
        })
        .unwrap_or(0)
    }

    /// The earliest due time of a waiting folder (`None` when nothing waits).
    pub fn next_due(&self) -> Result<Option<i64>, StoreError> {
        self.read(|c| {
            c.query_row(
                "SELECT MIN(due_at) FROM pending WHERE due_at < ?",
                [PENDING_LIVE],
                |r| r.get::<_, Option<i64>>(0),
            )
        })
    }

    /// Up to `limit` folders whose due time has come, oldest first; they are marked run at `now` and not returned again until noted again.
    /// `None` when the oldest due time is more than 10 x `modify_ms` ago (the backlog would take too long to apply): the pending folders are
    /// then marked dirty one by one and dropped; no watched tree is marked, only what changed is re-read on its next access.
    pub fn take_due(
        &self,
        now: i64,
        limit: i64,
        modify_ms: i64,
        settle_ms: i64,
    ) -> Result<Option<Vec<String>>, StoreError> {
        let far = now + modify_ms + settle_ms;
        let oldest: Option<i64> = self.read(|c| {
            c.query_row("SELECT MIN(due_at) FROM pending", [], |r| {
                r.get::<_, Option<i64>>(0)
            })
        })?;
        if let Some(o) = oldest
            && o < PENDING_IDLE
            && o < now - 10 * modify_ms
        {
            self.stale_backlog(now)?;
            return Ok(None);
        }
        let mut got: Vec<String> = self.read(|c| {
            let mut st = c.prepare_cached(
                "SELECT path FROM pending WHERE due_at <= ? ORDER BY due_at LIMIT ?",
            )?;
            st.query_map(params![now, limit], |r| r.get(0))?.collect()
        })?;
        let room = limit - i64::try_from(got.len()).unwrap_or(limit);
        if room > 0 {
            // due times far in the future (the clock stepped back) count as due
            let idle: Vec<String> = self.read(|c| {
                let mut st = c.prepare_cached(
                    "SELECT path FROM pending WHERE due_at > ? AND due_at < ? LIMIT ?",
                )?;
                st.query_map(params![far, PENDING_IDLE, room], |r| r.get(0))?
                    .collect()
            })?;
            got.extend(idle);
        }
        if got.is_empty() {
            return Ok(Some(got));
        }
        // from here until note_ran the change is being applied: `vouches` must not vouch for these folders
        lock(&self.watch_state.taken)
            .set
            .extend(got.iter().cloned());
        let ran = now.max(now_ms());
        {
            let w = self.writer_conn();
            w.execute_batch("BEGIN IMMEDIATE")?;
            let r: rusqlite::Result<()> = (|| {
                // `taker` = the run time: it equals last_run, so the trigger of an older version's take leaves no dirty mark
                let mut st = w.prepare_cached(
                    "UPDATE pending SET last_run = ?, due_at = ?, taker = ? WHERE path = ?",
                )?;
                for p in &got {
                    st.execute(params![ran, PENDING_IDLE, ran, p])?;
                }
                Ok(())
            })();
            finish(&w, r)?;
        }
        // idle rows only remember the last run: drop them once it is older than the modify interval, one bounded batch per call
        let prune = {
            let mut t = lock(&self.watch_state.taken);
            let go = ran - t.last_prune > 1000;
            if go {
                t.last_prune = ran;
            }
            go
        };
        if prune {
            let w = self.writer_conn();
            w.execute(
                "DELETE FROM pending WHERE path IN (SELECT path FROM pending WHERE due_at = ? AND taker IS NULL AND (last_run < ? OR last_run > ?) LIMIT ?)",
                params![PENDING_IDLE, ran - modify_ms, ran + modify_ms, BATCH],
            )?;
        }
        Ok(Some(got))
    }

    /// Re-reads ended at `ended_at`: a folder's last run is now its end, so a modify event waits `modify_ms` from the end of a slow run.
    /// `hold` also pushes a row that is waiting to ended_at + modify_ms.
    pub fn note_ran(&self, runs: &[(String, i64, bool)], modify_ms: i64) -> Result<(), StoreError> {
        {
            let mut t = lock(&self.watch_state.taken);
            for r in runs {
                t.set.remove(&r.0);
            }
        }
        if runs.is_empty() {
            return Ok(());
        }
        let w = self.writer_conn();
        w.execute_batch("BEGIN IMMEDIATE")?;
        let r: rusqlite::Result<()> = (|| {
            let mut st = w.prepare_cached(
                "INSERT INTO pending (path, due_at, last_run) VALUES (?1, ?2, ?3) ON CONFLICT(path) DO UPDATE SET last_run = ?3, taker = NULL, due_at = CASE WHEN ?4 AND due_at < ?2 THEN MAX(due_at, ?3 + ?5) ELSE due_at END",
            )?;
            for (p, ended, hold) in runs {
                st.execute(params![p, PENDING_IDLE, ended, i64::from(*hold), modify_ms])?;
            }
            Ok(())
        })();
        finish(&w, r)
    }

    /// Instead of applying a backlog that is too old: every pending folder gets a durable dirty mark in the same transaction that makes the
    /// pending row idle, a bounded batch at a time. A dirty folder is re-read by the next walk that reaches it, never reused, and `vouches`
    /// refuses it, its ancestors and everything above it until that walk ended cleanly.
    fn stale_backlog(&self, now: i64) -> Result<(), StoreError> {
        loop {
            let ps: Vec<String> = self.read(|c| {
                let mut st =
                    c.prepare_cached("SELECT path FROM pending WHERE due_at < ? LIMIT ?")?;
                st.query_map(params![PENDING_IDLE, BATCH], |r| r.get(0))?
                    .collect()
            })?;
            if ps.is_empty() {
                return Ok(());
            }
            let ran = now.max(now_ms());
            self.mark_dirty_with(&ps, |w| {
                let mut st = w.prepare_cached(
                    "UPDATE pending SET last_run = ?, due_at = ?, taker = NULL WHERE path = ?",
                )?;
                for p in &ps {
                    st.execute(params![ran, PENDING_IDLE, p])?;
                }
                Ok(())
            })?;
        }
    }

    /// The watcher lost events: nothing pending is worth keeping, the stale marks cover it.
    pub fn clear_pending(&self) -> Result<(), StoreError> {
        loop {
            let w = self.writer_conn();
            let n = w.execute(
                "DELETE FROM pending WHERE path IN (SELECT path FROM pending LIMIT ?)",
                [BATCH],
            )?;
            if n == 0 {
                return Ok(());
            }
        }
    }

    /// These folders changed and could not be applied one by one: their rows may be out of date. One transaction: the dirty mark of each
    /// stored folder (or, for a folder with no row, of its stored parent).
    pub fn mark_dirty(&self, paths: &[String]) -> Result<(), StoreError> {
        self.mark_dirty_with(paths, |_| Ok(()))
    }

    fn mark_dirty_with(
        &self,
        paths: &[String],
        also: impl FnOnce(&Connection) -> rusqlite::Result<()>,
    ) -> Result<(), StoreError> {
        let at = now_ms();
        let w = self.writer_conn();
        w.execute_batch("BEGIN IMMEDIATE")?;
        let r: rusqlite::Result<()> = (|| {
            {
                let mut st = w.prepare_cached(
                    "INSERT INTO dirty (path, at) SELECT path, ?3 FROM sizes WHERE path = CASE WHEN EXISTS (SELECT 1 FROM sizes WHERE path = ?1) THEN ?1 ELSE ?2 END ON CONFLICT(path) DO UPDATE SET at = MAX(at + 1, excluded.at)",
                )?;
                for p in paths {
                    st.execute(params![p, parent_of(p), at])?;
                }
            }
            also(&w)
        })();
        finish(&w, r)
    }

    /// A walk that was running when the process died wrote the folders it finished; what it had not finished keeps rows from before it. So the
    /// subtree is stale from just before the walk began. Pending rows that were taken and not noted are dirty. Called once, at start.
    pub fn recover(&self) -> Result<(), StoreError> {
        let walking: Vec<(String, i64)> = self.read(|c| {
            let mut st = c.prepare("SELECT path, started FROM walking")?;
            st.query_map([], |r| Ok((r.get(0)?, r.get::<_, i64>(1)?)))?
                .collect()
        })?;
        let taken: Vec<String> = self.read(|c| {
            let mut st = c.prepare("SELECT path FROM pending WHERE taker IS NOT NULL LIMIT ?")?;
            st.query_map([BATCH], |r| r.get(0))?.collect()
        })?;
        let at = self.next_at();
        for (p, started) in &walking {
            self.mark_stale(p, Some(at.min(started - 1)));
        }
        if !walking.is_empty() {
            let w = self.writer_conn();
            w.execute_batch("BEGIN IMMEDIATE")?;
            let r: rusqlite::Result<()> = (|| {
                w.execute("DELETE FROM walking", [])?;
                for (p, _) in &walking {
                    let (lo, hi) = below(p);
                    w.execute(
                        "DELETE FROM partial WHERE path = ? OR (path > ? AND path < ?)",
                        params![p, lo, hi],
                    )?;
                }
                Ok(())
            })();
            finish(&w, r)?;
        }
        if !taken.is_empty() {
            self.mark_dirty_with(&taken, |w| {
                w.execute(
                    "UPDATE pending SET taker = NULL WHERE taker IS NOT NULL",
                    [],
                )?;
                Ok(())
            })?;
        }
        Ok(())
    }

    // ---- re-reading one changed folder ----

    /// Which folder to re-read after a change of `virtual_path`: itself when it is stored; else its parent when that is stored;
    /// `None` when neither is stored (rows below it, if any, are marked stale). The caller holds the lock of that folder's parent.
    pub fn apply_target(&self, virtual_path: &str) -> Result<Option<String>, StoreError> {
        let v = resolve_read(&self.opts.root, virtual_path)?.virtual_path;
        if self.has(&v)? {
            return Ok(Some(v));
        }
        let p = parent_of(&v);
        if !p.is_empty() && self.has(&p)? {
            return Ok(Some(p));
        }
        // neither it nor its parent is stored, but rows below it may be (a folder validated alone): those are no longer vouched for
        let (lo, hi) = below(&v);
        let any = self.read(|c| {
            c.query_row(
                "SELECT 1 FROM sizes WHERE path > ? AND path < ? LIMIT 1",
                params![lo, hi],
                |_| Ok(()),
            )
            .map(|()| true)
            .or_else(|e| match e {
                rusqlite::Error::QueryReturnedNoRows => Ok(false),
                e => Err(e),
            })
        })?;
        if any {
            self.mark_stale(&v, None);
        }
        Ok(None)
    }

    /// Re-read one stored folder: its own counts are recomputed, new child folders are walked, vanished ones are dropped with their subtrees,
    /// and the difference is added to every ancestor. Other stored child folders are trusted. When the folder is gone, its parent is the
    /// folder to re-read next (`Some`), or, when that is not stored, its rows are deleted (`None`).
    pub fn apply_step(&self, v: &str, ctl: &Ctl) -> Result<Option<String>, StoreError> {
        if !self.is_writer() {
            return Err(StoreError::status(
                503,
                "another process holds the size store writer lease",
            ));
        }
        let r = resolve_read(&self.opts.root, v)?;
        match fs::metadata(&r.real) {
            Ok(st) if st.is_dir() => {
                self.walk_folder(&r.virtual_path, &r.real, &st, ctl, Mode::reread())?;
                Ok(None)
            }
            _ => {
                // The folder itself is gone: its parent's own counts change too, so re-read the parent when it is stored.
                let p = parent_of(&r.virtual_path);
                if !p.is_empty() && self.has(&p)? {
                    return Ok(Some(p));
                }
                self.delete_tree(&r.virtual_path)?;
                Ok(None)
            }
        }
    }

    /// Re-read the folder a change names, and climb while a folder is gone. Used by tests and by simple callers.
    pub fn apply_changed(&self, virtual_path: &str, ctl: &Ctl) -> Result<(), StoreError> {
        let Some(mut cur) = self.apply_target(virtual_path)? else {
            return Ok(());
        };
        while let Some(up) = self.apply_step(&cur, ctl)? {
            cur = up;
        }
        Ok(())
    }

    pub(crate) fn has(&self, p: &str) -> Result<bool, StoreError> {
        self.read(|c| {
            c.query_row("SELECT 1 FROM sizes WHERE path = ?", [p], |_| Ok(()))
                .map(|()| true)
                .or_else(|e| match e {
                    rusqlite::Error::QueryReturnedNoRows => Ok(false),
                    e => Err(e),
                })
        })
    }

    // ---- vouching ----

    /// Is a change of `virtual_path`, of a folder above it or of anything below it waiting: in the watcher, taken, being walked, pending
    /// or dirty in the store?
    pub fn changes_waiting(&self, virtual_path: &str) -> bool {
        let Some(view) = self.watch_view() else {
            return false;
        };
        self.waiting(&*view, virtual_path).unwrap_or(true)
    }

    fn waiting(&self, view: &dyn WatchView, virtual_path: &str) -> Result<bool, StoreError> {
        if !view.quiet(virtual_path) {
            return Ok(true);
        }
        {
            let t = lock(&self.watch_state.taken);
            if t.set.iter().any(|p| overlaps(p, virtual_path))
                || t.walks.iter().any(|(_, p)| overlaps(p, virtual_path))
            {
                return Ok(true);
            }
        }
        let chain = chain_of(virtual_path);
        let (lo, hi) = below(virtual_path);
        let ph = marks(chain.len());
        let mut args: Vec<Value> = chain.iter().cloned().map(Value::Text).collect();
        args.push(Value::Text(lo));
        args.push(Value::Text(hi));
        for sql in [
            format!("SELECT 1 FROM dirty WHERE path IN ({ph}) OR (path > ? AND path < ?) LIMIT 1"),
            format!(
                "SELECT 1 FROM pending WHERE due_at < {PENDING_LIVE} AND (path IN ({ph}) OR (path > ? AND path < ?)) LIMIT 1"
            ),
        ] {
            let hit = self.read(|c| {
                let mut st = c.prepare_cached(&sql)?;
                st.exists(params_from_iter(args.iter()))
            })?;
            if hit {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// May the stored rows of `virtual_path` be answered as current, with no walk? Only the writer vouches.
    pub fn vouches(&self, virtual_path: &str) -> bool {
        let Some(view) = self.watch_view() else {
            return false;
        };
        if !self.is_writer() || !view.covers(virtual_path) {
            return false;
        }
        self.vouch_checks(&*view, virtual_path).unwrap_or(false)
    }

    fn vouch_checks(&self, view: &dyn WatchView, virtual_path: &str) -> Result<bool, StoreError> {
        if !self.is_writer() || self.waiting(view, virtual_path)? {
            return Ok(false);
        }
        // the folder is still the one that was stored: a replaced folder differs in inode or mtime
        let Some(top) = self.get(virtual_path)? else {
            return Ok(false);
        };
        if top.scanned_at == 0 {
            return Ok(false);
        }
        let real = resolve_read(&self.opts.root, virtual_path)?.real;
        let Ok(st) = fs::symlink_metadata(&real) else {
            return Ok(false);
        };
        #[allow(clippy::cast_precision_loss)]
        let same = st.is_dir()
            && (st.ino() as f64 - top.ino).abs() < f64::EPSILON
            && (st.dev() as f64 - top.dev).abs() < f64::EPSILON
            && (mtime_ms(&st) - top.mtime_ms).abs() < f64::EPSILON;
        if !same {
            return Ok(false);
        }
        let chain = chain_of(virtual_path);
        let (lo, hi) = below(virtual_path);
        let ph = marks(chain.len());
        // a validation counts only from a folder of the same device: a walk of an ancestor never entered a mount point below it
        let min_epoch = view
            .chain_min()
            .unwrap_or_else(|| self.watch_state.first_epoch.load(Ordering::SeqCst));
        let mut args: Vec<Value> = chain.iter().cloned().map(Value::Text).collect();
        args.push(Value::Real(top.dev));
        args.push(Value::Integer(min_epoch));
        let best: i64 = self
            .read(|c| {
                let mut st = c.prepare_cached(&format!(
                    "SELECT MAX(v.started) FROM validated v JOIN sizes s ON s.path = v.path WHERE v.path IN ({ph}) AND s.dev = ? AND v.epoch >= ?"
                ))?;
                st.query_row(params_from_iter(args.iter()), |r| r.get::<_, Option<i64>>(0))
            })?
            .unwrap_or(0);
        if best == 0 || best < view.watched_since() {
            return Ok(false);
        }
        {
            let m = lock(&self.marks);
            for (p, at) in &m.map {
                let hit =
                    chain.contains(p) || (p.as_str() > lo.as_str() && p.as_str() < hi.as_str());
                if hit && best <= *at {
                    return Ok(false);
                }
            }
        }
        // rows of another device are mount points the walks never enter: they are no part of this tree
        let mut args: Vec<Value> = chain.iter().cloned().map(Value::Text).collect();
        args.push(Value::Text(lo));
        args.push(Value::Text(hi));
        args.push(Value::Real(top.dev));
        args.extend(chain.iter().cloned().map(Value::Text));
        let untrusted = self.read(|c| {
            let mut st = c.prepare_cached(&format!(
                "SELECT 1 FROM sizes WHERE (ver = 0 OR scanned_at = 0) AND (path IN ({ph}) OR (path > ? AND path < ?)) AND (dev = ? OR path IN ({ph})) LIMIT 1"
            ))?;
            st.exists(params_from_iter(args.iter()))
        })?;
        if untrusted {
            return Ok(false);
        }
        Ok(!self.waiting(view, virtual_path)?)
    }
}

#[allow(clippy::cast_precision_loss)]
fn mtime_ms(m: &fs::Metadata) -> f64 {
    m.mtime() as f64 * 1000.0 + m.mtime_nsec() as f64 / 1e6
}

fn save_ids(w: &Connection, ids: &[SavedId]) -> rusqlite::Result<()> {
    if ids.is_empty() {
        return Ok(());
    }
    let mut st = w.prepare_cached(
        "INSERT INTO fd_watch (volume, uuid, event_id, at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(volume) DO UPDATE SET uuid = ?2, event_id = ?3, at = ?4",
    )?;
    for i in ids {
        st.execute(params![
            i.volume,
            i.uuid,
            i64::try_from(i.event_id).unwrap_or(i64::MAX),
            now_ms()
        ])?;
    }
    Ok(())
}

fn finish(w: &Connection, r: rusqlite::Result<()>) -> Result<(), StoreError> {
    match r {
        Ok(()) => Ok(w.execute_batch("COMMIT")?),
        Err(e) => {
            let _ = w.execute_batch("ROLLBACK");
            Err(e.into())
        }
    }
}
