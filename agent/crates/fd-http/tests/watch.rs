//! The whole path of a change, with a made-up watcher in place of the kernel: events in, the bus, the pending folders, the re-read,
//! and the vouched `du`, through the HTTP routes.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use fd_core::Config;
use fd_fs::MountEntry;
use fd_http::{AppState, Ready, router};
use fd_watch::{Core, Delivery, RawEvent, Stale, StreamSpec, VolumeCtx, WatchConfig, flag};
use http_body_util::BodyExt;
use serde_json::Value;
use tower::ServiceExt;

const TOKEN: &str = "t0ken-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

struct Fx {
    app: axum::Router,
    state: AppState,
    root: std::path::PathBuf,
    core: Arc<Core>,
    _tmp: tempfile::TempDir,
}

async fn fx() -> Fx {
    let tmp = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(tmp.path()).unwrap();
    let root = base.join("root");
    std::fs::create_dir_all(root.join("t/a")).unwrap();
    std::fs::create_dir_all(root.join("t/b")).unwrap();
    std::fs::write(root.join("t/a/f"), "12345").unwrap();
    std::fs::write(root.join("t/b/f"), "1234567").unwrap();
    let env = [
        ("FILEDECK_AGENT_TOKEN", TOKEN.to_owned()),
        ("FILEDECK_NODE", "w".to_owned()),
        ("FILEDECK_ROOT", root.to_str().unwrap().to_owned()),
        (
            "FILEDECK_INDEX_DIR",
            base.join("state").to_str().unwrap().to_owned(),
        ),
        ("FILEDECK_WATCH_SETTLE_MS", "50".to_owned()),
        (
            "FILEDECK_PROC_MOUNTS",
            base.join("mounts").to_str().unwrap().to_owned(),
        ),
    ];
    std::fs::write(base.join("mounts"), "/dev/x / ext4 rw 0 0\n").unwrap();
    let config = Config::load(
        &|k| env.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone()),
        None,
    )
    .unwrap();
    let state = AppState::new(&config, Ready::default());
    let w = state.watching().clone();
    let epoch = 1;
    let core = Core::new(
        WatchConfig {
            root: root.to_str().unwrap().to_owned(),
            mounts: fd_fs::MountSource { table: None },
            kubelet_pods_dir: String::new(),
            exclude: vec![],
            ignore: Arc::new(|_| false),
            saved: vec![],
            saved_since: None,
            saved_min_epoch: None,
            inotify: false,
        },
        root.to_str().unwrap(),
        epoch,
        w.sink(),
    );
    let plan = core.plan(&[MountEntry {
        device: "x".into(),
        mountpoint: root.to_str().unwrap().to_owned(),
        fstype: "apfs".into(),
        network: false,
    }]);
    for s in &plan.add {
        core.volume_starting(
            s,
            &VolumeCtx {
                key: s.path.clone(),
                uuid: Some("U".into()),
                current_id: 1,
                log_reaches: true,
            },
        );
    }
    core.started();
    w.attach(core.clone());
    Fx {
        app: router(state.clone()),
        state,
        root,
        core,
        _tmp: tmp,
    }
}

async fn get(app: &axum::Router, path: &str) -> (StatusCode, Value) {
    let res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(path)
                .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn bytes_of(v: &Value) -> i64 {
    v["entries"][0]["bytes"].as_i64().unwrap()
}

fn jobs(v: &Value) -> usize {
    v["jobs"].as_array().unwrap().len()
}

#[tokio::test]
async fn top_consumers_read_stored_sizes_without_a_job() {
    let f = fx().await;
    std::fs::create_dir(f.root.join("t/b/nested")).unwrap();
    std::fs::write(f.root.join("t/b/nested/large"), vec![1; 32_768]).unwrap();
    let query = "/api/du?path=/t&cachedOnly=1&topConsumers=1";
    let (status, empty) = get(&f.app, query).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(empty["state"], "not stored yet");
    let (_, initial_jobs) = get(&f.app, "/api/jobs").await;
    assert_eq!(jobs(&initial_jobs), 0);

    let (status, _) = get(&f.app, "/api/du?path=/t&depth=0").await;
    assert_eq!(status, StatusCode::OK);
    let (_, before) = get(&f.app, "/api/jobs").await;
    let (status, report) = get(&f.app, query).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(report["state"], "stored");
    assert_eq!(report["children"][0]["path"], "/t/b");
    assert_eq!(report["children"][1]["path"], "/t/a");
    assert!(report["children"][0]["owner"]["uid"].is_number());
    assert!(report["children"][0]["mtime"].is_number());
    assert_eq!(report["largestChildChildren"][0]["path"], "/t/b/nested");
    assert_eq!(report["children"][0]["stale"], false);
    // A path that was never stored: a stored one starts a repair read at once, which clears the mark and races with the read below
    f.state.watching().sink().deliver(Delivery {
        stale: vec![Stale {
            path: "/t/b/never-stored".into(),
            reason: "test".into(),
        }],
        ..Delivery::default()
    });
    let (_, stale) = get(&f.app, query).await;
    assert_eq!(stale["children"][0]["stale"], true);
    let uid = report["children"][0]["owner"]["uid"].as_u64().unwrap();
    let account = format!("reader:x:{uid}:0::/:/bin/sh\n");
    let passwd = f.root.join("etc/passwd");
    std::fs::create_dir(passwd.parent().unwrap()).unwrap();
    std::fs::write(&passwd, &account).unwrap();
    let (_, named) = get(&f.app, query).await;
    assert_eq!(named["children"][0]["owner"]["name"], "reader");
    std::fs::write(&passwd, account + &"#".repeat(1024 * 1024)).unwrap();
    let (_, oversized) = get(&f.app, query).await;
    assert_eq!(oversized["children"][0]["owner"]["uid"], uid);
    assert!(oversized["children"][0]["owner"]["name"].is_null());
    std::fs::remove_dir_all(f.root.join("t/b")).unwrap();
    let (_, deleted) = get(&f.app, query).await;
    assert_eq!(deleted["children"][0]["path"], "/t/b");
    assert!(deleted["children"][0]["owner"].is_null());
    assert_eq!(deleted["children"][0]["stale"], true);
    let (_, after) = get(&f.app, "/api/jobs").await;
    assert_eq!(jobs(&before), jobs(&after));
}

#[tokio::test]
async fn reverify_clears_a_stale_mark_on_a_stored_folder() {
    let f = fx().await;
    std::fs::create_dir(f.root.join("t/b/nested")).unwrap();
    std::fs::write(f.root.join("t/b/nested/large"), vec![1; 32_768]).unwrap();
    let (status, _) = get(&f.app, "/api/du?path=/t&depth=0").await;
    assert_eq!(status, StatusCode::OK);
    let query = "/api/du?path=/t&cachedOnly=1&topConsumers=1";
    let (status, before) = get(&f.app, query).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(before["children"][0]["path"], "/t/b");
    assert_eq!(before["children"][0]["stale"], false);

    // Modify the stored folder and deliver a stale mark on it; the repair walk
    // re-reads the stored folder, updates the stored size, and clears stale.
    std::fs::write(f.root.join("t/b/nested/large"), vec![1; 65_536]).unwrap();
    f.state.watching().sink().deliver(Delivery {
        stale: vec![Stale {
            path: "/t/b/nested".into(),
            reason: "test".into(),
        }],
        ..Delivery::default()
    });

    let mut repaired = None;
    for _ in 0..200 {
        let (status, report) = get(&f.app, query).await;
        assert_eq!(status, StatusCode::OK);
        if report["children"][0]["stale"] == false
            && report["children"][0]["bytes"].as_i64().unwrap_or(0) >= 65_536
        {
            repaired = Some(report);
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let repaired = repaired.expect("reverify repaired the stored folder and cleared stale");
    assert_eq!(repaired["children"][0]["path"], "/t/b");
    assert_eq!(repaired["children"][0]["stale"], false);
}

fn ev(path: &std::path::Path, flags: u32, id: u64) -> RawEvent {
    RawEvent {
        path: path.to_str().unwrap().to_owned(),
        flags,
        id,
    }
}

async fn until(mut f: impl FnMut() -> bool) {
    for _ in 0..200 {
        if f() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out");
}

#[tokio::test]
async fn a_watched_tree_is_answered_at_once_and_a_change_is_applied_before_it_is_vouched_again() {
    let f = fx().await;
    let key = f.root.to_str().unwrap().to_owned();
    // the first du is a job: nothing is stored yet
    let (s, first) = get(&f.app, "/api/du?path=/t&depth=1").await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(bytes_of(&first), 12);
    // the walk of "/" validates the tree under the ready watcher
    let (_, whole) = get(&f.app, "/api/du?path=/&depth=0").await;
    assert_eq!(bytes_of(&whole), 12);
    let (_, j0) = get(&f.app, "/api/jobs").await;
    let (_, again) = get(&f.app, "/api/du?path=/t&depth=1").await;
    assert_eq!(again["watched"], true);
    assert_eq!(again["cached"], true);
    assert!(again.get("stale").is_none());
    let (_, j1) = get(&f.app, "/api/jobs").await;
    assert_eq!(jobs(&j0), jobs(&j1), "no job for a vouched answer");

    // a file is written; the watcher reports it
    std::fs::write(f.root.join("t/a/g"), "x".repeat(100)).unwrap();
    f.core.handle(
        &key,
        &[ev(
            &f.root.join("t/a/g"),
            flag::ITEM_CREATED | flag::ITEM_IS_FILE,
            10,
        )],
    );
    // the folder is pending: not vouched, so du reads it again (a job) and the answer is the new tree
    let (_, now) = get(&f.app, "/api/du?path=/t&depth=1&cachedOnly=1").await;
    assert_eq!(
        now["stale"], true,
        "pending changes: the stored rows are flagged"
    );
    // after the settle time the applier reads the folder and rolls it up
    until(|| f.state.watching().bus.event_count(fd_events::Kind::Create) == 1).await;
    let mut vouched = false;
    for _ in 0..200 {
        let (_, v) = get(&f.app, "/api/du?path=/t&depth=1&cachedOnly=1").await;
        if v.get("stale").is_none() {
            assert_eq!(bytes_of(&v), 112);
            vouched = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(vouched, "the change was applied");
    let (_, plain) = get(&f.app, "/api/du?path=/t&depth=1").await;
    assert_eq!(plain["watched"], true);
    assert_eq!(bytes_of(&plain), 112);
    let (_, j2) = get(&f.app, "/api/jobs").await;
    assert_eq!(jobs(&j1), jobs(&j2), "the re-read of a folder is not a job");
}

#[tokio::test]
async fn node_status_and_the_change_stream_report_what_the_watcher_saw() {
    let f = fx().await;
    let key = f.root.to_str().unwrap().to_owned();
    let (s, st) = get(&f.app, "/api/node-status").await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(st["watcher"]["ready"], true);
    assert_eq!(st["watcher"]["running"], true);
    assert_eq!(st["watcher"]["kind"], "native");
    assert_eq!(st["watcher"]["coverage"][0]["path"], "/");
    assert_eq!(st["watcher"]["coverage"][0]["state"], "watched");
    assert_eq!(st["journal"]["serving"], true);
    assert_eq!(st["roots"][0]["path"], "/");
    assert_eq!(st["roots"][0]["state"], "missing");
    let keys: Vec<&str> = st.as_object().unwrap().keys().map(String::as_str).collect();
    assert_eq!(
        keys,
        ["sampledAt", "sizeStore", "roots", "watcher", "journal"]
    );

    // the change stream: ready first, then what happens, then the filter
    let res = f
        .app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/v1/changes?kind=create&prefix=/t")
                .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    assert_eq!(res.headers()[header::CONTENT_TYPE], "application/x-ndjson");
    let mut body = res.into_body();
    let mut text = String::new();
    f.core.handle(
        &key,
        &[
            ev(
                &f.root.join("t/a/new.txt"),
                flag::ITEM_CREATED | flag::ITEM_IS_FILE,
                20,
            ),
            ev(
                &f.root.join("t/a/new.txt"),
                flag::ITEM_MODIFIED | flag::ITEM_IS_FILE,
                21,
            ),
            ev(
                &f.root.join("other/x"),
                flag::ITEM_CREATED | flag::ITEM_IS_FILE,
                22,
            ),
        ],
    );
    while !text.contains("new.txt") {
        let frame = tokio::time::timeout(Duration::from_secs(3), body.frame())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        text.push_str(std::str::from_utf8(frame.data_ref().unwrap()).unwrap());
    }
    let lines: Vec<Value> = text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines[0]["kind"], "ready");
    let create = lines.iter().find(|l| l["kind"] == "create").unwrap();
    assert_eq!(create["path"], "/t/a/new.txt");
    assert!(
        lines.iter().all(|l| l["kind"] != "modify"),
        "the filter is applied in the agent"
    );
    assert!(lines.iter().all(|l| l["path"] != "/other/x"));
    assert!(create["cursor"].as_str().unwrap().starts_with("w:"));
    drop(body);

    // a bad filter and a bad cursor are 400
    assert_eq!(
        get(&f.app, "/api/v1/changes?kind=nope").await.0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        get(&f.app, "/api/v1/changes?since=garbage").await.0,
        StatusCode::BAD_REQUEST
    );
}

#[tokio::test]
async fn a_dropped_event_marks_only_its_subtree_and_the_agent_checks_it_again() {
    let f = fx().await;
    let key = f.root.to_str().unwrap().to_owned();
    get(&f.app, "/api/du?path=/&depth=0").await;
    let (_, v) = get(&f.app, "/api/du?path=/t/b&depth=0").await;
    assert_eq!(v["watched"], true);
    // a change that no event told about
    std::fs::write(f.root.join("t/b/f"), "x".repeat(50)).unwrap();
    f.core.handle(
        &key,
        &[ev(&f.root.join("t/b"), flag::MUST_SCAN_SUBDIRS, 30)],
    );
    let (_, st) = get(&f.app, "/api/du?path=/t/b&depth=0&cachedOnly=1").await;
    assert_eq!(st["stale"], true);
    let (_, other) = get(&f.app, "/api/du?path=/t/a&depth=0&cachedOnly=1").await;
    assert!(
        other.get("stale").is_none(),
        "a folder next to it is not touched"
    );
    // the targeted re-check reads the subtree and vouches for it again
    let mut ok = false;
    for _ in 0..200 {
        let (_, v) = get(&f.app, "/api/du?path=/t/b&depth=0&cachedOnly=1").await;
        if v.get("stale").is_none() {
            assert_eq!(bytes_of(&v), 50);
            ok = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(ok);
    let (_, m) = get(&f.app, "/metrics").await;
    let _ = m;
    let _ = StreamSpec {
        path: String::new(),
        vpath: String::new(),
    };
}
