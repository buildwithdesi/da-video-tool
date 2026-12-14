// Storage for the Groq API key.
//
// The key lives in the operating system credential store (Windows Credential
// Manager on Windows), never in a plain text file. Older versions saved it in
// groq_key.txt in the app config folder, so the first read moves that file's
// content into the credential store and deletes the file.
//
// Everything goes through the `SecretStore` trait so the move logic can be
// tested with an in-memory fake instead of the real credential store.

pub trait SecretStore {
    /// `Ok(None)` means nothing is stored. `Err` means the store itself failed.
    fn read(&self) -> Result<Option<String>, String>;
    fn write(&self, value: &str) -> Result<(), String>;
    /// Removing something that is not there is not an error.
    fn delete(&self) -> Result<(), String>;
}

use std::path::Path;
use std::sync::Mutex;

// The app can check the key (settings screen, transcribe) while the user saves
// a new one. Without this lock the move from the old file could finish after
// the save and put the stale key back over the new one.
static KEY_LOCK: Mutex<()> = Mutex::new(());

// The lock guards no data, so a thread that panicked while holding it leaves
// nothing half-written to worry about.
fn lock_key() -> std::sync::MutexGuard<'static, ()> {
    KEY_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

/// The real credential store (Windows Credential Manager on Windows).
pub struct OsSecretStore {
    service: String,
    user: String,
}

impl OsSecretStore {
    pub fn groq() -> Self {
        Self::named("da-video-tool", "groq-api-key")
    }

    fn named(service: &str, user: &str) -> Self {
        OsSecretStore {
            service: service.to_string(),
            user: user.to_string(),
        }
    }

    fn entry(&self) -> Result<keyring::Entry, String> {
        keyring::Entry::new(&self.service, &self.user).map_err(store_error)
    }
}

// Short and generic on purpose: the details stay out of the page, and nothing
// here can contain the key.
fn store_error(_: keyring::Error) -> String {
    "Couldn't reach the system credential store.".to_string()
}

impl SecretStore for OsSecretStore {
    fn read(&self) -> Result<Option<String>, String> {
        match self.entry()?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(store_error(e)),
        }
    }

    fn write(&self, value: &str) -> Result<(), String> {
        self.entry()?.set_password(value).map_err(store_error)
    }

    fn delete(&self) -> Result<(), String> {
        match self.entry()?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(store_error(e)),
        }
    }
}

/// Returns the saved key, moving it out of the old plain text file first if
/// that file is still there. `legacy_file` is the old groq_key.txt path.
///
/// The old file is deleted only after its content has been written to the
/// store AND read back identical. Any store failure leaves the file alone so
/// the key is never lost.
pub fn load_key(store: &dyn SecretStore, legacy_file: &Path) -> Result<Option<String>, String> {
    let _guard = lock_key();
    let stored = store
        .read()?
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty());

    // A key already in the store is the newer one (new saves go only there),
    // so a leftover file is stale. Drop it instead of copying it over the key.
    if let Some(key) = stored {
        let _ = std::fs::remove_file(legacy_file);
        return Ok(Some(key));
    }

    let legacy = match std::fs::read_to_string(legacy_file) {
        Ok(text) => text.trim().to_string(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("Couldn't read the old saved key.".to_string()),
    };
    if legacy.is_empty() {
        let _ = std::fs::remove_file(legacy_file);
        return Ok(None);
    }

    store.write(&legacy)?;
    let confirmed = store.read()?;
    if confirmed.as_deref() != Some(legacy.as_str()) {
        // A wrong value left in the store would win on the next read and the
        // real key would be lost, so undo the write.
        let _ = store.delete();
        return Err("Couldn't move the saved key to the system credential store.".to_string());
    }

    // If the delete fails the key is still safe in the store, and the next
    // read removes the leftover file.
    let _ = std::fs::remove_file(legacy_file);
    Ok(Some(legacy))
}

/// Saves the key to the credential store only. An empty key clears it. Any
/// old plain text file is removed so it cannot come back over the new key.
pub fn save_key(store: &dyn SecretStore, legacy_file: &Path, key: &str) -> Result<(), String> {
    let _guard = lock_key();
    let key = key.trim();
    if key.is_empty() {
        store.delete()?;
    } else {
        store.write(key)?;
    }
    let _ = std::fs::remove_file(legacy_file);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicUsize, Ordering};

    /// In-memory stand-in for the credential store. Each flag makes one kind
    /// of failure happen so the error paths can be checked.
    #[derive(Default)]
    struct FakeStore {
        value: RefCell<Option<String>>,
        fail_read: bool,
        fail_write: bool,
        /// Accepts a write but keeps a different value, like a broken store.
        corrupt_write: bool,
    }

    impl SecretStore for FakeStore {
        fn read(&self) -> Result<Option<String>, String> {
            if self.fail_read {
                return Err("store unavailable".into());
            }
            Ok(self.value.borrow().clone())
        }
        fn write(&self, value: &str) -> Result<(), String> {
            if self.fail_write {
                return Err("store unavailable".into());
            }
            let kept = if self.corrupt_write {
                format!("{}-changed", value)
            } else {
                value.to_string()
            };
            *self.value.borrow_mut() = Some(kept);
            Ok(())
        }
        fn delete(&self) -> Result<(), String> {
            *self.value.borrow_mut() = None;
            Ok(())
        }
    }

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    /// A scratch folder that removes itself when the test ends.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!(
                "da-video-tool-groq-key-test-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::SeqCst)
            ));
            std::fs::create_dir_all(&dir).unwrap();
            Scratch(dir)
        }
        fn legacy(&self) -> PathBuf {
            self.0.join("groq_key.txt")
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_legacy(path: &Path, text: &str) {
        std::fs::write(path, text).unwrap();
    }

    #[test]
    fn first_read_moves_the_old_file_into_the_store_and_deletes_it() {
        let scratch = Scratch::new();
        write_legacy(&scratch.legacy(), "  gsk_old_key\r\n");
        let store = FakeStore::default();

        let key = load_key(&store, &scratch.legacy()).unwrap();

        assert_eq!(key.as_deref(), Some("gsk_old_key"));
        assert_eq!(store.value.borrow().as_deref(), Some("gsk_old_key"));
        assert!(!scratch.legacy().exists());
    }

    #[test]
    fn store_failure_on_write_keeps_the_old_file() {
        let scratch = Scratch::new();
        write_legacy(&scratch.legacy(), "gsk_old_key");
        let store = FakeStore {
            fail_write: true,
            ..Default::default()
        };

        let err = load_key(&store, &scratch.legacy()).unwrap_err();

        assert!(!err.contains("gsk_old_key"));
        assert_eq!(
            std::fs::read_to_string(scratch.legacy()).unwrap(),
            "gsk_old_key"
        );
    }

    #[test]
    fn store_failure_on_read_keeps_the_old_file() {
        let scratch = Scratch::new();
        write_legacy(&scratch.legacy(), "gsk_old_key");
        let store = FakeStore {
            fail_read: true,
            ..Default::default()
        };

        assert!(load_key(&store, &scratch.legacy()).is_err());
        assert!(scratch.legacy().exists());
    }

    #[test]
    fn a_read_back_that_does_not_match_keeps_the_file_and_undoes_the_write() {
        let scratch = Scratch::new();
        write_legacy(&scratch.legacy(), "gsk_old_key");
        let store = FakeStore {
            corrupt_write: true,
            ..Default::default()
        };

        assert!(load_key(&store, &scratch.legacy()).is_err());
        assert_eq!(
            std::fs::read_to_string(scratch.legacy()).unwrap(),
            "gsk_old_key"
        );
        // A wrong value left in the store would win on the next read and the
        // real key would be lost for good.
        assert_eq!(store.value.borrow().as_deref(), None);
    }

    #[test]
    fn a_key_already_in_the_store_wins_over_a_stale_old_file() {
        let scratch = Scratch::new();
        write_legacy(&scratch.legacy(), "gsk_stale_key");
        let store = FakeStore::default();
        *store.value.borrow_mut() = Some("gsk_new_key".into());

        let key = load_key(&store, &scratch.legacy()).unwrap();

        assert_eq!(key.as_deref(), Some("gsk_new_key"));
        assert_eq!(store.value.borrow().as_deref(), Some("gsk_new_key"));
        assert!(!scratch.legacy().exists());
    }

    #[test]
    fn no_key_anywhere_reads_as_none() {
        let scratch = Scratch::new();
        let store = FakeStore::default();

        assert_eq!(load_key(&store, &scratch.legacy()).unwrap(), None);
    }

    #[test]
    fn an_empty_old_file_is_cleaned_up_and_reads_as_none() {
        let scratch = Scratch::new();
        write_legacy(&scratch.legacy(), "  \n");
        let store = FakeStore::default();

        assert_eq!(load_key(&store, &scratch.legacy()).unwrap(), None);
        assert_eq!(store.value.borrow().as_deref(), None);
        assert!(!scratch.legacy().exists());
    }

    #[test]
    fn saving_writes_only_to_the_store_and_removes_a_stale_old_file() {
        let scratch = Scratch::new();
        write_legacy(&scratch.legacy(), "gsk_stale_key");
        let store = FakeStore::default();

        save_key(&store, &scratch.legacy(), "  gsk_new_key ").unwrap();

        assert_eq!(store.value.borrow().as_deref(), Some("gsk_new_key"));
        assert!(!scratch.legacy().exists());
    }

    #[test]
    fn saving_never_creates_the_old_file() {
        let scratch = Scratch::new();
        let store = FakeStore::default();

        save_key(&store, &scratch.legacy(), "gsk_new_key").unwrap();

        assert!(!scratch.legacy().exists());
    }

    #[test]
    fn a_failed_save_reports_an_error_without_the_key() {
        let scratch = Scratch::new();
        let store = FakeStore {
            fail_write: true,
            ..Default::default()
        };

        let err = save_key(&store, &scratch.legacy(), "gsk_new_key").unwrap_err();

        assert!(!err.contains("gsk_new_key"));
    }

    #[test]
    fn saving_an_empty_key_clears_it() {
        let scratch = Scratch::new();
        let store = FakeStore::default();
        *store.value.borrow_mut() = Some("gsk_new_key".into());

        save_key(&store, &scratch.legacy(), "   ").unwrap();

        assert_eq!(store.value.borrow().as_deref(), None);
    }

    /// Store whose first write pauses, so a save can be started while the move
    /// from the old file is still in flight.
    struct GatedStore {
        value: std::sync::Mutex<Option<String>>,
        writes: AtomicUsize,
        in_flight: std::sync::Mutex<std::sync::mpsc::Sender<()>>,
    }

    impl SecretStore for GatedStore {
        fn read(&self) -> Result<Option<String>, String> {
            Ok(self.value.lock().unwrap().clone())
        }
        fn write(&self, value: &str) -> Result<(), String> {
            *self.value.lock().unwrap() = Some(value.to_string());
            if self.writes.fetch_add(1, Ordering::SeqCst) == 0 {
                let _ = self.in_flight.lock().unwrap().send(());
                std::thread::sleep(std::time::Duration::from_millis(300));
            }
            Ok(())
        }
        fn delete(&self) -> Result<(), String> {
            *self.value.lock().unwrap() = None;
            Ok(())
        }
    }

    #[test]
    fn a_save_during_the_move_is_not_overwritten_by_the_old_key() {
        let scratch = Scratch::new();
        write_legacy(&scratch.legacy(), "gsk_stale_key");
        let (tx, rx) = std::sync::mpsc::channel();
        let rx = std::sync::Mutex::new(rx);
        let store = GatedStore {
            value: std::sync::Mutex::new(None),
            writes: AtomicUsize::new(0),
            in_flight: std::sync::Mutex::new(tx),
        };
        let legacy = scratch.legacy();

        std::thread::scope(|s| {
            s.spawn(|| {
                let _ = load_key(&store, &legacy);
            });
            s.spawn(|| {
                // Starts the save only once the move has written to the store.
                rx.lock().unwrap().recv().unwrap();
                save_key(&store, &legacy, "gsk_new_key").unwrap();
            });
        });

        assert_eq!(store.value.lock().unwrap().as_deref(), Some("gsk_new_key"));
        assert!(!scratch.legacy().exists());
    }

    /// Talks to the real credential store, so it is skipped by default.
    /// Run it on purpose with: cargo test -- --ignored
    #[test]
    #[ignore]
    fn real_store_saves_reads_and_deletes_a_throwaway_entry() {
        let store = OsSecretStore::named("da-video-tool-test", "da-video-tool-test");
        store.delete().unwrap();

        store.write("throwaway-value").unwrap();
        assert_eq!(store.read().unwrap().as_deref(), Some("throwaway-value"));

        store.delete().unwrap();
        assert_eq!(store.read().unwrap(), None);
    }
}
