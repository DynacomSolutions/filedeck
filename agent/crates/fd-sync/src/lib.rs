pub mod catalogue;
pub mod chunker;
pub mod drain;
pub mod manifest;
pub mod metrics;
pub mod policy;
pub mod reader;
pub mod stat_cache;

#[cfg(test)]
mod tests {
    use crate::manifest::{build_manifest, diff_manifests};
    use crate::reader::{WatchedFolder, consume_stream};
    use crate::stat_cache::StatCache;
    use std::fs;
    use std::io::Cursor;
    use tempfile::tempdir;

    #[tokio::test]
    async fn event_reader_applies_one_lstat_per_event_and_handles_overflow() {
        let dir = tempdir().ok();
        assert!(dir.is_some());
        let dir = match dir {
            Some(d) => d,
            None => return,
        };
        let root = dir.path().join("sync");
        assert!(fs::create_dir_all(root.join("sub")).is_ok());
        assert!(fs::write(root.join("sub/a.txt"), b"hello").is_ok());

        let cache = match StatCache::open_in_memory() {
            Ok(c) => c,
            Err(e) => panic!("cache open failed: {e}"),
        };
        let folders = vec![WatchedFolder {
            id: "docs".to_owned(),
            root: root.clone(),
        }];

        let p_a = root.join("sub/a.txt").to_string_lossy().into_owned();
        let ndjson = format!(
            "{{\"kind\":\"create\",\"path\":{p_a:?},\"cursor\":\"c1\"}}\n\
             {{\"kind\":\"overflow\",\"cursor\":\"c2\"}}\n"
        );
        let stats = consume_stream(Cursor::new(ndjson), &cache, "node-a", &folders).await;
        let stats = match stats {
            Ok(s) => s,
            Err(e) => panic!("consume failed: {e}"),
        };
        assert_eq!(stats.events_processed, 2);
        assert_eq!(stats.lstats, 1);
        assert_eq!(stats.targeted_checks, 1);
        assert_eq!(
            cache.get_cursor("node-a").ok().flatten().as_deref(),
            Some("c2")
        );

        let entries = match cache.list_folder("docs") {
            Ok(e) => e,
            Err(e) => panic!("list failed: {e}"),
        };
        let m1 = build_manifest("docs", &entries);
        let m2 = build_manifest("docs", &entries);
        assert_eq!(m1.root_hash, m2.root_hash);
        assert!(diff_manifests(&m1, &m2).equal);

        // Modify a file on disk and verify manifest diff catches it
        assert!(fs::write(root.join("sub/b.txt"), b"world").is_ok());
        assert!(cache.apply_lstat("docs", &root, "sub/b.txt").is_ok());
        let entries2 = match cache.list_folder("docs") {
            Ok(e) => e,
            Err(e) => panic!("list2 failed: {e}"),
        };
        let m3 = build_manifest("docs", &entries2);
        let diff = diff_manifests(&m1, &m3);
        assert!(!diff.equal);
        assert_eq!(diff.only_right, vec!["sub/b.txt".to_owned()]);
    }
}
