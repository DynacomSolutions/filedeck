//! Sync catalogue model (RFC 0001 §3.3, row 32.221).
//!
//! Provides batched, gap-free revision assignment, compare-and-set conflict
//! detection, per-node `applied_rev` tracking, tombstone pruning once every
//! member has applied past a tombstone, and drain target confirmations.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const SCHEMA_SQL: &str = include_str!("../migrations/0001_sync_catalogue.sql");

#[derive(Debug, Error)]
pub enum CatalogueError {
    #[error("unknown folder: {0}")]
    UnknownFolder(String),
    #[error("batch size {0} exceeds maximum 1000")]
    BatchTooLarge(usize),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EntryKind {
    File,
    Dir,
    Symlink,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileRevision {
    pub folder_id: String,
    pub path: String,
    pub kind: EntryKind,
    pub size_bytes: u64,
    pub mtime_ns: i64,
    pub mode_bits: u32,
    pub content_hash: String,
    pub rev: u64,
    pub deleted: bool,
    pub origin_node: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublishEntry {
    pub path: String,
    pub kind: EntryKind,
    pub size_bytes: u64,
    pub mtime_ns: i64,
    pub mode_bits: u32,
    pub content_hash: String,
    pub deleted: bool,
    pub base_rev: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictDetected {
    pub path: String,
    pub expected_base_rev: u64,
    pub current: FileRevision,
    pub incoming: PublishEntry,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BatchPublishResult {
    pub accepted: Vec<FileRevision>,
    pub conflicts: Vec<ConflictDetected>,
    pub notify_channel: String,
    pub db_transactions: u64,
}

#[derive(Debug, Default)]
struct FolderState {
    next_rev: u64,
    members: BTreeSet<String>,
    files: BTreeMap<String, FileRevision>,
    applied_rev: BTreeMap<String, u64>,
    drain_confirmations: BTreeMap<(String, u64), BTreeMap<String, String>>,
}

/// In-memory reference implementation of the HoardDB sync catalogue for
/// deterministic unit tests, conflict drills, and batch-rate verification.
#[derive(Debug, Default)]
pub struct MemoryCatalogue {
    folders: BTreeMap<String, FolderState>,
    total_transactions: u64,
}

impl MemoryCatalogue {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn total_transactions(&self) -> u64 {
        self.total_transactions
    }

    pub fn register_folder(&mut self, folder_id: &str, members: &[&str]) {
        let state = self
            .folders
            .entry(folder_id.to_owned())
            .or_insert_with(|| FolderState {
                next_rev: 1,
                ..FolderState::default()
            });
        for m in members {
            state.members.insert((*m).to_owned());
            state.applied_rev.entry((*m).to_owned()).or_insert(0);
        }
    }

    /// Publishes up to 1000 path changes in a single transaction, assigning a
    /// gap-free sequence of revisions to accepted entries and reporting CAS
    /// conflicts for entries whose `base_rev` no longer matches.
    pub fn publish_batch(
        &mut self,
        folder_id: &str,
        origin_node: &str,
        entries: Vec<PublishEntry>,
    ) -> Result<BatchPublishResult, CatalogueError> {
        if entries.len() > 1000 {
            return Err(CatalogueError::BatchTooLarge(entries.len()));
        }
        let folder = self
            .folders
            .get_mut(folder_id)
            .ok_or_else(|| CatalogueError::UnknownFolder(folder_id.to_owned()))?;

        self.total_transactions += 1;
        let mut accepted = Vec::new();
        let mut conflicts = Vec::new();

        for item in entries {
            if let Some(existing) = folder.files.get(&item.path)
                && existing.rev != item.base_rev
            {
                conflicts.push(ConflictDetected {
                    path: item.path.clone(),
                    expected_base_rev: item.base_rev,
                    current: existing.clone(),
                    incoming: item,
                });
                continue;
            }
            let rev = folder.next_rev;
            folder.next_rev += 1;
            let record = FileRevision {
                folder_id: folder_id.to_owned(),
                path: item.path.clone(),
                kind: item.kind,
                size_bytes: item.size_bytes,
                mtime_ns: item.mtime_ns,
                mode_bits: item.mode_bits,
                content_hash: item.content_hash,
                rev,
                deleted: item.deleted,
                origin_node: origin_node.to_owned(),
            };
            folder.files.insert(item.path, record.clone());
            accepted.push(record);
        }

        Ok(BatchPublishResult {
            accepted,
            conflicts,
            notify_channel: format!("sync_{folder_id}"),
            db_transactions: 1,
        })
    }

    /// Queries all revisions with `rev > after_rev` in ascending revision order.
    pub fn changes_since(
        &self,
        folder_id: &str,
        after_rev: u64,
        limit: usize,
    ) -> Result<Vec<FileRevision>, CatalogueError> {
        let folder = self
            .folders
            .get(folder_id)
            .ok_or_else(|| CatalogueError::UnknownFolder(folder_id.to_owned()))?;
        let mut out: Vec<FileRevision> = folder
            .files
            .values()
            .filter(|r| r.rev > after_rev)
            .cloned()
            .collect();
        out.sort_by_key(|r| r.rev);
        out.truncate(limit);
        Ok(out)
    }

    /// Records `applied_rev` for `node_id` and prunes tombstones that every
    /// member of the folder has already applied. Returns the number of pruned
    /// tombstones.
    pub fn acknowledge_applied(
        &mut self,
        folder_id: &str,
        node_id: &str,
        rev: u64,
    ) -> Result<usize, CatalogueError> {
        let folder = self
            .folders
            .get_mut(folder_id)
            .ok_or_else(|| CatalogueError::UnknownFolder(folder_id.to_owned()))?;
        self.total_transactions += 1;
        let entry = folder.applied_rev.entry(node_id.to_owned()).or_insert(0);
        if rev > *entry {
            *entry = rev;
        }
        let min_applied = folder
            .members
            .iter()
            .map(|m| folder.applied_rev.get(m).copied().unwrap_or(0))
            .min()
            .unwrap_or(0);
        let before = folder.files.len();
        folder
            .files
            .retain(|_, f| !(f.deleted && f.rev <= min_applied));
        Ok(before - folder.files.len())
    }

    /// Records a durable target confirmation for a drain folder item.
    pub fn confirm_drain(
        &mut self,
        folder_id: &str,
        path: &str,
        rev: u64,
        target_node: &str,
        content_hash: &str,
    ) -> Result<(), CatalogueError> {
        let folder = self
            .folders
            .get_mut(folder_id)
            .ok_or_else(|| CatalogueError::UnknownFolder(folder_id.to_owned()))?;
        self.total_transactions += 1;
        folder
            .drain_confirmations
            .entry((path.to_owned(), rev))
            .or_default()
            .insert(target_node.to_owned(), content_hash.to_owned());
        Ok(())
    }

    /// Returns true only when every target in `required_targets` has confirmed
    /// the exact `expected_hash` for `(path, rev)`.
    pub fn all_drain_targets_confirmed(
        &self,
        folder_id: &str,
        path: &str,
        rev: u64,
        required_targets: &[&str],
        expected_hash: &str,
    ) -> Result<bool, CatalogueError> {
        if required_targets.is_empty() {
            return Ok(false);
        }
        let folder = self
            .folders
            .get(folder_id)
            .ok_or_else(|| CatalogueError::UnknownFolder(folder_id.to_owned()))?;
        let Some(map) = folder.drain_confirmations.get(&(path.to_owned(), rev)) else {
            return Ok(false);
        };
        Ok(required_targets
            .iter()
            .all(|t| map.get(*t).is_some_and(|h| h == expected_hash)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file_entry(path: &str, hash: &str, base_rev: u64) -> PublishEntry {
        PublishEntry {
            path: path.to_owned(),
            kind: EntryKind::File,
            size_bytes: 128,
            mtime_ns: 1_700_000_000_000,
            mode_bits: 0o644,
            content_hash: hash.to_owned(),
            deleted: false,
            base_rev,
        }
    }

    #[test]
    fn batch_of_1000_files_uses_one_transaction_and_gap_free_revisions() {
        let mut cat = MemoryCatalogue::new();
        cat.register_folder("docs", &["eu3", "eu4"]);
        let batch: Vec<PublishEntry> = (0..1000)
            .map(|i| file_entry(&format!("f-{i:04}.txt"), "h1", 0))
            .collect();
        let res = cat.publish_batch("docs", "eu3", batch);
        assert!(res.is_ok());
        let res = match res {
            Ok(r) => r,
            Err(e) => panic!("{e}"),
        };
        assert_eq!(res.db_transactions, 1);
        assert_eq!(cat.total_transactions(), 1);
        assert_eq!(res.accepted.len(), 1000);
        assert_eq!(res.accepted[0].rev, 1);
        assert_eq!(res.accepted[999].rev, 1000);
        assert_eq!(res.notify_channel, "sync_docs");
    }

    #[test]
    fn cas_detects_concurrent_edit_conflict_and_prunes_tombstones_only_when_all_ack() {
        let mut cat = MemoryCatalogue::new();
        cat.register_folder("notes", &["hq0", "hq1"]);

        let r1 = cat.publish_batch("notes", "hq0", vec![file_entry("a.md", "h1", 0)]);
        assert!(r1.is_ok());
        let r2 = cat.publish_batch("notes", "hq1", vec![file_entry("a.md", "h2", 0)]);
        let r2 = match r2 {
            Ok(r) => r,
            Err(e) => panic!("{e}"),
        };
        assert!(r2.accepted.is_empty());
        assert_eq!(r2.conflicts.len(), 1);
        assert_eq!(r2.conflicts[0].current.rev, 1);

        // Delete at base_rev=1 -> rev=2
        let mut del = file_entry("a.md", "", 1);
        del.deleted = true;
        let r3 = cat.publish_batch("notes", "hq0", vec![del]);
        assert!(r3.is_ok());

        // Only hq0 acknowledges -> tombstone must remain
        assert_eq!(cat.acknowledge_applied("notes", "hq0", 2).ok(), Some(0));
        // Once hq1 also acknowledges -> tombstone is pruned
        assert_eq!(cat.acknowledge_applied("notes", "hq1", 2).ok(), Some(1));
    }

    #[test]
    fn schema_sql_defines_all_catalogue_tables() {
        for table in [
            "sync_folders",
            "sync_folder_members",
            "sync_file_revisions",
            "sync_applied_rev",
            "sync_conflicts",
            "sync_held_deletes",
            "sync_drain_confirmations",
        ] {
            assert!(SCHEMA_SQL.contains(table), "missing table {table}");
        }
    }
}
