use crate::stat_cache::{StatCache, SyncError};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncBufRead, AsyncBufReadExt};

#[derive(Debug, Clone)]
pub struct WatchedFolder {
    pub id: String,
    pub root: PathBuf,
}

#[derive(Debug, Deserialize)]
pub struct WireEvent {
    pub kind: String,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub from: Option<String>,
    #[serde(default)]
    pub cursor: Option<String>,
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct ApplyStats {
    pub events_processed: usize,
    pub lstats: usize,
    pub targeted_checks: usize,
}

/// Apply one NDJSON event line from the FileDeck node events socket to the stat cache (observe mode).
pub fn apply_event_line(
    cache: &StatCache,
    stream_key: &str,
    folders: &[WatchedFolder],
    line: &str,
) -> Result<ApplyStats, SyncError> {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return Ok(ApplyStats::default());
    }
    let ev: WireEvent = serde_json::from_str(trimmed)?;
    let mut stats = ApplyStats {
        events_processed: 1,
        ..ApplyStats::default()
    };

    if ev.kind == "overflow" || ev.kind == "reset" {
        for f in folders {
            let prefix = ev
                .path
                .as_deref()
                .and_then(|p| rel_under(&f.root, Path::new(p)))
                .unwrap_or_default();
            cache.targeted_stat_check(&f.id, &f.root, &prefix)?;
            stats.targeted_checks += 1;
        }
    } else {
        for raw_path in [ev.path.as_deref(), ev.from.as_deref()]
            .into_iter()
            .flatten()
        {
            for f in folders {
                if let Some(rel) = rel_under(&f.root, Path::new(raw_path))
                    && !rel.is_empty()
                {
                    cache.apply_lstat(&f.id, &f.root, &rel)?;
                    stats.lstats += 1;
                }
            }
        }
    }

    if let Some(cur) = ev.cursor.as_deref() {
        cache.set_cursor(stream_key, cur)?;
    }
    Ok(stats)
}

/// Consume an NDJSON event stream until EOF, updating `StatCache` with one `lstat` per event.
pub async fn consume_stream<R: AsyncBufRead + Unpin>(
    mut reader: R,
    cache: &StatCache,
    stream_key: &str,
    folders: &[WatchedFolder],
) -> Result<ApplyStats, SyncError> {
    let mut total = ApplyStats::default();
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            break;
        }
        let s = apply_event_line(cache, stream_key, folders, &line)?;
        total.events_processed += s.events_processed;
        total.lstats += s.lstats;
        total.targeted_checks += s.targeted_checks;
    }
    Ok(total)
}

fn rel_under(root: &Path, full: &Path) -> Option<String> {
    let rel = full.strip_prefix(root).ok()?;
    Some(rel.to_string_lossy().into_owned())
}
