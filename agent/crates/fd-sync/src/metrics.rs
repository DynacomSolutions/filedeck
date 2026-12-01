//! Prometheus metrics exposition for `filedeck-syncd` (RFC 0001 §3.10 & §3.11,
//! rows 32.224 & 32.233). Every series starts at 0.

use std::collections::BTreeMap;
use std::fmt::Write;

#[derive(Debug, Default, Clone)]
pub struct SyncMetrics {
    pub events_total: BTreeMap<(String, String, String), u64>,
    pub stream_cursor_lag_seconds: BTreeMap<String, f64>,
    pub dirty_paths: BTreeMap<(String, String), u64>,
    pub out_of_sync_bytes: BTreeMap<(String, String), u64>,
    pub out_of_sync_files: BTreeMap<(String, String), u64>,
    pub oldest_unsynced_seconds: BTreeMap<(String, String), f64>,
    pub resync_total: BTreeMap<(String, String, String), u64>,
    pub bytes_total: BTreeMap<(String, String, String, String), u64>,
    pub conflicts_total: BTreeMap<String, u64>,
    pub held_deletes: BTreeMap<String, u64>,
    pub local_changes: BTreeMap<String, u64>,
    pub file_errors: BTreeMap<(String, String), u64>,
    pub db_up: u8,
    pub peer_up: BTreeMap<String, u8>,
    pub drain_queue_files: BTreeMap<(String, String), u64>,
    pub drain_oldest_seconds: BTreeMap<(String, String), f64>,
    pub drain_bytes_total: BTreeMap<(String, String), u64>,
    pub drain_failures_total: BTreeMap<(String, String, String), u64>,
}

impl SyncMetrics {
    pub fn render_prometheus(&self) -> String {
        let mut out = String::new();
        let _ = writeln!(out, "# TYPE filedeck_sync_db_up gauge");
        let _ = writeln!(out, "filedeck_sync_db_up {}", self.db_up);

        let _ = writeln!(out, "# TYPE filedeck_sync_events_total counter");
        for ((node, folder, kind), v) in &self.events_total {
            let _ = writeln!(
                out,
                "filedeck_sync_events_total{{node=\"{node}\",folder=\"{folder}\",kind=\"{kind}\"}} {v}"
            );
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_stream_cursor_lag_seconds gauge");
        for (node, v) in &self.stream_cursor_lag_seconds {
            let _ = writeln!(
                out,
                "filedeck_sync_stream_cursor_lag_seconds{{node=\"{node}\"}} {v}"
            );
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_dirty_paths gauge");
        for ((node, folder), v) in &self.dirty_paths {
            let _ = writeln!(
                out,
                "filedeck_sync_dirty_paths{{node=\"{node}\",folder=\"{folder}\"}} {v}"
            );
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_out_of_sync_bytes gauge");
        for ((node, folder), v) in &self.out_of_sync_bytes {
            let _ = writeln!(
                out,
                "filedeck_sync_out_of_sync_bytes{{node=\"{node}\",folder=\"{folder}\"}} {v}"
            );
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_out_of_sync_files gauge");
        for ((node, folder), v) in &self.out_of_sync_files {
            let _ = writeln!(
                out,
                "filedeck_sync_out_of_sync_files{{node=\"{node}\",folder=\"{folder}\"}} {v}"
            );
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_oldest_unsynced_seconds gauge");
        for ((node, folder), v) in &self.oldest_unsynced_seconds {
            let _ = writeln!(
                out,
                "filedeck_sync_oldest_unsynced_seconds{{node=\"{node}\",folder=\"{folder}\"}} {v}"
            );
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_resync_total counter");
        for ((node, folder, reason), v) in &self.resync_total {
            let _ = writeln!(
                out,
                "filedeck_sync_resync_total{{node=\"{node}\",folder=\"{folder}\",reason=\"{reason}\"}} {v}"
            );
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_bytes_total counter");
        for ((direction, node, peer, kind), v) in &self.bytes_total {
            let _ = writeln!(
                out,
                "filedeck_sync_bytes_total{{direction=\"{direction}\",node=\"{node}\",peer=\"{peer}\",kind=\"{kind}\"}} {v}"
            );
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_conflicts_total counter");
        for (folder, v) in &self.conflicts_total {
            let _ = writeln!(
                out,
                "filedeck_sync_conflicts_total{{folder=\"{folder}\"}} {v}"
            );
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_held_deletes gauge");
        for (folder, v) in &self.held_deletes {
            let _ = writeln!(out, "filedeck_sync_held_deletes{{folder=\"{folder}\"}} {v}");
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_local_changes gauge");
        for (folder, v) in &self.local_changes {
            let _ = writeln!(
                out,
                "filedeck_sync_local_changes{{folder=\"{folder}\"}} {v}"
            );
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_file_errors gauge");
        for ((folder, class), v) in &self.file_errors {
            let _ = writeln!(
                out,
                "filedeck_sync_file_errors{{folder=\"{folder}\",class=\"{class}\"}} {v}"
            );
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_peer_up gauge");
        for (peer, v) in &self.peer_up {
            let _ = writeln!(out, "filedeck_sync_peer_up{{peer=\"{peer}\"}} {v}");
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_drain_queue_files gauge");
        for ((folder, target), v) in &self.drain_queue_files {
            let _ = writeln!(
                out,
                "filedeck_sync_drain_queue_files{{folder=\"{folder}\",target=\"{target}\"}} {v}"
            );
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_drain_oldest_seconds gauge");
        for ((folder, target), v) in &self.drain_oldest_seconds {
            let _ = writeln!(
                out,
                "filedeck_sync_drain_oldest_seconds{{folder=\"{folder}\",target=\"{target}\"}} {v}"
            );
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_drain_bytes_total counter");
        for ((folder, target), v) in &self.drain_bytes_total {
            let _ = writeln!(
                out,
                "filedeck_sync_drain_bytes_total{{folder=\"{folder}\",target=\"{target}\"}} {v}"
            );
        }

        let _ = writeln!(out, "# TYPE filedeck_sync_drain_failures_total counter");
        for ((folder, target, class), v) in &self.drain_failures_total {
            let _ = writeln!(
                out,
                "filedeck_sync_drain_failures_total{{folder=\"{folder}\",target=\"{target}\",class=\"{class}\"}} {v}"
            );
        }

        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_all_rfc_sync_and_drain_metrics() {
        let mut m = SyncMetrics {
            db_up: 1,
            ..SyncMetrics::default()
        };
        m.drain_queue_files
            .insert(("mac-drain".to_owned(), "eu4".to_owned()), 3);
        m.drain_bytes_total
            .insert(("mac-drain".to_owned(), "eu4".to_owned()), 4096);
        let text = m.render_prometheus();
        assert!(text.contains("filedeck_sync_db_up 1"));
        assert!(
            text.contains("filedeck_sync_drain_queue_files{folder=\"mac-drain\",target=\"eu4\"} 3")
        );
        assert!(
            text.contains(
                "filedeck_sync_drain_bytes_total{folder=\"mac-drain\",target=\"eu4\"} 4096"
            )
        );
    }
}
