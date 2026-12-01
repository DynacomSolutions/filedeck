//! FastCDC content-defined chunking, BLAKE3 tree hashing, and crash-resumable
//! transfer spool (RFC 0001 §3.4 & §3.7, row 32.222).

use std::collections::BTreeSet;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use fastcdc::v2020::FastCDC;
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Files strictly smaller than 4 MiB are hashed as one chunk whose hash is the file hash.
pub const SINGLE_CHUNK_THRESHOLD: usize = 4 * 1024 * 1024;
pub const CDC_MIN_SIZE: u32 = 256 * 1024;
pub const CDC_AVG_SIZE: u32 = 1024 * 1024;
pub const CDC_MAX_SIZE: u32 = 4 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum ChunkError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("chunk hash mismatch at offset {offset}: expected {expected}, got {actual}")]
    HashMismatch {
        offset: u64,
        expected: String,
        actual: String,
    },
    #[error("incomplete transfer: {missing} chunk(s) missing")]
    Incomplete { missing: usize },
    #[error("tree hash mismatch: expected {expected}, got {actual}")]
    TreeHashMismatch { expected: String, actual: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChunkMeta {
    pub offset: u64,
    pub length: usize,
    pub hash: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChunkPlan {
    pub total_size: u64,
    pub root_hash: String,
    pub chunks: Vec<ChunkMeta>,
}

/// Computes the BLAKE3 root hash over an ordered slice of hex chunk hashes.
/// For a single chunk, the chunk hash IS the root hash (RFC 0001 §3.4).
pub fn compute_tree_hash(chunks: &[ChunkMeta]) -> String {
    if chunks.len() == 1 {
        return chunks[0].hash.clone();
    }
    let mut hasher = blake3::Hasher::new();
    for c in chunks {
        hasher.update(c.hash.as_bytes());
        hasher.update(b"\n");
    }
    hasher.finalize().to_hex().to_string()
}

/// Splits `data` using RFC 0001 §3.4 rules: single chunk under 4 MiB, FastCDC
/// (256 KiB min, 1 MiB avg, 4 MiB max) at or above 4 MiB, with BLAKE3 hashes.
pub fn chunk_bytes(data: &[u8]) -> ChunkPlan {
    if data.len() < SINGLE_CHUNK_THRESHOLD {
        let hash = blake3::hash(data).to_hex().to_string();
        let chunks = vec![ChunkMeta {
            offset: 0,
            length: data.len(),
            hash: hash.clone(),
        }];
        return ChunkPlan {
            total_size: data.len() as u64,
            root_hash: hash,
            chunks,
        };
    }

    let cdc = FastCDC::new(data, CDC_MIN_SIZE, CDC_AVG_SIZE, CDC_MAX_SIZE);
    let mut chunks = Vec::new();
    for entry in cdc {
        let slice = &data[entry.offset..entry.offset + entry.length];
        let hash = blake3::hash(slice).to_hex().to_string();
        chunks.push(ChunkMeta {
            offset: entry.offset as u64,
            length: entry.length,
            hash,
        });
    }
    let root_hash = compute_tree_hash(&chunks);
    ChunkPlan {
        total_size: data.len() as u64,
        root_hash,
        chunks,
    }
}

/// Crash-resumable `.fdsync-<rev>.part` file writer that verifies each chunk
/// BLAKE3 hash on arrival, resumes from already-valid chunks on disk after a
/// crash, checks the tree hash, calls `fsync`, and atomically renames into place.
pub struct TransferSpool {
    part_path: PathBuf,
    plan: ChunkPlan,
    completed: BTreeSet<usize>,
}

impl TransferSpool {
    pub fn open(dest_dir: &Path, rev: u64, plan: ChunkPlan) -> Result<Self, ChunkError> {
        fs::create_dir_all(dest_dir)?;
        let part_path = dest_dir.join(format!(".fdsync-{rev}.part"));
        let mut completed = BTreeSet::new();

        if part_path.exists() {
            let mut file = File::open(&part_path)?;
            let file_len = file.metadata()?.len();
            for (idx, chunk) in plan.chunks.iter().enumerate() {
                if chunk.offset + chunk.length as u64 <= file_len {
                    file.seek(SeekFrom::Start(chunk.offset))?;
                    let mut buf = vec![0u8; chunk.length];
                    file.read_exact(&mut buf)?;
                    let actual = blake3::hash(&buf).to_hex().to_string();
                    if actual == chunk.hash {
                        completed.insert(idx);
                    }
                }
            }
        } else {
            let file = OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&part_path)?;
            file.set_len(plan.total_size)?;
        }

        Ok(Self {
            part_path,
            plan,
            completed,
        })
    }

    pub fn missing_indices(&self) -> Vec<usize> {
        (0..self.plan.chunks.len())
            .filter(|i| !self.completed.contains(i))
            .collect()
    }

    pub fn write_chunk(&mut self, index: usize, bytes: &[u8]) -> Result<(), ChunkError> {
        let meta = &self.plan.chunks[index];
        let actual = blake3::hash(bytes).to_hex().to_string();
        if actual != meta.hash || bytes.len() != meta.length {
            return Err(ChunkError::HashMismatch {
                offset: meta.offset,
                expected: meta.hash.clone(),
                actual,
            });
        }
        let mut file = OpenOptions::new().write(true).open(&self.part_path)?;
        file.seek(SeekFrom::Start(meta.offset))?;
        file.write_all(bytes)?;
        self.completed.insert(index);
        if self.completed.len().is_multiple_of(64) {
            file.sync_data()?;
        }
        Ok(())
    }

    /// Verifies all chunks are present, verifies the tree hash, `fsync`s the
    /// `.part` file, atomically renames to `final_path`, and `fsync`s the parent.
    pub fn commit(self, final_path: &Path) -> Result<String, ChunkError> {
        let missing = self.missing_indices();
        if !missing.is_empty() {
            return Err(ChunkError::Incomplete {
                missing: missing.len(),
            });
        }
        let tree_hash = compute_tree_hash(&self.plan.chunks);
        if tree_hash != self.plan.root_hash {
            return Err(ChunkError::TreeHashMismatch {
                expected: self.plan.root_hash,
                actual: tree_hash,
            });
        }
        let file = OpenOptions::new().read(true).open(&self.part_path)?;
        file.sync_all()?;
        drop(file);
        if let Some(parent) = final_path.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::rename(&self.part_path, final_path)?;
        if let Some(parent) = final_path.parent()
            && let Ok(dir) = File::open(parent)
        {
            let _ = dir.sync_all();
        }
        Ok(tree_hash)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn small_file_is_single_chunk_and_large_file_uses_fastcdc() {
        let small = vec![42u8; 64 * 1024];
        let p_small = chunk_bytes(&small);
        assert_eq!(p_small.chunks.len(), 1);
        assert_eq!(p_small.root_hash, p_small.chunks[0].hash);

        // 5 MiB deterministic pseudo-random buffer
        let mut large = vec![0u8; 5 * 1024 * 1024];
        let mut x: u64 = 0x1234_5678_9abc_def0;
        for b in &mut large {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            *b = (x & 0xff) as u8;
        }
        let p_large = chunk_bytes(&large);
        assert!(
            p_large.chunks.len() >= 2,
            "5 MiB file splits into multiple FastCDC chunks"
        );
        assert_eq!(
            p_large.chunks.iter().map(|c| c.length).sum::<usize>(),
            large.len()
        );
    }

    #[test]
    fn spool_resumes_after_crash_and_rejects_corrupt_chunk() {
        let dir = match tempdir() {
            Ok(d) => d,
            Err(e) => panic!("{e}"),
        };
        let mut data = vec![0u8; 5 * 1024 * 1024];
        let mut x: u64 = 0xdead_beef_cafe_babe;
        for b in &mut data {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            *b = (x & 0xff) as u8;
        }
        let plan = chunk_bytes(&data);

        // Write first chunk only, then simulate crash by dropping spool
        let mut spool = match TransferSpool::open(dir.path(), 7, plan.clone()) {
            Ok(s) => s,
            Err(e) => panic!("{e}"),
        };
        let c0 = &plan.chunks[0];
        assert!(
            spool
                .write_chunk(0, &data[c0.offset as usize..c0.offset as usize + c0.length])
                .is_ok()
        );
        // Corrupt chunk 1 must be rejected
        assert!(spool.write_chunk(1, &[0u8; 16]).is_err());
        drop(spool);

        // Re-open spool after crash: chunk 0 is already valid on disk!
        let mut resumed = match TransferSpool::open(dir.path(), 7, plan.clone()) {
            Ok(s) => s,
            Err(e) => panic!("{e}"),
        };
        let missing = resumed.missing_indices();
        assert!(!missing.contains(&0), "chunk 0 must be preserved on resume");
        for idx in missing {
            let c = &plan.chunks[idx];
            assert!(
                resumed
                    .write_chunk(idx, &data[c.offset as usize..c.offset as usize + c.length])
                    .is_ok()
            );
        }

        let target = dir.path().join("restored.bin");
        let hash = match resumed.commit(&target) {
            Ok(h) => h,
            Err(e) => panic!("{e}"),
        };
        assert_eq!(hash, plan.root_hash);
        assert_eq!(fs::read(&target).ok().as_deref(), Some(data.as_slice()));
    }
}
