#![allow(clippy::unwrap_used)]

use std::fs;
use std::os::unix::fs::symlink;
use std::time::Duration;

use axum::extract::{RawQuery, State};
use fd_core::Config;
use fd_store::{Ctl, now_ms};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tokio::sync::oneshot;

use crate::jobs::{JobSpec, Origin};
use crate::sizes::Sizes;
use crate::{AppState, Ready, size_routes};

fn fixture() -> (tempfile::TempDir, AppState) {
    let tmp = tempfile::tempdir().unwrap();
    let base = tmp.path().canonicalize().unwrap();
    let root = base.join("root");
    fs::create_dir(&root).unwrap();
    let table = base.join("mounts");
    let cfg = Config::load(
        &|key| match key {
            "FILEDECK_AGENT_TOKEN" => Some("coverage-token-xxxxxxxxxxxxxxxxxxxxxxxx".into()),
            "FILEDECK_NODE" => Some("coverage".into()),
            "FILEDECK_ROOT" => Some(root.to_string_lossy().into_owned()),
            "FILEDECK_INDEX_DIR" => Some(base.join("state").to_string_lossy().into_owned()),
            "FILEDECK_PROC_MOUNTS" => Some(table.to_string_lossy().into_owned()),
            "FILEDECK_WATCH" => Some("off".into()),
            "FILEDECK_DU_WAIT_MS" => Some("0".into()),
            _ => None,
        },
        None,
    )
    .unwrap();
    (tmp, AppState::new(&cfg, Ready::default()))
}

async fn wait_for(sizes: &Sizes, path: &str, state: &str) {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let changed = sizes.jobs.changed().notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if sizes
                .jobs
                .list()
                .iter()
                .any(|j| j["path"] == path && j["state"] == state)
            {
                break;
            }
            changed.await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn a_symlink_ancestor_answers_before_the_descendant_job_can_end() {
    let (tmp, state) = fixture();
    let root = tmp.path().join("root");
    fs::create_dir_all(root.join("data/cache")).unwrap();
    fs::create_dir_all(root.join("data/repositories")).unwrap();
    fs::write(root.join("data/cache/file"), "123").unwrap();
    symlink("data", root.join("projects")).unwrap();
    let sizes = state.inner.sizes.as_ref().unwrap();
    sizes
        .store
        .scan_read("/data/cache", &Ctl::default(), false, now_ms())
        .unwrap();
    let (end, wait) = oneshot::channel();
    sizes.jobs.create(JobSpec {
        kind: "size",
        title: "Repositories".to_owned(),
        origin: Origin::Ui,
        params: json!({"path": "/data/repositories"}),
        run: Box::new(move |_, _| {
            Box::pin(async move {
                let _ = wait.await;
                Ok(Value::Null)
            })
        }),
        gate: None,
    });
    wait_for(sizes, "/data/repositories", "running").await;
    let response = size_routes::du(
        State(state.clone()),
        RawQuery(Some("path=/projects&depth=1&refresh=auto".into())),
    )
    .await;
    assert_eq!(response.status(), 200);
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let answer: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(answer["blockedBy"], json!(["/data/repositories"]));
    assert_eq!(answer["partial"], true);
    assert_eq!(answer["entries"][0]["bytes"], 3);
    assert_eq!(answer["entries"][1]["path"], "/data/cache");
    assert_eq!(sizes.jobs.list().len(), 1);
    end.send(()).unwrap();
}

#[tokio::test]
async fn mounts_without_group_rules_get_depth_three_rows_at_start_and_on_mount_change() {
    let (tmp, state) = fixture();
    let root = tmp.path().join("root");
    for mount in ["disk", "newdisk"] {
        let deep = root.join(mount).join("one/two/three");
        fs::create_dir_all(&deep).unwrap();
        fs::write(deep.join("file"), "123").unwrap();
    }
    let table = tmp.path().join("mounts");
    fs::write(&table, "/dev/disk1 /disk apfs rw 0 0\n").unwrap();
    state.start_watching().await;
    let sizes = state.inner.sizes.as_ref().unwrap();
    wait_for(sizes, "/disk", "done").await;
    fs::write(
        &table,
        "/dev/disk1 /disk apfs rw 0 0\n/dev/disk2 /newdisk apfs rw 0 0\n",
    )
    .unwrap();
    state.inner.watching.mount_changed.notify_one();
    wait_for(sizes, "/newdisk", "done").await;
    assert_eq!(
        sizes
            .store
            .tree_top("/disk/one/two/three")
            .unwrap()
            .unwrap()
            .tot
            .bytes,
        3
    );
    assert_eq!(
        sizes
            .store
            .tree_top("/newdisk/one/two/three")
            .unwrap()
            .unwrap()
            .tot
            .bytes,
        3
    );
    state.stop_watching().await;
}

#[tokio::test]
async fn a_cached_read_repairs_a_folder_emptied_without_the_watcher() {
    let (tmp, state) = fixture();
    let root = tmp.path().join("root");
    let file = root.join("empty/file");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, "contents").unwrap();
    let sizes = state.inner.sizes.as_ref().unwrap();
    sizes
        .store
        .scan_read("/empty", &Ctl::default(), false, now_ms())
        .unwrap();
    fs::remove_file(file).unwrap();
    state.start_watching().await;
    let response = size_routes::du(
        State(state.clone()),
        RawQuery(Some("path=/empty&cachedOnly=1".into())),
    )
    .await;
    assert_eq!(response.status(), 200);
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let answer: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(answer["stale"], true);
    assert_eq!(answer["entries"][0]["bytes"], 8);
    wait_for(sizes, "/empty", "done").await;
    assert_eq!(sizes.store.get("/empty").unwrap().unwrap().tot.bytes, 0);
    assert_eq!(sizes.jobs.list()[0]["origin"], "groups");
    state.stop_watching().await;
}
