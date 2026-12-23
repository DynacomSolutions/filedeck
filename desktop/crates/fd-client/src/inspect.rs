//! Types for file preview, entry properties, permissions, Git metadata and folder size jobs.

use serde::{Deserialize, Serialize};

/// A slice of file bytes read for previewing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileRead {
    pub bytes: Vec<u8>,
    pub truncated: bool,
    pub total_size: u64,
}

/// Detailed filesystem metadata returned by `GET /api/fs/props`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryProps {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub size: u64,
    #[serde(default)]
    pub disk_bytes: u64,
    #[serde(default)]
    pub mtime: i64,
    #[serde(default)]
    pub atime: i64,
    #[serde(default)]
    pub ctime: i64,
    #[serde(default)]
    pub mode: u32,
    #[serde(default)]
    pub uid: u32,
    #[serde(default)]
    pub gid: u32,
    #[serde(default)]
    pub owner: Option<String>,
    #[serde(default)]
    pub group: Option<String>,
    #[serde(default)]
    pub nlink: u64,
    #[serde(default)]
    pub ino: u64,
    #[serde(default)]
    pub link_target: Option<String>,
    #[serde(default)]
    pub link_dir: bool,
}

impl EntryProps {
    /// Formats Unix permission bits as a 10-character symbolic mode string (e.g. `-rwxr-xr-x`).
    pub fn symbolic_mode(mode: u32, kind: &str) -> String {
        let prefix = match kind {
            "dir" => 'd',
            "symlink" => 'l',
            _ => '-',
        };
        let bit = |mask: u32, ch: char| if mode & mask != 0 { ch } else { '-' };
        let mut out = String::with_capacity(10);
        out.push(prefix);
        out.push(bit(0o400, 'r'));
        out.push(bit(0o200, 'w'));
        out.push(match (mode & 0o100 != 0, mode & 0o4000 != 0) {
            (true, true) => 's',
            (false, true) => 'S',
            (true, false) => 'x',
            (false, false) => '-',
        });
        out.push(bit(0o040, 'r'));
        out.push(bit(0o020, 'w'));
        out.push(match (mode & 0o010 != 0, mode & 0o2000 != 0) {
            (true, true) => 's',
            (false, true) => 'S',
            (true, false) => 'x',
            (false, false) => '-',
        });
        out.push(bit(0o004, 'r'));
        out.push(bit(0o002, 'w'));
        out.push(match (mode & 0o001 != 0, mode & 0o1000 != 0) {
            (true, true) => 't',
            (false, true) => 'T',
            (true, false) => 'x',
            (false, false) => '-',
        });
        out
    }

    /// Formats the lower 12 permission bits as a 4-digit octal string.
    pub fn octal_mode(mode: u32) -> String {
        format!("{:04o}", mode & 0o7777)
    }
}

/// Request body for `POST /api/fs/perms`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermsChange {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(skip_serializing_if = "std::ops::Not::not", default)]
    pub recursive: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}

/// Outcome of a permission change (`POST /api/fs/perms`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermsResult {
    #[serde(default)]
    pub changed: u64,
    #[serde(default)]
    pub skipped: u64,
    #[serde(default)]
    pub errors: u64,
    /// True when the server accepted a background job rather than applying immediately.
    #[serde(default)]
    pub queued: bool,
}

/// Read-only Git repository summary (`GET /api/git/info`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitSummary {
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub detached: bool,
    #[serde(default)]
    pub head: Option<String>,
    #[serde(default)]
    pub upstream: Option<String>,
    #[serde(default)]
    pub ahead: u64,
    #[serde(default)]
    pub behind: u64,
    #[serde(default)]
    pub staged: u64,
    #[serde(default)]
    pub modified: u64,
    #[serde(default)]
    pub untracked: u64,
    #[serde(default)]
    pub conflicted: u64,
    #[serde(default)]
    pub pending: bool,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitCommit {
    pub hash: String,
    #[serde(default)]
    pub author: String,
    #[serde(default)]
    pub email: String,
    #[serde(default)]
    pub date: String,
    #[serde(default)]
    pub subject: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitRemote {
    pub name: String,
    pub url: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitCounts {
    #[serde(default)]
    pub staged: u64,
    #[serde(default)]
    pub modified: u64,
    #[serde(default)]
    pub untracked: u64,
    #[serde(default)]
    pub conflicted: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileInfo {
    #[serde(default)]
    pub tracked: bool,
    #[serde(default)]
    pub letters: String,
    #[serde(default)]
    pub last_commit: Option<GitCommit>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitRepoInfo {
    pub root: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub rel: String,
    #[serde(default)]
    pub summary: GitSummary,
    #[serde(default)]
    pub last_commit: Option<GitCommit>,
    #[serde(default)]
    pub stash: u64,
    #[serde(default)]
    pub remotes: Vec<GitRemote>,
    #[serde(default)]
    pub counts: GitCounts,
    #[serde(default)]
    pub file: Option<GitFileInfo>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitInfo {
    #[serde(default)]
    pub repo: Option<GitRepoInfo>,
}

/// Progress snapshot reported by a running folder size job.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SizeJobProgress {
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub entries: u64,
}

/// Final measurement reported by a completed folder size job.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SizeJobResult {
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub disk_bytes: u64,
    #[serde(default)]
    pub files: u64,
    #[serde(default)]
    pub dirs: u64,
    #[serde(default)]
    pub symlinks: u64,
    #[serde(default)]
    pub truncated: bool,
    #[serde(default)]
    pub mounts_skipped: u64,
    #[serde(default)]
    pub errors: u64,
}

fn default_true() -> bool {
    true
}

/// A folder size job returned by `/api/jobs/size`, `/api/jobs/{id}`, or `/api/jobs/{id}/cancel`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SizeJobView {
    pub id: String,
    #[serde(default)]
    pub kind: String,
    #[serde(default)]
    pub state: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub requested_path: Option<String>,
    #[serde(default = "default_true")]
    pub cancelable: bool,
    #[serde(default)]
    pub progress: SizeJobProgress,
    #[serde(default)]
    pub result: Option<SizeJobResult>,
    #[serde(default)]
    pub error: Option<String>,
}

impl SizeJobView {
    pub fn is_live(&self) -> bool {
        matches!(self.state.as_str(), "queued" | "running")
    }

    pub fn matches_path(&self, path: &str) -> bool {
        fn norm(value: &str) -> &str {
            let trimmed = value.trim_end_matches('/');
            if trimmed.is_empty() { "/" } else { trimmed }
        }
        let target = norm(path);
        self.path.as_deref().is_some_and(|p| norm(p) == target)
            || self
                .requested_path
                .as_deref()
                .is_some_and(|p| norm(p) == target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entry_props_formats_symbolic_and_octal_modes() {
        assert_eq!(EntryProps::symbolic_mode(0o644, "file"), "-rw-r--r--");
        assert_eq!(EntryProps::symbolic_mode(0o755, "dir"), "drwxr-xr-x");
        assert_eq!(EntryProps::symbolic_mode(0o4755, "file"), "-rwsr-xr-x");
        assert_eq!(EntryProps::symbolic_mode(0o2750, "dir"), "drwxr-s---");
        assert_eq!(EntryProps::symbolic_mode(0o1777, "dir"), "drwxrwxrwt");
        assert_eq!(EntryProps::octal_mode(0o644), "0644");
        assert_eq!(EntryProps::octal_mode(0o100755), "0755");
    }

    #[test]
    fn size_job_view_matches_paths_and_live_states() {
        let mut job = SizeJobView {
            id: "sz-1".to_owned(),
            kind: "size".to_owned(),
            state: "running".to_owned(),
            path: Some("/data/docs/".to_owned()),
            requested_path: None,
            cancelable: true,
            progress: SizeJobProgress::default(),
            result: None,
            error: None,
        };
        assert!(job.is_live());
        assert!(job.matches_path("/data/docs"));
        assert!(job.matches_path("/data/docs/"));
        assert!(!job.matches_path("/data/other"));

        job.state = "queued".to_owned();
        assert!(job.is_live());
        job.state = "done".to_owned();
        assert!(!job.is_live());
        job.state = "cancelled".to_owned();
        assert!(!job.is_live());
    }
}
