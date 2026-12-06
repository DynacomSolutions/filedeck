//! `GET /api/groups` through the router, with a real size store, a made-up mount table and a rules file.
//! The mount table is the Linux one, so the test runs on Linux only.
#![cfg(target_os = "linux")]
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::os::unix::fs::MetadataExt;
use std::time::Duration;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use fd_core::Config;
use fd_http::{AppState, Ready, router};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use tower::ServiceExt;

const TOKEN: &str = "t0ken-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";
const RULES: &str = r#"{
  "w": [
    {"name": "Alpha", "paths": ["/t/a"], "labels": {"container": "alpha"}},
    {"name": "Beta", "paths": ["/t/b"]},
    {"name": "Idle", "paths": ["/t/c"]}
  ],
  "other-node": [{"name": "Nobody", "paths": ["/x"]}]
}"#;

struct Fx {
    app: axum::Router,
    state: AppState,
    _tmp: tempfile::TempDir,
}

fn fx(rules: &str) -> Fx {
    fixture(rules, "on")
}

fn fixture(rules: &str, mount_fill: &str) -> Fx {
    let tmp = tempfile::tempdir().unwrap();
    let base = std::fs::canonicalize(tmp.path()).unwrap();
    let root = base.join("root");
    for d in ["t/a", "t/b", "t/c"] {
        std::fs::create_dir_all(root.join(d)).unwrap();
    }
    std::fs::write(root.join("t/a/f"), vec![1u8; 20_000]).unwrap();
    std::fs::write(root.join("t/b/f"), vec![1u8; 9_000]).unwrap();
    std::fs::write(root.join("t/c/f"), "x").unwrap();
    std::fs::write(base.join("mounts"), "/dev/x / ext4 rw 0 0\n").unwrap();
    let dev = std::fs::metadata(&root).unwrap().dev();
    let major = ((dev >> 8) & 0xfff) | ((dev >> 32) & !0xfff);
    let minor = (dev & 0xff) | ((dev >> 12) & 0xffffff00);
    std::fs::write(
        base.join("mountinfo"),
        format!("36 1 {major}:{minor} / / rw - ext4 /dev/x rw\n"),
    )
    .unwrap();
    std::fs::write(base.join("groups.json"), rules).unwrap();
    let env = [
        ("FILEDECK_AGENT_TOKEN", TOKEN.to_owned()),
        ("FILEDECK_NODE", "w".to_owned()),
        ("FILEDECK_ROOT", root.to_str().unwrap().to_owned()),
        (
            "FILEDECK_INDEX_DIR",
            base.join("state").to_str().unwrap().to_owned(),
        ),
        (
            "FILEDECK_PROC_MOUNTS",
            base.join("mounts").to_str().unwrap().to_owned(),
        ),
        (
            "FILEDECK_GROUPS_FILE",
            base.join("groups.json").to_str().unwrap().to_owned(),
        ),
        ("FILEDECK_WATCH", "off".to_owned()),
        ("FILEDECK_MOUNT_FILL", mount_fill.to_owned()),
    ];
    let config = Config::load(
        &|k| env.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone()),
        None,
    )
    .unwrap();
    let state = AppState::new(&config, Ready::default());
    Fx {
        app: router(state.clone()),
        state,
        _tmp: tmp,
    }
}

async fn call(
    app: &axum::Router,
    method: &str,
    path: &str,
    headers: &[(&str, String)],
    body: Option<Value>,
) -> (StatusCode, header::HeaderMap, Value) {
    let mut req = Request::builder().method(method).uri(path);
    for (k, v) in headers {
        req = req.header(*k, v);
    }
    let req = match body {
        Some(b) => req
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(b.to_string()))
            .unwrap(),
        None => req.body(Body::empty()).unwrap(),
    };
    let res = app.clone().oneshot(req).await.unwrap();
    let (parts, body) = res.into_parts();
    let bytes = body.collect().await.unwrap().to_bytes();
    (
        parts.status,
        parts.headers,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

fn auth() -> Vec<(&'static str, String)> {
    vec![("authorization", format!("Bearer {TOKEN}"))]
}

async fn scan(app: &axum::Router, path: &str) {
    let (s, _, job) = call(
        app,
        "POST",
        "/api/jobs/size",
        &auth(),
        Some(json!({ "path": path })),
    )
    .await;
    assert_eq!(s, StatusCode::ACCEPTED);
    let id = job["id"].as_str().unwrap().to_owned();
    for _ in 0..200 {
        let (_, _, j) = call(app, "GET", &format!("/api/jobs/{id}"), &auth(), None).await;
        if j["state"] == "done" {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("the scan of {path} did not finish");
}

fn names(drive: &Value) -> Vec<String> {
    drive["groups"]
        .as_array()
        .unwrap()
        .iter()
        .map(|g| g["name"].as_str().unwrap().to_owned())
        .collect()
}

fn group<'a>(drive: &'a Value, name: &str) -> &'a Value {
    drive["groups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["name"] == name)
        .unwrap_or_else(|| panic!("no group {name}"))
}

fn claim(json: &str) -> Vec<(&'static str, String)> {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut s = String::new();
    for chunk in json.as_bytes().chunks(3) {
        let n = chunk.iter().fold(0u32, |a, b| (a << 8) | u32::from(*b)) << (8 * (3 - chunk.len()));
        for i in 0..=chunk.len() {
            s.push(A[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    let mut h = auth();
    h.push(("x-filedeck-user", format!("{s}.sig")));
    h
}

#[tokio::test]
async fn totals_come_from_completed_rows_and_what_is_not_stored_is_flagged() {
    let f = fx(RULES);
    let (s, _, _) = call(&f.app, "GET", "/api/groups", &[], None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    scan(&f.app, "/t/a").await;
    scan(&f.app, "/t/b").await;
    let (s, h, body) = call(&f.app, "GET", "/api/groups", &auth(), None).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(h[header::CACHE_CONTROL], "no-store");
    assert_eq!(body["node"], "w");
    assert_eq!(
        body["labels"],
        json!([{"name": "Alpha", "match": {"container": "alpha"}}])
    );
    let drives = body["drives"].as_array().unwrap();
    assert_eq!(drives.len(), 1);
    let d = &drives[0];
    assert_eq!(d["mounts"], json!(["/"]));
    assert!(d["capacityBytes"].as_i64().unwrap() > 0);
    let alpha = group(d, "Alpha");
    assert!(alpha["bytes"].as_i64().unwrap() >= 20_000, "{alpha}");
    assert_eq!(alpha["notStored"], false);
    assert_eq!(alpha["paths"], json!(["/t/a"]));
    assert!(alpha["scannedAt"].as_i64().unwrap() > 0);
    assert!(group(d, "Beta")["bytes"].as_i64().unwrap() >= 9_000);
    let idle = group(d, "Idle");
    assert_eq!(
        (idle["notStored"].clone(), idle["bytes"].clone()),
        (json!(true), json!(0))
    );
    assert!(idle["scannedAt"].is_null());
    assert_eq!(names(d).last().map(String::as_str), Some("Unattributed"));
    assert_eq!(group(d, "Unattributed")["unattributed"], true);
    assert!(group(d, "Unattributed").get("paths").is_none());
    // the route started no scan
    let (_, _, jobs) = call(&f.app, "GET", "/api/jobs", &auth(), None).await;
    assert!(
        jobs["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .all(|j| j["title"] != "Size of c")
    );
}

#[tokio::test]
async fn the_claim_of_the_hub_picks_the_view_and_the_account_view_fails_closed() {
    let f = fx(RULES);
    scan(&f.app, "/t/a").await;
    let full = claim(r#"{"kind":"sys","name":"root","epoch":1,"iat":1,"storageGroups":true}"#);
    let (s, _, body) = call(&f.app, "GET", "/api/groups", &full, None).await;
    assert_eq!(s, StatusCode::OK);
    assert!(group(&body["drives"][0], "Alpha")["paths"].is_array());
    // a call with a name and no storage claim
    let plain = claim(r#"{"kind":"sys","name":"root","epoch":1,"iat":1}"#);
    let (s, _, body) = call(&f.app, "GET", "/api/groups", &plain, None).await;
    assert_eq!(
        (s, body),
        (
            StatusCode::FORBIDDEN,
            json!({"error": "administrators only"})
        )
    );
    // an account view: this agent cannot check what the account may open, so nothing opens
    let view = claim(
        r#"{"kind":"virt","name":"ann","epoch":1,"iat":1,"runAs":"ann","grants":[],"storageView":true}"#,
    );
    let (s, _, body) = call(&f.app, "GET", "/api/groups", &view, None).await;
    assert_eq!(s, StatusCode::OK);
    let text = body.to_string();
    for leak in [
        "Alpha",
        "Beta",
        "Idle",
        "/t/a",
        "alpha",
        "ext4",
        "Unattributed",
    ] {
        assert!(!text.contains(leak), "{leak} leaked: {text}");
    }
    let drives = body["drives"].as_array().unwrap();
    assert_eq!(drives.len(), 1);
    assert_eq!(drives[0]["id"], "restricted");
    assert_eq!(drives[0]["restricted"], true);
    assert_eq!(drives[0]["groups"][0]["name"], "No access");
    assert_eq!(body["labels"], json!([]));
}

#[tokio::test]
async fn no_rules_means_one_unattributed_part_per_drive() {
    let f = fx(r#"{"elsewhere": []}"#);
    let (s, _, body) = call(&f.app, "GET", "/api/groups", &auth(), None).await;
    assert_eq!(s, StatusCode::OK);
    let d = &body["drives"][0];
    assert_eq!(names(d), ["Unattributed"]);
    assert_eq!(body["labels"], json!([]));
}

#[tokio::test]
async fn the_mount_fill_also_supplies_sizes_for_group_rules() {
    let f = fx(RULES);
    f.state.start_watching().await;
    // The mount scan supplies each child row.
    let mut done = false;
    for _ in 0..400 {
        let (_, _, jobs) = call(&f.app, "GET", "/api/jobs", &auth(), None).await;
        let list = jobs["jobs"].as_array().unwrap();
        let finished = list.iter().filter(|j| j["state"] == "done").count();
        if finished >= 1 && list.iter().all(|j| j["state"] == "done") {
            done = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(done, "the fill did not finish");
    let (_, _, jobs) = call(&f.app, "GET", "/api/jobs", &auth(), None).await;
    let list = jobs["jobs"].as_array().unwrap();
    let mut titles: Vec<&str> = list.iter().map(|j| j["title"].as_str().unwrap()).collect();
    titles.sort_unstable();
    assert_eq!(titles, ["Size of /"]);
    assert!(list.iter().all(|j| j["origin"] == "groups"));
    let (_, _, body) = call(&f.app, "GET", "/api/groups", &auth(), None).await;
    let d = &body["drives"][0];
    for name in ["Alpha", "Beta", "Idle"] {
        assert_eq!(group(d, name)["notStored"], false, "{name}");
        assert!(group(d, name)["bytes"].as_i64().unwrap() > 0, "{name}");
    }
}

#[tokio::test]
async fn configured_group_sizes_run_before_queued_cache_repairs() {
    let f = fixture(r#"{"w":[{"name":"Cold group","paths":["/t/c"]}]}"#, "off");
    scan(&f.app, "/t/a").await;
    std::fs::remove_file(f._tmp.path().join("root/t/a/f")).unwrap();
    let (status, _, cached) = call(
        &f.app,
        "GET",
        "/api/du?path=/t/a&cachedOnly=1",
        &auth(),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cached["stale"], true);

    f.state.start_watching().await;
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let (_, _, answer) = call(&f.app, "GET", "/api/jobs", &auth(), None).await;
            let mut scans = answer["jobs"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|j| j["origin"] == "groups")
                .collect::<Vec<_>>();
            if scans.len() == 2 && scans.iter().all(|j| j["state"] == "done") {
                scans.sort_by_key(|j| j["createdAt"].as_i64().unwrap());
                assert_eq!(scans[0]["path"], "/t/c");
                assert_eq!(scans[1]["path"], "/t/a");
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn cached_du_lists_subvolume_rows_on_the_same_mount() {
    let f = fixture(RULES, "off");
    let base = f._tmp.path();
    // Store the directory totals before changing the simulated mount layout.
    scan(&f.app, "/t").await;
    let db = rusqlite::Connection::open(base.join("state/sizes-w.db")).unwrap();
    db.execute(
        "UPDATE sizes SET dev = 123456 WHERE path IN ('/t/a', '/t/b')",
        [],
    )
    .unwrap();
    std::fs::write(
        base.join("mountinfo"),
        concat!(
            "1 0 8:1 / /t rw - btrfs /dev/data rw\n",
            "2 1 8:2 / /t/b rw - ext4 /dev/other rw\n",
            "3 1 8:1 /alias /t/c rw - btrfs /dev/data rw\n",
        ),
    )
    .unwrap();
    let (status, _, body) = call(
        &f.app,
        "GET",
        "/api/du?path=/t&depth=3&cachedOnly=1&oneFileSystem=1",
        &auth(),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let entries = body["entries"].as_array().unwrap();
    assert!(
        entries
            .iter()
            .any(|e| e["path"] == "/t/a" && e["bytes"] == 20_000)
    );
    assert!(!entries.iter().any(|e| e["path"] == "/t/b"));
    assert!(
        entries
            .iter()
            .any(|e| e["path"] == "/t/c" && e["bytes"] == 1)
    );
}

#[tokio::test]
async fn the_metrics_count_requests() {
    let f = fx(RULES);
    call(&f.app, "GET", "/api/groups", &auth(), None).await;
    let res = f
        .app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/metrics")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    let text =
        String::from_utf8(res.into_body().collect().await.unwrap().to_bytes().to_vec()).unwrap();
    assert!(
        text.contains("filedeck_groups_requests_total 1\n"),
        "{text}"
    );
    assert!(text.contains("filedeck_groups_errors_total 0\n"), "{text}");
    assert!(
        !text.contains("filedeck_groups_last_success_timestamp_seconds 0\n"),
        "{text}"
    );
}

#[tokio::test]
async fn configured_groups_obey_the_mount_fill_policy() {
    let allowed = "/t/allowed-group-directory";
    let denied = "/proc/excluded";
    let f = fixture(
        &json!({"w":[{"name":"Allowed","paths":[allowed]},{"name":"Excluded","paths":[denied]}]})
            .to_string(),
        "off",
    );
    for p in [allowed, denied] {
        std::fs::create_dir_all(f._tmp.path().join("root").join(p.trim_start_matches('/')))
            .unwrap();
    }
    f.state.start_watching().await;
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let (_, _, jobs) = call(&f.app, "GET", "/api/jobs", &auth(), None).await;
            let scans = jobs["jobs"].as_array().unwrap();
            assert!(!scans.iter().any(|j| j["path"] == denied));
            if scans
                .iter()
                .any(|j| j["path"] == allowed && j["state"] == "done")
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn two_disjoint_idle_mount_fills_run_at_the_same_time() {
    let f = fx("{}");
    let root = f._tmp.path().join("root");
    for mount in ["a", "b"] {
        let dir = root.join(mount);
        std::fs::create_dir(&dir).unwrap();
        for item in 0..512 {
            std::fs::write(dir.join(item.to_string()), b"x").unwrap();
        }
    }
    std::fs::create_dir(root.join("a/child")).unwrap();
    std::fs::write(
        f._tmp.path().join("mountinfo"),
        "1 0 0:1 / / rw - overlay overlay rw\n2 1 8:1 / /a rw - ext4 /dev/a rw\n3 2 8:2 / /a/child rw - ext4 /dev/child rw\n4 1 8:3 / /b rw - ext4 /dev/b rw\n",
    )
    .unwrap();
    f.state.start_watching().await;
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let (_, _, jobs) = call(&f.app, "GET", "/api/jobs", &auth(), None).await;
            let jobs = jobs["jobs"].as_array().unwrap();
            let done = |path| {
                jobs.iter()
                    .find(|j| j["path"] == path && j["state"] == "done")
            };
            if let (Some(a), Some(b), Some(child)) = (done("/a"), done("/b"), done("/a/child")) {
                assert!(a["startedAt"].as_i64().unwrap() < b["finishedAt"].as_i64().unwrap());
                assert!(b["startedAt"].as_i64().unwrap() < a["finishedAt"].as_i64().unwrap());
                assert!(a["finishedAt"].as_i64().unwrap() <= child["startedAt"].as_i64().unwrap());
                break;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn automatic_scan_skips_a_real_same_device_runtime_bind() {
    use std::process::Command;

    struct Bind(std::path::PathBuf);
    impl Drop for Bind {
        fn drop(&mut self) {
            let out = Command::new("umount").arg(&self.0).output();
            assert!(
                out.is_ok_and(|out| out.status.success()),
                "could not unmount {}",
                self.0.display()
            );
        }
    }

    let f = fx("{}");
    let root = std::fs::canonicalize(f._tmp.path().join("root")).unwrap();
    let bind = root.join("var/lib/docker/bind");
    std::fs::create_dir_all(&bind).unwrap();
    if std::env::var("FILEDECK_SKIP_BIND_TEST").as_deref() == Ok("1")
        && std::env::var("FILEDECK_REQUIRE_MOUNT").as_deref() != Ok("1")
    {
        eprintln!("Skipping bind mount test (FILEDECK_SKIP_BIND_TEST=1)");
        return;
    }
    let attempt = Command::new("mount")
        .arg("--bind")
        .arg(root.join("t"))
        .arg(&bind)
        .output()
        .unwrap();
    assert!(
        attempt.status.success(),
        "bind mount failed: {}",
        String::from_utf8_lossy(&attempt.stderr).trim()
    );
    let _bind = Bind(bind.clone());
    let table = std::fs::read_to_string("/proc/self/mountinfo").unwrap();
    let real = bind.to_str().unwrap();
    let line = table
        .lines()
        .find(|line| line.split_whitespace().nth(4) == Some(real))
        .unwrap();
    let path = f._tmp.path().join("mountinfo");
    let initial = std::fs::read_to_string(&path).unwrap();
    std::fs::write(
        path,
        format!(
            "{initial}{}\n",
            line.replacen(real, "/var/lib/docker/bind", 1)
        ),
    )
    .unwrap();

    f.state.start_watching().await;
    let wait = async {
        loop {
            let (_, _, jobs) = call(&f.app, "GET", "/api/jobs", &auth(), None).await;
            if jobs["jobs"]
                .as_array()
                .unwrap()
                .iter()
                .any(|j| j["path"] == "/" && j["state"] == "done")
            {
                break;
            }
            tokio::task::yield_now().await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), wait)
        .await
        .unwrap();
    let (_, _, body) = call(
        &f.app,
        "GET",
        "/api/du?path=/&cachedOnly=1&depth=4",
        &auth(),
        None,
    )
    .await;
    let entries = body["entries"].as_array().unwrap();
    assert_eq!(entries[0]["bytes"], 29_001);
    assert!(!entries.iter().any(|e| {
        e["path"]
            .as_str()
            .unwrap()
            .starts_with("/var/lib/docker/bind/")
    }));
}
