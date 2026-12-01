use crate::stat_cache::{CachedEntry, EntryKind};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManifestEntry {
    pub rel_path: String,
    pub kind: EntryKind,
    pub size: i64,
    pub mtime_ns: i64,
    pub mode: i64,
    pub target: Option<String>,
    pub content_sha256: Option<String>,
}

impl From<&CachedEntry> for ManifestEntry {
    fn from(e: &CachedEntry) -> Self {
        Self {
            rel_path: e.rel_path.clone(),
            kind: e.kind.clone(),
            size: e.size,
            mtime_ns: e.mtime_ns,
            mode: e.mode,
            target: e.target.clone(),
            content_sha256: e.content_sha256.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub folder: String,
    pub root_hash: String,
    pub dir_hashes: BTreeMap<String, String>,
    pub entries: Vec<ManifestEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManifestDiff {
    pub equal: bool,
    pub only_left: Vec<String>,
    pub only_right: Vec<String>,
    pub changed: Vec<String>,
}

fn hex_encode(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

fn entry_fingerprint(e: &ManifestEntry) -> String {
    let mut h = Sha256::new();
    h.update(e.rel_path.as_bytes());
    h.update(b"\0");
    h.update(e.kind.as_str().as_bytes());
    h.update(b"\0");
    h.update(e.size.to_le_bytes());
    h.update(e.mtime_ns.to_le_bytes());
    h.update(e.mode.to_le_bytes());
    if let Some(t) = &e.target {
        h.update(b"T:");
        h.update(t.as_bytes());
    }
    if let Some(c) = &e.content_sha256 {
        h.update(b"H:");
        h.update(c.as_bytes());
    }
    hex_encode(&h.finalize())
}

/// Build a deterministic manifest and per-directory hash tree from sorted cached entries.
pub fn build_manifest(folder: &str, cached: &[CachedEntry]) -> Manifest {
    let mut entries: Vec<ManifestEntry> = cached.iter().map(ManifestEntry::from).collect();
    entries.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

    let mut by_dir: BTreeMap<String, Vec<String>> = BTreeMap::new();
    by_dir.entry(String::new()).or_default();

    for e in &entries {
        let parent = match e.rel_path.rsplit_once('/') {
            Some((p, _)) => p.to_owned(),
            None => String::new(),
        };
        by_dir
            .entry(parent)
            .or_default()
            .push(format!("{}:{}", e.rel_path, entry_fingerprint(e)));
        if e.kind == EntryKind::Dir {
            by_dir.entry(e.rel_path.clone()).or_default();
        }
    }

    let mut dir_hashes = BTreeMap::new();
    for (dir, items) in &by_dir {
        let mut h = Sha256::new();
        for item in items {
            h.update(item.as_bytes());
            h.update(b"\n");
        }
        dir_hashes.insert(dir.clone(), hex_encode(&h.finalize()));
    }

    let mut root_h = Sha256::new();
    for (dir, dh) in &dir_hashes {
        root_h.update(dir.as_bytes());
        root_h.update(b"=");
        root_h.update(dh.as_bytes());
        root_h.update(b"\n");
    }

    Manifest {
        folder: folder.to_owned(),
        root_hash: hex_encode(&root_h.finalize()),
        dir_hashes,
        entries,
    }
}

/// Compare two manifests (e.g., two nodes in observe mode) and list every difference.
pub fn diff_manifests(left: &Manifest, right: &Manifest) -> ManifestDiff {
    let lmap: BTreeMap<&str, &ManifestEntry> = left
        .entries
        .iter()
        .map(|e| (e.rel_path.as_str(), e))
        .collect();
    let rmap: BTreeMap<&str, &ManifestEntry> = right
        .entries
        .iter()
        .map(|e| (e.rel_path.as_str(), e))
        .collect();

    let mut only_left = Vec::new();
    let mut only_right = Vec::new();
    let mut changed = Vec::new();

    for (p, le) in &lmap {
        match rmap.get(p) {
            None => only_left.push((*p).to_owned()),
            Some(re) if le != re => changed.push((*p).to_owned()),
            Some(_) => {}
        }
    }
    for p in rmap.keys() {
        if !lmap.contains_key(p) {
            only_right.push((*p).to_owned());
        }
    }

    let equal = only_left.is_empty() && only_right.is_empty() && changed.is_empty();
    ManifestDiff {
        equal,
        only_left,
        only_right,
        changed,
    }
}
