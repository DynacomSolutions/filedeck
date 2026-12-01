use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum SyncError {
    #[error("sqlite error: {0}")]
    Sql(#[from] rusqlite::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("invalid relative path: {0}")]
    InvalidPath(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    File,
    Dir,
    Symlink,
}

impl EntryKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::File => "file",
            Self::Dir => "dir",
            Self::Symlink => "symlink",
        }
    }

    pub fn from_str_kind(s: &str) -> Self {
        match s {
            "dir" => Self::Dir,
            "symlink" => Self::Symlink,
            _ => Self::File,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CachedEntry {
    pub folder: String,
    pub rel_path: String,
    pub kind: EntryKind,
    pub size: i64,
    pub mtime_ns: i64,
    pub mode: i64,
    pub dev: i64,
    pub ino: i64,
    pub target: Option<String>,
    pub content_sha256: Option<String>,
}

/// Normalize a relative path inside a sync folder, rejecting `..` and absolute paths.
pub fn normalize_rel(rel: &str) -> Result<String, SyncError> {
    let mut parts = Vec::new();
    for c in Path::new(rel).components() {
        match c {
            Component::CurDir => {}
            Component::Normal(s) => parts.push(s.to_string_lossy().into_owned()),
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(SyncError::InvalidPath(rel.to_owned()));
            }
        }
    }
    Ok(parts.join("/"))
}

pub struct StatCache {
    conn: Connection,
}

impl StatCache {
    pub fn open(path: &Path) -> Result<Self, SyncError> {
        let conn = Connection::open(path)?;
        Self::init(conn)
    }

    pub fn open_in_memory() -> Result<Self, SyncError> {
        let conn = Connection::open_in_memory()?;
        Self::init(conn)
    }

    fn init(conn: Connection) -> Result<Self, SyncError> {
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.pragma_update(None, "busy_timeout", 5000)?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS entries (
                folder TEXT NOT NULL,
                rel_path TEXT NOT NULL,
                kind TEXT NOT NULL,
                size INTEGER NOT NULL,
                mtime_ns INTEGER NOT NULL,
                mode INTEGER NOT NULL,
                dev INTEGER NOT NULL,
                ino INTEGER NOT NULL,
                target TEXT,
                content_sha256 TEXT,
                PRIMARY KEY (folder, rel_path)
            );
            CREATE TABLE IF NOT EXISTS cursors (
                stream_key TEXT PRIMARY KEY,
                cursor TEXT NOT NULL
            );",
        )?;
        Ok(Self { conn })
    }

    pub fn get_cursor(&self, stream_key: &str) -> Result<Option<String>, SyncError> {
        let v = self
            .conn
            .query_row(
                "SELECT cursor FROM cursors WHERE stream_key = ?1",
                params![stream_key],
                |r| r.get(0),
            )
            .optional()?;
        Ok(v)
    }

    pub fn set_cursor(&self, stream_key: &str, cursor: &str) -> Result<(), SyncError> {
        self.conn.execute(
            "INSERT INTO cursors(stream_key, cursor) VALUES (?1, ?2)
             ON CONFLICT(stream_key) DO UPDATE SET cursor = excluded.cursor",
            params![stream_key, cursor],
        )?;
        Ok(())
    }

    /// Perform ONE `lstat` on `root/rel_path` and update the cache row (never walks other paths).
    pub fn apply_lstat(
        &self,
        folder: &str,
        root: &Path,
        rel_path: &str,
    ) -> Result<Option<CachedEntry>, SyncError> {
        let rel = normalize_rel(rel_path)?;
        if rel.is_empty() {
            return Ok(None);
        }
        let full = root.join(&rel);
        let meta = match fs::symlink_metadata(&full) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                self.remove_subtree(folder, &rel)?;
                return Ok(None);
            }
            Err(e) => return Err(SyncError::Io(e)),
        };

        let ft = meta.file_type();
        let (kind, target) = if ft.is_symlink() {
            let t = fs::read_link(&full)
                .ok()
                .map(|p| p.to_string_lossy().into_owned());
            (EntryKind::Symlink, t)
        } else if ft.is_dir() {
            (EntryKind::Dir, None)
        } else {
            (EntryKind::File, None)
        };

        let size = i64::try_from(meta.size()).unwrap_or(i64::MAX);
        let mtime_ns = meta
            .mtime()
            .saturating_mul(1_000_000_000)
            .saturating_add(meta.mtime_nsec());
        let mode = i64::from(meta.mode() & 0o7777);
        let dev = i64::try_from(meta.dev()).unwrap_or(0);
        let ino = i64::try_from(meta.ino()).unwrap_or(0);

        // Preserve cached content_sha256 only when (kind, size, mtime_ns, ino) are unchanged.
        let prev_hash: Option<String> = self
            .conn
            .query_row(
                "SELECT content_sha256 FROM entries
                 WHERE folder = ?1 AND rel_path = ?2 AND kind = ?3 AND size = ?4 AND mtime_ns = ?5 AND ino = ?6",
                params![folder, rel, kind.as_str(), size, mtime_ns, ino],
                |r| r.get(0),
            )
            .optional()?
            .flatten();

        self.conn.execute(
            "INSERT INTO entries(folder, rel_path, kind, size, mtime_ns, mode, dev, ino, target, content_sha256)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(folder, rel_path) DO UPDATE SET
               kind = excluded.kind,
               size = excluded.size,
               mtime_ns = excluded.mtime_ns,
               mode = excluded.mode,
               dev = excluded.dev,
               ino = excluded.ino,
               target = excluded.target,
               content_sha256 = excluded.content_sha256",
            params![folder, rel, kind.as_str(), size, mtime_ns, mode, dev, ino, target, prev_hash],
        )?;

        Ok(Some(CachedEntry {
            folder: folder.to_owned(),
            rel_path: rel,
            kind,
            size,
            mtime_ns,
            mode,
            dev,
            ino,
            target,
            content_sha256: prev_hash,
        }))
    }

    pub fn remove_subtree(&self, folder: &str, rel: &str) -> Result<(), SyncError> {
        let prefix = format!("{rel}/%");
        self.conn.execute(
            "DELETE FROM entries WHERE folder = ?1 AND (rel_path = ?2 OR rel_path LIKE ?3)",
            params![folder, rel, prefix],
        )?;
        Ok(())
    }

    /// Targeted stat check after a lost-event / overflow / reset signal.
    /// Reconciles only entries under `prefix` (or the whole folder when `prefix` is empty).
    pub fn targeted_stat_check(
        &self,
        folder: &str,
        root: &Path,
        prefix: &str,
    ) -> Result<usize, SyncError> {
        let norm_prefix = normalize_rel(prefix)?;
        let start_dir = if norm_prefix.is_empty() {
            root.to_path_buf()
        } else {
            root.join(&norm_prefix)
        };

        let mut seen = HashSet::new();
        let mut stack: Vec<(PathBuf, String)> = Vec::new();
        if start_dir.exists() {
            if !norm_prefix.is_empty() {
                if let Some(e) = self.apply_lstat(folder, root, &norm_prefix)? {
                    seen.insert(e.rel_path.clone());
                    if e.kind == EntryKind::Dir {
                        stack.push((start_dir, norm_prefix.clone()));
                    }
                }
            } else {
                stack.push((start_dir, String::new()));
            }
        }

        while let Some((dir, rel_dir)) = stack.pop() {
            let rd = match fs::read_dir(&dir) {
                Ok(r) => r,
                Err(_) => continue,
            };
            for item in rd.flatten() {
                let name = item.file_name().to_string_lossy().into_owned();
                let child_rel = if rel_dir.is_empty() {
                    name
                } else {
                    format!("{rel_dir}/{name}")
                };
                if let Some(entry) = self.apply_lstat(folder, root, &child_rel)? {
                    seen.insert(entry.rel_path.clone());
                    if entry.kind == EntryKind::Dir {
                        stack.push((item.path(), entry.rel_path));
                    }
                }
            }
        }

        // Prune cached entries under `norm_prefix` that no longer exist on disk.
        let existing = self.list_folder(folder)?;
        let mut pruned = 0usize;
        for e in existing {
            let in_scope = norm_prefix.is_empty()
                || e.rel_path == norm_prefix
                || e.rel_path.starts_with(&format!("{norm_prefix}/"));
            if in_scope && !seen.contains(&e.rel_path) {
                self.conn.execute(
                    "DELETE FROM entries WHERE folder = ?1 AND rel_path = ?2",
                    params![folder, e.rel_path],
                )?;
                pruned += 1;
            }
        }
        Ok(seen.len() + pruned)
    }

    pub fn list_folder(&self, folder: &str) -> Result<Vec<CachedEntry>, SyncError> {
        let mut stmt = self.conn.prepare(
            "SELECT folder, rel_path, kind, size, mtime_ns, mode, dev, ino, target, content_sha256
             FROM entries WHERE folder = ?1 ORDER BY rel_path ASC",
        )?;
        let rows = stmt.query_map(params![folder], |r| {
            let kind_str: String = r.get(2)?;
            Ok(CachedEntry {
                folder: r.get(0)?,
                rel_path: r.get(1)?,
                kind: EntryKind::from_str_kind(&kind_str),
                size: r.get(3)?,
                mtime_ns: r.get(4)?,
                mode: r.get(5)?,
                dev: r.get(6)?,
                ino: r.get(7)?,
                target: r.get(8)?,
                content_sha256: r.get(9)?,
            })
        })?;
        let mut out = Vec::new();
        for r in rows {
            out.push(r?);
        }
        Ok(out)
    }
}
