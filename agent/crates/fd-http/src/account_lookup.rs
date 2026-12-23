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

/// What the machine says, in three reads. A seam: tests give fake ones. Every read may fail, and a failure is a 503, never a "no".
#[cfg(unix)]
struct Reads<U, G, Z> {
    /// the account of a name: the real name, uid and gid (`None` for no such account)
    user: U,
    /// the group ids of an account: its real name and primary gid
    groups: G,
    /// the members listed in group 0
    root_members: Z,
}

#[cfg(unix)]
type UserRow = Option<(String, u32, u32)>;

#[cfg(unix)]
fn system_account(name: &str) -> Result<Found, String> {
    use nix::unistd::{Gid, Group, User};
    account_with(
        name,
        &Reads {
            user: |n: &str| -> Result<UserRow, String> {
                Ok(User::from_name(n)
                    .map_err(|e| e.to_string())?
                    .map(|u| (u.name, u.uid.as_raw(), u.gid.as_raw())))
            },
            groups: fd_accounts::group_ids,
            root_members: || -> Result<Vec<String>, String> {
                Ok(Group::from_gid(Gid::from_raw(0))
                    .map_err(|e| e.to_string())?
                    .map(|g| g.mem)
                    .unwrap_or_default())
            },
        },
    )
}

/// The account and every group id of it. The groups are asked for the real name the user database gave (a case-insensitive database
/// finds `alice` for `ALICE`, and the group files compare names exactly). `getgrouplist` cannot say that a directory lookup failed, so
/// the members of group 0 are read too: an account listed there is refused.
#[cfg(unix)]
fn account_with<U, G, Z>(name: &str, reads: &Reads<U, G, Z>) -> Result<Found, String>
where
    U: Fn(&str) -> Result<UserRow, String>,
    G: Fn(&str, u32) -> Result<Vec<u32>, String>,
    Z: Fn() -> Result<Vec<String>, String>,
{
    let Some((real, uid, gid)) = (reads.user)(name)? else {
        return Ok(None);
    };
    let mut groups = (reads.groups)(&real, gid)?;
    groups.push(gid);
    if (reads.root_members)()?
        .iter()
        .any(|m| m.eq_ignore_ascii_case(&real))
    {
        groups.push(0);
    }
    Ok(Some((uid, gid, groups)))
}

pub(crate) async fn lookup(body: Bytes) -> Response {
    lookup_with(body, system_account).await
}

async fn lookup_with(
    body: Bytes,
    resolve: impl Fn(&str) -> Result<Found, String> + Send + 'static,
) -> Response {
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
        resolve(&n)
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
    fn user(real: &str, uid: u32) -> impl Fn(&str) -> Result<UserRow, String> + use<'_> {
        move |n| {
            Ok(n.eq_ignore_ascii_case(real)
                .then(|| (real.to_owned(), uid, 20)))
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_supplementary_group_zero_is_refused() {
        let r = Reads {
            user: user("alice", 501),
            groups: |_: &str, _| Ok(vec![20, 0]),
            root_members: || Ok(vec![]),
        };
        assert_eq!(
            classify(account_with("alice", &r).unwrap()),
            Answer::Refused
        );
    }

    #[cfg(unix)]
    #[test]
    fn the_groups_are_asked_for_the_real_name_not_the_given_one() {
        let seen = std::cell::RefCell::new(String::new());
        let r = Reads {
            user: user("alice", 501),
            groups: |n: &str, _| {
                *seen.borrow_mut() = n.to_owned();
                // a group file compares names exactly: only the real name is in group 0
                Ok(if n == "alice" { vec![20, 0] } else { vec![20] })
            },
            root_members: || Ok(vec![]),
        };
        let found = account_with("ALICE", &r).unwrap();
        assert_eq!(*seen.borrow(), "alice");
        assert_eq!(classify(found), Answer::Refused);
    }

    #[cfg(unix)]
    #[test]
    fn a_member_of_group_zero_by_its_list_is_refused_and_others_are_not() {
        let r = |members: Vec<String>| Reads {
            user: user("alice", 501),
            groups: |_: &str, _| Ok(vec![20]),
            root_members: move || Ok(members.clone()),
        };
        let listed = account_with("ALICE", &r(vec!["bob".into(), "alice".into()])).unwrap();
        assert_eq!(classify(listed), Answer::Refused);
        let listed_mixed_case =
            account_with("alice", &r(vec!["bob".into(), "Alice".into()])).unwrap();
        assert_eq!(classify(listed_mixed_case), Answer::Refused);
        let other = account_with("alice", &r(vec!["bob".into()])).unwrap();
        assert_eq!(classify(other), Answer::Exists);
    }

    #[cfg(unix)]
    #[test]
    fn every_failed_read_is_an_error_and_an_unknown_name_reads_nothing_more() {
        let ok_user = user("alice", 501);
        let bad = |u: bool, g: bool, z: bool| {
            let r = Reads {
                user: |n: &str| if u { Err("u".to_owned()) } else { ok_user(n) },
                groups: |_: &str, _| if g { Err("g".to_owned()) } else { Ok(vec![20]) },
                root_members: || if z { Err("z".to_owned()) } else { Ok(vec![]) },
            };
            account_with("alice", &r)
        };
        assert!(bad(true, false, false).is_err());
        assert!(bad(false, true, false).is_err());
        assert!(bad(false, false, true).is_err());
        assert!(bad(false, false, false).is_ok());
        let none = Reads {
            user: user("alice", 501),
            groups: |_: &str, _| unreachable!(),
            root_members: || unreachable!(),
        };
        assert_eq!(
            classify(account_with("bob", &none).unwrap()),
            Answer::Missing
        );
    }

    #[tokio::test]
    async fn the_route_answers_503_for_a_failed_read_and_refuses_a_fake_group_zero() {
        let body = || Bytes::from_static(br#"{"name":"alice"}"#);
        let res = lookup_with(body(), |_| Err("boom".to_owned())).await;
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        let res = lookup_with(body(), |_| Ok(Some((501, 20, vec![20, 0])))).await;
        assert_eq!(res.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(res.into_body(), 1024).await.unwrap();
        assert_eq!(&bytes[..], br#"{"exists":false,"refused":true}"#);
    }
}
