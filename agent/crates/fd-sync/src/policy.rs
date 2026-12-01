//! Folder roles, conflict resolution, marker check, 7-day trash delete, and
//! mass-delete safety gate (RFC 0001 §3.5 & §3.6, row 32.223).

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use thiserror::Error;

pub const MARKER_FILE: &str = ".filedeck-sync";
pub const TRASH_DIR: &str = ".filedeck-trash";
pub const TRASH_RETENTION_DAYS: u64 = 7;
pub const MASS_DELETE_ABS_LIMIT: usize = 1000;
pub const MASS_DELETE_PCT_LIMIT: f64 = 0.05;

#[derive(Debug, Error)]
pub enum PolicyError {
    #[error("folder marker {MARKER_FILE} is missing under {0}; folder paused")]
    MissingMarker(String),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum FolderRole {
    SendReceive,
    SendOnly,
    ReceiveOnly,
    DrainSource,
    DrainTarget,
}

impl FolderRole {
    pub fn publishes_local(self) -> bool {
        matches!(
            self,
            FolderRole::SendReceive | FolderRole::SendOnly | FolderRole::DrainSource
        )
    }

    pub fn applies_remote(self) -> bool {
        matches!(
            self,
            FolderRole::SendReceive | FolderRole::ReceiveOnly | FolderRole::DrainTarget
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConflictDecision {
    pub winner_node: String,
    pub loser_node: String,
    pub conflict_copy_path: String,
}

/// Resolves a concurrent edit conflict using RFC 0001 §3.5:
/// keep both versions; newer `mtime_ns` (tie: lower `node_id`) keeps the
/// original name, and the loser becomes `name.sync-conflict-<stamp>-<node>.ext`.
pub fn resolve_conflict(
    rel_path: &str,
    node_a: &str,
    mtime_a: i64,
    node_b: &str,
    mtime_b: i64,
    stamp_yyyymmdd_hhmmss: &str,
) -> ConflictDecision {
    let a_wins = if mtime_a != mtime_b {
        mtime_a > mtime_b
    } else {
        node_a <= node_b
    };
    let (winner, loser) = if a_wins {
        (node_a, node_b)
    } else {
        (node_b, node_a)
    };
    let conflict_copy_path = format_conflict_name(rel_path, stamp_yyyymmdd_hhmmss, loser);
    ConflictDecision {
        winner_node: winner.to_owned(),
        loser_node: loser.to_owned(),
        conflict_copy_path,
    }
}

pub fn format_conflict_name(rel_path: &str, stamp: &str, loser_node: &str) -> String {
    let p = Path::new(rel_path);
    let parent = p
        .parent()
        .map(|d| d.to_string_lossy().into_owned())
        .unwrap_or_default();
    let file_name = p
        .file_name()
        .map(|f| f.to_string_lossy().into_owned())
        .unwrap_or_else(|| rel_path.to_owned());
    let conflict_name = match file_name.rfind('.') {
        Some(dot) if dot > 0 => {
            let (stem, ext) = file_name.split_at(dot);
            format!("{stem}.sync-conflict-{stamp}-{loser_node}{ext}")
        }
        _ => format!("{file_name}.sync-conflict-{stamp}-{loser_node}"),
    };
    if parent.is_empty() {
        conflict_name
    } else {
        format!("{parent}/{conflict_name}")
    }
}

/// Verifies `.filedeck-sync` exists at `folder_root` so an unmounted disk
/// cannot look like an empty folder and trigger deletes.
pub fn require_marker(folder_root: &Path) -> Result<(), PolicyError> {
    if folder_root.join(MARKER_FILE).is_file() {
        Ok(())
    } else {
        Err(PolicyError::MissingMarker(
            folder_root.display().to_string(),
        ))
    }
}

/// Returns true when a delete batch must stop and wait for operator approval
/// (RFC 0001 §3.6: > 1000 files OR > 5% of the folder's file count).
pub fn requires_mass_delete_approval(delete_count: usize, folder_file_count: usize) -> bool {
    if delete_count > MASS_DELETE_ABS_LIMIT {
        return true;
    }
    if folder_file_count > 0
        && (delete_count as f64) / (folder_file_count as f64) > MASS_DELETE_PCT_LIMIT
    {
        return true;
    }
    false
}

/// Moves `rel_path` under `folder_root` into `<folder_root>/.filedeck-trash/`
/// (7-day soft delete, never `unlink`). Returns the trash destination path.
pub fn move_to_trash(
    folder_root: &Path,
    rel_path: &str,
    stamp: &str,
) -> Result<PathBuf, PolicyError> {
    let src = folder_root.join(rel_path);
    let trash_root = folder_root.join(TRASH_DIR).join(stamp);
    let dst = trash_root.join(rel_path);
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::rename(&src, &dst)?;
    Ok(dst)
}

/// Returns true for Syncthing overlap metadata files that FileDeck sync ignores
/// by default during shadow runs and cutover (RFC 0001 §3.6).
pub fn is_default_ignored(rel_path: &str) -> bool {
    let name = Path::new(rel_path)
        .file_name()
        .map(|n| n.to_string_lossy())
        .unwrap_or_default();
    if matches!(
        name.as_ref(),
        ".stfolder" | ".stignore" | ".stversions" | ".filedeck-sync" | ".filedeck-trash"
    ) {
        return true;
    }
    if name.starts_with("~syncthing~")
        || (name.starts_with(".syncthing.") && name.ends_with(".tmp"))
        || (name.starts_with(".fdsync-") && name.ends_with(".part"))
    {
        return true;
    }
    rel_path
        .split('/')
        .any(|seg| matches!(seg, ".stversions" | ".filedeck-trash"))
}

/// Exponential backoff for per-file `EIO` / read-error retries, capped at 1 hour.
pub fn eio_backoff(attempt: u32) -> Duration {
    let secs = 30u64.saturating_mul(1u64 << attempt.min(7));
    Duration::from_secs(secs.min(3600))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn conflict_resolution_keeps_newer_mtime_and_breaks_ties_by_node_id() {
        let d = resolve_conflict("docs/plan.md", "hq0", 200, "eu4", 100, "20261201-190000");
        assert_eq!(d.winner_node, "hq0");
        assert_eq!(d.loser_node, "eu4");
        assert_eq!(
            d.conflict_copy_path,
            "docs/plan.sync-conflict-20261201-190000-eu4.md"
        );

        let tie = resolve_conflict("notes", "hq0", 500, "eu4", 500, "20261201-190000");
        assert_eq!(tie.winner_node, "eu4");
        assert_eq!(
            tie.conflict_copy_path,
            "notes.sync-conflict-20261201-190000-hq0"
        );
    }

    #[test]
    fn mass_delete_guard_triggers_above_1000_or_5_percent() {
        assert!(!requires_mass_delete_approval(10, 1000));
        assert!(requires_mass_delete_approval(51, 1000));
        assert!(requires_mass_delete_approval(1001, 100_000));
        assert!(!requires_mass_delete_approval(1000, 100_000));
    }

    #[test]
    fn marker_and_trash_move_protect_against_data_loss() {
        let dir = match tempdir() {
            Ok(d) => d,
            Err(e) => panic!("{e}"),
        };
        assert!(require_marker(dir.path()).is_err());
        assert!(fs::write(dir.path().join(MARKER_FILE), b"").is_ok());
        assert!(require_marker(dir.path()).is_ok());

        assert!(fs::write(dir.path().join("hello.txt"), b"data").is_ok());
        let trashed = move_to_trash(dir.path(), "hello.txt", "20261201");
        assert!(trashed.is_ok());
        assert!(!dir.path().join("hello.txt").exists());
        assert!(
            dir.path()
                .join(".filedeck-trash/20261201/hello.txt")
                .is_file()
        );
    }

    #[test]
    fn default_ignores_cover_syncthing_and_temp_files() {
        assert!(is_default_ignored(".stfolder"));
        assert!(is_default_ignored("a/b/.syncthing.foo.tmp"));
        assert!(is_default_ignored(".stversions/old.txt"));
        assert!(is_default_ignored(".fdsync-42.part"));
        assert!(!is_default_ignored("docs/readme.md"));
    }
}
