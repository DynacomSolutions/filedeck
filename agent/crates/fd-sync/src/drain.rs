//! One-way drain folder engine (RFC 0001 §3.11, rows 32.231 to 32.233).
//!
//! A file drains from its source only when:
//! 1. It is settled (no open writer, `close_write` arrived or size+mtime stable).
//! 2. Every configured target has pulled, verified BLAKE3 tree hash, `fsync`ed,
//!    renamed into place, `fsync`ed parent dir, and confirmed the exact hash in
//!    the catalogue.
//! 3. A fresh hash of the source file still matches the confirmed hash.
//! 4. Removal on the source moves the file into `.filedeck-trash` (7-day
//!    retention, never `unlink`).

use std::fs;
use std::path::{Path, PathBuf};

use thiserror::Error;

use crate::catalogue::{CatalogueError, MemoryCatalogue};
use crate::chunker::chunk_bytes;
use crate::policy::{PolicyError, move_to_trash};

#[derive(Debug, Error)]
pub enum DrainError {
    #[error("catalogue error: {0}")]
    Catalogue(#[from] CatalogueError),
    #[error("policy error: {0}")]
    Policy(#[from] PolicyError),
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SettleState {
    pub has_open_writer: bool,
    pub close_write_seen: bool,
    pub size_and_mtime_stable: bool,
}

impl SettleState {
    pub fn is_settled(self) -> bool {
        !self.has_open_writer && (self.close_write_seen || self.size_and_mtime_stable)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DrainOutcome {
    WaitingNotSettled,
    WaitingTargets,
    SourceModifiedRequeue { current_hash: String },
    DrainedToTrash { trash_path: PathBuf, bytes: u64 },
}

/// Evaluates whether `rel_path` in `folder_id` can drain from `source_root` to
/// `.filedeck-trash`, enforcing settle check, all-target hash confirmation, and
/// pre-removal source re-hash verification.
#[allow(clippy::too_many_arguments)]
pub fn try_drain_file(
    catalogue: &MemoryCatalogue,
    folder_id: &str,
    source_root: &Path,
    rel_path: &str,
    rev: u64,
    confirmed_hash: &str,
    required_targets: &[&str],
    settle: SettleState,
    trash_stamp: &str,
) -> Result<DrainOutcome, DrainError> {
    if !settle.is_settled() {
        return Ok(DrainOutcome::WaitingNotSettled);
    }

    let all_confirmed = catalogue.all_drain_targets_confirmed(
        folder_id,
        rel_path,
        rev,
        required_targets,
        confirmed_hash,
    )?;
    if !all_confirmed {
        return Ok(DrainOutcome::WaitingTargets);
    }

    let src = source_root.join(rel_path);
    let data = fs::read(&src)?;
    let bytes = data.len() as u64;
    let plan = chunk_bytes(&data);
    if plan.root_hash != confirmed_hash {
        return Ok(DrainOutcome::SourceModifiedRequeue {
            current_hash: plan.root_hash,
        });
    }

    let trash_path = move_to_trash(source_root, rel_path, trash_stamp)?;
    Ok(DrainOutcome::DrainedToTrash { trash_path, bytes })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn drain_waits_for_all_targets_and_checks_source_hash_before_trashing() {
        let dir = match tempdir() {
            Ok(d) => d,
            Err(e) => panic!("{e}"),
        };
        let payload = b"recorded video clip";
        assert!(fs::write(dir.path().join("clip.mp4"), payload).is_ok());
        let hash = chunk_bytes(payload).root_hash;

        let mut cat = MemoryCatalogue::new();
        cat.register_folder("mac-drain", &["mac", "eu3", "eu4"]);
        let targets = ["eu3", "eu4"];

        // Unsettled (open writer) -> never drains
        let unsettled = SettleState {
            has_open_writer: true,
            close_write_seen: false,
            size_and_mtime_stable: false,
        };
        assert_eq!(
            try_drain_file(
                &cat,
                "mac-drain",
                dir.path(),
                "clip.mp4",
                1,
                &hash,
                &targets,
                unsettled,
                "20261201"
            )
            .ok(),
            Some(DrainOutcome::WaitingNotSettled)
        );

        let settled = SettleState {
            has_open_writer: false,
            close_write_seen: true,
            size_and_mtime_stable: true,
        };

        // Only eu3 confirmed -> still waits for eu4
        assert!(
            cat.confirm_drain("mac-drain", "clip.mp4", 1, "eu3", &hash)
                .is_ok()
        );
        assert_eq!(
            try_drain_file(
                &cat,
                "mac-drain",
                dir.path(),
                "clip.mp4",
                1,
                &hash,
                &targets,
                settled,
                "20261201"
            )
            .ok(),
            Some(DrainOutcome::WaitingTargets)
        );
        assert!(dir.path().join("clip.mp4").is_file());

        // Both eu3 and eu4 confirm -> moves to .filedeck-trash
        assert!(
            cat.confirm_drain("mac-drain", "clip.mp4", 1, "eu4", &hash)
                .is_ok()
        );
        let outcome = try_drain_file(
            &cat,
            "mac-drain",
            dir.path(),
            "clip.mp4",
            1,
            &hash,
            &targets,
            settled,
            "20261201",
        );
        assert!(matches!(
            outcome,
            Ok(DrainOutcome::DrainedToTrash { bytes: 19, .. })
        ));
        assert!(!dir.path().join("clip.mp4").exists());
        assert!(
            dir.path()
                .join(".filedeck-trash/20261201/clip.mp4")
                .is_file()
        );
    }

    #[test]
    fn drain_aborts_and_requeues_if_source_changed_after_confirmation() {
        let dir = match tempdir() {
            Ok(d) => d,
            Err(e) => panic!("{e}"),
        };
        let v1 = b"version 1";
        let v1_hash = chunk_bytes(v1).root_hash;
        assert!(fs::write(dir.path().join("doc.bin"), b"version 2 edited").is_ok());

        let mut cat = MemoryCatalogue::new();
        cat.register_folder("mac-drain", &["mac", "eu4"]);
        assert!(
            cat.confirm_drain("mac-drain", "doc.bin", 1, "eu4", &v1_hash)
                .is_ok()
        );

        let settled = SettleState {
            has_open_writer: false,
            close_write_seen: true,
            size_and_mtime_stable: true,
        };
        let outcome = try_drain_file(
            &cat,
            "mac-drain",
            dir.path(),
            "doc.bin",
            1,
            &v1_hash,
            &["eu4"],
            settled,
            "20261201",
        );
        assert!(matches!(
            outcome,
            Ok(DrainOutcome::SourceModifiedRequeue { .. })
        ));
        assert!(
            dir.path().join("doc.bin").is_file(),
            "modified source must not be trashed"
        );
    }
}
