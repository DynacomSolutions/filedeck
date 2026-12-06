//! Tests of the HTTP surface, driven in process with no socket.
#![allow(clippy::unwrap_used, clippy::expect_used)]

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use fd_core::Config;
use fd_http::{AppState, Ready, router};
use http_body_util::BodyExt;
use tower::ServiceExt;

const TOKEN: &str = "t0ken-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx";

fn app(extra: &[(&str, &str)]) -> (axum::Router, Ready) {
    let mut env: Vec<(String, String)> = vec![
        ("FILEDECK_AGENT_TOKEN".into(), TOKEN.into()),
        ("FILEDECK_NODE".into(), "zq-node-7".into()),
    ];
    env.extend(extra.iter().map(|(k, v)| ((*k).into(), (*v).into())));
    let config = Config::load(
        &|k| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone()),
        None,
    )
    .unwrap();
    let ready = Ready::default();
    (router(AppState::new(&config, ready.clone())), ready)
}

async fn call(
    app: &axum::Router,
    path: &str,
    auth: Option<&str>,
) -> (StatusCode, axum::http::HeaderMap, String) {
    let mut req = Request::builder().uri(path);
    if let Some(a) = auth {
        req = req.header(header::AUTHORIZATION, a);
    }
    let res = app
        .clone()
        .oneshot(req.body(Body::empty()).unwrap())
        .await
        .unwrap();
    let (parts, body) = res.into_parts();
    let bytes = body.collect().await.unwrap().to_bytes();
    (
        parts.status,
        parts.headers,
        String::from_utf8(bytes.to_vec()).unwrap(),
    )
}

fn bearer() -> String {
    format!("Bearer {TOKEN}")
}

#[tokio::test]
async fn probes_are_open() {
    let (app, _) = app(&[]);
    let (s, h, b) = call(&app, "/healthz", None).await;
    assert_eq!((s, b.as_str()), (StatusCode::OK, "ok"));
    assert_eq!(h[header::CONTENT_TYPE], "text/plain; charset=UTF-8");
    let (s, h, b) = call(&app, "/metrics?x=1", None).await;
    assert_eq!(s, StatusCode::OK);
    assert_eq!(h[header::CONTENT_TYPE], "text/plain; version=0.0.4");
    assert!(b.contains("filedeck_agent_build_info{version=\""));
    assert!(b.contains("filedeck_agent_start_timestamp_seconds "));
}

#[tokio::test]
async fn everything_else_needs_the_token_and_the_401_body_equals_the_typescript_one() {
    let golden = include_str!("../../../tests/golden/unauthorized.json").trim_end();
    let (app, _) = app(&[]);
    for (path, auth) in [
        ("/api/info", None),
        ("/api/info", Some("Bearer wrong")),
        ("/api/info", Some(&format!("Basic {TOKEN}")[..])),
        ("/api/fs/list?path=/", None),
        ("/metrics/host", None),
        ("/healthz/", None),
        ("/nope", None),
    ] {
        let (s, h, b) = call(&app, path, auth).await;
        assert_eq!(s, StatusCode::UNAUTHORIZED, "{path} {auth:?}");
        assert_eq!(b, golden, "{path}");
        assert_eq!(h[header::CONTENT_TYPE], "application/json");
    }
    let (s, _, _) = call(&app, "/api/info", Some(&bearer())).await;
    assert_eq!(s, StatusCode::OK);
}

#[tokio::test]
async fn an_unknown_route_is_404_with_the_token_and_never_leaks_without_it() {
    let (app, _) = app(&[]);
    let (s, h, b) = call(&app, "/api/nothing-here", Some(&bearer())).await;
    assert_eq!(s, StatusCode::NOT_FOUND);
    assert_eq!(b, "404 Not Found");
    assert!(
        h[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("text/plain")
    );
    let (s, _, b) = call(&app, "/api/nothing-here", None).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    assert!(!b.contains("404"));
}

#[tokio::test]
async fn ready_probe_follows_the_flag() {
    let (app, ready) = app(&[]);
    assert_eq!(
        call(&app, "/healthz?ready=1", None).await.0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    assert_eq!(
        call(&app, "/healthz", None).await.0,
        StatusCode::OK,
        "liveness does not depend on readiness"
    );
    ready.set(true);
    assert_eq!(call(&app, "/healthz?ready=1", None).await.0, StatusCode::OK);
    ready.set(false);
    assert_eq!(
        call(&app, "/healthz?ready=1", None).await.0,
        StatusCode::SERVICE_UNAVAILABLE
    );
}

#[tokio::test]
async fn info_has_the_shape_of_the_typescript_agent() {
    let golden: serde_json::Value =
        serde_json::from_str(include_str!("../../../tests/golden/info.json")).unwrap();
    let (app, _) = app(&[("FILEDECK_ROOT", "/")]);
    let (s, h, b) = call(&app, "/api/info", Some(&bearer())).await;
    assert_eq!(s, StatusCode::OK);
    assert!(
        h[header::CONTENT_TYPE]
            .to_str()
            .unwrap()
            .starts_with("application/json")
    );
    let got: serde_json::Value = serde_json::from_str(&b).unwrap();
    assert_eq!(got["node"], "zq-node-7");
    assert_eq!(got["root"], "/");
    assert_eq!(got["readOnly"], serde_json::json!([]));
    // same keys in the same order, at both levels, and the same JSON type for each
    assert_eq!(shape(&got), shape(&golden));
    let order = |s: &str| -> Vec<String> {
        serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(s)
            .unwrap()
            .keys()
            .cloned()
            .collect()
    };
    assert_eq!(
        order(&b),
        order(include_str!("../../../tests/golden/info.json"))
    );
    assert!(!b.contains(TOKEN));
}

fn shape(v: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value::*;
    match v {
        Object(m) => Object(m.iter().map(|(k, v)| (k.clone(), shape(v))).collect()),
        Array(_) => String("array".into()),
        Null => String("null".into()),
        Bool(_) => String("boolean".into()),
        Number(_) => String("number".into()),
        String(_) => String("string".into()),
    }
}

#[tokio::test]
async fn metrics_hold_no_path_node_or_token() {
    let (app, _) = app(&[("FILEDECK_ROOT", "/secret/place")]);
    let (_, _, b) = call(&app, "/metrics", None).await;
    for bad in [TOKEN, "zq-node-7", "/secret/place"] {
        assert!(!b.contains(bad), "{bad}");
    }
}

fn cleanup_claim(claim: serde_json::Value, signed: bool) -> String {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
    use hmac::{Hmac, Mac};
    use sha2::Sha256;

    let mut key = [0; 32];
    hkdf::Hkdf::<Sha256>::new(None, TOKEN.as_bytes())
        .expand(b"filedeck-user-header-v1", &mut key)
        .unwrap();
    let payload = URL_SAFE_NO_PAD.encode(claim.to_string());
    let mut mac = Hmac::<Sha256>::new_from_slice(&key).unwrap();
    mac.update(payload.as_bytes());
    let signature = if signed {
        URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
    } else {
        URL_SAFE_NO_PAD.encode([0; 32])
    };
    format!("{payload}.{signature}")
}

async fn signed_cleanup(app: &axum::Router, url: &str, claim: String) -> axum::response::Response {
    app.clone()
        .oneshot(
            Request::builder()
                .uri(url)
                .header(header::AUTHORIZATION, bearer())
                .header("x-filedeck-user", claim)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap()
}

#[tokio::test]
async fn cleanup_route_requires_the_token_and_ignores_client_paths() {
    let host = tempfile::tempdir().unwrap();
    std::fs::write(
        host.path().join("decoy"),
        include_str!("../../../../server/test/fixtures/cleanup-recent/events.jsonl"),
    )
    .unwrap();
    let root = std::fs::canonicalize(host.path()).unwrap();
    let (app, _) = app(&[("FILEDECK_ROOT", root.to_str().unwrap())]);
    let url = "/api/cleanup/recent?path=/decoy&sinceMs=0";
    assert_eq!(call(&app, url, None).await.0, StatusCode::UNAUTHORIZED);
    let auth = bearer();
    assert_eq!(call(&app, url, Some(&auth)).await.0, StatusCode::FORBIDDEN);
    let system = serde_json::json!({
        "kind": "sys", "name": "admin", "admin": true, "epoch": 1, "iat": fd_store::now_ms()
    });
    let wire = cleanup_claim(system, true);
    let (parts, body) = signed_cleanup(&app, url, wire.clone()).await.into_parts();
    let headers = parts.headers;
    let body = body.collect().await.unwrap().to_bytes();
    assert_eq!(parts.status, StatusCode::OK);
    assert_eq!(headers[header::CACHE_CONTROL], "no-store");
    let report: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(report["node"], "zq-node-7");
    assert_eq!(report["windowStartMs"], 0);
    assert_eq!(report["events"], serde_json::json!([]));
    assert!(
        report["sources"].as_array().unwrap().iter().all(|source| {
            source["available"] == false && source["note"] == "no cleanup record"
        })
    );
    assert_eq!(
        signed_cleanup(&app, "/api/cleanup/recent?limit=0", wire)
            .await
            .status(),
        StatusCode::BAD_REQUEST
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn cleanup_attests_only_after_resolving_the_current_virtual_uid() {
    use serde_json::json;

    let host = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(host.path()).unwrap();
    std::fs::create_dir(root.join("etc")).unwrap();
    let passwd = root.join("etc/passwd");
    std::fs::write(&passwd, "").unwrap();
    let dir = root.join("state");
    let (app, _) = app(&[
        ("FILEDECK_ROOT", root.to_str().unwrap()),
        ("FILEDECK_INDEX_DIR", dir.to_str().unwrap()),
    ]);
    let claim = json!({
        "kind": "virt", "name": "reader", "epoch": 2, "iat": fd_store::now_ms(),
        "runAs": "alice", "grants": [{"path": "/", "write": false}]
    });
    let send =
        |claim, signed| signed_cleanup(&app, "/api/cleanup/recent", cleanup_claim(claim, signed));
    assert_eq!(
        send(claim.clone(), false).await.status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        send(claim.clone(), true).await.status(),
        StatusCode::FORBIDDEN
    );
    let mut probe = claim.clone();
    probe["runAsAttestation"] = json!(null);
    assert_eq!(
        send(probe.clone(), true).await.status(),
        StatusCode::FORBIDDEN
    );
    std::fs::write(&passwd, "alice:x:1001:1001::/:/bin/sh\n").unwrap();
    let offered = send(probe, true).await;
    assert_eq!(offered.status(), StatusCode::NO_CONTENT);
    let proof = offered.headers()["x-filedeck-run-as"]
        .to_str()
        .unwrap()
        .to_owned();
    let (binding, mac) = proof.split_once('.').unwrap();
    assert_eq!((binding.len(), mac.len()), (64, 64));
    assert!(
        offered
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes()
            .is_empty()
    );

    let mut bound = claim;
    bound["runAsAttestation"] = json!(binding.to_owned());
    let response = send(bound.clone(), true).await;
    assert_eq!(response.status(), StatusCode::OK);
    let data_proof = response.headers()["x-filedeck-run-as"].to_str().unwrap();
    assert!(data_proof.starts_with(&format!("{binding}.")));
    assert_ne!(data_proof, proof);

    std::fs::write(&passwd, "alice:x:1002:1001::/:/bin/sh\n").unwrap();
    assert_eq!(
        send(bound.clone(), true).await.status(),
        StatusCode::FORBIDDEN
    );
    std::fs::write(&passwd, "alice:x:1001:1001::/:/bin/sh\n").unwrap();

    for (field, value) in [("name", json!("another")), ("epoch", json!(3))] {
        let mut changed = bound.clone();
        changed[field] = value;
        assert_eq!(send(changed, true).await.status(), StatusCode::FORBIDDEN);
    }
    assert_eq!(send(bound, true).await.status(), StatusCode::UNAUTHORIZED);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn cleanup_refuses_every_claim_without_whole_node_access_and_a_verified_account() {
    use serde_json::json;

    let host = tempfile::tempdir().unwrap();
    let root = std::fs::canonicalize(host.path()).unwrap();
    std::fs::create_dir(root.join("etc")).unwrap();
    std::fs::write(root.join("etc/passwd"), "alice:x:1001:1001::/:/bin/sh\n").unwrap();
    let dir = root.join("state");
    let (app, _) = app(&[
        ("FILEDECK_ROOT", root.to_str().unwrap()),
        ("FILEDECK_INDEX_DIR", dir.to_str().unwrap()),
    ]);
    let iat = fd_store::now_ms();
    let send = |claim| signed_cleanup(&app, "/api/cleanup/recent", cleanup_claim(claim, true));
    let virt = |grants: serde_json::Value, run_as: &str, attestation: serde_json::Value| {
        let mut claim = json!({
            "kind": "virt", "name": "reader", "epoch": 1, "iat": iat,
            "runAs": run_as, "grants": grants
        });
        if !attestation.is_null() || run_as == "probe" {
            claim["runAsAttestation"] = attestation;
        }
        claim
    };
    let whole = json!([{"path": "/", "write": false}]);
    for claim in [
        // a system account that is not an administrator (pending or unknown)
        json!({"kind": "sys", "name": "guest", "epoch": 1, "iat": iat}),
        // an administrator that sends a binding field
        json!({"kind": "sys", "name": "admin", "admin": true, "epoch": 1, "iat": iat, "runAsAttestation": null}),
        // a folder-only grant, a claim with no grant, and a claim with no binding field
        virt(
            json!([{"path": "/team", "write": false}]),
            "alice",
            json!(null),
        ),
        virt(json!([]), "alice", json!(null)),
        virt(whole.clone(), "alice", json!(null)),
        // an unknown, a root and an invalid local account
        virt(whole.clone(), "nobody", json!("a".repeat(64))),
        virt(whole.clone(), "root", json!("a".repeat(64))),
        virt(whole.clone(), "../alice", json!("a".repeat(64))),
    ] {
        let status = send(claim.clone()).await.status();
        assert_eq!(status, StatusCode::FORBIDDEN, "{claim}");
    }
    // a verified account binds, reads, and loses access when its key is lost
    let mut probe = virt(whole.clone(), "alice", json!(null));
    probe["runAsAttestation"] = json!(null);
    let offered = send(probe).await;
    assert_eq!(offered.status(), StatusCode::NO_CONTENT);
    let proof = offered.headers()["x-filedeck-run-as"].to_str().unwrap();
    let binding = proof.split_once('.').unwrap().0.to_owned();
    let bound = virt(whole, "alice", json!(binding));
    assert_eq!(send(bound.clone()).await.status(), StatusCode::OK);
    let keys: Vec<_> = std::fs::read_dir(dir.join("run-as"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .collect();
    assert_eq!(keys.len(), 1);
    std::fs::remove_file(&keys[0]).unwrap();
    assert_eq!(send(bound).await.status(), StatusCode::FORBIDDEN);
    assert!(!keys[0].exists(), "a bound claim cannot recreate the key");
}

async fn lookup(app: &axum::Router, auth: Option<&str>, body: &str) -> (StatusCode, String) {
    let mut req = Request::builder()
        .method("POST")
        .uri("/api/auth/lookup")
        .header(header::CONTENT_TYPE, "application/json");
    if let Some(a) = auth {
        req = req.header(header::AUTHORIZATION, a);
    }
    let res = app
        .clone()
        .oneshot(req.body(Body::from(body.to_owned())).unwrap())
        .await
        .unwrap();
    let status = res.status();
    let bytes = res.into_body().collect().await.unwrap().to_bytes();
    (status, String::from_utf8(bytes.to_vec()).unwrap())
}

fn id(flag: &str) -> String {
    let out = std::process::Command::new("id").arg(flag).output().unwrap();
    String::from_utf8(out.stdout).unwrap().trim().to_owned()
}

#[tokio::test]
async fn the_account_lookup_answers_like_the_typescript_agent() {
    let (app, _) = app(&[]);
    let auth = bearer();
    // the token is needed, like on every route but the probes
    let (s, _) = lookup(&app, None, r#"{"name":"nobody"}"#).await;
    assert_eq!(s, StatusCode::UNAUTHORIZED);
    // a known user: this one, or `nobody` when the tests run as root
    let known = if id("-u") == "0" {
        "nobody".into()
    } else {
        id("-un")
    };
    let (s, b) = lookup(&app, Some(&auth), &format!(r#"{{"name":"{known}"}}"#)).await;
    assert_eq!((s, b.as_str()), (StatusCode::OK, r#"{"exists":true}"#));
    // an unknown user
    let (s, b) = lookup(&app, Some(&auth), r#"{"name":"no-such-user-zq7"}"#).await;
    assert_eq!((s, b.as_str()), (StatusCode::OK, r#"{"exists":false}"#));
    // uid 0 is refused, not "unknown"
    let (s, b) = lookup(&app, Some(&auth), r#"{"name":"root"}"#).await;
    assert_eq!(
        (s, b.as_str()),
        (StatusCode::OK, r#"{"exists":false,"refused":true}"#)
    );
    // a missing name, an extra key, a bad name and a body that is not JSON
    for bad in [
        "",
        "{}",
        r#"{"name":"a","x":1}"#,
        r#"{"name":"a b"}"#,
        "[",
        r#"{"name":5}"#,
    ] {
        let (s, b) = lookup(&app, Some(&auth), bad).await;
        assert_eq!(
            (s, b.as_str()),
            (StatusCode::BAD_REQUEST, r#"{"error":"a name is needed"}"#),
            "{bad}"
        );
    }
    // the agent applies no account rule on its other routes, so it does not claim to
    let (_, _, info) = call(&app, "/api/info", Some(&auth)).await;
    assert!(!info.contains("accessHeader"));
}
