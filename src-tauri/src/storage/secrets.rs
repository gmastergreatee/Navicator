//! Secret storage behind a trait (architecture.md, "Security model").
//!
//! Secrets are keyed `navicator:<connection-id>`. Two backends exist:
//!
//! - [`KeyringSecretStore`] — the OS credential store (Windows Credential
//!   Manager; Secret Service/Keychain-compatible backends on Linux). Probed
//!   with a real round-trip at startup; when unavailable (headless hosts,
//!   locked store) callers fall back to the file backend. Requires the
//!   `os-keyring` feature (the `keyring` crate is unfetchable while the
//!   network is down — docs/internet-retry-log.md #5); without it the probe
//!   fails and every caller degrades to the file backend.
//! - [`FileSecretStore`] — a JSON map in the app data dir, written
//!   atomically (tmp + rename) and mode-restricted on unix. NOT encryption.
//!
//! [`FallbackSecretStore`] consults the keyring first and falls back to the
//! file store on miss or backend error, so secrets saved before the keyring
//! landed stay readable and the app keeps working when the OS store
//! misbehaves (docs/internet-retry-log.md #5 resolved).

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::Mutex;

use crate::storage::StorageError;

/// Where secrets live. Multiple backends can be swapped in without touching
/// callers: the OS keyring implementation lands as a second `impl`.
pub trait SecretStore: Send + Sync {
    /// `None` when the key is unset.
    fn get(&self, key: &str) -> Result<Option<String>, StorageError>;
    /// Insert or overwrite.
    fn set(&self, key: &str, value: &str) -> Result<(), StorageError>;
    /// Remove; a missing key is not an error.
    fn delete(&self, key: &str) -> Result<(), StorageError>;
}

/// Canonical secret key for a connection (architecture.md security model).
pub fn secret_key_for(connection_id: &str) -> String {
    format!("navicator:{connection_id}")
}

/// File-backed [`SecretStore`]: a JSON object `{ key: value }` at `path`.
///
/// Writes go to `<path>.tmp` and are renamed over the target, so a crash
/// mid-write never truncates existing secrets. A corrupt file is an error,
/// never a silent wipe.
pub struct FileSecretStore {
    path: PathBuf,
    io: Mutex<()>,
}

impl FileSecretStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            io: Mutex::new(()),
        }
    }

    pub fn path(&self) -> &PathBuf {
        &self.path
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
        self.io
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn load(&self) -> Result<BTreeMap<String, String>, StorageError> {
        match fs::read_to_string(&self.path) {
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(BTreeMap::new()),
            Err(e) => Err(StorageError::Secret(format!(
                "{}: {e}",
                self.path.display()
            ))),
            Ok(text) => serde_json::from_str(&text).map_err(|e| {
                StorageError::Secret(format!(
                    "{}: malformed JSON ({e}); fix or delete the file",
                    self.path.display()
                ))
            }),
        }
    }

    fn store(&self, map: &BTreeMap<String, String>) -> Result<(), StorageError> {
        let tmp = self.path.with_extension("json.tmp");
        let data = serde_json::to_string_pretty(map)?;
        fs::write(&tmp, data)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // Best effort: secrets are owner-only on unix.
            let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
        }
        fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

impl SecretStore for FileSecretStore {
    fn get(&self, key: &str) -> Result<Option<String>, StorageError> {
        let _guard = self.lock();
        Ok(self.load()?.remove(key))
    }

    fn set(&self, key: &str, value: &str) -> Result<(), StorageError> {
        let _guard = self.lock();
        let mut map = self.load()?;
        map.insert(key.to_owned(), value.to_owned());
        self.store(&map)
    }

    fn delete(&self, key: &str) -> Result<(), StorageError> {
        let _guard = self.lock();
        let mut map = self.load()?;
        if map.remove(key).is_some() {
            self.store(&map)?;
        }
        Ok(())
    }
}

/// Platform-agnostic seam over the OS credential store, so the
/// [`KeyringSecretStore`] logic is testable without touching real
/// credentials. Only [`PlatformKeyring`] talks to the `keyring` crate.
trait KeyringBackend: Send + Sync {
    fn get(&self, key: &str) -> Result<Option<String>, StorageError>;
    fn set(&self, key: &str, value: &str) -> Result<(), StorageError>;
    fn delete(&self, key: &str) -> Result<(), StorageError>;
}

/// The credential store key for a secret: the `navicator:` prefix is the
/// service name, the remainder is the account name.
#[cfg(any(feature = "os-keyring", test))]
fn keyring_user(key: &str) -> &str {
    key.strip_prefix("navicator:").unwrap_or(key)
}

#[cfg(feature = "os-keyring")]
struct PlatformKeyring {
    service: String,
}

#[cfg(feature = "os-keyring")]
impl KeyringBackend for PlatformKeyring {
    fn get(&self, key: &str) -> Result<Option<String>, StorageError> {
        let entry = keyring::Entry::new(&self.service, keyring_user(key))
            .map_err(|e| StorageError::Secret(format!("keyring entry: {e}")))?;
        match entry.get_password() {
            Ok(password) => Ok(Some(password)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(StorageError::Secret(format!("keyring get: {e}"))),
        }
    }

    fn set(&self, key: &str, value: &str) -> Result<(), StorageError> {
        let entry = keyring::Entry::new(&self.service, keyring_user(key))
            .map_err(|e| StorageError::Secret(format!("keyring entry: {e}")))?;
        entry
            .set_password(value)
            .map_err(|e| StorageError::Secret(format!("keyring set: {e}")))
    }

    fn delete(&self, key: &str) -> Result<(), StorageError> {
        let entry = keyring::Entry::new(&self.service, keyring_user(key))
            .map_err(|e| StorageError::Secret(format!("keyring entry: {e}")))?;
        match entry.delete_credential() {
            Ok(()) => Ok(()),
            // Trait contract: a missing key is not an error.
            Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(StorageError::Secret(format!("keyring delete: {e}"))),
        }
    }
}

/// OS keyring backend (retry log #5). Prefer it over [`FileSecretStore`];
/// wrap it in a [`FallbackSecretStore`] for resilience and migration.
pub struct KeyringSecretStore {
    backend: Box<dyn KeyringBackend>,
}

impl KeyringSecretStore {
    /// Credential-store service name for all Navicator secrets.
    pub const SERVICE: &'static str = "navicator";

    /// Probe the OS credential store with a real write/read/delete
    /// round-trip. `Err` when unavailable (headless Linux without a Secret
    /// Service daemon, locked or broken credential store), so callers can
    /// fall back to [`FileSecretStore`].
    #[cfg(feature = "os-keyring")]
    pub fn try_new() -> Result<Self, StorageError> {
        Self::try_new_with(Box::new(PlatformKeyring {
            service: Self::SERVICE.to_owned(),
        }))
    }

    /// Without the `os-keyring` feature (e.g. `--no-default-features` builds)
    /// the probe fails, so callers degrade to the file backend exactly as
    /// they would against an unavailable OS store.
    #[cfg(not(feature = "os-keyring"))]
    pub fn try_new() -> Result<Self, StorageError> {
        Err(StorageError::Secret(
            "os-keyring feature not enabled; OS credential store unavailable".to_owned(),
        ))
    }

    #[cfg(any(test, feature = "os-keyring"))]
    fn try_new_with(backend: Box<dyn KeyringBackend>) -> Result<Self, StorageError> {
        let store = Self { backend };
        store.probe()?;
        Ok(store)
    }

    #[cfg(test)]
    fn new_with(backend: Box<dyn KeyringBackend>) -> Self {
        Self { backend }
    }

    #[cfg(any(feature = "os-keyring", test))]
    fn probe(&self) -> Result<(), StorageError> {
        const PROBE_KEY: &str = "navicator:__probe__";
        self.backend.set(PROBE_KEY, "ok")?;
        match self.backend.get(PROBE_KEY)? {
            Some(value) if value == "ok" => {}
            other => {
                return Err(StorageError::Secret(format!(
                    "keyring probe read-back mismatch: {other:?}"
                )));
            }
        }
        self.backend.delete(PROBE_KEY)
    }
}

impl SecretStore for KeyringSecretStore {
    fn get(&self, key: &str) -> Result<Option<String>, StorageError> {
        self.backend.get(key)
    }

    fn set(&self, key: &str, value: &str) -> Result<(), StorageError> {
        self.backend.set(key, value)
    }

    fn delete(&self, key: &str) -> Result<(), StorageError> {
        self.backend.delete(key)
    }
}

/// Keyring-first store with a file fallback: on a primary miss or error the
/// fallback is consulted, and writes degrade to the fallback when the
/// primary fails. Deletes clear both stores so stale copies never resurface.
/// A fallback hit is promoted into the primary on a best-effort basis
/// (legacy migration; also keeps a keyring that was wiped externally from
/// resurfacing a stale file-era copy after it recovers).
pub struct FallbackSecretStore {
    primary: Box<dyn SecretStore>,
    fallback: Box<dyn SecretStore>,
}

impl FallbackSecretStore {
    pub fn new(primary: Box<dyn SecretStore>, fallback: Box<dyn SecretStore>) -> Self {
        Self { primary, fallback }
    }
}

impl SecretStore for FallbackSecretStore {
    fn get(&self, key: &str) -> Result<Option<String>, StorageError> {
        match self.primary.get(key) {
            // Primary hit wins — including an empty-string password (valid
            // for SQL auth), which must not be treated as a miss.
            Ok(found @ Some(_)) => Ok(found),
            // Primary miss (legacy file-era secret) or backend failure:
            // consult the fallback and promote whatever it found into the
            // primary so the keyring converges. Promotion is best-effort:
            // a broken primary must not turn a successful read into an error.
            Ok(None) | Err(_) => {
                let found = self.fallback.get(key)?;
                if let Some(value) = found.as_deref() {
                    let _ = self.primary.set(key, value);
                }
                Ok(found)
            }
        }
    }

    fn set(&self, key: &str, value: &str) -> Result<(), StorageError> {
        match self.primary.set(key, value) {
            Ok(()) => Ok(()),
            Err(primary_err) => self.fallback.set(key, value).map_err(|fallback_err| {
                StorageError::Secret(format!(
                    "keyring unavailable ({primary_err}); fallback failed ({fallback_err})"
                ))
            }),
        }
    }

    fn delete(&self, key: &str) -> Result<(), StorageError> {
        let primary = self.primary.delete(key);
        let fallback = self.fallback.delete(key);
        match (primary, fallback) {
            (Ok(()), _) | (_, Ok(())) => Ok(()),
            (Err(primary_err), Err(fallback_err)) => Err(StorageError::Secret(format!(
                "keyring delete failed ({primary_err}); fallback failed ({fallback_err})"
            ))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};

    /// Unique temp dir per test, removed on drop.
    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            static COUNTER: AtomicU32 = AtomicU32::new(0);
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = std::env::temp_dir().join(format!(
                "navicator-secrets-{tag}-{}-{n}",
                std::process::id()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn set_get_overwrite_roundtrip() {
        let dir = TempDir::new("roundtrip");
        let store = FileSecretStore::new(dir.0.join("secrets.json"));
        let key = secret_key_for("abc");
        assert_eq!(secret_key_for("abc"), "navicator:abc");

        assert_eq!(store.get(&key).expect("get"), None, "missing key is None");
        store.set(&key, "first").expect("set");
        assert_eq!(store.get(&key).expect("get").as_deref(), Some("first"));
        // Overwrite replaces, never duplicates.
        store.set(&key, "second").expect("overwrite");
        assert_eq!(store.get(&key).expect("get").as_deref(), Some("second"));
        store.delete(&key).expect("delete");
        assert_eq!(store.get(&key).expect("get"), None);
        // Deleting a missing key is not an error (idempotent).
        store.delete(&key).expect("delete missing");
    }

    #[test]
    fn keys_are_isolated() {
        let dir = TempDir::new("isolation");
        let store = FileSecretStore::new(dir.0.join("secrets.json"));
        store.set(&secret_key_for("a"), "pw-a").expect("set a");
        store.set(&secret_key_for("b"), "pw-b").expect("set b");
        assert_eq!(
            store.get(&secret_key_for("a")).expect("a").as_deref(),
            Some("pw-a")
        );
        assert_eq!(
            store.get(&secret_key_for("b")).expect("b").as_deref(),
            Some("pw-b")
        );
    }

    #[test]
    fn persists_across_instances() {
        let dir = TempDir::new("persist");
        let path = dir.0.join("secrets.json");
        FileSecretStore::new(&path).set("k", "v").expect("set");
        drop(FileSecretStore::new(&path));
        // A fresh instance over the same file sees the value.
        assert_eq!(
            FileSecretStore::new(&path)
                .get("k")
                .expect("get")
                .as_deref(),
            Some("v")
        );
    }

    #[test]
    fn corrupt_file_is_an_error_not_a_wipe() {
        let dir = TempDir::new("corrupt");
        let path = dir.0.join("secrets.json");
        fs::write(&path, "{ not json").expect("write corrupt");
        let store = FileSecretStore::new(&path);
        assert!(store.get("k").is_err(), "corrupt file must error");
        assert!(
            store.set("k", "v").is_err(),
            "corrupt file must not silently overwrite"
        );
        // The corrupt bytes are still on disk (nothing was wiped).
        assert_eq!(fs::read_to_string(&path).expect("read"), "{ not json");
    }

    #[test]
    fn file_content_is_json_map() {
        let dir = TempDir::new("content");
        let path = dir.0.join("secrets.json");
        FileSecretStore::new(&path)
            .set(&secret_key_for("c1"), "pw")
            .expect("set");
        let text = fs::read_to_string(&path).expect("read");
        let parsed: serde_json::Value = serde_json::from_str(&text).expect("valid json");
        assert_eq!(parsed["navicator:c1"], "pw");
    }

    // -- test doubles ---------------------------------------------------------

    /// In-memory [`SecretStore`] double: optionally broken, with a call
    /// counter so tests can prove which backend was consulted.
    #[derive(Default)]
    struct InMemorySecretStore {
        map: Mutex<BTreeMap<String, String>>,
        broken: std::sync::atomic::AtomicBool,
        calls: std::sync::atomic::AtomicUsize,
    }

    impl InMemorySecretStore {
        fn broken() -> Self {
            Self {
                broken: std::sync::atomic::AtomicBool::new(true),
                ..Self::default()
            }
        }

        fn seed(&self, key: &str, value: &str) {
            self.map
                .lock()
                .expect("map")
                .insert(key.to_owned(), value.to_owned());
        }

        fn new_with_value(key: &str, value: &str) -> Self {
            let store = Self::default();
            store.seed(key, value);
            store
        }

        fn calls(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }

        fn fail(&self, op: &str) -> Result<(), StorageError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            if self.broken.load(Ordering::SeqCst) {
                return Err(StorageError::Secret(format!(
                    "in-memory store is broken ({op})"
                )));
            }
            Ok(())
        }
    }

    impl SecretStore for InMemorySecretStore {
        fn get(&self, key: &str) -> Result<Option<String>, StorageError> {
            self.fail("get")?;
            Ok(self.map.lock().expect("map").get(key).cloned())
        }

        fn set(&self, key: &str, value: &str) -> Result<(), StorageError> {
            self.fail("set")?;
            self.map
                .lock()
                .expect("map")
                .insert(key.to_owned(), value.to_owned());
            Ok(())
        }

        fn delete(&self, key: &str) -> Result<(), StorageError> {
            self.fail("delete")?;
            self.map.lock().expect("map").remove(key);
            Ok(())
        }
    }

    /// [`SecretStore`] for `Arc<T>` so tests can keep handles to the boxed
    /// doubles and inspect them after construction.
    impl<T: SecretStore + ?Sized> SecretStore for std::sync::Arc<T> {
        fn get(&self, key: &str) -> Result<Option<String>, StorageError> {
            (**self).get(key)
        }
        fn set(&self, key: &str, value: &str) -> Result<(), StorageError> {
            (**self).set(key, value)
        }
        fn delete(&self, key: &str) -> Result<(), StorageError> {
            (**self).delete(key)
        }
    }

    /// Fake OS credential store over the in-memory double.
    #[derive(Default)]
    struct FakeKeyring {
        inner: InMemorySecretStore,
    }

    impl KeyringBackend for FakeKeyring {
        fn get(&self, key: &str) -> Result<Option<String>, StorageError> {
            self.inner.get(key)
        }
        fn set(&self, key: &str, value: &str) -> Result<(), StorageError> {
            self.inner.set(key, value)
        }
        fn delete(&self, key: &str) -> Result<(), StorageError> {
            self.inner.delete(key)
        }
    }

    // -- keyring backend ------------------------------------------------------

    #[test]
    fn keyring_user_strips_the_service_prefix() {
        assert_eq!(keyring_user("navicator:abc"), "abc");
        assert_eq!(keyring_user("other:abc"), "other:abc");
        assert_eq!(keyring_user("abc"), "abc");
    }

    #[test]
    fn keyring_store_roundtrip_and_missing_keys() {
        let store = KeyringSecretStore::new_with(Box::new(FakeKeyring::default()));
        let key = secret_key_for("abc");
        assert_eq!(store.get(&key).expect("get missing"), None);
        store.set(&key, "pw").expect("set");
        assert_eq!(store.get(&key).expect("get").as_deref(), Some("pw"));
        // Overwrite replaces, never duplicates.
        store.set(&key, "pw2").expect("overwrite");
        assert_eq!(store.get(&key).expect("get").as_deref(), Some("pw2"));
        store.delete(&key).expect("delete");
        assert_eq!(store.get(&key).expect("get after delete"), None);
        // Deleting a missing key is not an error (trait contract).
        store.delete(&key).expect("delete missing");
    }

    #[test]
    fn keyring_probe_accepts_a_healthy_store() {
        let store = KeyringSecretStore::try_new_with(Box::new(FakeKeyring::default()))
            .expect("healthy store probes ok");
        assert_eq!(store.get(&secret_key_for("x")).expect("get"), None);
    }

    #[test]
    fn keyring_probe_rejects_a_store_that_cannot_write() {
        let fake = FakeKeyring {
            inner: InMemorySecretStore::broken(),
        };
        assert!(
            KeyringSecretStore::try_new_with(Box::new(fake)).is_err(),
            "unwritable store must fail the probe (fallback to file)"
        );
    }

    #[test]
    fn keyring_probe_rejects_a_store_that_reads_back_garbage() {
        struct LyingKeyring;
        impl KeyringBackend for LyingKeyring {
            fn get(&self, _key: &str) -> Result<Option<String>, StorageError> {
                Ok(Some("not-the-probe".to_owned()))
            }
            fn set(&self, _key: &str, _value: &str) -> Result<(), StorageError> {
                Ok(())
            }
            fn delete(&self, _key: &str) -> Result<(), StorageError> {
                Ok(())
            }
        }
        assert!(KeyringSecretStore::try_new_with(Box::new(LyingKeyring)).is_err());
    }

    // -- fallback store ---------------------------------------------------------

    #[test]
    fn fallback_primary_hit_wins_without_consulting_fallback() {
        let primary = std::sync::Arc::new(InMemorySecretStore::new_with_value("k", "keyring"));
        let fallback = std::sync::Arc::new(InMemorySecretStore::new_with_value("k", "file"));
        let store = FallbackSecretStore::new(
            Box::new(std::sync::Arc::clone(&primary)),
            Box::new(std::sync::Arc::clone(&fallback)),
        );
        assert_eq!(store.get("k").expect("get").as_deref(), Some("keyring"));
        assert_eq!(
            fallback.calls(),
            0,
            "a primary hit must not touch the fallback"
        );
    }

    #[test]
    fn fallback_consults_file_on_primary_miss_legacy_migration() {
        let primary = std::sync::Arc::new(InMemorySecretStore::default());
        let fallback = std::sync::Arc::new(InMemorySecretStore::new_with_value("k", "file-era"));
        let store = FallbackSecretStore::new(
            Box::new(std::sync::Arc::clone(&primary)),
            Box::new(std::sync::Arc::clone(&fallback)),
        );
        assert_eq!(
            store.get("k").expect("get").as_deref(),
            Some("file-era"),
            "secrets saved before the keyring era stay readable"
        );
    }

    #[test]
    fn fallback_promotes_a_legacy_secret_into_the_primary_on_read() {
        let primary = std::sync::Arc::new(InMemorySecretStore::default());
        let fallback = std::sync::Arc::new(InMemorySecretStore::new_with_value("k", "file-era"));
        let store = FallbackSecretStore::new(
            Box::new(std::sync::Arc::clone(&primary)),
            Box::new(std::sync::Arc::clone(&fallback)),
        );
        assert_eq!(store.get("k").expect("get").as_deref(), Some("file-era"));
        // The read must have converged the primary, so subsequent reads come
        // from the keyring alone — a stale fallback copy cannot resurface
        // after the keyring was wiped and recovered.
        assert_eq!(primary.get("k").expect("get").as_deref(), Some("file-era"));
        let before = fallback.calls();
        assert_eq!(
            store.get("k").expect("get again").as_deref(),
            Some("file-era")
        );
        assert_eq!(
            fallback.calls(),
            before,
            "promoted secret is read from the primary"
        );
    }

    #[test]
    fn empty_password_is_a_hit_not_a_miss() {
        // FileSecretStore: an empty password round-trips as Some("").
        let dir = TempDir::new("empty-pw");
        let files = FileSecretStore::new(dir.0.join("secrets.json"));
        files.set("navicator:c1", "").expect("set");
        assert_eq!(files.get("navicator:c1").expect("get").as_deref(), Some(""));

        // FallbackSecretStore: Some("") on the primary is a hit and must not
        // fall through to the fallback (SQL auth with an empty password).
        let primary = std::sync::Arc::new(InMemorySecretStore::new_with_value("k", ""));
        let fallback = std::sync::Arc::new(InMemorySecretStore::new_with_value("k", "other"));
        let store = FallbackSecretStore::new(
            Box::new(std::sync::Arc::clone(&primary)),
            Box::new(std::sync::Arc::clone(&fallback)),
        );
        assert_eq!(store.get("k").expect("get").as_deref(), Some(""));
        assert_eq!(fallback.calls(), 0);
    }

    #[test]
    fn fallback_survives_a_broken_primary_on_read() {
        let primary = std::sync::Arc::new(InMemorySecretStore::broken());
        let fallback = std::sync::Arc::new(InMemorySecretStore::new_with_value("k", "file"));
        let store = FallbackSecretStore::new(
            Box::new(std::sync::Arc::clone(&primary)),
            Box::new(std::sync::Arc::clone(&fallback)),
        );
        assert_eq!(store.get("k").expect("get").as_deref(), Some("file"));
    }

    #[test]
    fn fallback_degrades_writes_to_the_file_when_keyring_is_down() {
        let primary = std::sync::Arc::new(InMemorySecretStore::broken());
        let fallback = std::sync::Arc::new(InMemorySecretStore::default());
        let store = FallbackSecretStore::new(
            Box::new(std::sync::Arc::clone(&primary)),
            Box::new(std::sync::Arc::clone(&fallback)),
        );
        store.set("k", "v").expect("set via fallback");
        assert_eq!(store.get("k").expect("get").as_deref(), Some("v"));
        // Primary was tried for set, for get, and once more for the
        // best-effort promotion on read — all fail and are ignored.
        assert_eq!(primary.calls(), 3);
    }

    #[test]
    fn fallback_errors_only_when_both_backends_fail() {
        let primary = std::sync::Arc::new(InMemorySecretStore::broken());
        let fallback = std::sync::Arc::new(InMemorySecretStore::broken());
        let store = FallbackSecretStore::new(
            Box::new(std::sync::Arc::clone(&primary)),
            Box::new(std::sync::Arc::clone(&fallback)),
        );
        assert!(store.get("k").is_err());
        assert!(store.set("k", "v").is_err());
        assert!(store.delete("k").is_err());
    }

    #[test]
    fn fallback_delete_clears_both_backends() {
        let primary = std::sync::Arc::new(InMemorySecretStore::new_with_value("k", "keyring"));
        let fallback = std::sync::Arc::new(InMemorySecretStore::new_with_value("k", "file"));
        let store = FallbackSecretStore::new(
            Box::new(std::sync::Arc::clone(&primary)),
            Box::new(std::sync::Arc::clone(&fallback)),
        );
        store.delete("k").expect("delete");
        assert_eq!(store.get("k").expect("get after delete"), None);
        // Both backends were exercised (delete hit primary + fallback).
        assert!(primary.calls() + fallback.calls() >= 2);
    }
}
