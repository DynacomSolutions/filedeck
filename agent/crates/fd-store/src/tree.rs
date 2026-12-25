//! The answer of `du`: the folder, then depth first each folder followed by its files (with `all`), its mount points and its
//! child folders, down to `depth`. Rows are read a page at a time, so memory is one page whatever the size of the answer.

use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::os::unix::fs::MetadataExt;

use rusqlite::params;
use serde::{Deserialize, Serialize};

use crate::error::StoreError;
use crate::rows::{
    COLS, Row, SQL_MOUNTS_OF, SQL_PARTIAL_BELOW, SQL_TREE_AFTER, SQL_TREE_CHILDREN_AFTER,
    SQL_TREE_FROM, from_sql, partial_from_sql,
};
use crate::store::Store;
use crate::vpath::{base_name, below, is_reserved_name, virtual_join};

const PAGE: i64 = 256;
/// Mount points remembered per folder.
const MOUNTS_PER_DIR: i64 = 256;

/// The kind of an entry of a `du` answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryType {
    Dir,
    File,
    Symlink,
    Other,
    /// a mount point below the folder: another file system, listed and never counted
    Mount,
}

/// One entry of a `du` answer. The field order is the one of the TypeScript agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuEntry {
    pub path: String,
    #[serde(rename = "type")]
    pub kind: EntryType,
    pub bytes: i64,
    pub disk_bytes: i64,
    pub files: i64,
    pub dirs: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scanned_at: Option<i64>,
    /// a folder a scan has entered and not finished: its sizes are what it counted so far
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
}

/// Pagination cursor for `du` tree reads.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DuCursor {
    pub v: String,
    pub d: u32,
    pub p: String,
    pub t: EntryType,
}

/// Optional paging options for `tree_each` / `partial_tree_each`.
#[derive(Debug, Clone, Default)]
pub struct TreePageOptions {
    pub limit: Option<usize>,
    pub cursor: Option<DuCursor>,
}

/// How a tree read ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TreeEnd {
    pub found: bool,
    pub truncated: bool,
    pub partial: bool,
    pub next_cursor: Option<DuCursor>,
}

struct KnownBranch {
    top: DuEntry,
    children: Vec<Self>,
    source: Option<String>,
}

struct PartialTree<'a> {
    store: &'a Store,
    walks: &'a HashMap<String, String>,
    budget: usize,
    read_budget: usize,
    truncated: bool,
    all: bool,
    one_file_system: bool,
}

impl PartialTree<'_> {
    fn branch(&mut self, p: &str, dev: f64, root: bool) -> Result<KnownBranch, StoreError> {
        let mut children = BTreeSet::new();
        let prefix = if p == "/" { "" } else { p };
        for w in self.walks.keys() {
            if let Some(tail) = w.strip_prefix(prefix).and_then(|v| v.strip_prefix('/'))
                && !tail.is_empty()
            {
                let name = tail.split('/').next().unwrap_or_default();
                children.insert(virtual_join(p, name));
            }
        }
        let mut top = DuEntry {
            path: p.to_owned(),
            kind: EntryType::Dir,
            bytes: 0,
            disk_bytes: 0,
            files: 0,
            dirs: 0,
            scanned_at: None,
            partial: true,
        };
        let source = self.walks.get(p);
        if !root && children.is_empty() {
            let from = source.map_or(p, String::as_str);
            let partial = if source.is_some() {
                self.store.partial_top(from)?
            } else {
                None
            };
            if let Some(row) = partial.or(self.store.tree_top(from)?) {
                top = as_entry(&row);
                top.path = p.to_owned();
                top.partial |= source.is_some();
                if row.dev != dev {
                    top.kind = EntryType::Mount;
                }
                return Ok(KnownBranch {
                    top,
                    children: Vec::new(),
                    source: Some(from.to_owned()),
                });
            }
            return Ok(KnownBranch {
                top,
                children: Vec::new(),
                source: None,
            });
        }
        let current_dev = if root {
            dev
        } else {
            crate::resolve_read(&self.store.opts.root, p)
                .ok()
                .and_then(|r| fs::metadata(r.real).ok())
                .map_or(dev, |m| m.dev() as f64)
        };
        if current_dev != dev {
            top.kind = EntryType::Mount;
        }
        let limit = self.read_budget.min(5000);
        let paths: Vec<String> = self.store.read(|c| {
            let mut s = c.prepare_cached(
                "SELECT path FROM sizes WHERE parent = ? AND path != ? ORDER BY path LIMIT ?",
            )?;
            let rows = s.query_map(
                params![p, p, i64::try_from(limit + 1).unwrap_or(5001)],
                |r| r.get(0),
            )?;
            rows.collect()
        })?;
        self.truncated |= paths.len() > limit;
        self.read_budget -= paths.len().min(limit);
        children.extend(paths.into_iter().take(limit));
        let mut branches = Vec::new();
        for child in children {
            let branch = self.branch(&child, current_dev, false)?;
            if branch.top.kind != EntryType::Mount {
                top.bytes = top.bytes.saturating_add(branch.top.bytes);
                top.disk_bytes = top.disk_bytes.saturating_add(branch.top.disk_bytes);
                top.files = top.files.saturating_add(branch.top.files);
                top.dirs = top.dirs.saturating_add(branch.top.dirs).saturating_add(1);
            }
            branches.push(branch);
        }
        Ok(KnownBranch {
            top,
            children: branches,
            source: None,
        })
    }

    fn send(&mut self, e: DuEntry, emit: &mut Emit<'_>) -> Result<(), StoreError> {
        if self.budget == 0 {
            self.truncated = true;
            return Ok(());
        }
        self.budget -= 1;
        emit(e)
    }

    fn output(
        &mut self,
        branch: KnownBranch,
        depth: u32,
        emit: &mut Emit<'_>,
    ) -> Result<(), StoreError> {
        if self.one_file_system && branch.top.kind == EntryType::Mount {
            return Ok(());
        }
        let p = branch.top.path.clone();
        let dir = branch.top.kind == EntryType::Dir;
        self.send(branch.top, emit)?;
        if depth == 0 || !dir {
            return Ok(());
        }
        if let Some(source) = branch.source {
            let end = self.store.tree_each(
                &source,
                depth,
                self.all,
                self.one_file_system,
                &mut |mut e| {
                    if e.path != source {
                        e.path = format!("{p}{}", &e.path[source.len()..]);
                        self.send(e, emit)?;
                    }
                    Ok(())
                },
            )?;
            self.truncated |= end.truncated;
        }
        for child in branch.children {
            self.output(child, depth - 1, emit)?;
        }
        Ok(())
    }
}

pub struct PartialView<'a> {
    pub depth: u32,
    pub all: bool,
    pub one_file_system: bool,
    pub dev: f64,
    pub walks: &'a HashMap<String, String>,
}

enum Stop {
    /// the entry cap is reached
    Full,
    /// the page limit is reached (more entries remain)
    PageDone,
    Err(StoreError),
}

impl From<StoreError> for Stop {
    fn from(e: StoreError) -> Self {
        Self::Err(e)
    }
}

impl From<rusqlite::Error> for Stop {
    fn from(e: rusqlite::Error) -> Self {
        Self::Err(e.into())
    }
}

fn as_entry(r: &Row) -> DuEntry {
    DuEntry {
        path: r.path.clone(),
        kind: EntryType::Dir,
        bytes: r.tot.bytes,
        disk_bytes: r.tot.disk,
        files: r.tot.files,
        dirs: r.tot.dirs,
        scanned_at: Some(r.scanned_at),
        partial: r.partial,
    }
}

type Emit<'a> = dyn FnMut(DuEntry) -> Result<(), StoreError> + 'a;

struct Reader<'a> {
    s: &'a Store,
    emit: &'a mut Emit<'a>,
    budget: usize,
    remaining: Option<usize>,
    skipping: Option<DuCursor>,
    last_emitted: Option<DuEntry>,
    partial: bool,
    all: bool,
    one_file_system: bool,
    depth: i64,
    base: i64,
    top: Row,
    open: HashMap<String, Row>,
    swept: String,
    skips: Vec<String>,
    jump: Option<String>,
    policy: Option<&'a fd_fs::FillMountPolicy>,
}

impl Reader<'_> {
    fn out(&mut self, e: DuEntry) -> Result<(), Stop> {
        if let Some(ref c) = self.skipping {
            if e.path == c.p && e.kind == c.t {
                self.skipping = None;
            }
            return Ok(());
        }
        if self.remaining == Some(0) {
            return Err(Stop::PageDone);
        }
        if self.budget == 0 {
            return Err(Stop::Full);
        }
        self.budget -= 1;
        if let Some(ref mut r) = self.remaining {
            *r -= 1;
        }
        if e.partial {
            self.partial = true;
        }
        self.last_emitted = Some(e.clone());
        (self.emit)(e).map_err(Stop::Err)
    }

    fn is_included(&self, parent: &Row, r: &Row) -> Result<bool, Stop> {
        let same_device = (parent.dev - r.dev).abs() <= f64::EPSILON;
        let same_mount = same_device
            || self
                .policy
                .is_some_and(|p| p.same_subvolume_mount(&r.parent, &r.path));
        if same_mount
            && (parent.own.mounts > 0 || parent.partial)
            && (!same_device || self.policy.is_some_and(|p| p.is_mountpoint(&r.path)))
        {
            let skipped = self.s.read(|db| {
                db.prepare_cached("SELECT EXISTS (SELECT 1 FROM mountpoints WHERE path = ?)")?
                    .query_row([&r.path], |row| row.get::<_, bool>(0))
            })?;
            Ok(!skipped)
        } else {
            Ok(same_mount)
        }
    }

    fn levels(&self, p: &str) -> i64 {
        i64::try_from(p.split('/').count()).unwrap_or(0) - 1 - self.base
    }

    /// The entries of `virtual` that are not folders, one at a time (a folder can hold millions).
    fn files_each(&mut self, virtual_path: &str) -> Result<(), Stop> {
        let mut real = std::path::PathBuf::from(&self.s.opts.root);
        real.extend(virtual_path.split('/').filter(|x| !x.is_empty()));
        let Ok(rd) = fs::read_dir(&real) else {
            return Ok(());
        };
        for ent in rd {
            let Ok(ent) = ent else { break };
            let name = ent.file_name().to_string_lossy().into_owned();
            if is_reserved_name(&name) {
                continue;
            }
            let Ok(md) = ent.metadata() else { continue };
            let ft = md.file_type();
            if ft.is_dir() {
                continue;
            }
            use std::os::unix::fs::MetadataExt;
            let (kind, bytes, files) = if ft.is_symlink() {
                (EntryType::Symlink, 0, 0)
            } else if ft.is_file() {
                (
                    EntryType::File,
                    i64::try_from(md.size()).unwrap_or(i64::MAX),
                    1,
                )
            } else {
                (EntryType::Other, 0, 0)
            };
            self.out(DuEntry {
                path: virtual_join(virtual_path, &name),
                kind,
                bytes,
                disk_bytes: i64::try_from(md.blocks().saturating_mul(512)).unwrap_or(i64::MAX),
                files,
                dirs: 0,
                scanned_at: None,
                partial: false,
            })?;
        }
        Ok(())
    }

    fn extras(&mut self, r: &Row) -> Result<(), Stop> {
        if self.all {
            self.files_each(&r.path)?;
        }
        if !self.one_file_system && (r.partial || r.own.mounts > 0) {
            let ms: Vec<(String, Option<i64>, i64, i64, i64, i64)> = self.s.read(|c| {
                let mut st = c.prepare_cached(SQL_MOUNTS_OF)?;
                let rows = st.query_map(params![r.path, MOUNTS_PER_DIR], |x| {
                    Ok((
                        x.get::<_, String>(0)?,
                        x.get::<_, Option<i64>>(1)?,
                        x.get::<_, Option<i64>>(2)?.unwrap_or(0),
                        x.get::<_, Option<i64>>(3)?.unwrap_or(0),
                        x.get::<_, Option<i64>>(4)?.unwrap_or(0),
                        x.get::<_, Option<i64>>(5)?.unwrap_or(0),
                    ))
                })?;
                rows.collect()
            })?;
            for (path, scanned_at, bytes, disk, files, dirs) in ms {
                self.out(DuEntry {
                    path,
                    kind: EntryType::Mount,
                    bytes,
                    disk_bytes: disk,
                    files,
                    dirs,
                    scanned_at,
                    partial: false,
                })?;
            }
        }
        Ok(())
    }

    fn take(&mut self, r: Row) -> Result<(), Stop> {
        // folders whose subtree the scan has passed can have no more children
        if self.open.len() > 8 && r.path > self.swept {
            let top = self.top.path.clone();
            self.open
                .retain(|k, _| *k == top || r.path < format!("{k}0"));
            self.swept.clone_from(&r.path);
        }
        let d = self.levels(&r.path);
        if d > self.depth {
            let take = usize::try_from(self.base + self.depth + 1).unwrap_or(0);
            let a = r.path.split('/').take(take).collect::<Vec<_>>().join("/");
            if self.open.contains_key(&a) {
                self.jump = Some(format!("{a}0"));
            }
            return Ok(());
        }
        let included = if let Some(parent) = self.open.get(&r.parent) {
            self.is_included(parent, &r)?
        } else {
            false
        };
        if !included {
            if self.skips.len() < 64 {
                self.skips.push(r.path.clone());
            }
            return Ok(());
        }
        self.open.insert(r.path.clone(), r.clone());
        self.out(as_entry(&r))?;
        if d < self.depth {
            self.extras(&r)?;
        }
        Ok(())
    }
}

impl Store {
    /// Read known child totals while a descendant walk is still running.
    pub fn partial_tree_each(
        &self,
        virtual_path: &str,
        view: PartialView<'_>,
        emit: &mut Emit<'_>,
    ) -> Result<TreeEnd, StoreError> {
        let mut reader = PartialTree {
            store: self,
            walks: view.walks,
            budget: self.opts.max_entries,
            read_budget: self.opts.max_entries.clamp(1, 20_000),
            truncated: false,
            all: view.all,
            one_file_system: view.one_file_system,
        };
        let branch = reader.branch(virtual_path, view.dev, true)?;
        reader.output(branch, view.depth, emit)?;
        Ok(TreeEnd {
            found: true,
            truncated: reader.truncated,
            partial: true,
            next_cursor: None,
        })
    }
    /// The tree under `virtual_path`, streamed to `emit` (a failure of `emit` ends the read). At most `max_entries`
    /// entries go out (then `truncated`). Folders that a running walk has entered and not finished stand in with what
    /// it counted so far (`partial`).
    pub fn tree_each(
        &self,
        virtual_path: &str,
        depth: u32,
        all: bool,
        one_file_system: bool,
        emit: &mut Emit<'_>,
    ) -> Result<TreeEnd, StoreError> {
        self.tree_each_with_policy(virtual_path, depth, all, one_file_system, None, emit)
    }

    pub fn tree_each_with_policy(
        &self,
        virtual_path: &str,
        depth: u32,
        all: bool,
        one_file_system: bool,
        policy: Option<&fd_fs::FillMountPolicy>,
        emit: &mut Emit<'_>,
    ) -> Result<TreeEnd, StoreError> {
        self.tree_each_paged(
            virtual_path,
            depth,
            all,
            one_file_system,
            policy,
            None,
            emit,
        )
    }

    pub fn tree_each_paged(
        &self,
        virtual_path: &str,
        depth: u32,
        all: bool,
        one_file_system: bool,
        policy: Option<&fd_fs::FillMountPolicy>,
        page: Option<&TreePageOptions>,
        emit: &mut Emit<'_>,
    ) -> Result<TreeEnd, StoreError> {
        let Some(top) = self.tree_top(virtual_path)? else {
            return Ok(TreeEnd {
                found: false,
                truncated: false,
                partial: false,
                next_cursor: None,
            });
        };
        let base = if virtual_path == "/" {
            0
        } else {
            i64::try_from(virtual_path.split('/').count()).unwrap_or(1) - 1
        };
        let mut open = HashMap::new();
        open.insert(top.path.clone(), top.clone());
        let mut rd = Reader {
            s: self,
            emit,
            budget: self.opts.max_entries,
            remaining: page.and_then(|p| p.limit),
            skipping: page.and_then(|p| p.cursor.clone()),
            last_emitted: None,
            partial: false,
            all,
            one_file_system,
            depth: i64::from(depth),
            base,
            top,
            open,
            swept: String::new(),
            skips: Vec::new(),
            jump: None,
            policy,
        };
        let res = if depth == 1 || depth == 2 {
            run_shallow(&mut rd, virtual_path, depth)
        } else {
            run(&mut rd, virtual_path)
        };
        match res {
            Ok(()) => Ok(TreeEnd {
                found: true,
                truncated: false,
                partial: rd.partial,
                next_cursor: None,
            }),
            Err(Stop::PageDone) => Ok(TreeEnd {
                found: true,
                truncated: false,
                partial: rd.partial,
                next_cursor: rd.last_emitted.map(|e| DuCursor {
                    v: virtual_path.to_owned(),
                    d: depth,
                    p: e.path,
                    t: e.kind,
                }),
            }),
            Err(Stop::Full) => Ok(TreeEnd {
                found: true,
                truncated: true,
                partial: rd.partial,
                next_cursor: None,
            }),
            Err(Stop::Err(e)) => Err(e),
        }
    }
}

fn read_children_after(s: &Store, parent: &str, after: &str) -> Result<Vec<Row>, StoreError> {
    s.read(|c| {
        let mut st = c.prepare_cached(&SQL_TREE_CHILDREN_AFTER)?;
        let rows = st.query_map(params![parent, after, PAGE], from_sql)?;
        rows.collect()
    })
}

fn read_all_children(
    s: &Store,
    parent: &str,
    after: &str,
    unfinished: &HashMap<String, Vec<Row>>,
) -> Result<Vec<Row>, StoreError> {
    let mut out = Vec::new();
    let mut cur = after.to_owned();
    loop {
        let rows = read_children_after(s, parent, &cur)?;
        let done = i64::try_from(rows.len()).unwrap_or(0) < PAGE;
        for r in rows {
            cur.clone_from(&r.path);
            if r.path != parent {
                out.push(r);
            }
        }
        if done {
            break;
        }
    }
    if let Some(part) = unfinished.get(parent) {
        let seen: std::collections::HashSet<String> = out.iter().map(|r| r.path.clone()).collect();
        let mut added = false;
        for r in part {
            if r.path != parent && r.path.as_str() > after && !seen.contains(&r.path) {
                out.push(r.clone());
                added = true;
            }
        }
        if added {
            out.sort_by(|a, b| a.path.cmp(&b.path));
        }
    }
    Ok(out)
}

fn batch_children(
    s: &Store,
    parents: &[Row],
    unfinished: &HashMap<String, Vec<Row>>,
) -> Result<HashMap<String, Vec<Row>>, StoreError> {
    const BATCH_LIMIT: usize = 4096;
    let mut out = HashMap::new();
    if parents.is_empty() {
        return Ok(out);
    }
    let placeholders = vec!["?"; parents.len()].join(",");
    let sql = format!(
        "SELECT {}, NULL, NULL FROM sizes s INDEXED BY sizes_parent WHERE s.parent IN ({placeholders}) LIMIT ?",
        *COLS
    );
    let rows: Vec<Row> = s.read(|c| {
        let mut st = c.prepare(&sql)?;
        let mut values: Vec<rusqlite::types::Value> = parents
            .iter()
            .map(|p| rusqlite::types::Value::Text(p.path.clone()))
            .collect();
        values.push(rusqlite::types::Value::Integer(
            i64::try_from(BATCH_LIMIT).unwrap_or(4096),
        ));
        let rows = st.query_map(rusqlite::params_from_iter(values), from_sql)?;
        rows.collect()
    })?;
    if rows.len() >= BATCH_LIMIT {
        return Ok(out);
    }
    for p in parents {
        out.insert(p.path.clone(), Vec::new());
    }
    for r in rows {
        if r.path == r.parent {
            continue;
        }
        if let Some(list) = out.get_mut(&r.parent) {
            list.push(r);
        }
    }
    for p in parents {
        if let Some(list) = out.get_mut(&p.path) {
            if let Some(part) = unfinished.get(&p.path) {
                let seen: std::collections::HashSet<String> =
                    list.iter().map(|r| r.path.clone()).collect();
                for r in part {
                    if r.path != p.path && !seen.contains(&r.path) {
                        list.push(r.clone());
                    }
                }
            }
            list.sort_by(|a, b| a.path.cmp(&b.path));
        }
    }
    Ok(out)
}

/// Fast path for `depth == 1` and `depth == 2` using the `sizes_parent` index.
fn run_shallow(rd: &mut Reader<'_>, virtual_path: &str, depth: u32) -> Result<(), Stop> {
    const BATCH_PARENTS: usize = 32;
    let top = rd.top.clone();
    let (lo, hi) = below(virtual_path);
    let unfinished_rows: Vec<Row> = rd.s.read(|c| {
        let mut st = c.prepare_cached(SQL_PARTIAL_BELOW)?;
        let rows = st.query_map(params![lo, hi], partial_from_sql)?;
        rows.collect()
    })?;
    let mut unfinished: HashMap<String, Vec<Row>> = HashMap::new();
    for r in unfinished_rows {
        unfinished.entry(r.parent.clone()).or_default().push(r);
    }

    let mut top_after = String::new();
    let mut start_from_top = true;
    let mut start_top_extras = true;
    if let Some(c) = rd.skipping.clone() {
        if c.p == virtual_path && c.t == EntryType::Dir {
            rd.skipping = None;
            start_from_top = false;
        } else {
            let c_level = rd.levels(&c.p);
            if c_level == 1 {
                if c.t == EntryType::Dir {
                    if depth == 1 {
                        rd.skipping = None;
                        start_from_top = false;
                        start_top_extras = false;
                        top_after = c.p;
                    } else {
                        let parent_row = rd.s.tree_top(&c.p)?;
                        start_from_top = false;
                        start_top_extras = false;
                        rd.skipping = None;
                        if let Some(parent_row) = parent_row
                            && rd.is_included(&top, &parent_row)?
                        {
                            rd.extras(&parent_row)?;
                            for kid in
                                read_all_children(rd.s, &parent_row.path, "", &unfinished)?
                            {
                                if rd.is_included(&parent_row, &kid)? {
                                    rd.out(as_entry(&kid))?;
                                }
                            }
                        }
                        top_after = c.p;
                    }
                }
            } else if c_level == 2 && depth == 2 {
                let parent_path = crate::vpath::parent_of(&c.p);
                let parent_row = rd.s.tree_top(&parent_path)?;
                start_from_top = false;
                start_top_extras = false;
                if let Some(parent_row) = parent_row
                    && rd.is_included(&top, &parent_row)?
                {
                    if c.t == EntryType::Dir {
                        rd.skipping = None;
                        for kid in
                            read_all_children(rd.s, &parent_path, &c.p, &unfinished)?
                        {
                            if rd.is_included(&parent_row, &kid)? {
                                rd.out(as_entry(&kid))?;
                            }
                        }
                    } else {
                        rd.extras(&parent_row)?;
                        for kid in read_all_children(rd.s, &parent_path, "", &unfinished)? {
                            if rd.is_included(&parent_row, &kid)? {
                                rd.out(as_entry(&kid))?;
                            }
                        }
                    }
                } else {
                    rd.skipping = None;
                }
                top_after = parent_path;
            }
        }
    }

    if start_from_top {
        rd.out(as_entry(&top))?;
    }
    if start_top_extras {
        rd.extras(&top)?;
    }

    let pending_unf: Vec<Row> = unfinished
        .get(&top.path)
        .map(|v| {
            v.iter()
                .filter(|r| r.path != top.path && r.path > top_after)
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    let mut u_idx = 0usize;
    let mut cur = top_after;

    loop {
        let rows = read_children_after(rd.s, &top.path, &cur)?;
        let done = i64::try_from(rows.len()).unwrap_or(0) < PAGE;
        let mut page_rows = Vec::with_capacity(rows.len());
        for r in rows {
            while u_idx < pending_unf.len() && pending_unf[u_idx].path <= r.path {
                if pending_unf[u_idx].path < r.path {
                    page_rows.push(pending_unf[u_idx].clone());
                }
                u_idx += 1;
            }
            cur.clone_from(&r.path);
            if r.path != top.path {
                page_rows.push(r);
            }
        }
        if done {
            while u_idx < pending_unf.len() {
                page_rows.push(pending_unf[u_idx].clone());
                u_idx += 1;
            }
        }
        let mut included = Vec::with_capacity(page_rows.len());
        for r in page_rows {
            if rd.is_included(&top, &r)? {
                included.push(r);
            }
        }
        if depth == 1 {
            for c in included {
                rd.out(as_entry(&c))?;
            }
        } else {
            for chunk in included.chunks(BATCH_PARENTS) {
                let preloaded = batch_children(rd.s, chunk, &unfinished)?;
                for c in chunk {
                    rd.out(as_entry(c))?;
                    rd.extras(c)?;
                    if let Some(kids) = preloaded.get(&c.path) {
                        for g in kids {
                            if rd.is_included(c, g)? {
                                rd.out(as_entry(g))?;
                            }
                        }
                    } else {
                        for g in read_all_children(rd.s, &c.path, "", &unfinished)? {
                            if rd.is_included(c, &g)? {
                                rd.out(as_entry(&g))?;
                            }
                        }
                    }
                }
            }
        }
        if done {
            break;
        }
    }
    Ok(())
}

fn run(rd: &mut Reader<'_>, virtual_path: &str) -> Result<(), Stop> {
    let top = rd.top.clone();
    rd.out(as_entry(&top))?;
    if rd.depth > 0 {
        rd.extras(&top)?;
    }
    let (lo, hi) = below(virtual_path);
    // unfinished folders of running walks (at most one per level of each walk) take part in the same order; a stored row of the same path wins
    let unfinished: Vec<Row> = rd.s.read(|c| {
        let mut st = c.prepare_cached(SQL_PARTIAL_BELOW)?;
        let rows = st.query_map(params![lo, hi], partial_from_sql)?;
        rows.collect()
    })?;
    let mut u = 0usize;
    let mut after = lo.clone();
    let mut from: Option<String> = None;
    let mut more = rd.depth > 0;
    while more {
        let rows: Vec<Row> = rd.s.read(|c| {
            let sql = if from.is_some() {
                &*SQL_TREE_FROM
            } else {
                &*SQL_TREE_AFTER
            };
            let mut st = c.prepare_cached(sql)?;
            let lower = from.clone().unwrap_or_else(|| after.clone());
            let rows = st.query_map(params![lower, hi, PAGE], from_sql)?;
            rows.collect()
        })?;
        more = i64::try_from(rows.len()).unwrap_or(0) == PAGE;
        from = None;
        for x in rows {
            let p = x.path.clone();
            if let Some(ref j) = rd.jump {
                if p < *j {
                    after.clone_from(&p);
                    continue;
                }
                // jump target reached inside this page: skip unfinished folders inside the jumped subtree without re-querying
                while u < unfinished.len() && unfinished[u].path < *j {
                    u += 1;
                }
                rd.jump = None;
            }
            while u < unfinished.len() && unfinished[u].path <= p {
                if unfinished[u].path < p {
                    rd.take(unfinished[u].clone())?;
                }
                u += 1;
            }
            while rd.skips.last().is_some_and(|s| p >= format!("{s}0")) {
                rd.skips.pop();
            }
            let in_skip = rd
                .skips
                .last()
                .is_some_and(|s| p.starts_with(&format!("{s}/")));
            if rd.jump.is_none() && in_skip {
                if let Some(s) = rd.skips.pop() {
                    rd.jump = Some(format!("{s}0"));
                }
            } else if rd
                .jump
                .as_ref()
                .is_none_or(|j| !p.starts_with(&format!("{}/", &j[..j.len() - 1])))
            {
                rd.take(x)?;
            }
            after.clone_from(&p);
        }
        if let Some(j) = rd.jump.take()
            && j > after
        {
            // everything up to the target is inside the subtree jumped over: the unfinished folders there too
            while u < unfinished.len() && unfinished[u].path < j {
                u += 1;
            }
            if more {
                from = Some(j);
            }
        }
    }
    while u < unfinished.len() {
        rd.take(unfinished[u].clone())?;
        u += 1;
    }
    let _ = base_name;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Ctl, Options};

    #[test]
    fn tree_each_skips_descendants_in_memory_across_pages() {
        let dir = tempfile::tempdir().unwrap();
        let big = dir.path().join("big");
        fs::create_dir(&big).unwrap();
        let n = 600usize;
        for i in 0..n {
            let sub = big.join(format!("d{i:04}")).join("sub");
            fs::create_dir_all(&sub).unwrap();
            fs::write(sub.join("f.txt"), b"hello").unwrap();
        }
        let store = Store::open(None, Options::new(dir.path().to_str().unwrap())).unwrap();
        store.scan_read("/big", &Ctl::default(), false, 0).unwrap();
        let mut entries = Vec::new();
        let end = store
            .tree_each("/big", 1, false, true, &mut |e| {
                entries.push(e);
                Ok(())
            })
            .unwrap();
        assert!(end.found);
        assert!(!end.truncated);
        assert_eq!(entries.len(), n + 1);
        assert_eq!(entries[0].path, "/big");
        assert_eq!(entries[1].path, "/big/d0000");
        assert_eq!(entries[n].path, format!("/big/d{:04}", n - 1));
        assert_eq!(entries[1].bytes, 5);
    }

    #[test]
    fn tree_each_paged_matches_unpaged_for_depth_1_and_2() {
        let dir = tempfile::tempdir().unwrap();
        let big = dir.path().join("big");
        fs::create_dir(&big).unwrap();
        let db_path = dir.path().join("sizes.db");
        let store = Store::open(Some(&db_path), Options::new(dir.path().to_str().unwrap())).unwrap();
        let n1 = 2500usize;
        let n2 = 2usize;
        {
            let c = rusqlite::Connection::open(&db_path).unwrap();
            c.execute_batch("BEGIN").unwrap();
            let mut st = c.prepare(
                "INSERT OR REPLACE INTO sizes (path, parent, ino, dev, mtime_ms, scanned_at, seen_at, ver, own_bytes, own_disk, own_files, own_symlinks, own_other, own_dirs, own_mounts, own_errors, own_links, own_link_checked, tot_bytes, tot_disk, tot_files, tot_symlinks, tot_other, tot_dirs, tot_mounts, tot_errors, tot_links, tot_link_checked) VALUES (?, ?, 1, 7, 1, 1000, 1000, 1, 0,0,0,0,0,0,0,0,0,0, 1,1,1,0,0,1,0,0,0,0)",
            ).unwrap();
            st.execute(params!["/big", "/"]).unwrap();
            for i in 0..n1 {
                let a = format!("/big/w{i:04}");
                st.execute(params![a, "/big"]).unwrap();
                for j in 0..n2 {
                    let b = format!("{a}/s{j:02}");
                    st.execute(params![b, a]).unwrap();
                    st.execute(params![format!("{b}/leaf"), b]).unwrap();
                }
            }
            c.execute_batch("COMMIT").unwrap();
        }

        for depth in [1u32, 2u32] {
            let mut all = Vec::new();
            let end = store
                .tree_each_paged("/big", depth, false, true, None, None, &mut |e| {
                    all.push(e.path);
                    Ok(())
                })
                .unwrap();
            assert!(end.found && !end.truncated && end.next_cursor.is_none());
            let expected = if depth == 1 {
                1 + n1
            } else {
                1 + n1 * (1 + n2)
            };
            assert_eq!(all.len(), expected);

            let mut paged = Vec::new();
            let mut cursor = None;
            loop {
                let opts = TreePageOptions {
                    limit: Some(500),
                    cursor: cursor.take(),
                };
                let end = store
                    .tree_each_paged("/big", depth, false, true, None, Some(&opts), &mut |e| {
                        paged.push(e.path);
                        Ok(())
                    })
                    .unwrap();
                assert!(!end.truncated);
                cursor = end.next_cursor;
                if cursor.is_none() {
                    break;
                }
            }
            assert_eq!(paged, all);
        }
    }
}
