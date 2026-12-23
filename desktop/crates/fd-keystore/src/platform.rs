//! Platform-native secret store implementations.

#[cfg(any(target_os = "macos", target_os = "ios", windows, target_os = "linux"))]
mod keyring_backend {
    use std::sync::Arc;

    use keyring_core::{CredentialStore, Entry, Error};

    use crate::SERVICE_NAME;

    #[derive(Debug)]
    pub struct NativeStore {
        store: Arc<CredentialStore>,
    }

    impl NativeStore {
        pub fn try_new() -> Result<Self, String> {
            #[cfg(target_os = "macos")]
            let store: Arc<CredentialStore> = apple_native_keyring_store::keychain::Store::new()
                .map_err(|e| format!("macOS Keychain unavailable: {e}"))?;

            #[cfg(target_os = "ios")]
            let store: Arc<CredentialStore> =
                apple_native_keyring_store::protected::Store::new()
                    .map_err(|e| format!("iOS Keychain unavailable: {e}"))?;

            #[cfg(windows)]
            let store: Arc<CredentialStore> = windows_native_keyring_store::Store::new()
                .map_err(|e| format!("Windows Credential Manager unavailable: {e}"))?;

            #[cfg(target_os = "linux")]
            let store: Arc<CredentialStore> = zbus_secret_service_keyring_store::Store::new()
                .map_err(|e| format!("Linux Secret Service unavailable: {e}"))?;

            Ok(Self { store })
        }

        pub fn get(&self, key: &str) -> Result<Option<String>, String> {
            let entry = Entry::new_in_store(&self.store, SERVICE_NAME, key)
                .map_err(|e| format!("Keyring entry error: {e}"))?;
            match entry.get_password() {
                Ok(secret) => Ok(Some(secret)),
                Err(Error::NoEntry) => Ok(None),
                Err(e) => Err(format!("Cannot read credential from OS keyring: {e}")),
            }
        }

        pub fn set(&self, key: &str, value: &str) -> Result<(), String> {
            let entry = Entry::new_in_store(&self.store, SERVICE_NAME, key)
                .map_err(|e| format!("Keyring entry error: {e}"))?;
            entry
                .set_password(value)
                .map_err(|e| format!("Cannot save credential to OS keyring: {e}"))
        }

        pub fn delete(&self, key: &str) -> Result<(), String> {
            let entry = Entry::new_in_store(&self.store, SERVICE_NAME, key)
                .map_err(|e| format!("Keyring entry error: {e}"))?;
            match entry.delete_credential() {
                Ok(()) | Err(Error::NoEntry) => Ok(()),
                Err(e) => Err(format!("Cannot delete credential from OS keyring: {e}")),
            }
        }

        pub fn backend_name(&self) -> &'static str {
            #[cfg(target_os = "macos")]
            {
                "macos-keychain"
            }
            #[cfg(target_os = "ios")]
            {
                "ios-keychain"
            }
            #[cfg(windows)]
            {
                "windows-credential-manager"
            }
            #[cfg(target_os = "linux")]
            {
                "linux-secret-service"
            }
        }
    }

    pub fn ensure_linked() {}
}

#[cfg(target_os = "android")]
mod android_backend {
    use std::sync::OnceLock;

    use jni::objects::{GlobalRef, JClass, JString, JValue};
    use jni::{JNIEnv, JavaVM};

    struct AndroidBridge {
        vm: JavaVM,
        class: GlobalRef,
    }

    static BRIDGE: OnceLock<AndroidBridge> = OnceLock::new();

    #[allow(unsafe_code)]
    #[unsafe(no_mangle)]
    pub extern "system" fn Java_solutions_dynacom_filedeck_SecureStore_nativeInit(
        env: JNIEnv<'_>,
        class: JClass<'_>,
    ) {
        if let (Ok(vm), Ok(class_ref)) = (env.get_java_vm(), env.new_global_ref(class)) {
            let _ = BRIDGE.set(AndroidBridge {
                vm,
                class: class_ref,
            });
        }
    }

    #[derive(Debug)]
    pub struct NativeStore;

    impl NativeStore {
        pub fn try_new() -> Result<Self, String> {
            if BRIDGE.get().is_some() {
                Ok(Self)
            } else {
                Err("Android Keystore bridge not initialised.".to_owned())
            }
        }

        fn bridge(&self) -> Result<&'static AndroidBridge, String> {
            BRIDGE
                .get()
                .ok_or_else(|| "Android Keystore bridge not initialised.".to_owned())
        }

        pub fn get(&self, key: &str) -> Result<Option<String>, String> {
            let bridge = self.bridge()?;
            let mut env = bridge
                .vm
                .attach_current_thread()
                .map_err(|e| format!("Android JNI attach error: {e}"))?;
            let jkey = env
                .new_string(key)
                .map_err(|e| format!("Android JNI string error: {e}"))?;
            let class_obj = env
                .new_local_ref(&bridge.class)
                .map_err(|e| format!("Android JNI class ref error: {e}"))?;
            let class = JClass::from(class_obj);
            let result = env
                .call_static_method(
                    &class,
                    "get",
                    "(Ljava/lang/String;)Ljava/lang/String;",
                    &[JValue::Object(&jkey)],
                )
                .map_err(|e| format!("Android Keystore get failed: {e}"))?
                .l()
                .map_err(|e| format!("Android Keystore return error: {e}"))?;
            if result.is_null() {
                return Ok(None);
            }
            let jstr: JString<'_> = result.into();
            let value: String = env
                .get_string(&jstr)
                .map_err(|e| format!("Android Keystore string decode failed: {e}"))?
                .into();
            Ok(Some(value))
        }

        pub fn set(&self, key: &str, value: &str) -> Result<(), String> {
            let bridge = self.bridge()?;
            let mut env = bridge
                .vm
                .attach_current_thread()
                .map_err(|e| format!("Android JNI attach error: {e}"))?;
            let jkey = env
                .new_string(key)
                .map_err(|e| format!("Android JNI string error: {e}"))?;
            let jval = env
                .new_string(value)
                .map_err(|e| format!("Android JNI string error: {e}"))?;
            let class_obj = env
                .new_local_ref(&bridge.class)
                .map_err(|e| format!("Android JNI class ref error: {e}"))?;
            let class = JClass::from(class_obj);
            let ok = env
                .call_static_method(
                    &class,
                    "set",
                    "(Ljava/lang/String;Ljava/lang/String;)Z",
                    &[JValue::Object(&jkey), JValue::Object(&jval)],
                )
                .map_err(|e| format!("Android Keystore set failed: {e}"))?
                .z()
                .map_err(|e| format!("Android Keystore return error: {e}"))?;
            if ok {
                Ok(())
            } else {
                Err("Android Keystore could not save credential.".to_owned())
            }
        }

        pub fn delete(&self, key: &str) -> Result<(), String> {
            let bridge = self.bridge()?;
            let mut env = bridge
                .vm
                .attach_current_thread()
                .map_err(|e| format!("Android JNI attach error: {e}"))?;
            let jkey = env
                .new_string(key)
                .map_err(|e| format!("Android JNI string error: {e}"))?;
            let class_obj = env
                .new_local_ref(&bridge.class)
                .map_err(|e| format!("Android JNI class ref error: {e}"))?;
            let class = JClass::from(class_obj);
            let ok = env
                .call_static_method(
                    &class,
                    "delete",
                    "(Ljava/lang/String;)Z",
                    &[JValue::Object(&jkey)],
                )
                .map_err(|e| format!("Android Keystore delete failed: {e}"))?
                .z()
                .map_err(|e| format!("Android Keystore return error: {e}"))?;
            if ok {
                Ok(())
            } else {
                Err("Android Keystore could not delete credential.".to_owned())
            }
        }

        pub fn backend_name(&self) -> &'static str {
            "android-keystore"
        }
    }

    pub fn ensure_linked() {
        let _ = std::hint::black_box(
            Java_solutions_dynacom_filedeck_SecureStore_nativeInit as *const (),
        );
    }
}

#[cfg(not(any(
    target_os = "macos",
    target_os = "ios",
    windows,
    target_os = "linux",
    target_os = "android"
)))]
mod fallback_backend {
    #[derive(Debug)]
    pub struct NativeStore;

    impl NativeStore {
        pub fn try_new() -> Result<Self, String> {
            Err("No native credential store on this platform.".to_owned())
        }

        pub fn get(&self, _key: &str) -> Result<Option<String>, String> {
            Err("No native credential store on this platform.".to_owned())
        }

        pub fn set(&self, _key: &str, _value: &str) -> Result<(), String> {
            Err("No native credential store on this platform.".to_owned())
        }

        pub fn delete(&self, _key: &str) -> Result<(), String> {
            Err("No native credential store on this platform.".to_owned())
        }

        pub fn backend_name(&self) -> &'static str {
            "none"
        }
    }

    pub fn ensure_linked() {}
}

#[cfg(any(target_os = "macos", target_os = "ios", windows, target_os = "linux"))]
pub use keyring_backend::{NativeStore, ensure_linked};

#[cfg(target_os = "android")]
pub use android_backend::{NativeStore, ensure_linked};

#[cfg(not(any(
    target_os = "macos",
    target_os = "ios",
    windows,
    target_os = "linux",
    target_os = "android"
)))]
pub use fallback_backend::{NativeStore, ensure_linked};
