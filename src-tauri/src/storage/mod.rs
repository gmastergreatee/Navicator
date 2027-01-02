//! Local persistence (architecture.md, "Storage layout").
//!
//! - SQLite (`navicator.db`): `connections`, `history`, `snippets`,
//!   `ui_settings`, `ui_modes`. Owned by the Rust backend via `rusqlite`
//!   (bundled amalgamation) instead of `tauri-plugin-sql` — decision recorded
//!   in docs/internet-retry-log.md.
//! - Secrets: the [`SecretStore`] trait with two backends — the OS keyring
//!   ([`KeyringSecretStore`], probed at startup) and a tested
//!   [`FileSecretStore`]. [`FallbackSecretStore`] prefers the keyring and
//!   falls back to the file store on miss/error. Passwords never live in the
//!   database or in exported config files.

pub mod db;
pub mod secrets;

pub use db::{
    ConnectionSummary, EditorCursor, EditorSelection, EditorTab, FavoriteEntry, GroupConnectOutcome,
    GroupCredentials, GroupSummary, HistoryEntry, HistoryRecord, SaveConnectionRequest,
    SaveEditorTabRequest, SaveFavoriteRequest, SaveGroupRequest, SaveModeRequest, SaveSnippetRequest,
    SettingEntry, Snippet, Storage, UiMode,
};
pub use secrets::{
    FallbackSecretStore, FileSecretStore, KeyringSecretStore, SecretStore, secret_key_for,
};

/// Every failure the storage layer can report. Commands surface these as
/// strings; the UI attributes them to the action that failed.
#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    /// SQLite rejected an operation.
    #[error("database: {0}")]
    Sqlite(#[from] rusqlite::Error),
    /// Filesystem failure (opening the DB, reading/writing secrets).
    #[error("io: {0}")]
    Io(#[from] std::io::Error),
    /// The secret store backend failed (corrupt file, etc.).
    #[error("secret store: {0}")]
    Secret(String),
    /// The request itself is bad (empty name, empty key, missing id...).
    #[error("invalid request: {0}")]
    Invalid(String),
    /// `ConnectionConfig::validate()` failed; all messages are listed.
    #[error("invalid configuration: {msgs}", msgs = .0.join("; "))]
    Config(Vec<String>),
    /// JSON (de)serialization of stored values failed.
    #[error("serialization: {0}")]
    Json(#[from] serde_json::Error),
}
