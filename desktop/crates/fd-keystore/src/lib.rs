//! OS-native credential and secret storage for FileDeck.
//!
//! Stores hub API tokens, device sharing agent tokens, and session cookies in the platform
//! credential store:
//! - macOS: Keychain (`apple-native-keyring-store`, `keychain`)
//! - iOS: Keychain protected data (`apple-native-keyring-store`, `protected`)
//! - Windows: Credential Manager (`windows-native-keyring-store`)
//! - Linux: Secret Service over D-Bus (`zbus-secret-service-keyring-store`, pure Rust)
//! - Android: Android Keystore AES-256-GCM + private SharedPreferences via JNI (`SecureStore.kt`)
//!
//! Headless environments without a secret service (for example CI or minimal Linux containers)
//! fall back to [`EncryptedFileStore`], which seals a JSON secret map with AES-256-GCM using a
//! `0600` local key file in the FileDeck config directory.

mod encrypted_file;
mod platform;

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

pub use encrypted_file::{EncryptedFileStore, KEY_FILE_NAME, SECRETS_FILE_NAME};

/// Service identifier registered in OS keyrings.
pub const SERVICE_NAME: &str = "solutions.dynacom.filedeck";

/// Key name for a server's hub API token (`X-Filedeck-Token`).
pub fn server_token_key(server_id: &str) -> String {
    format!("server:{server_id}:token")
}

/// Key name for a server's local sharing daemon token (`FILEDECK_AGENT_TOKEN`).
pub fn server_agent_token_key(server_id: &str) -> String {
    format!("server:{server_id}:agent_token")
}

/// Key name for a server's authenticated session cookie (`__Host-filedeck`).
pub fn server_session_key(server_id: &str) -> String {
    format!("server:{server_id}:session")
}

/// Abstract secret storage backend for FileDeck credentials.
pub trait SecretStore: Send + Sync + std::fmt::Debug {
    fn get(&self, key: &str) -> Result<Option<String>, String>;
    fn set(&self, key: &str, value: &str) -> Result<(), String>;
    fn delete(&self, key: &str) -> Result<(), String>;
    fn backend_name(&self) -> &'static str;
}

/// In-memory secret store for tests and ephemeral sessions.
#[derive(Debug, Default)]
pub struct MemorySecretStore {
    entries: Mutex<BTreeMap<String, String>>,
}

impl MemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl SecretStore for MemorySecretStore {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        let guard = self
            .entries
            .lock()
            .map_err(|_| "Secret store lock poisoned.".to_owned())?;
        Ok(guard.get(key).cloned())
    }

    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| "Secret store lock poisoned.".to_owned())?;
        guard.insert(key.to_owned(), value.to_owned());
        Ok(())
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        let mut guard = self
            .entries
            .lock()
            .map_err(|_| "Secret store lock poisoned.".to_owned())?;
        guard.remove(key);
        Ok(())
    }

    fn backend_name(&self) -> &'static str {
        "memory"
    }
}

/// Platform-native credential store with an encrypted file fallback for headless hosts.
#[derive(Debug)]
pub struct OsSecretStore {
    native: Option<platform::NativeStore>,
    fallback: EncryptedFileStore,
}

impl OsSecretStore {
    /// Creates an OS-native store backed by the platform keyring, using `config_dir` for the
    /// encrypted file fallback if the OS secret service is unavailable.
    pub fn new(config_dir: PathBuf) -> Self {
        let native = platform::NativeStore::try_new().ok();
        let fallback = EncryptedFileStore::new(config_dir);
        Self { native, fallback }
    }

    /// Returns `true` if the OS-native credential backend initialised cleanly.
    pub fn has_native_backend(&self) -> bool {
        self.native.is_some()
    }
}

impl SecretStore for OsSecretStore {
    fn get(&self, key: &str) -> Result<Option<String>, String> {
        if let Some(native) = &self.native {
            match native.get(key) {
                Ok(Some(value)) => return Ok(Some(value)),
                Ok(None) => {
                    // Check the encrypted fallback in case a previous headless run wrote there.
                    if self.fallback.has_store_file() {
                        return self.fallback.get(key);
                    }
                    return Ok(None);
                }
                Err(_) => {
                    // Fall through to encrypted file fallback when OS keyring is locked/unavailable.
                }
            }
        }
        self.fallback.get(key)
    }

    fn set(&self, key: &str, value: &str) -> Result<(), String> {
        if let Some(native) = &self.native
            && native.set(key, value).is_ok()
        {
            if self.fallback.has_store_file() {
                let _ = self.fallback.delete(key);
            }
            return Ok(());
        }
        self.fallback.set(key, value)
    }

    fn delete(&self, key: &str) -> Result<(), String> {
        let mut first_err = None;
        if let Some(native) = &self.native
            && let Err(e) = native.delete(key)
        {
            first_err = Some(e);
        }
        if self.fallback.has_store_file()
            && let Err(e) = self.fallback.delete(key)
            && first_err.is_none()
        {
            first_err = Some(e);
        }
        match first_err {
            Some(e) if self.native.is_none() => Err(e),
            _ => Ok(()),
        }
    }

    fn backend_name(&self) -> &'static str {
        match &self.native {
            Some(native) => native.backend_name(),
            None => self.fallback.backend_name(),
        }
    }
}

/// Ensures platform JNI symbols are retained by the linker in Android `cdylib` builds.
pub fn ensure_linked() {
    platform::ensure_linked();
}

/// Convenience helper returning an `Arc<dyn SecretStore>` for an in-memory store.
pub fn memory_store() -> Arc<dyn SecretStore> {
    Arc::new(MemorySecretStore::new())
}

/// Convenience helper returning an `Arc<dyn SecretStore>` backed by encrypted files in `dir`.
pub fn encrypted_file_store(dir: PathBuf) -> Arc<dyn SecretStore> {
    Arc::new(EncryptedFileStore::new(dir))
}

/// Convenience helper returning an `Arc<dyn SecretStore>` backed by the OS credential store.
pub fn os_store(config_dir: PathBuf) -> Arc<dyn SecretStore> {
    Arc::new(OsSecretStore::new(config_dir))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "fd-keystore-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn memory_store_round_trips_and_deletes() {
        let store = MemorySecretStore::new();
        let k = server_token_key("server-1");
        assert_eq!(store.get(&k), Ok(None));
        assert_eq!(store.set(&k, "secret-token"), Ok(()));
        assert_eq!(store.get(&k), Ok(Some("secret-token".to_owned())));
        assert_eq!(store.delete(&k), Ok(()));
        assert_eq!(store.get(&k), Ok(None));
    }

    #[test]
    fn encrypted_file_store_seals_secrets_with_0600_permissions() {
        let dir = scratch("sealed");
        let store = EncryptedFileStore::new(dir.clone());
        let k_tok = server_token_key("s1");
        let k_sess = server_session_key("s1");

        assert_eq!(store.get(&k_tok), Ok(None));
        assert_eq!(store.set(&k_tok, "super-secret-api-token"), Ok(()));
        assert_eq!(store.set(&k_sess, "cookie-value-123"), Ok(()));

        assert_eq!(
            store.get(&k_tok),
            Ok(Some("super-secret-api-token".to_owned()))
        );
        assert_eq!(store.get(&k_sess), Ok(Some("cookie-value-123".to_owned())));

        // Verify plaintext secrets never appear on disk.
        let raw = std::fs::read_to_string(dir.join(SECRETS_FILE_NAME))
            .unwrap_or_else(|e| panic!("read secrets.enc: {e}"));
        assert!(!raw.contains("super-secret-api-token"));
        assert!(!raw.contains("cookie-value-123"));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let key_mode = std::fs::metadata(dir.join(KEY_FILE_NAME))
                .unwrap_or_else(|e| panic!("key metadata: {e}"))
                .permissions()
                .mode()
                & 0o777;
            let secrets_mode = std::fs::metadata(dir.join(SECRETS_FILE_NAME))
                .unwrap_or_else(|e| panic!("secrets metadata: {e}"))
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(key_mode, 0o600);
            assert_eq!(secrets_mode, 0o600);
        }

        // Deleting one key preserves the other.
        assert_eq!(store.delete(&k_tok), Ok(()));
        assert_eq!(store.get(&k_tok), Ok(None));
        assert_eq!(store.get(&k_sess), Ok(Some("cookie-value-123".to_owned())));

        // Removing the key file causes reads to report an error instead of silently returning None.
        let _ = std::fs::remove_file(dir.join(KEY_FILE_NAME));
        assert!(store.get(&k_sess).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
