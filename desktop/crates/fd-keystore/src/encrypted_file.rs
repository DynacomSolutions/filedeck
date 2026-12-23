//! AES-256-GCM encrypted local file secret store for headless hosts and tests.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use ring::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use ring::rand::{SecureRandom, SystemRandom};

use crate::SecretStore;

/// Key file created atomically with `0600` mode.
pub const KEY_FILE_NAME: &str = "sharing-key";
/// Encrypted secret map written atomically with `0600` mode.
pub const SECRETS_FILE_NAME: &str = "secrets.enc";

const SEALED_MAP_PREFIX: &str = "fd-secrets-v1:";
const MAP_AAD: &[u8] = b"filedeck-secret-store-v1";

/// Encrypted key-value store on disk inside the FileDeck config directory.
#[derive(Debug)]
pub struct EncryptedFileStore {
    dir: PathBuf,
    lock: Mutex<()>,
}

impl EncryptedFileStore {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            lock: Mutex::new(()),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn key_path(&self) -> PathBuf {
        self.dir.join(KEY_FILE_NAME)
    }

    pub fn secrets_path(&self) -> PathBuf {
        self.dir.join(SECRETS_FILE_NAME)
    }

    pub fn has_store_file(&self) -> bool {
        self.secrets_path().exists()
    }

    fn ensure_dir(&self) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir)
            .map_err(|e| format!("Cannot create {}: {e}", self.dir.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(0o700));
        }
        Ok(())
    }

    fn load_key(&self, create: bool) -> Result<LessSafeKey, String> {
        let file = self.key_path();
        let problem = "Cannot open the credential encryption key.";
        let bytes = match std::fs::read(&file) {
            Ok(bytes) => bytes,
            Err(e) if create && e.kind() == std::io::ErrorKind::NotFound => {
                self.ensure_dir()?;
                let mut key = [0u8; 32];
                SystemRandom::new().fill(&mut key).map_err(|_| problem)?;
                // Create directly with create_new(true) and mode 0600 so Android SELinux works.
                let mut options = std::fs::OpenOptions::new();
                options.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    options.mode(0o600);
                }
                match options.open(&file) {
                    Ok(mut output) => {
                        if output
                            .write_all(&key)
                            .and_then(|()| output.sync_all())
                            .is_err()
                        {
                            drop(output);
                            let _ = std::fs::remove_file(&file);
                            return Err(problem.to_owned());
                        }
                        key.to_vec()
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                        std::fs::read(&file).map_err(|_| problem)?
                    }
                    Err(_) => return Err(problem.to_owned()),
                }
            }
            Err(_) => return Err(problem.to_owned()),
        };
        UnboundKey::new(&AES_256_GCM, &bytes)
            .map(LessSafeKey::new)
            .map_err(|_| problem.to_owned())
    }

    fn read_map(&self) -> Result<BTreeMap<String, String>, String> {
        let path = self.secrets_path();
        let raw = match std::fs::read_to_string(&path) {
            Ok(text) => text,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
            Err(e) => return Err(format!("Cannot read {}: {e}", path.display())),
        };
        let encoded = raw
            .trim()
            .strip_prefix(SEALED_MAP_PREFIX)
            .ok_or_else(|| "Stored credentials file has an unrecognised format.".to_owned())?;
        let key = self.load_key(false)?;
        let mut bytes =
            hex::decode(encoded).map_err(|_| "Cannot decode stored credentials.".to_owned())?;
        let (nonce, encrypted) = bytes
            .split_at_mut_checked(NONCE_LEN)
            .ok_or_else(|| "Stored credentials file is truncated.".to_owned())?;
        let nonce = Nonce::try_assume_unique_for_key(nonce)
            .map_err(|_| "Stored credentials nonce is invalid.".to_owned())?;
        let plaintext = key
            .open_in_place(nonce, Aad::from(MAP_AAD), encrypted)
            .map_err(|_| "Cannot decrypt stored credentials.".to_owned())?;
        serde_json::from_slice(plaintext)
            .map_err(|_| "Stored credentials data is invalid.".to_owned())
    }

    fn write_map(&self, map: &BTreeMap<String, String>) -> Result<(), String> {
        self.ensure_dir()?;
        let path = self.secrets_path();
        if map.is_empty() {
            match std::fs::remove_file(&path) {
                Ok(()) => return Ok(()),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
                Err(e) => return Err(format!("Cannot remove {}: {e}", path.display())),
            }
        }
        let key = self.load_key(true)?;
        let mut plaintext = serde_json::to_vec(map)
            .map_err(|_| "Cannot serialise stored credentials.".to_owned())?;
        let mut nonce = [0u8; NONCE_LEN];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| "Cannot generate encryption nonce.".to_owned())?;
        key.seal_in_place_append_tag(
            Nonce::assume_unique_for_key(nonce),
            Aad::from(MAP_AAD),
            &mut plaintext,
        )
        .map_err(|_| "Cannot encrypt stored credentials.".to_owned())?;
        let payload = format!(
            "{SEALED_MAP_PREFIX}{}{}",
            hex::encode(nonce),
            hex::encode(plaintext)
        );
        let tmp = self.dir.join(format!("{SECRETS_FILE_NAME}.tmp"));
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options
            .open(&tmp)
            .map_err(|e| format!("Cannot create {}: {e}", tmp.display()))?;
        file.write_all(payload.as_bytes())
            .and_then(|()| file.sync_all())
            .map_err(|e| format!("Cannot write {}: {e}", tmp.display()))?;
        drop(file);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
        }
        std::fs::rename(&tmp, &path).map_err(|e| format!("Cannot save {}: {e}", path.display()))
    }
}

impl SecretStore for EncryptedFileStore {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "Secret store lock poisoned.".to_owned())?;
        let map = self.read_map()?;
        Ok(map.get(key).cloned())
    }

    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "Secret store lock poisoned.".to_owned())?;
        let mut map = self.read_map()?;
        map.insert(key.to_owned(), value.to_owned());
        self.write_map(&map)
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        let _guard = self
            .lock
            .lock()
            .map_err(|_| "Secret store lock poisoned.".to_owned())?;
        if !self.has_store_file() {
            return Ok(());
        }
        let mut map = self.read_map()?;
        if map.remove(key).is_some() {
            self.write_map(&map)?;
        }
        Ok(())
    }

    fn backend_name(&self) -> &'static str {
        "encrypted-file"
    }
}
