//! `POST /api/auth/lookup {name}`: whether this machine has an account `name`, as the TypeScript agent answers it
//! (`server/src/agent-auth-routes.ts`). The hub calls it with the agent token and no user, to learn which machines a system user may see.
//!
//! - 200 `{"exists": true}` or `{"exists": false}`.
//! - 200 `{"exists": false, "refused": true}` for an account with uid 0, gid 0 or group 0 among its groups.
//! - 400 `{"error": "a name is needed"}` for a body that is not a JSON object with exactly one key, `name`, a valid system name.
//! - 503 `{"error": "account lookup failed; try again"}` for a lookup that fails, or that finds no place within a second
//!   (at most 4 run at once). The hub takes it as no answer and asks again soon.
//!
//! The agent does not apply the rules of the caller on its other routes, so `/api/info` still has no `accessHeader` flag.

use std::time::Duration;

use axum::body::Bytes;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::{Value, json};
use tokio::sync::Semaphore;

use crate::json_error;

/// Lookups that may run at once, and how long one waits for a place.
const MAX_LOOKUPS: usize = 4;
const WAIT: Duration = Duration::from_secs(1);

static PLACES: Semaphore = Semaphore::const_new(MAX_LOOKUPS);

/// What the machine knows of a name: the account's uid, gid and every group id, or nothing.
type Found = Option<(u32, u32, Vec<u32>)>;

#[derive(Debug, PartialEq, Eq)]
enum Answer {
    Exists,
    Missing,
    Refused,
}

/// `^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,63}$`, the name rule of the TypeScript agent.
fn valid_name(name: &str) -> bool {
    let b = name.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && (b[0].is_ascii_alphanumeric() || b[0] == b'_')
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'@' | b'-'))
}

/// The name from a body of exactly one key, `name`, a string that is a valid system name.
fn name_of(body: &[u8]) -> Option<String> {
    let Value::Object(map) = serde_json::from_slice::<Value>(body).ok()? else {
        return None;
    };
    if map.len() != 1 {
        return None;
    }
    let name = map.get("name")?.as_str()?;
    valid_name(name).then(|| name.to_owned())
}

fn classify(found: Found) -> Answer {
    match found {
        None => Answer::Missing,
        Some((uid, gid, groups)) if uid == 0 || gid == 0 || groups.contains(&0) => Answer::Refused,
        Some(_) => Answer::Exists,
    }
}

/// The account and every group id of it, from the machine. An error is a failed lookup (the route answers 503), never a "no".
#[cfg(unix)]
fn system_account(name: &str) -> Result<Found, String> {
    system_account_with(name, fd_accounts::group_ids)
}

#[cfg(unix)]
fn system_account_with(
    name: &str,
    groups_of: impl Fn(&str, u32) -> Result<Vec<u32>, String>,
) -> Result<Found, String> {
    use nix::unistd::User;
    let Some(user) = User::from_name(name).map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let (uid, gid) = (user.uid.as_raw(), user.gid.as_raw());
    let mut groups = groups_of(name, gid)?;
    groups.push(gid);
    Ok(Some((uid, gid, groups)))
}

pub(crate) async fn lookup(body: Bytes) -> Response {
    let Some(name) = name_of(&body) else {
        return json_error(StatusCode::BAD_REQUEST, "a name is needed");
    };
    let failed = |why: &str| {
        eprintln!("lookup: {name} could not be resolved ({why})");
        json_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "account lookup failed; try again",
        )
    };
    let Ok(Ok(place)) = tokio::time::timeout(WAIT, PLACES.acquire()).await else {
        return failed("no place for the lookup");
    };
    // (the place goes back when the lookup itself ends, also after the caller stopped waiting)
    let n = name.clone();
    let done = tokio::task::spawn_blocking(move || {
        let _place = place;
        system_account(&n)
    })
    .await;
    match done {
        Ok(Ok(found)) => match classify(found) {
            Answer::Exists => axum::Json(json!({"exists": true})).into_response(),
            Answer::Missing => axum::Json(json!({"exists": false})).into_response(),
            Answer::Refused => {
                axum::Json(json!({"exists": false, "refused": true})).into_response()
            }
        },
        Ok(Err(e)) => failed(&e),
        Err(e) => failed(&e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_follow_the_typescript_rule() {
        for ok in ["a", "_x", "bob.smith@corp-1", &"a".repeat(64)] {
            assert!(valid_name(ok), "{ok}");
        }
        for bad in ["", "-x", ".x", "a b", "a/b", "é", &"a".repeat(65)] {
            assert!(!valid_name(bad), "{bad}");
        }
    }

    #[test]
    fn the_body_is_one_key_called_name() {
        assert_eq!(name_of(br#"{"name":"bob"}"#), Some("bob".into()));
        for bad in [
            &b""[..],
            b"[]",
            b"null",
            br#"{}"#,
            br#"{"name":1}"#,
            br#"{"name":"bob","x":1}"#,
            br#"{"name":"a b"}"#,
            b"{",
        ] {
            assert_eq!(name_of(bad), None, "{}", String::from_utf8_lossy(bad));
        }
    }

    #[test]
    fn root_ids_are_refused_wherever_they_are() {
        assert_eq!(classify(None), Answer::Missing);
        assert_eq!(classify(Some((501, 20, vec![20, 12]))), Answer::Exists);
        assert_eq!(classify(Some((0, 20, vec![20]))), Answer::Refused);
        assert_eq!(classify(Some((501, 0, vec![0]))), Answer::Refused);
        assert_eq!(classify(Some((501, 20, vec![20, 0]))), Answer::Refused);
    }

    #[cfg(unix)]
    #[test]
    fn a_supplementary_group_zero_is_refused_and_a_failed_groups_call_is_an_error() {
        // root exists on every system; the fake groups call decides what the account is
        let found = system_account_with("root", |_, _| Ok(vec![20, 0])).unwrap();
        assert_eq!(classify(found), Answer::Refused);
        assert!(system_account_with("root", |_, _| Err("boom".into())).is_err());
        let none = system_account_with("no-such-user-zq7", |_, _| unreachable!()).unwrap();
        assert_eq!(classify(none), Answer::Missing);
    }
}
