use std::collections::HashMap;
use std::fs::{self, DirBuilder, File};
use std::io::{self, Read, Write};
#[cfg(target_os = "linux")]
use std::io::{BufRead, BufReader};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use axum::http::{HeaderMap, StatusCode};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use hkdf::Hkdf;
use hmac::{Hmac, Mac};
use rustix::fs::{Mode, OFlags, open};
use rustix::process::geteuid;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

use crate::AppState;

const USER_HEADER: &str = "x-filedeck-user";
pub(crate) const RUN_AS_HEADER: &str = "x-filedeck-run-as";
const MAX_AGE_MS: i64 = 60_000;
const MAX_SKEW_MS: i64 = 5_000;
const MAX_ACCOUNTS: usize = 4096;

type HmacSha256 = Hmac<Sha256>;

#[derive(Clone, Copy, Deserialize, Eq, Hash, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Sys,
    Virt,
}

#[derive(Deserialize)]
struct Grant {
    path: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Claim {
    kind: Kind,
    name: String,
    epoch: u64,
    iat: i64,
    #[serde(default)]
    admin: bool,
    run_as: Option<String>,
    #[serde(default)]
    grants: Vec<Grant>,
    // Missing and explicit null have different meanings.
    #[serde(default, deserialize_with = "present")]
    run_as_attestation: Option<Value>,
}

fn present<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(d).map(Some)
}

pub(crate) struct CleanupAuth {
    claim_key: [u8; 32],
    index_dir: Option<PathBuf>,
    epochs: Mutex<HashMap<(Kind, String), (u64, i64)>>,
}

#[derive(Clone, Copy)]
pub(crate) enum Denial {
    AccountChanged,
    Forbidden,
    Unavailable,
}

impl Denial {
    pub(crate) fn response(self) -> axum::response::Response {
        let (status, error) = match self {
            Self::AccountChanged => (StatusCode::UNAUTHORIZED, "account changed"),
            Self::Forbidden => (StatusCode::FORBIDDEN, "no access to this machine"),
            Self::Unavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "local account binding unavailable",
            ),
        };
        crate::json_error(status, error)
    }
}

pub(crate) struct SignedRead {
    claim: Claim,
    pub(crate) proof: String,
    pub(crate) probe: bool,
}

impl CleanupAuth {
    pub(crate) fn new(token: &str, index_dir: Option<PathBuf>) -> Self {
        let mut claim_key = [0; 32];
        Hkdf::<Sha256>::new(None, token.as_bytes())
            .expand(b"filedeck-user-header-v1", &mut claim_key)
            .unwrap_or_else(|_| unreachable!("SHA-256 HKDF supports a 32-byte key"));
        Self {
            claim_key,
            index_dir,
            epochs: Mutex::default(),
        }
    }

    fn verify(&self, wire: &str, now: i64) -> Option<Claim> {
        let (payload, signature) = wire.split_once('.')?;
        let mac = sign(&self.claim_key, payload.as_bytes())?;
        let signature = URL_SAFE_NO_PAD.decode(signature).ok()?;
        if !bool::from(mac.as_slice().ct_eq(&signature)) {
            return None;
        }
        let claim: Claim = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(payload).ok()?).ok()?;
        (now - MAX_AGE_MS <= claim.iat && claim.iat <= now + MAX_SKEW_MS).then_some(claim)
    }

    fn observe(&self, claim: &Claim, now: i64) -> Result<(), Denial> {
        let mut epochs = self.epochs.lock().map_err(|_| Denial::Unavailable)?;
        if epochs.len() >= MAX_ACCOUNTS {
            epochs.retain(|_, (_, seen)| now - *seen <= MAX_AGE_MS + MAX_SKEW_MS);
        }
        let key = (claim.kind, claim.name.clone());
        if let Some((epoch, _)) = epochs.get(&key) {
            if claim.epoch < *epoch {
                return Err(Denial::AccountChanged);
            }
        } else if epochs.len() >= MAX_ACCOUNTS {
            return Err(Denial::Unavailable);
        }
        epochs.insert(key, (claim.epoch, now));
        Ok(())
    }

    pub(crate) fn ensure_current(&self, signed: &SignedRead) -> Result<(), Denial> {
        self.observe(&signed.claim, fd_store::now_ms())
    }

    pub(crate) fn authorise(
        &self,
        state: &AppState,
        headers: &HeaderMap,
        now: i64,
    ) -> Result<SignedRead, Denial> {
        let wire = headers
            .get(USER_HEADER)
            .and_then(|value| value.to_str().ok())
            .ok_or(Denial::Forbidden)?;
        let claim = self.verify(wire, now).ok_or(Denial::Forbidden)?;
        self.observe(&claim, now)?;
        let node = &state.inner.node;
        let mut probe = false;
        let binding = match claim.kind {
            Kind::Sys if claim.admin && claim.run_as_attestation.is_none() => String::new(),
            Kind::Sys => return Err(Denial::Forbidden),
            Kind::Virt => {
                if !claim.admin && !claim.grants.iter().any(|g| g.path == "/") {
                    return Err(Denial::Forbidden);
                }
                let run_as = claim.run_as.as_deref().ok_or(Denial::Forbidden)?;
                let presented = claim.run_as_attestation.as_ref().ok_or(Denial::Forbidden)?;
                probe = presented.is_null();
                let uid = resolve_uid(&state.inner.fs_root, run_as)?;
                let key = self.load_key(node, probe).map_err(|_| {
                    if probe {
                        Denial::Unavailable
                    } else {
                        Denial::Forbidden
                    }
                })?;
                let payload = json!(["filedeck-run-as-v1", claim.epoch, claim.name, run_as, uid]);
                let binding = sign_hex(&key, &payload)?;
                if !probe
                    && !presented
                        .as_str()
                        .is_some_and(|s| bool::from(s.as_bytes().ct_eq(binding.as_bytes())))
                {
                    return Err(Denial::Forbidden);
                }
                binding
            }
        };
        let payload = json!(["filedeck-cleanup-run-as-v1", node, wire, binding]);
        let mac = sign_hex(&state.inner.token_digest, &payload)?;
        Ok(SignedRead {
            claim,
            proof: format!("{binding}.{mac}"),
            probe,
        })
    }

    fn load_key(&self, node: &str, create: bool) -> io::Result<[u8; 32]> {
        let state = self
            .index_dir
            .clone()
            .or_else(|| std::env::home_dir().map(|home| home.join(".local/state/filedeck")))
            .ok_or_else(|| io::Error::other("no run-as key directory"))?;
        let dir = state.join("run-as");
        if create {
            DirBuilder::new().recursive(true).mode(0o700).create(&dir)?;
        }
        let metadata = fs::symlink_metadata(&dir)?;
        let owner = geteuid().as_raw();
        if !metadata.is_dir() || metadata.uid() != owner || metadata.mode() & 0o777 != 0o700 {
            return Err(io::Error::other("unsafe run-as key directory"));
        }
        let file = dir.join(format!("{:x}.key", Sha256::digest(node.as_bytes())));
        match read_key(&file, owner) {
            Err(e) if create && e.kind() == io::ErrorKind::NotFound => {
                let mut key = [0; 32];
                getrandom::fill(&mut key).map_err(|e| io::Error::other(e.to_string()))?;
                let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
                tmp.as_file()
                    .set_permissions(fs::Permissions::from_mode(0o600))?;
                tmp.write_all(&key)?;
                tmp.as_file().sync_all()?;
                match tmp.persist_noclobber(&file) {
                    Ok(_) => File::open(dir)?.sync_all()?,
                    Err(e) if e.error.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(e) => return Err(e.error),
                }
                read_key(&file, owner)
            }
            result => result,
        }
    }
}

fn read_key(path: &Path, owner: u32) -> io::Result<[u8; 32]> {
    let fd = open(
        path,
        OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    let mut file = File::from(fd);
    let st = file.metadata()?;
    if !st.is_file() || st.uid() != owner || st.mode() & 0o777 != 0o600 || st.len() != 32 {
        return Err(io::Error::other("unsafe run-as key file"));
    }
    let mut key = [0; 32];
    file.read_exact(&mut key)?;
    Ok(key)
}

fn resolve_uid(_root: &fd_fs::Root, name: &str) -> Result<u32, Denial> {
    #[cfg(target_os = "macos")]
    let lookup = |name: &str| {
        // nix uses getpwnam_r, which reads macOS Directory Services.
        nix::unistd::User::from_name(name)
            .map(|entry| entry.map(|user| (user.uid.as_raw(), user.gid.as_raw())))
            .map_err(|_| Denial::Unavailable)
    };
    #[cfg(target_os = "linux")]
    let lookup = |name: &str| passwd_ids(_root, name);
    resolve_uid_with(name, lookup)
}

fn resolve_uid_with(
    name: &str,
    lookup: impl FnOnce(&str) -> Result<Option<(u32, u32)>, Denial>,
) -> Result<u32, Denial> {
    let lead = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    if name.len() > 64
        || !name.bytes().next().is_some_and(lead)
        || !name.bytes().all(|b| lead(b) || b".@-".contains(&b))
    {
        return Err(Denial::Forbidden);
    }
    match lookup(name)? {
        Some((uid, gid)) if uid != 0 && gid != 0 => Ok(uid),
        _ => Err(Denial::Forbidden),
    }
}

#[cfg(target_os = "linux")]
fn passwd_ids(root: &fd_fs::Root, name: &str) -> Result<Option<(u32, u32)>, Denial> {
    let passwd = fd_fs::open_file(root, "/etc/passwd").map_err(|_| Denial::Unavailable)?;
    if passwd.size > 4 * 1024 * 1024 {
        return Err(Denial::Unavailable);
    }
    for line in BufReader::new(passwd.file.take(4 * 1024 * 1024)).lines() {
        let line = line.map_err(|_| Denial::Unavailable)?;
        let fields: Vec<_> = line.split(':').collect();
        if fields.first() != Some(&name) {
            continue;
        }
        if let [_, _, uid, gid, _, _, _, ..] = fields.as_slice()
            && let (Ok(uid), Ok(gid)) = (uid.parse::<u32>(), gid.parse::<u32>())
        {
            return Ok(Some((uid, gid)));
        }
        return Err(Denial::Forbidden);
    }
    Ok(None)
}

fn sign(key: &[u8], payload: &[u8]) -> Option<[u8; 32]> {
    let mut mac = HmacSha256::new_from_slice(key).ok()?;
    mac.update(payload);
    Some(mac.finalize().into_bytes().into())
}

fn sign_hex(key: &[u8], payload: &Value) -> Result<String, Denial> {
    let signature = sign(key, payload.to_string().as_bytes()).ok_or(Denial::Unavailable)?;
    Ok(format!(
        "{:x}",
        hmac::digest::generic_array::GenericArray::from(signature)
    ))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    #[test]
    fn resolves_directory_accounts_without_a_passwd_file() {
        let lookup = |name: &str| match name {
            "directory.alice" => Ok(Some((501, 20))),
            "root" => Ok(Some((0, 0))),
            "root-group" => Ok(Some((502, 0))),
            "offline" => Err(Denial::Unavailable),
            _ => Ok(None),
        };
        assert_eq!(resolve_uid_with("directory.alice", lookup).ok(), Some(501));
        for name in ["root", "root-group", "unknown"] {
            assert!(matches!(
                resolve_uid_with(name, lookup),
                Err(Denial::Forbidden)
            ));
        }
        assert!(matches!(
            resolve_uid_with("offline", lookup),
            Err(Denial::Unavailable)
        ));
        assert!(matches!(
            resolve_uid_with("../alice", |_| unreachable!(
                "invalid names must not reach lookup"
            )),
            Err(Denial::Forbidden)
        ));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_looks_up_accounts_outside_the_configured_root() {
        let root = fd_fs::Root::new("/no-filedeck-passwd-fixture");
        let account = nix::unistd::User::from_uid(nix::unistd::geteuid())
            .unwrap()
            .unwrap();
        let resolved = resolve_uid(&root, &account.name);
        if account.uid.is_root() || account.gid.as_raw() == 0 {
            assert!(matches!(resolved, Err(Denial::Forbidden)));
        } else {
            assert_eq!(resolved.ok(), Some(account.uid.as_raw()));
        }
    }

    #[test]
    fn verify_typescript_claim_and_match_its_proof() {
        let wire = concat!(
            "eyJraW5kIjoidmlydCIsIm5hbWUiOiJyw6lhZGVyIiwiZXBvY2giOjcsInJ1bkFzIjoiYWxpY2UiLCJncmFudHMiOlt7",
            "InBhdGgiOiIvIiwid3JpdGUiOmZhbHNlfV0sImlhdCI6MTc5NjU1ODQwMDAwMCwicnVuQXNBdHRlc3RhdGlvbiI6bnVsbH0",
            ".KyuDVzqrPckJgrGuQ8P0uYVfnL1-9r2s423q2BunUjE"
        );
        let token = "test-cleanup-token";
        let auth = CleanupAuth::new(token, None);
        let claim = auth.verify(wire, 1_796_558_400_000).unwrap();
        assert!(auth.verify(wire, 1_796_558_461_000).is_none());
        let payload = json!([
            "filedeck-run-as-v1",
            claim.epoch,
            claim.name,
            claim.run_as,
            1001
        ]);
        let binding = sign_hex(&[1; 32], &payload).unwrap_or_default();
        assert_eq!(
            binding,
            "d4d3086cf07d056582721023486964cf205edc3271460a163829d308727c9e64"
        );
        let payload = json!(["filedeck-cleanup-run-as-v1", "fixture", wire, binding]);
        let proof = sign_hex(&Sha256::digest(token), &payload).unwrap_or_default();
        assert_eq!(
            proof,
            "8127ed33131884ccf041f9a2ecef44f3858e59fc5011f5a061aca545990484e1"
        );
    }
}
