//! The SQLite-backed application store: connections, settings, UI modes,
//! editor tabs (plus `history`/`snippets` tables created up front for M3/M4 —
//! creating them now avoids migrations later).
//!
//! Split of responsibilities (architecture.md):
//! - The database holds connection *metadata* + the full `ConnectionConfig`
//!   as JSON **with the password blanked**.
//! - Passwords live only in the [`SecretStore`] and are re-injected when a
//!   session is opened (or reported as `has_password` for the UI).

use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::driver::{ConnectionConfig, MssqlAuth};
use crate::storage::{
    FallbackSecretStore, FileSecretStore, KeyringSecretStore, SecretStore, StorageError,
    secret_key_for,
};

/// Schema version of the local database. Bump + add a migration step here
/// when the shape changes; `PRAGMA user_version` records it.
/// 2: added `editor_tabs` (M3 Stage C). The table is created by
/// `CREATE TABLE IF NOT EXISTS` in SCHEMA_SQL, so existing databases pick it
/// up on the next open without a migration step.
const SCHEMA_VERSION: i64 = 2;

const SCHEMA_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS connections (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    engine      TEXT NOT NULL,
    host        TEXT,
    port        INTEGER,
    database    TEXT,
    "user"      TEXT,
    auth_mode   TEXT NOT NULL DEFAULT 'windows',
    tls         INTEGER NOT NULL DEFAULT 1,
    color       TEXT,
    note        TEXT,
    config_json TEXT NOT NULL,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS history (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    connection_id TEXT NOT NULL,
    sql           TEXT NOT NULL,
    started_at    INTEGER NOT NULL,
    duration_ms   INTEGER,
    row_count     INTEGER,
    status        TEXT
);
CREATE INDEX IF NOT EXISTS idx_history_connection ON history(connection_id, started_at);

CREATE TABLE IF NOT EXISTS snippets (
    id         TEXT PRIMARY KEY,
    title      TEXT NOT NULL,
    sql        TEXT NOT NULL,
    tags       TEXT,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ui_settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ui_modes (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    mode_json  TEXT NOT NULL,
    version    INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS editor_tabs (
    id             TEXT PRIMARY KEY,
    connection_id  TEXT NOT NULL,
    name           TEXT NOT NULL,
    sql_text       TEXT NOT NULL DEFAULT '',
    cursor_line    INTEGER NOT NULL DEFAULT 0,
    cursor_col     INTEGER NOT NULL DEFAULT 0,
    sel_start_line INTEGER,
    sel_start_col  INTEGER,
    sel_end_line   INTEGER,
    sel_end_col    INTEGER,
    scroll_top     REAL,
    created_at     INTEGER NOT NULL,
    updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_editor_tabs_connection ON editor_tabs(connection_id, created_at);
"#;

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

/// A connection row as the UI sees it: derived display columns + the full
/// config (password re-injected from the secret store).
#[derive(Debug, Clone, Serialize)]
pub struct ConnectionSummary {
    pub id: String,
    pub name: String,
    pub engine: String,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub database: Option<String>,
    pub user: Option<String>,
    /// `"windows"` | `"sql"` — mirrors the config's auth variant.
    pub auth_mode: String,
    pub tls: bool,
    pub color: Option<String>,
    pub note: Option<String>,
    /// Whether a password exists in the secret store (UI indicator).
    pub has_password: bool,
    pub created_at: i64,
    pub updated_at: i64,
    /// Full config; the password field is filled from the secret store.
    pub config: ConnectionConfig,
}

/// Create-or-update request. `password`: `Some` writes a new secret, `None`
/// keeps the existing one (SQL auth only). Switching a connection to Windows
/// auth drops any stored secret.
#[derive(Debug, Clone, Deserialize)]
pub struct SaveConnectionRequest {
    /// None = create (a uuid v4 is generated); Some = update that id.
    pub id: Option<String>,
    pub name: String,
    pub config: ConnectionConfig,
    pub password: Option<String>,
    pub color: Option<String>,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SettingEntry {
    pub key: String,
    pub value: serde_json::Value,
}

#[derive(Debug, Clone, Serialize)]
pub struct UiMode {
    pub id: String,
    pub name: String,
    pub mode: serde_json::Value,
    pub version: u32,
    pub created_at: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SaveModeRequest {
    pub id: Option<String>,
    pub name: String,
    pub mode: serde_json::Value,
    /// None = 1. Bumped by the frontend when the mode JSON shape changes.
    pub version: Option<u32>,
}

// ---------------------------------------------------------------------------
// Editor tabs (M3 Stage C)
// ---------------------------------------------------------------------------

/// Where the cursor sits inside a persisted editor tab. Monaco lines/columns
/// are 1-based; the backend stores them verbatim and never interprets them.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EditorCursor {
    pub line: i64,
    pub col: i64,
}

/// A persisted selection (both ends inclusive, as Monaco reports them).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EditorSelection {
    pub start_line: i64,
    pub start_col: i64,
    pub end_line: i64,
    pub end_col: i64,
}

/// One persisted editor tab: text + view state, restored exactly on reopen.
#[derive(Debug, Clone, Serialize)]
pub struct EditorTab {
    pub id: String,
    pub connection_id: String,
    pub name: String,
    pub sql_text: String,
    pub cursor: EditorCursor,
    /// None = no selection was persisted (all-or-nothing from the frontend).
    pub selection: Option<EditorSelection>,
    /// Monaco scrollTop in pixels; None = never persisted.
    pub scroll_top: Option<f64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Create-or-update request for an editor tab. `id`: None = create (a uuid v4
/// is generated), Some = update that id. The frontend owns naming ("Query 1",
/// …); autosave resends the current label unchanged. An absent cursor defaults
/// to (0, 0); selection/scroll stay NULL when absent.
#[derive(Debug, Clone, Deserialize)]
pub struct SaveEditorTabRequest {
    pub id: Option<String>,
    pub connection_id: String,
    pub name: String,
    pub sql_text: String,
    pub cursor: Option<EditorCursor>,
    pub selection: Option<EditorSelection>,
    pub scroll_top: Option<f64>,
}

/// Row mapper shared by save-readback and list. A partially-NULL selection
/// (only reachable via direct SQL) reads back as no selection — the frontend
/// always writes all four columns or none.
fn map_editor_tab_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<EditorTab> {
    let selection = match (
        row.get::<_, Option<i64>>(6)?,
        row.get::<_, Option<i64>>(7)?,
        row.get::<_, Option<i64>>(8)?,
        row.get::<_, Option<i64>>(9)?,
    ) {
        (Some(start_line), Some(start_col), Some(end_line), Some(end_col)) => {
            Some(EditorSelection {
                start_line,
                start_col,
                end_line,
                end_col,
            })
        }
        _ => None,
    };
    Ok(EditorTab {
        id: row.get(0)?,
        connection_id: row.get(1)?,
        name: row.get(2)?,
        sql_text: row.get(3)?,
        cursor: EditorCursor {
            line: row.get(4)?,
            col: row.get(5)?,
        },
        selection,
        scroll_top: row.get(10)?,
        created_at: row.get(11)?,
        updated_at: row.get(12)?,
    })
}

const EDITOR_TAB_COLUMNS: &str = "id, connection_id, name, sql_text, cursor_line, \
     cursor_col, sel_start_line, sel_start_col, sel_end_line, sel_end_col, \
     scroll_top, created_at, updated_at";

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

pub struct Storage {
    conn: Mutex<Connection>,
    secrets: Box<dyn SecretStore>,
}

impl Storage {
    /// Open (creating if needed) the store in `dir`: `navicator.db` plus a
    /// secret backend. The OS keyring is preferred; when it is unavailable
    /// (headless host, broken credential store) the file backend is used
    /// alone, and when it is available it is wrapped in a
    /// [`FallbackSecretStore`] so legacy file secrets stay readable and the
    /// app survives keyring failures (docs/internet-retry-log.md #5).
    pub fn open(dir: &Path) -> Result<Self, StorageError> {
        std::fs::create_dir_all(dir)?;
        let file = Box::new(FileSecretStore::new(dir.join("secrets.json")));
        let secrets: Box<dyn SecretStore> = match KeyringSecretStore::try_new() {
            Ok(primary) => Box::new(FallbackSecretStore::new(Box::new(primary), file)),
            Err(_) => file,
        };
        Self::open_with(dir, secrets)
    }

    /// Open with an injected secret backend (tests; `Storage::open` injects
    /// the keyring wrapped in [`FallbackSecretStore`]).
    pub fn open_with(dir: &Path, secrets: Box<dyn SecretStore>) -> Result<Self, StorageError> {
        let db_path = dir.join("navicator.db");
        let conn = Connection::open(db_path)?;
        conn.execute_batch(SCHEMA_SQL)?;
        // Record the schema version (future migrations read this).
        conn.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        Ok(Self {
            conn: Mutex::new(conn),
            secrets,
        })
    }

    fn lock(&self) -> MutexGuard<'_, Connection> {
        self.conn
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    // -- connections ---------------------------------------------------------

    /// Create or update a connection. The config is validated server-side
    /// (all errors reported at once) even though the UI validates too.
    pub fn save_connection(
        &self,
        req: &SaveConnectionRequest,
    ) -> Result<ConnectionSummary, StorageError> {
        let name = req.name.trim();
        if name.is_empty() {
            return Err(StorageError::Invalid(
                "connection name must not be empty".into(),
            ));
        }
        req.config.validate().map_err(StorageError::Config)?;

        let id = req
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let now = now_secs();

        let (host, port, database, user, auth_mode, tls) = derive_columns(&req.config);

        // Secrets: SQL auth stores the supplied password (None keeps the
        // existing secret); Windows auth drops any stale secret.
        match &req.config {
            ConnectionConfig::Mssql {
                auth: MssqlAuth::SqlServer { .. },
                ..
            } => {
                if let Some(pw) = &req.password {
                    self.secrets.set(&secret_key_for(&id), pw)?;
                }
            }
            _ => self.secrets.delete(&secret_key_for(&id))?,
        }

        {
            let conn = self.lock();
            conn.execute(
                r#"INSERT INTO connections
                       (id, name, engine, host, port, database, "user", auth_mode,
                        tls, color, note, config_json, created_at, updated_at)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                   ON CONFLICT(id) DO UPDATE SET
                       name        = excluded.name,
                       engine      = excluded.engine,
                       host        = excluded.host,
                       port        = excluded.port,
                       database    = excluded.database,
                       "user"      = excluded."user",
                       auth_mode   = excluded.auth_mode,
                       tls         = excluded.tls,
                       color       = excluded.color,
                       note        = excluded.note,
                       config_json = excluded.config_json,
                       updated_at  = excluded.updated_at"#,
                params![
                    id,
                    name,
                    req.config.engine(),
                    host,
                    port,
                    database,
                    user,
                    auth_mode,
                    i64::from(tls),
                    req.color.as_deref(),
                    req.note.as_deref(),
                    config_json_for_storage(&req.config),
                    now,
                    now,
                ],
            )?;
        }

        // Read back through the same path the list uses, so the returned
        // summary is exactly what a later `list_connections` produces.
        self.connection_summary(&id)
            .ok_or_else(|| StorageError::Invalid(format!("connection {id} vanished after save")))
    }

    /// All connections, ordered by name (case-insensitive), then id.
    pub fn list_connections(&self) -> Result<Vec<ConnectionSummary>, StorageError> {
        let conn = self.lock();
        let mut stmt =
            conn.prepare("SELECT id FROM connections ORDER BY name COLLATE NOCASE, id")?;
        let ids: Vec<String> = stmt
            .query_map([], |row| row.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        drop(conn);

        ids.iter()
            .map(|id| {
                self.connection_summary(id)
                    .ok_or_else(|| StorageError::Sqlite(rusqlite::Error::QueryReturnedNoRows))
            })
            .collect()
    }

    /// Full config for one connection with the password re-injected from the
    /// secret store. Used by the connect command and summaries.
    pub fn connection_config(&self, id: &str) -> Result<ConnectionConfig, StorageError> {
        let summary = self
            .connection_summary(id)
            .ok_or_else(|| StorageError::Invalid(format!("unknown connection '{id}'")))?;
        Ok(summary.config)
    }

    /// The stored secret for a connection, if any. Used by the "test an
    /// unsaved config" path so an empty password field means "keep stored".
    pub fn secret(&self, id: &str) -> Result<Option<String>, StorageError> {
        self.secrets.get(&secret_key_for(id))
    }

    /// Idempotent: removing an unknown id is not an error. Also drops the
    /// secret and any persisted editor tabs for that connection.
    pub fn delete_connection(&self, id: &str) -> Result<(), StorageError> {
        let conn = self.lock();
        conn.execute(
            "DELETE FROM editor_tabs WHERE connection_id = ?1",
            params![id],
        )?;
        conn.execute("DELETE FROM connections WHERE id = ?1", params![id])?;
        drop(conn);
        self.secrets.delete(&secret_key_for(id))
    }

    fn connection_summary(&self, id: &str) -> Option<ConnectionSummary> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                r#"SELECT id, name, engine, host, port, database, "user", auth_mode,
                          tls, color, note, config_json, created_at, updated_at
                   FROM connections WHERE id = ?1"#,
            )
            .ok()?;
        let mut rows = stmt.query(params![id]).ok()?;
        let row = rows.next().ok()??;

        let id: String = row.get(0).ok()?;
        let name: String = row.get(1).ok()?;
        let engine: String = row.get(2).ok()?;
        let host: Option<String> = row.get(3).ok()?;
        let port: Option<i64> = row.get(4).ok()?;
        let database: Option<String> = row.get(5).ok()?;
        let user: Option<String> = row.get(6).ok()?;
        let auth_mode: String = row.get(7).ok()?;
        let tls: bool = row.get::<_, i64>(8).ok()? != 0;
        let color: Option<String> = row.get(9).ok()?;
        let note: Option<String> = row.get(10).ok()?;
        let config_json: String = row.get(11).ok()?;
        let created_at: i64 = row.get(12).ok()?;
        let updated_at: i64 = row.get(13).ok()?;

        let mut config: ConnectionConfig = serde_json::from_str(&config_json).ok()?;

        // Re-inject the password (SQL auth only).
        let key = secret_key_for(&id);
        let mut has_password = false;
        if let ConnectionConfig::Mssql {
            auth: MssqlAuth::SqlServer { password, .. },
            ..
        } = &mut config
        {
            match self.secrets.get(&key) {
                Ok(Some(pw)) => {
                    *password = pw;
                    has_password = true;
                }
                Ok(None) => {}
                Err(_) => return None,
            }
        }

        Some(ConnectionSummary {
            id,
            name,
            engine,
            host,
            port: port.and_then(|p| u16::try_from(p).ok()),
            database,
            user,
            auth_mode,
            tls,
            color,
            note,
            has_password,
            created_at,
            updated_at,
            config,
        })
    }

    // -- settings ------------------------------------------------------------

    pub fn setting_set(&self, key: &str, value: &serde_json::Value) -> Result<(), StorageError> {
        let key = key.trim();
        if key.is_empty() {
            return Err(StorageError::Invalid(
                "setting key must not be empty".into(),
            ));
        }
        let conn = self.lock();
        conn.execute(
            r#"INSERT INTO ui_settings(key, value) VALUES (?1, ?2)
               ON CONFLICT(key) DO UPDATE SET value = excluded.value"#,
            params![key, serde_json::to_string(value)?],
        )?;
        Ok(())
    }

    pub fn setting_get(&self, key: &str) -> Result<Option<serde_json::Value>, StorageError> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT value FROM ui_settings WHERE key = ?1")?;
        let mut rows = stmt.query(params![key.trim()])?;
        match rows.next()? {
            Some(row) => {
                let text: String = row.get(0)?;
                Ok(Some(serde_json::from_str(&text)?))
            }
            None => Ok(None),
        }
    }

    /// Idempotent: unknown keys are not an error.
    pub fn setting_delete(&self, key: &str) -> Result<(), StorageError> {
        let conn = self.lock();
        conn.execute(
            "DELETE FROM ui_settings WHERE key = ?1",
            params![key.trim()],
        )?;
        Ok(())
    }

    pub fn settings_list(&self) -> Result<Vec<SettingEntry>, StorageError> {
        let conn = self.lock();
        let mut stmt = conn.prepare("SELECT key, value FROM ui_settings ORDER BY key")?;
        let rows = stmt.query_map([], |row| {
            let key: String = row.get(0)?;
            let text: String = row.get(1)?;
            Ok((key, text))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (key, text) = row?;
            out.push(SettingEntry {
                key,
                value: serde_json::from_str(&text)?,
            });
        }
        Ok(out)
    }

    // -- Editor tabs (M3 Stage C) ------------------------------

    /// Create-or-update one editor tab. `id: None` generates a uuid v4;
    /// `Some(id)` updates that row and keeps its `created_at`. The frontend
    /// owns labels and ids; the backend never interprets them.
    pub fn editor_tab_save(&self, req: &SaveEditorTabRequest) -> Result<EditorTab, StorageError> {
        let id = match &req.id {
            Some(id) if !id.trim().is_empty() => id.trim().to_string(),
            _ => uuid::Uuid::new_v4().to_string(),
        };
        let now = now_secs();
        let conn = self.lock();

        // created_at survives updates (read it back); new rows stamp both.
        let existing_created: Option<i64> = match &req.id {
            Some(id) if !id.trim().is_empty() => conn
                .query_row(
                    "SELECT created_at FROM editor_tabs WHERE id = ?1",
                    params![id.trim()],
                    |r| r.get(0),
                )
                .ok(),
            _ => None,
        };
        let created_at = existing_created.unwrap_or(now);

        conn.execute(
            r#"INSERT INTO editor_tabs (
                    id, connection_id, name, sql_text, cursor_line, cursor_col,
                    sel_start_line, sel_start_col, sel_end_line, sel_end_col,
                    scroll_top, created_at, updated_at
               ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
               ON CONFLICT(id) DO UPDATE SET
                   connection_id  = excluded.connection_id,
                   name           = excluded.name,
                   sql_text       = excluded.sql_text,
                   cursor_line    = excluded.cursor_line,
                   cursor_col     = excluded.cursor_col,
                   sel_start_line = excluded.sel_start_line,
                   sel_start_col  = excluded.sel_start_col,
                   sel_end_line   = excluded.sel_end_line,
                   sel_end_col    = excluded.sel_end_col,
                   scroll_top     = excluded.scroll_top,
                   updated_at     = excluded.updated_at"#,
            params![
                id,
                req.connection_id.trim(),
                req.name.trim(),
                req.sql_text,
                req.cursor.as_ref().map_or(0, |c| c.line),
                req.cursor.as_ref().map_or(0, |c| c.col),
                req.selection.as_ref().map(|s| s.start_line),
                req.selection.as_ref().map(|s| s.start_col),
                req.selection.as_ref().map(|s| s.end_line),
                req.selection.as_ref().map(|s| s.end_col),
                req.scroll_top,
                created_at,
                now,
            ],
        )?;

        conn.query_row(
            &format!("SELECT {EDITOR_TAB_COLUMNS} FROM editor_tabs WHERE id = ?1"),
            params![id],
            map_editor_tab_row,
        )
        .map_err(Into::into)
    }

    /// All tabs for one connection, oldest first (workspace tab order).
    pub fn editor_tabs_list(&self, connection_id: &str) -> Result<Vec<EditorTab>, StorageError> {
        let conn = self.lock();
        let mut stmt = conn.prepare(&format!(
            "SELECT {EDITOR_TAB_COLUMNS} FROM editor_tabs WHERE connection_id = ?1 \
             ORDER BY created_at ASC"
        ))?;
        let rows = stmt.query_map(params![connection_id], map_editor_tab_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Idempotent: removing an unknown id is not an error. Called by the UI on
    /// tab close and cascaded from `delete_connection`.
    pub fn editor_tab_delete(&self, id: &str) -> Result<(), StorageError> {
        let conn = self.lock();
        conn.execute("DELETE FROM editor_tabs WHERE id = ?1", params![id])?;
        Ok(())
    }

    // -- UI modes ------------------------------------------------------------

    /// Create or update a custom UI mode. `created_at` is preserved on
    /// update (the two built-in modes live in frontend code, not here).
    pub fn mode_save(&self, req: &SaveModeRequest) -> Result<UiMode, StorageError> {
        let name = req.name.trim();
        if name.is_empty() {
            return Err(StorageError::Invalid("mode name must not be empty".into()));
        }
        let id = req
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let version = req.version.unwrap_or(1);
        let mode_json = serde_json::to_string(&req.mode)?;
        let now = now_secs();

        {
            let conn = self.lock();
            conn.execute(
                r#"INSERT INTO ui_modes(id, name, mode_json, version, created_at)
                   VALUES (?1, ?2, ?3, ?4, ?5)
                   ON CONFLICT(id) DO UPDATE SET
                       name      = excluded.name,
                       mode_json = excluded.mode_json,
                       version   = excluded.version"#,
                params![id, name, mode_json, version, now],
            )?;
            // Read back the PRESERVED created_at (same pattern as
            // save_connection -> connection_summary): on update the row keeps
            // its original timestamp, so returning `now` would lie about
            // history whenever the clock ticks between save and update.
            let created_at: i64 = conn.query_row(
                "SELECT created_at FROM ui_modes WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )?;
            Ok(UiMode {
                id,
                name: name.to_owned(),
                mode: req.mode.clone(),
                version,
                created_at,
            })
        }
    }

    pub fn modes_list(&self) -> Result<Vec<UiMode>, StorageError> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT id, name, mode_json, version, created_at FROM ui_modes ORDER BY name COLLATE NOCASE",
        )?;
        let rows = stmt.query_map([], |row| {
            let id: String = row.get(0)?;
            let name: String = row.get(1)?;
            let mode_json: String = row.get(2)?;
            let version: i64 = row.get(3)?;
            let created_at: i64 = row.get(4)?;
            Ok((id, name, mode_json, version, created_at))
        })?;
        let mut out = Vec::new();
        for row in rows {
            let (id, name, mode_json, version, created_at) = row?;
            out.push(UiMode {
                id,
                name,
                mode: serde_json::from_str(&mode_json)?,
                version: u32::try_from(version).unwrap_or(1),
                created_at,
            });
        }
        Ok(out)
    }

    /// Idempotent: unknown ids are not an error.
    pub fn mode_delete(&self, id: &str) -> Result<(), StorageError> {
        let conn = self.lock();
        conn.execute("DELETE FROM ui_modes WHERE id = ?1", params![id])?;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Config <-> storage helpers
// ---------------------------------------------------------------------------

/// Derived display columns for the connections table (architecture schema):
/// `(host, port, database, user, auth_mode, tls)`.
type DisplayColumns = (
    Option<String>,
    Option<i64>,
    Option<String>,
    Option<String>,
    &'static str,
    bool,
);

fn derive_columns(cfg: &ConnectionConfig) -> DisplayColumns {
    match cfg {
        ConnectionConfig::Mssql {
            host,
            port,
            database,
            auth,
            tls,
            ..
        } => {
            let (user, auth_mode) = match auth {
                MssqlAuth::SqlServer { user, .. } => (Some(user.clone()), "sql"),
                MssqlAuth::Windows => (None, "windows"),
            };
            (
                Some(host.clone()),
                port.map(i64::from),
                database.clone(),
                user,
                auth_mode,
                tls.encrypt,
            )
        }
    }
}

/// The persisted config JSON has the password blanked — the secret store is
/// the only place a password ever lives (architecture.md security model).
fn config_json_for_storage(cfg: &ConnectionConfig) -> String {
    let mut stored = cfg.clone();
    if let ConnectionConfig::Mssql {
        auth: MssqlAuth::SqlServer { password, .. },
        ..
    } = &mut stored
    {
        *password = String::new();
    }
    serde_json::to_string(&stored).expect("ConnectionConfig always serializes")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::driver::{CONFIG_SCHEMA_VERSION, MssqlTls, Transport};
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            static COUNTER: AtomicU32 = AtomicU32::new(0);
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path =
                std::env::temp_dir().join(format!("navicator-db-{tag}-{}-{n}", std::process::id()));
            fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn store(tag: &str) -> (Storage, TempDir) {
        let dir = TempDir::new(tag);
        let storage = Storage::open(&dir.0).expect("open storage");
        (storage, dir)
    }

    fn mssql_sql_cfg() -> ConnectionConfig {
        ConnectionConfig::Mssql {
            version: CONFIG_SCHEMA_VERSION,
            host: "localhost".into(),
            port: Some(1433),
            instance: None,
            database: Some("master".into()),
            auth: MssqlAuth::SqlServer {
                user: "sa".into(),
                password: "stored-in-secret".into(),
            },
            tls: MssqlTls::default(),
            transport: Transport::Tcp,
            query_timeout_secs: None,
            application_name: "Navicator".into(),
        }
    }

    fn save_req(
        id: Option<&str>,
        name: &str,
        cfg: &ConnectionConfig,
        password: Option<&str>,
    ) -> SaveConnectionRequest {
        SaveConnectionRequest {
            id: id.map(str::to_owned),
            name: name.into(),
            config: cfg.clone(),
            password: password.map(str::to_owned),
            color: Some("#ff0000".into()),
            note: Some("test note".into()),
        }
    }

    #[test]
    fn save_and_list_roundtrip() {
        let (storage, _dir) = store("roundtrip");
        let summary = storage
            .save_connection(&save_req(None, "  Local  ", &mssql_sql_cfg(), Some("pw")))
            .expect("save");
        assert!(!summary.id.is_empty());
        assert_eq!(summary.name, "Local", "name is trimmed");
        assert_eq!(summary.engine, "mssql");
        assert_eq!(summary.host.as_deref(), Some("localhost"));
        assert_eq!(summary.port, Some(1433));
        assert_eq!(summary.database.as_deref(), Some("master"));
        assert_eq!(summary.user.as_deref(), Some("sa"));
        assert_eq!(summary.auth_mode, "sql");
        assert!(summary.tls);
        assert_eq!(summary.color.as_deref(), Some("#ff0000"));
        assert_eq!(summary.note.as_deref(), Some("test note"));
        assert!(summary.has_password);
        assert!(summary.created_at > 0 && summary.updated_at > 0);
        // Password re-injected into the returned config.
        match &summary.config {
            ConnectionConfig::Mssql {
                auth: MssqlAuth::SqlServer { password, .. },
                ..
            } => {
                assert_eq!(password, "pw");
            }
            _ => panic!("expected mssql variant"),
        }

        // The list returns the same shape.
        let list = storage.list_connections().expect("list");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, summary.id);
        assert!(list[0].has_password);
    }

    #[test]
    fn password_never_lands_in_the_database() {
        let (storage, dir) = store("password-isolation");
        let summary = storage
            .save_connection(&save_req(None, "c", &mssql_sql_cfg(), Some("s3cret")))
            .expect("save");

        // Read the raw row: config_json must have an empty password.
        let conn = Connection::open(dir.0.join("navicator.db")).expect("open raw db");
        let json: String = conn
            .query_row("SELECT config_json FROM connections", [], |r| r.get(0))
            .expect("row");
        assert!(
            json.contains(r#""password":""#),
            "password leaked into DB: {json}"
        );
        assert!(!json.contains("s3cret"), "password leaked into DB: {json}");

        // And it does live in the secret store.
        let secret = storage
            .secrets
            .get(&secret_key_for(&summary.id))
            .expect("secret");
        assert_eq!(secret.as_deref(), Some("s3cret"));
    }

    #[test]
    fn update_preserves_created_at_and_password_semantics() {
        let (storage, _dir) = store("update");
        let first = storage
            .save_connection(&save_req(None, "c", &mssql_sql_cfg(), Some("pw1")))
            .expect("save");
        // Sleep-free determinism: created_at/updated_at are second-granular,
        // so compare ids + password behaviour, not clock drift.
        let id = first.id.clone();

        // Update without a password: secret kept, created_at preserved.
        let mut cfg = mssql_sql_cfg();
        // Direct destructuring: single-variant enum makes the pattern
        // irrefutable (same trick as in types.rs tests).
        let ConnectionConfig::Mssql { auth, .. } = &mut cfg;
        *auth = MssqlAuth::SqlServer {
            user: "sa".into(),
            password: String::new(),
        };
        let second = storage
            .save_connection(&save_req(Some(&id), "c-renamed", &cfg, None))
            .expect("update");
        assert_eq!(second.id, id);
        assert_eq!(second.name, "c-renamed");
        assert_eq!(
            second.created_at, first.created_at,
            "created_at preserved on update"
        );
        assert!(second.updated_at >= first.updated_at);
        assert!(second.has_password);

        // Update with a new password: secret replaced.
        let third = storage
            .save_connection(&save_req(Some(&id), "c-renamed", &cfg, Some("pw2")))
            .expect("update");
        assert!(third.has_password);
        let secret = storage.secrets.get(&secret_key_for(&id)).expect("secret");
        assert_eq!(secret.as_deref(), Some("pw2"));
    }

    #[test]
    fn switching_to_windows_auth_drops_the_secret() {
        let (storage, _dir) = store("auth-switch");
        let first = storage
            .save_connection(&save_req(None, "c", &mssql_sql_cfg(), Some("pw")))
            .expect("save");
        assert!(first.has_password);

        let windows = ConnectionConfig::Mssql {
            version: CONFIG_SCHEMA_VERSION,
            host: "localhost".into(),
            port: Some(1433),
            instance: None,
            database: None,
            auth: MssqlAuth::Windows,
            tls: MssqlTls::default(),
            transport: Transport::Tcp,
            query_timeout_secs: None,
            application_name: "Navicator".into(),
        };
        let second = storage
            .save_connection(&save_req(Some(&first.id), "c", &windows, None))
            .expect("update");
        assert_eq!(second.auth_mode, "windows");
        assert!(!second.has_password);
        assert_eq!(second.user, None);
        assert_eq!(
            storage
                .secrets
                .get(&secret_key_for(&first.id))
                .expect("get"),
            None
        );
    }

    #[test]
    fn delete_removes_row_and_secret_and_is_idempotent() {
        let (storage, _dir) = store("delete");
        let summary = storage
            .save_connection(&save_req(None, "c", &mssql_sql_cfg(), Some("pw")))
            .expect("save");
        storage.delete_connection(&summary.id).expect("delete");
        assert!(storage.list_connections().expect("list").is_empty());
        assert_eq!(
            storage
                .secrets
                .get(&secret_key_for(&summary.id))
                .expect("get"),
            None
        );
        // Unknown id: no error.
        storage
            .delete_connection("does-not-exist")
            .expect("idempotent");
    }

    #[test]
    fn invalid_config_reports_every_error() {
        let (storage, _dir) = store("invalid-config");
        let cfg = ConnectionConfig::Mssql {
            version: CONFIG_SCHEMA_VERSION + 1, // future schema
            host: " ".into(),                   // empty
            port: Some(0),                      // out of range
            instance: None,
            database: None,
            auth: MssqlAuth::SqlServer {
                user: " ".into(),
                password: String::new(),
            },
            tls: MssqlTls::default(),
            transport: Transport::Tcp,
            query_timeout_secs: Some(0),
            application_name: "Navicator".into(),
        };
        let err = storage
            .save_connection(&save_req(None, "c", &cfg, Some("pw")))
            .expect_err("invalid");
        match err {
            StorageError::Config(errs) => {
                assert_eq!(errs.len(), 5, "expected 5 errors, got {errs:?}");
            }
            other => panic!("expected Config error, got {other:?}"),
        }
        // Nothing was written (no secret either).
        assert!(storage.list_connections().expect("list").is_empty());
    }

    #[test]
    fn empty_name_rejected() {
        let (storage, _dir) = store("empty-name");
        let err = storage
            .save_connection(&save_req(None, "   ", &mssql_sql_cfg(), None))
            .expect_err("empty name");
        assert!(matches!(err, StorageError::Invalid(_)));
    }

    #[test]
    fn list_is_sorted_case_insensitively() {
        let (storage, _dir) = store("order");
        for name in ["beta", "Alpha", "charlie"] {
            storage
                .save_connection(&save_req(None, name, &mssql_sql_cfg(), None))
                .expect("save");
        }
        let list = storage.list_connections().expect("list");
        let names: Vec<&str> = list.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["Alpha", "beta", "charlie"]);
    }

    #[test]
    fn connection_config_for_connect_reinjects_password() {
        let (storage, _dir) = store("connect-config");
        let summary = storage
            .save_connection(&save_req(None, "c", &mssql_sql_cfg(), Some("pw")))
            .expect("save");
        let cfg = storage.connection_config(&summary.id).expect("config");
        match cfg {
            ConnectionConfig::Mssql {
                auth: MssqlAuth::SqlServer { password, .. },
                ..
            } => {
                assert_eq!(password, "pw");
            }
            _ => panic!("expected mssql"),
        }
        // Unknown id errors cleanly.
        assert!(storage.connection_config("nope").is_err());
    }

    #[test]
    fn settings_crud() {
        let (storage, _dir) = store("settings");
        assert_eq!(storage.setting_get("ui.theme").expect("get"), None);

        storage
            .setting_set(
                "ui.theme",
                &serde_json::json!({"base": "aurora", "mode": "dark"}),
            )
            .expect("set");
        storage
            .setting_set("ui.schemes", &serde_json::json!(["mine"]))
            .expect("set");

        let got = storage
            .setting_get("ui.theme")
            .expect("get")
            .expect("present");
        assert_eq!(got["base"], "aurora");
        assert_eq!(got["mode"], "dark");

        // Overwrite replaces.
        storage
            .setting_set("ui.theme", &serde_json::json!({"base": "ember"}))
            .expect("overwrite");
        assert_eq!(
            storage
                .setting_get("ui.theme")
                .expect("get")
                .expect("present")["base"],
            "ember"
        );

        let list = storage.settings_list().expect("list");
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].key, "ui.schemes"); // sorted by key

        storage.setting_delete("ui.theme").expect("delete");
        assert_eq!(storage.setting_get("ui.theme").expect("get"), None);
        storage.setting_delete("ui.theme").expect("idempotent");

        // Empty key rejected.
        assert!(matches!(
            storage.setting_set("  ", &serde_json::json!(1)),
            Err(StorageError::Invalid(_))
        ));
    }

    #[test]
    fn modes_crud_and_created_at_preserved() {
        let (storage, _dir) = store("modes");
        let mode = serde_json::json!({"density": "compact", "features": {"tree": true}});

        let saved = storage
            .mode_save(&SaveModeRequest {
                id: None,
                name: " My Mode ".into(),
                mode: mode.clone(),
                version: None,
            })
            .expect("save");
        assert!(!saved.id.is_empty());
        assert_eq!(saved.name, "My Mode");
        assert_eq!(saved.version, 1, "default version");
        assert_eq!(saved.mode, mode);

        let list = storage.modes_list().expect("list");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, saved.id);

        // Update preserves created_at, changes the rest.
        let updated = storage
            .mode_save(&SaveModeRequest {
                id: Some(saved.id.clone()),
                name: "My Mode v2".into(),
                mode: serde_json::json!({"density": "wide"}),
                version: Some(2),
            })
            .expect("update");
        assert_eq!(updated.id, saved.id);
        assert_eq!(updated.created_at, saved.created_at);
        assert_eq!(updated.version, 2);
        assert_eq!(storage.modes_list().expect("list").len(), 1);

        storage.mode_delete(&saved.id).expect("delete");
        assert!(storage.modes_list().expect("list").is_empty());
        storage.mode_delete("nope").expect("idempotent");

        // Empty name rejected.
        assert!(matches!(
            storage.mode_save(&SaveModeRequest {
                id: None,
                name: " ".into(),
                mode: serde_json::json!(1),
                version: None
            }),
            Err(StorageError::Invalid(_))
        ));
    }

    fn tab_req(id: Option<&str>, conn_id: &str) -> SaveEditorTabRequest {
        SaveEditorTabRequest {
            id: id.map(str::to_owned),
            connection_id: conn_id.into(),
            name: " Query 1 ".into(),
            sql_text: "SELECT 1".into(),
            cursor: Some(EditorCursor { line: 3, col: 7 }),
            selection: Some(EditorSelection {
                start_line: 1,
                start_col: 0,
                end_line: 2,
                end_col: 5,
            }),
            scroll_top: Some(42.5),
        }
    }

    #[test]
    fn editor_tab_roundtrip_and_defaults() {
        let (storage, _dir) = store("editor-tabs");

        // Create with no cursor/selection/scroll defaults cleanly.
        let created = storage
            .editor_tab_save(&SaveEditorTabRequest {
                id: None,
                connection_id: " c1 ".into(),
                name: " Query 1 ".into(),
                sql_text: String::new(),
                cursor: None,
                selection: None,
                scroll_top: None,
            })
            .expect("create");
        assert!(!created.id.is_empty());
        assert_eq!(created.connection_id, "c1", "trimmed");
        assert_eq!(created.name, "Query 1", "trimmed");
        assert_eq!(created.cursor.line, 0);
        assert_eq!(created.cursor.col, 0);
        assert!(created.selection.is_none());
        assert!(created.scroll_top.is_none());

        // Full round-trip including selection + scroll.
        let full = storage
            .editor_tab_save(&tab_req(None, "c1"))
            .expect("create2");
        assert_eq!(full.sql_text, "SELECT 1");
        assert_eq!(full.cursor, EditorCursor { line: 3, col: 7 });
        assert_eq!(
            full.selection,
            Some(EditorSelection {
                start_line: 1,
                start_col: 0,
                end_line: 2,
                end_col: 5
            })
        );
        assert_eq!(full.scroll_top, Some(42.5));

        // Update with the same id preserves created_at and replaces everything;
        // absent cursor/selection/scroll RESET to defaults (autosave resends
        // whatever Monaco reports, so an omitted value means "no state").
        let mut upd = tab_req(Some(&full.id), "c1");
        upd.sql_text = "SELECT 2".into();
        upd.cursor = None;
        upd.selection = None;
        upd.scroll_top = None;
        let updated = storage.editor_tab_save(&upd).expect("update");
        assert_eq!(updated.id, full.id);
        assert_eq!(updated.created_at, full.created_at, "created_at preserved");
        assert!(updated.updated_at >= updated.created_at);
        assert_eq!(updated.sql_text, "SELECT 2");
        assert_eq!(updated.cursor.line, 0, "absent cursor resets to (0,0)");
        assert!(updated.selection.is_none());

        // List filters by connection.
        storage
            .editor_tab_save(&tab_req(None, "c2"))
            .expect("other conn");
        let list = storage.editor_tabs_list("c1").expect("list");
        assert_eq!(list.len(), 2);
        assert!(list.iter().all(|t| t.connection_id == "c1"));

        // A whitespace-only id creates a NEW row, never collides.
        storage
            .editor_tab_save(&tab_req(Some("   "), "c1"))
            .expect("blank-id create");
        assert_eq!(storage.editor_tabs_list("c1").expect("list").len(), 3);

        // Delete is idempotent; connection delete cascades the tabs.
        storage.editor_tab_delete(&created.id).expect("delete");
        assert_eq!(storage.editor_tabs_list("c1").expect("list").len(), 2);
        storage.editor_tab_delete("nope").expect("idempotent");

        storage
            .save_connection(&save_req(Some("c9"), "Cascade", &mssql_sql_cfg(), None))
            .expect("save conn");
        storage
            .editor_tab_save(&tab_req(None, "c9"))
            .expect("tab on c9");
        storage.delete_connection("c9").expect("delete conn");
        assert!(
            storage.editor_tabs_list("c9").expect("list").is_empty(),
            "cascade delete"
        );
    }

    #[test]
    fn editor_tab_partial_selection_reads_back_as_none() {
        let (storage, _dir) = store("editor-partial-sel");
        // A half-written selection (only reachable via direct SQL) must not
        // surface as a phantom selection.
        storage
            .lock()
            .execute(
                "INSERT INTO editor_tabs (id, connection_id, name, sql_text, cursor_line, \
             cursor_col, sel_start_line, sel_start_col, sel_end_line, sel_end_col, \
             scroll_top, created_at, updated_at) \
             VALUES ('partial', 'c1', 'T', '', 0, 0, 5, NULL, NULL, NULL, NULL, 1, 1)",
                [],
            )
            .expect("insert");
        let list = storage.editor_tabs_list("c1").expect("list");
        assert_eq!(list.len(), 1);
        assert!(list[0].selection.is_none());
    }

    #[test]
    fn schema_version_is_recorded() {
        let (storage, _dir) = store("schema-version");
        let conn = storage.lock();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .expect("pragma");
        assert_eq!(version, SCHEMA_VERSION);
    }

    #[test]
    fn names_and_values_survive_injection_and_unicode() {
        let (storage, _dir) = store("injection");
        // SQL metacharacters and unicode must round-trip verbatim
        // (everything goes through bound parameters, never interpolation).
        let nasty = "' OR 1=1 --; DROP TABLE connections;-- \u{1f600} \u{00e9}\u{4e2d}";
        let summary = storage
            .save_connection(&save_req(None, nasty, &mssql_sql_cfg(), Some(nasty)))
            .expect("save");
        assert_eq!(summary.name, nasty);

        let list = storage.list_connections().expect("list");
        assert_eq!(list.len(), 1, "table must survive the DROP attempt");
        assert_eq!(list[0].name, nasty);

        // The secret survives verbatim too.
        let secret = storage
            .secrets
            .get(&secret_key_for(&summary.id))
            .expect("get");
        assert_eq!(secret.as_deref(), Some(nasty));

        // Settings: nested unicode JSON round-trips.
        storage
            .setting_set(
                "ui.schemes",
                &serde_json::json!({"名称": ["\u{1f600}", "x\"y"]}),
            )
            .expect("set");
        let got = storage
            .setting_get("ui.schemes")
            .expect("get")
            .expect("present");
        assert_eq!(got["名称"][0], "\u{1f600}");
        assert_eq!(got["名称"][1], "x\"y");
    }

    #[test]
    fn derive_columns_matches_config() {
        let cfg = mssql_sql_cfg();
        let (host, port, database, user, auth_mode, tls) = derive_columns(&cfg);
        assert_eq!(host.as_deref(), Some("localhost"));
        assert_eq!(port, Some(1433));
        assert_eq!(database.as_deref(), Some("master"));
        assert_eq!(user.as_deref(), Some("sa"));
        assert_eq!(auth_mode, "sql");
        assert!(tls);
    }
}
