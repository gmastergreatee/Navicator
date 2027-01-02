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
/// 3: added `history.database` (M8 Stage A). Pre-existing databases get the
/// column via the `ALTER TABLE` migration in `open_with`; fresh ones get it
/// from SCHEMA_SQL directly.
/// 4: added `connections.sort_order` (GUI fix #40, sidebar drag order).
/// 0 = automatic (name order); a drag writes 1..N over every row. Migrations
/// are guarded by a column-exists check so hybrid databases (SCHEMA_SQL ran
/// before the ALTER) do not hit "duplicate column".
/// 5: added `connections.group_id` + `server_groups` (R3.1 #21).
/// 6: added `favorites` (R3.3 #23, SSMS "Favorite" pins). The table itself is
/// created by SCHEMA_SQL (`IF NOT EXISTS`) on every open, so no ALTER guard is
/// needed — same posture as `server_groups`.
const SCHEMA_VERSION: i64 = 6;

/// True when `table` has a column named `column` (migration guard).
fn table_has_column(conn: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    let mut stmt = conn.prepare(&format!(
        "SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name = ?1"
    ))?;
    stmt.query_row(params![column], |r| r.get::<_, i64>(0))
        .map(|count| count > 0)
}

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
    updated_at  INTEGER NOT NULL,
    sort_order  INTEGER NOT NULL DEFAULT 0,
    group_id    TEXT
);

CREATE TABLE IF NOT EXISTS server_groups (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS history (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    connection_id TEXT NOT NULL,
    database      TEXT,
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

CREATE TABLE IF NOT EXISTS favorites (
    id            TEXT PRIMARY KEY,
    connection_id TEXT NOT NULL,
    node_id       TEXT NOT NULL,
    label         TEXT NOT NULL,
    kind          TEXT NOT NULL,
    meta          TEXT,
    sort_order    INTEGER NOT NULL DEFAULT 0,
    created_at    INTEGER NOT NULL,
    updated_at    INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_favorites_node
    ON favorites(connection_id, node_id);
CREATE INDEX IF NOT EXISTS idx_favorites_connection ON favorites(connection_id, sort_order);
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
    /// Registered-server group membership (R3.1 #21); None = ungrouped.
    pub group_id: Option<String>,
    /// Full config; the password field is filled from the secret store.
    pub config: ConnectionConfig,
}

/// Create-or-update request. `password`: `Some` writes a new secret, `None`
/// keeps the existing one (SQL auth only). Switching a connection to Windows
/// auth drops any stored secret. `group_id` (R3.1 #21): the registered-server
/// group the connection belongs to; `None` = ungrouped. Saving always writes
/// the field (an explicit `None` moves the connection out of its group).
#[derive(Debug, Clone, Deserialize)]
pub struct SaveConnectionRequest {
    /// None = create (a uuid v4 is generated); Some = update that id.
    pub id: Option<String>,
    pub name: String,
    pub config: ConnectionConfig,
    pub password: Option<String>,
    pub color: Option<String>,
    pub note: Option<String>,
    /// Registered-server group membership (R3.1 #21). Missing on the wire
    /// (older clients) deserializes as ungrouped.
    #[serde(default)]
    pub group_id: Option<String>,
}

/// A registered-server group (SSMS "Registered Servers", R3.1 #21). Groups
/// organize connections and can carry a shared credential set applied when
/// batch-connecting the group.
#[derive(Debug, Clone, Serialize)]
pub struct GroupSummary {
    pub id: String,
    pub name: String,
    pub sort_order: i64,
    /// Members of the group (connections whose `group_id` points here).
    pub member_count: i64,
    /// Whether a shared credential set is stored for the group.
    pub has_credentials: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Create-or-update request for a group. `id`: None = create.
#[derive(Debug, Clone, Deserialize)]
pub struct SaveGroupRequest {
    pub id: Option<String>,
    pub name: String,
}

/// A group's shared credential set (SSMS applies group credentials to the
/// servers inside the group on batch connect). Stored as one secret.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GroupCredentials {
    pub user: String,
    pub password: String,
}

/// One member's outcome inside a batch connect (R3.1 #21). `ok` distinguishes
/// a failed member from a successful one without string-sniffing.
#[derive(Debug, Clone, Serialize)]
pub struct GroupConnectOutcome {
    pub connection_id: String,
    pub name: String,
    pub ok: bool,
    /// Present when `ok`: server version line + latency.
    pub server_version: Option<String>,
    pub latency_ms: Option<u128>,
    /// Present when `!ok`: the failure text.
    pub error: Option<String>,
}

// ---------------------------------------------------------------------------
// Favorites (R3.3 #23, SSMS "Favorite" pins)
// ---------------------------------------------------------------------------

/// A pinned tree node. Keyed by `(connection_id, node_id)` — two servers can
/// share a database name, so the pin belongs to the connection, not the node
/// label. `label`/`kind` are denormalized copies of the tree node so the
/// favorites list renders (and reveals) without a tree load. `meta` carries
/// the node's extras (R3.3: `ancestors` for reveal-and-select) as JSON.
#[derive(Debug, Clone, Serialize)]
pub struct FavoriteEntry {
    pub id: String,
    pub connection_id: String,
    pub node_id: String,
    pub label: String,
    pub kind: String,
    /// Node extras (JSON); `Null` when the pin was saved without any.
    pub meta: serde_json::Value,
    pub sort_order: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Create-or-update request for a favorite. `id`: None = create. An existing
/// pin for the same `(connection_id, node_id)` is updated in place (the
/// unique index makes re-pinning the same node an update, never a duplicate).
#[derive(Debug, Clone, Deserialize)]
pub struct SaveFavoriteRequest {
    pub id: Option<String>,
    pub connection_id: String,
    pub node_id: String,
    pub label: String,
    pub kind: String,
    /// Node extras (JSON); None stores SQL NULL.
    pub meta: Option<serde_json::Value>,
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

// ---------------------------------------------------------------------------
// Query history & snippets (M8 Stage A)
// ---------------------------------------------------------------------------

/// One recorded statement execution (M8 history). `started_at` is unix
/// seconds; `status` is one of `"ok"` / `"error"` / `"cancelled"`.
#[derive(Debug, Clone, Serialize)]
pub struct HistoryRecord {
    pub id: i64,
    pub connection_id: String,
    pub database: Option<String>,
    pub sql: String,
    pub started_at: i64,
    pub duration_ms: i64,
    pub row_count: i64,
    pub status: String,
}

/// Recorder input for [`Storage::history_add`]; the row id is assigned by
/// SQLite and returned on the stored [`HistoryRecord`].
#[derive(Debug, Clone)]
pub struct HistoryEntry {
    pub connection_id: String,
    pub database: Option<String>,
    pub sql: String,
    pub started_at: i64,
    pub duration_ms: i64,
    pub row_count: i64,
    pub status: String,
}

/// A saved SQL snippet (personal library). `tags` round-trip through the
/// `tags` column as a JSON array string.
#[derive(Debug, Clone, Serialize)]
pub struct Snippet {
    pub id: String,
    pub title: String,
    pub sql: String,
    pub tags: Vec<String>,
    pub created_at: i64,
}

/// Create-or-update request for a snippet. `id`: None = create (a uuid v4 is
/// generated), Some = update that row (its `created_at` is kept).
#[derive(Debug, Clone, Deserialize)]
pub struct SaveSnippetRequest {
    pub id: Option<String>,
    pub title: String,
    pub sql: String,
    pub tags: Option<Vec<String>>,
}

/// Row mapper shared by the history read paths.
fn map_history_row(row: &rusqlite::Row) -> rusqlite::Result<HistoryRecord> {
    Ok(HistoryRecord {
        id: row.get(0)?,
        connection_id: row.get(1)?,
        database: row.get(2)?,
        sql: row.get(3)?,
        started_at: row.get(4)?,
        duration_ms: row.get(5)?,
        row_count: row.get(6)?,
        status: row.get(7)?,
    })
}

/// Row mapper shared by the snippet read paths (`tags` is a JSON array).
fn map_snippet_row(row: &rusqlite::Row) -> rusqlite::Result<Snippet> {
    let tags_text: String = row.get(3)?;
    Ok(Snippet {
        id: row.get(0)?,
        title: row.get(1)?,
        sql: row.get(2)?,
        tags: serde_json::from_str(&tags_text).unwrap_or_default(),
        created_at: row.get(4)?,
    })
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
        // Migrations for databases created before this schema version. Only
        // pre-existing stores (user_version > 0) need the ALTER: fresh stores
        // already have every column from SCHEMA_SQL above.
        let version =
            conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))?;
        if version > 0 && version < 3 && !table_has_column(&conn, "history", "database")? {
            conn.execute("ALTER TABLE history ADD COLUMN database TEXT", [])?;
        }
        if version > 0 && version < SCHEMA_VERSION && !table_has_column(&conn, "connections", "sort_order")? {
            conn.execute(
                "ALTER TABLE connections ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0",
                [],
            )?;
        }
        // R3.1 (#21): registered-server groups. The server_groups table itself
        // is created by SCHEMA_SQL (IF NOT EXISTS) on every open; only the
        // connections.group_id column needs an ALTER for pre-existing stores.
        if version > 0 && version < SCHEMA_VERSION && !table_has_column(&conn, "connections", "group_id")? {
            conn.execute("ALTER TABLE connections ADD COLUMN group_id TEXT", [])?;
        }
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

        // R3.1 (#21): a group_id must reference an existing group. Whitespace
        // and empty strings normalize to ungrouped.
        let group_id = req
            .group_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        if let Some(gid) = group_id.as_deref() {
            let exists = {
                let conn = self.lock();
                conn.query_row(
                    "SELECT 1 FROM server_groups WHERE id = ?1",
                    params![gid],
                    |_| Ok(()),
                )
                .is_ok()
            };
            if !exists {
                return Err(StorageError::Invalid(format!("unknown group '{gid}'")));
            }
        }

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
                        tls, color, note, config_json, created_at, updated_at, group_id)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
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
                       updated_at  = excluded.updated_at,
                       group_id    = excluded.group_id"#,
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
                    group_id.as_deref(),
                ],
            )?;
        }

        // Read back through the same path the list uses, so the returned
        // summary is exactly what a later `list_connections` produces.
        self.connection_summary(&id)
            .ok_or_else(|| StorageError::Invalid(format!("connection {id} vanished after save")))
    }

    /// All connections: manually dragged rows first (by their persisted
    /// `sort_order`, GUI fix #40), then everything still on the automatic
    /// (name, case-insensitive) ordering.
    pub fn list_connections(&self) -> Result<Vec<ConnectionSummary>, StorageError> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT id FROM connections ORDER BY sort_order, name COLLATE NOCASE, id",
        )?;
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
    /// secret, any persisted editor tabs, and any favorites for that
    /// connection (R3.3 #23 — pins die with their server).
    pub fn delete_connection(&self, id: &str) -> Result<(), StorageError> {
        let conn = self.lock();
        conn.execute(
            "DELETE FROM editor_tabs WHERE connection_id = ?1",
            params![id],
        )?;
        conn.execute("DELETE FROM favorites WHERE connection_id = ?1", params![id])?;
        conn.execute("DELETE FROM connections WHERE id = ?1", params![id])?;
        drop(conn);
        self.secrets.delete(&secret_key_for(id))
    }

    /// GUI fix #40: persist the sidebar drag order. Each supplied id gets its
    /// 1-based position as `sort_order` (0 keeps the automatic name order);
    /// ids missing from the list keep their previous values and unknown ids
    /// are ignored (the UI sends the full visible list). Atomic; returns the
    /// reordered list through the same path as `list_connections`.
    pub fn reorder_connections(&self, ids: &[String]) -> Result<Vec<ConnectionSummary>, StorageError> {
        {
            let conn = self.lock();
            let tx = conn.unchecked_transaction()?;
            for (pos, id) in ids.iter().enumerate() {
                tx.execute(
                    "UPDATE connections SET sort_order = ?1 WHERE id = ?2",
                    params![(pos as i64) + 1, id],
                )?;
            }
            tx.commit()?;
        }
        self.list_connections()
    }

    // -- registered server groups (R3.1 #21) ----------------------------------

    /// Secret key for a group's shared credential set (namespaced so it can
    /// never collide with a connection id).
    fn group_secret_key(group_id: &str) -> String {
        format!("navicator:group:{group_id}")
    }

    fn group_summary(&self, id: &str) -> Option<GroupSummary> {
        let conn = self.lock();
        let row = conn
            .query_row(
                "SELECT id, name, sort_order, created_at, updated_at FROM server_groups WHERE id = ?1",
                params![id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, i64>(4)?,
                    ))
                },
            )
            .ok()?;
        let (gid, name, sort_order, created_at, updated_at) = row;
        let member_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM connections WHERE group_id = ?1",
                params![&gid],
                |r| r.get(0),
            )
            .unwrap_or(0);
        let has_credentials = self
            .secrets
            .get(&Self::group_secret_key(&gid))
            .ok()
            .flatten()
            .is_some();
        Some(GroupSummary {
            id: gid,
            name,
            sort_order,
            member_count,
            has_credentials,
            created_at,
            updated_at,
        })
    }

    /// All groups, in manual order then name.
    pub fn list_groups(&self) -> Result<Vec<GroupSummary>, StorageError> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT id FROM server_groups ORDER BY sort_order, name COLLATE NOCASE, id",
        )?;
        let ids: Vec<String> = stmt
            .query_map([], |row| row.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        drop(conn);
        ids.iter()
            .map(|id| {
                self.group_summary(id)
                    .ok_or_else(|| StorageError::Sqlite(rusqlite::Error::QueryReturnedNoRows))
            })
            .collect()
    }

    /// Create or rename a group. New groups append after the current max
    /// `sort_order`; renames keep position.
    pub fn save_group(&self, req: &SaveGroupRequest) -> Result<GroupSummary, StorageError> {
        let name = req.name.trim();
        if name.is_empty() {
            return Err(StorageError::Invalid("group name must not be empty".into()));
        }
        let id = req
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let now = now_secs();
        {
            let conn = self.lock();
            let existing: Option<i64> = conn
                .query_row(
                    "SELECT sort_order FROM server_groups WHERE id = ?1",
                    params![id],
                    |r| r.get(0),
                )
                .ok();
            let sort_order = existing.unwrap_or_else(|| {
                conn.query_row(
                    "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM server_groups",
                    [],
                    |r| r.get(0),
                )
                .unwrap_or(1)
            });
            conn.execute(
                r#"INSERT INTO server_groups (id, name, sort_order, created_at, updated_at)
                   VALUES (?1, ?2, ?3, ?4, ?5)
                   ON CONFLICT(id) DO UPDATE SET
                       name       = excluded.name,
                       updated_at = excluded.updated_at"#,
                params![id, name, sort_order, now, now],
            )?;
        }
        self.group_summary(&id)
            .ok_or_else(|| StorageError::Invalid(format!("group {id} vanished after save")))
    }

    /// Delete a group; its members become ungrouped (never deleted) and the
    /// group credential secret is dropped. Idempotent for unknown ids.
    pub fn delete_group(&self, id: &str) -> Result<(), StorageError> {
        {
            let conn = self.lock();
            conn.execute(
                "UPDATE connections SET group_id = NULL WHERE group_id = ?1",
                params![id],
            )?;
            conn.execute("DELETE FROM server_groups WHERE id = ?1", params![id])?;
        }
        self.secrets.delete(&Self::group_secret_key(id))
    }

    /// Move a connection into (Some) or out of (None) a group. Both ids must
    /// exist; an unknown connection or group is an error.
    pub fn assign_connection(
        &self,
        connection_id: &str,
        group_id: Option<&str>,
    ) -> Result<(), StorageError> {
        if let Some(gid) = group_id {
            let conn = self.lock();
            let ok = conn
                .query_row(
                    "SELECT 1 FROM server_groups WHERE id = ?1",
                    params![gid],
                    |_| Ok(()),
                )
                .is_ok();
            if !ok {
                return Err(StorageError::Invalid(format!("unknown group '{gid}'")));
            }
        }
        let conn = self.lock();
        let changed = conn.execute(
            "UPDATE connections SET group_id = ?1 WHERE id = ?2",
            params![group_id, connection_id],
        )?;
        if changed == 0 {
            return Err(StorageError::Invalid(format!(
                "unknown connection '{connection_id}'"
            )));
        }
        Ok(())
    }

    /// Members of a group, in the same order as `list_connections`.
    pub fn connections_in_group(&self, group_id: &str) -> Result<Vec<ConnectionSummary>, StorageError> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT id FROM connections WHERE group_id = ?1 ORDER BY sort_order, name COLLATE NOCASE, id",
        )?;
        let ids: Vec<String> = stmt
            .query_map(params![group_id], |row| row.get(0))?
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

    /// The group's shared credentials, if stored.
    pub fn group_credentials(&self, group_id: &str) -> Result<Option<GroupCredentials>, StorageError> {
        match self.secrets.get(&Self::group_secret_key(group_id))? {
            Some(json) => Ok(Some(serde_json::from_str(&json)?)),
            None => Ok(None),
        }
    }

    /// Store (overwrite) the group's shared credential set. The group must
    /// exist.
    pub fn group_credentials_set(
        &self,
        group_id: &str,
        user: &str,
        password: &str,
    ) -> Result<(), StorageError> {
        {
            let conn = self.lock();
            let ok = conn
                .query_row(
                    "SELECT 1 FROM server_groups WHERE id = ?1",
                    params![group_id],
                    |_| Ok(()),
                )
                .is_ok();
            if !ok {
                return Err(StorageError::Invalid(format!("unknown group '{group_id}'")));
            }
        }
        let creds = GroupCredentials {
            user: user.to_owned(),
            password: password.to_owned(),
        };
        let json = serde_json::to_string(&creds)?;
        self.secrets.set(&Self::group_secret_key(group_id), &json)
    }

    /// Drop the group's shared credentials (idempotent).
    pub fn group_credentials_delete(&self, group_id: &str) -> Result<(), StorageError> {
        self.secrets.delete(&Self::group_secret_key(group_id))
    }

    // -- favorites (R3.3 #23) --------------------------------------------------

    /// One connection's favorites, in manual order then name. Unknown
    /// connections simply have no favorites (empty list, never an error).
    pub fn list_favorites(&self, connection_id: &str) -> Result<Vec<FavoriteEntry>, StorageError> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT id, connection_id, node_id, label, kind, sort_order, created_at, updated_at, meta \
             FROM favorites WHERE connection_id = ?1 \
             ORDER BY sort_order, label COLLATE NOCASE, id",
        )?;
        let rows = stmt.query_map(params![connection_id], |row| {
            let meta_text: Option<String> = row.get(8)?;
            Ok(FavoriteEntry {
                id: row.get(0)?,
                connection_id: row.get(1)?,
                node_id: row.get(2)?,
                label: row.get(3)?,
                kind: row.get(4)?,
                sort_order: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
                // Unparseable JSON degrades to Null (the pin still renders).
                meta: meta_text
                    .and_then(|t| serde_json::from_str(&t).ok())
                    .unwrap_or(serde_json::Value::Null),
            })
        })?;
        rows.collect::<Result<Vec<_>, _>>().map_err(StorageError::from)
    }

    /// Pin (or re-pin) a node. New pins append after the current max
    /// `sort_order`; an existing pin for the same `(connection_id, node_id)`
    /// updates label/kind in place (unique index). The connection must exist.
    pub fn save_favorite(&self, req: &SaveFavoriteRequest) -> Result<FavoriteEntry, StorageError> {
        let node_id = req.node_id.trim();
        if node_id.is_empty() {
            return Err(StorageError::Invalid("favorite node id must not be empty".into()));
        }
        let label = req.label.trim();
        if label.is_empty() {
            return Err(StorageError::Invalid("favorite label must not be empty".into()));
        }
        let id = req
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let now = now_secs();
        let meta_text: Option<String> = match &req.meta {
            Some(v) => Some(serde_json::to_string(v)?),
            None => None,
        };
        {
            let conn = self.lock();
            let ok = conn
                .query_row(
                    "SELECT 1 FROM connections WHERE id = ?1",
                    params![&req.connection_id],
                    |_| Ok(()),
                )
                .is_ok();
            if !ok {
                return Err(StorageError::Invalid(format!(
                    "unknown connection '{}'",
                    req.connection_id
                )));
            }
            let sort_order: i64 = conn
                .query_row(
                    "SELECT COALESCE(MAX(sort_order), 0) + 1 FROM favorites WHERE connection_id = ?1",
                    params![&req.connection_id],
                    |r| r.get(0),
                )
                .unwrap_or(1);
            conn.execute(
                r#"INSERT INTO favorites (id, connection_id, node_id, label, kind, meta, sort_order, created_at, updated_at)
                   VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
                   ON CONFLICT(connection_id, node_id) DO UPDATE SET
                       label      = excluded.label,
                       kind       = excluded.kind,
                       meta       = excluded.meta,
                       updated_at = excluded.updated_at"#,
                params![id, &req.connection_id, node_id, label, &req.kind, meta_text, sort_order, now, now],
            )?;
        }
        let conn = self.lock();
        conn.query_row(
            "SELECT id, connection_id, node_id, label, kind, sort_order, created_at, updated_at, meta \
             FROM favorites WHERE connection_id = ?1 AND node_id = ?2",
            params![&req.connection_id, node_id],
            |row| {
                let meta_text: Option<String> = row.get(8)?;
                Ok(FavoriteEntry {
                    id: row.get(0)?,
                    connection_id: row.get(1)?,
                    node_id: row.get(2)?,
                    label: row.get(3)?,
                    kind: row.get(4)?,
                    sort_order: row.get(5)?,
                    created_at: row.get(6)?,
                    updated_at: row.get(7)?,
                    meta: meta_text
                        .and_then(|t| serde_json::from_str(&t).ok())
                        .unwrap_or(serde_json::Value::Null),
                })
            },
        )
        .map_err(StorageError::from)
    }

    /// Unpin a favorite. Idempotent for unknown ids.
    pub fn delete_favorite(&self, id: &str) -> Result<(), StorageError> {
        let conn = self.lock();
        conn.execute("DELETE FROM favorites WHERE id = ?1", params![id])?;
        Ok(())
    }

    fn connection_summary(&self, id: &str) -> Option<ConnectionSummary> {
        let conn = self.lock();
        let mut stmt = conn
            .prepare(
                r#"SELECT id, name, engine, host, port, database, "user", auth_mode,
                          tls, color, note, config_json, created_at, updated_at, group_id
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
        let group_id: Option<String> = row.get(14).ok()?;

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
            group_id,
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

    // -- Query history (M8 Stage A) -------------------------------------------

    /// Record one executed statement; returns the stored row (id assigned).
    pub fn history_add(&self, entry: &HistoryEntry) -> Result<HistoryRecord, StorageError> {
        let conn = self.lock();
        conn.execute(
            r#"INSERT INTO history (connection_id, database, sql, started_at, duration_ms, row_count, status)
               VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)"#,
            params![
                entry.connection_id,
                entry.database,
                entry.sql,
                entry.started_at,
                entry.duration_ms,
                entry.row_count,
                entry.status,
            ],
        )?;
        Ok(HistoryRecord {
            id: conn.last_insert_rowid(),
            connection_id: entry.connection_id.clone(),
            database: entry.database.clone(),
            sql: entry.sql.clone(),
            started_at: entry.started_at,
            duration_ms: entry.duration_ms,
            row_count: entry.row_count,
            status: entry.status.clone(),
        })
    }

    /// Newest-first history page. Blank `connection_id`/`search` are ignored;
    /// `limit <= 0` defaults to 200 and is capped at 5000. The search text is
    /// matched as a literal substring (LIKE wildcards inside it are escaped).
    pub fn history_list(
        &self,
        connection_id: Option<&str>,
        search: Option<&str>,
        limit: i64,
    ) -> Result<Vec<HistoryRecord>, StorageError> {
        let limit = if limit <= 0 { 200 } else { limit.min(5_000) };
        let conn_filter = connection_id.map(str::trim).filter(|s| !s.is_empty());
        let search_term = search.map(str::trim).filter(|s| !s.is_empty()).map(|q| {
            let escaped = q.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
            format!("%{escaped}%")
        });
        let conn = self.lock();
        let mut stmt = conn.prepare(
            r#"SELECT id, connection_id, database, sql, started_at, duration_ms, row_count, status
               FROM history
               WHERE (?1 IS NULL OR connection_id = ?1)
                 AND (?2 IS NULL OR sql LIKE ?2 ESCAPE '\')
               ORDER BY started_at DESC, id DESC
               LIMIT ?3"#,
        )?;
        let rows = stmt.query_map(
            params![conn_filter, search_term.as_deref(), limit],
            map_history_row,
        )?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Keep only the newest `keep` rows (oldest pruned first); returns the
    /// number deleted. `keep <= 0` is treated as 1.
    pub fn history_prune(&self, keep: i64) -> Result<u64, StorageError> {
        let keep = keep.max(1);
        let conn = self.lock();
        let n = conn.execute(
            r#"DELETE FROM history WHERE id NOT IN (
                   SELECT id FROM history ORDER BY started_at DESC, id DESC LIMIT ?1
               )"#,
            params![keep],
        )?;
        Ok(n as u64)
    }

    /// Delete one history row; an unknown id is not an error.
    pub fn history_delete(&self, id: i64) -> Result<(), StorageError> {
        let conn = self.lock();
        conn.execute("DELETE FROM history WHERE id = ?1", params![id])?;
        Ok(())
    }

    /// Clear all history, or only one connection's; returns rows deleted.
    pub fn history_clear(&self, connection_id: Option<&str>) -> Result<u64, StorageError> {
        let conn = self.lock();
        let n = match connection_id.map(str::trim).filter(|s| !s.is_empty()) {
            Some(c) => conn.execute("DELETE FROM history WHERE connection_id = ?1", params![c])?,
            None => conn.execute("DELETE FROM history", [])?,
        };
        Ok(n as u64)
    }

    // -- Snippets (M8 Stage A) --------------------------------------------------

    /// Create-or-update a snippet. `id: None` generates a uuid v4; `Some(id)`
    /// updates that row and keeps its `created_at`. An empty title is invalid.
    pub fn snippet_save(&self, req: &SaveSnippetRequest) -> Result<Snippet, StorageError> {
        let title = req.title.trim();
        if title.is_empty() {
            return Err(StorageError::Invalid(
                "snippet title must not be empty".into(),
            ));
        }
        let id = match &req.id {
            Some(id) if !id.trim().is_empty() => id.trim().to_string(),
            _ => uuid::Uuid::new_v4().to_string(),
        };
        let tags: Vec<String> = req.tags.clone().unwrap_or_default();
        let tags_json = serde_json::to_string(&tags)?;
        let now = now_secs();
        {
            let conn = self.lock();
            conn.execute(
                r#"INSERT INTO snippets (id, title, sql, tags, created_at)
                   VALUES (?1, ?2, ?3, ?4, ?5)
                   ON CONFLICT(id) DO UPDATE SET
                       title = excluded.title,
                       sql   = excluded.sql,
                       tags  = excluded.tags"#,
                params![id, title, req.sql, tags_json, now],
            )?;
            // Read back the PRESERVED created_at (same pattern as mode_save):
            // on update the row keeps its original timestamp, so returning
            // `now` would lie whenever the clock ticks between save and update.
            let created_at: i64 = conn.query_row(
                "SELECT created_at FROM snippets WHERE id = ?1",
                params![id],
                |row| row.get(0),
            )?;
            Ok(Snippet {
                id,
                title: title.to_string(),
                sql: req.sql.clone(),
                tags,
                created_at,
            })
        }
    }

    /// All snippets, newest first.
    pub fn snippets_list(&self) -> Result<Vec<Snippet>, StorageError> {
        let conn = self.lock();
        let mut stmt = conn.prepare(
            "SELECT id, title, sql, tags, created_at FROM snippets ORDER BY created_at DESC",
        )?;
        let rows = stmt.query_map([], map_snippet_row)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Idempotent: removing an unknown id is not an error.
    pub fn snippet_delete(&self, id: &str) -> Result<(), StorageError> {
        let conn = self.lock();
        conn.execute(
            "DELETE FROM snippets WHERE id = ?1",
            params![id.trim()],
        )?;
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
            group_id: None,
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
    fn reorder_persists_drag_order_and_ignores_garbage() {
        let (storage, _dir) = store("reorder");
        let mut ids = Vec::new();
        for name in ["alpha", "beta", "gamma"] {
            let s = storage
                .save_connection(&save_req(None, name, &mssql_sql_cfg(), None))
                .expect("save");
            ids.push(s.id);
        }

        // Full reorder: the supplied order wins, persisted and returned.
        let reordered = storage
            .reorder_connections(&[ids[2].clone(), ids[0].clone(), ids[1].clone()])
            .expect("reorder");
        let got: Vec<&str> = reordered.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(got, vec![ids[2].as_str(), ids[0].as_str(), ids[1].as_str()]);
        // And the next plain list agrees (no cache, same query path).
        let again = storage.list_connections().expect("list");
        assert_eq!(
            again.iter().map(|c| c.id.clone()).collect::<Vec<_>>(),
            vec![ids[2].clone(), ids[0].clone(), ids[1].clone()]
        );

        // Unknown ids match no row: nothing moves.
        let after = storage.reorder_connections(&["ghost".into()]).expect("unknown ignored");
        let after_ids: Vec<&str> = after.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(after_ids, vec![ids[2].as_str(), ids[0].as_str(), ids[1].as_str()]);
        // Empty list is a no-op.
        let noop = storage.reorder_connections(&[]).expect("empty");
        assert_eq!(noop.len(), 3);
        // Duplicate ids do not error; the last position wins for that row:
        // alpha's final assignment is 2 (its first, 1, is overwritten), gamma
        // gets 3; beta keeps its old 3 and wins the name tiebreak against
        // gamma at the same value.
        let dup = storage
            .reorder_connections(&[ids[0].clone(), ids[0].clone(), ids[2].clone()])
            .expect("duplicates");
        let dup_ids: Vec<&str> = dup.iter().map(|c| c.id.as_str()).collect();
        assert_eq!(dup_ids, vec![ids[0].as_str(), ids[1].as_str(), ids[2].as_str()]);
    }

    #[test]
    fn group_crud_roundtrip_and_member_counts() {
        let (storage, _dir) = store("groups");
        // Empty list.
        assert!(storage.list_groups().expect("list").is_empty());

        let prod = storage
            .save_group(&SaveGroupRequest {
                id: None,
                name: "  Production  ".into(),
            })
            .expect("create");
        assert_eq!(prod.name, "Production", "name is trimmed");
        assert_eq!(prod.member_count, 0);
        assert!(!prod.has_credentials);

        let dev = storage
            .save_group(&SaveGroupRequest {
                id: None,
                name: "Dev".into(),
            })
            .expect("create");
        let groups = storage.list_groups().expect("list");
        assert_eq!(
            groups.iter().map(|g| g.id.clone()).collect::<Vec<_>>(),
            vec![prod.id.clone(), dev.id.clone()],
            "creation order is preserved via sort_order",
        );

        // Rename keeps position and id.
        let renamed = storage
            .save_group(&SaveGroupRequest {
                id: Some(prod.id.clone()),
                name: "Prod (live)".into(),
            })
            .expect("rename");
        assert_eq!(renamed.id, prod.id);
        assert_eq!(renamed.name, "Prod (live)");
        assert_eq!(
            storage.list_groups().expect("list")[0].id,
            prod.id,
            "rename does not move the group",
        );

        // Empty name is rejected.
        assert!(storage
            .save_group(&SaveGroupRequest {
                id: None,
                name: "   ".into(),
            })
            .is_err());

        // Members show up in member_count.
        let mut req = save_req(None, "a", &mssql_sql_cfg(), None);
        req.group_id = Some(prod.id.clone());
        storage.save_connection(&req).expect("save a");
        let mut req2 = save_req(None, "b", &mssql_sql_cfg(), None);
        req2.group_id = Some(prod.id.clone());
        storage.save_connection(&req2).expect("save b");
        let groups = storage.list_groups().expect("list");
        assert_eq!(groups[0].member_count, 2);
        assert_eq!(groups[1].member_count, 0);
    }

    #[test]
    fn group_assign_moves_connections_and_validates_ids() {
        let (storage, _dir) = store("assign");
        let _g = storage
            .save_group(&SaveGroupRequest {
                id: Some("g1".into()),
                name: "G1".into(),
            })
            .expect("create");
        let c = storage
            .save_connection(&save_req(None, "c", &mssql_sql_cfg(), None))
            .expect("save");
        assert_eq!(c.group_id, None, "new connections start ungrouped");

        storage.assign_connection(&c.id, Some("g1")).expect("assign");
        let list = storage.list_connections().expect("list");
        assert_eq!(list[0].group_id.as_deref(), Some("g1"));

        // Ungroup back.
        storage.assign_connection(&c.id, None).expect("ungroup");
        assert_eq!(storage.list_connections().expect("list")[0].group_id, None);

        // Unknown group / connection error cleanly.
        assert!(storage.assign_connection(&c.id, Some("ghost")).is_err());
        assert!(storage.assign_connection("ghost", Some("g1")).is_err());

        // Saving a connection with an unknown group errors; with a known one
        // it sticks (and save-without-group clears membership).
        let mut req = save_req(Some(&c.id), "c", &mssql_sql_cfg(), None);
        req.group_id = Some("ghost".into());
        assert!(storage.save_connection(&req).is_err());
        req.group_id = Some("g1".into());
        let saved = storage.save_connection(&req).expect("save with group");
        assert_eq!(saved.group_id.as_deref(), Some("g1"));
        let mut req = save_req(Some(&c.id), "c", &mssql_sql_cfg(), None);
        req.group_id = None;
        let saved = storage.save_connection(&req).expect("save ungrouped");
        assert_eq!(saved.group_id, None, "saving without a group ungroups");
    }

    #[test]
    fn group_delete_ungroups_members_and_drops_credentials() {
        let (storage, _dir) = store("group-delete");
        let _g = storage
            .save_group(&SaveGroupRequest {
                id: Some("g1".into()),
                name: "G1".into(),
            })
            .expect("create");
        let c = storage
            .save_connection(&save_req(None, "c", &mssql_sql_cfg(), None))
            .expect("save");
        storage.assign_connection(&c.id, Some("g1")).expect("assign");
        storage
            .group_credentials_set("g1", "sa", "pw")
            .expect("creds");
        assert_eq!(
            storage.group_credentials("g1").expect("creds").map(|c| c.user),
            Some("sa".into()),
        );

        storage.delete_group("g1").expect("delete");
        assert!(storage.list_groups().expect("list").is_empty());
        let list = storage.list_connections().expect("list");
        assert_eq!(list.len(), 1, "members survive");
        assert_eq!(list[0].group_id, None, "members are ungrouped, not deleted");
        assert_eq!(storage.group_credentials("g1").expect("creds"), None);
        // Idempotent for unknown ids.
        storage.delete_group("ghost").expect("idempotent");
    }

    #[test]
    fn group_credentials_roundtrip_and_connections_in_group_order() {
        let (storage, _dir) = store("group-creds");
        let _g = storage
            .save_group(&SaveGroupRequest {
                id: Some("g1".into()),
                name: "G1".into(),
            })
            .expect("create");
        assert_eq!(storage.group_credentials("g1").expect("creds"), None);

        storage
            .group_credentials_set("g1", "batch_user", "batch_pw")
            .expect("set");
        let creds = storage.group_credentials("g1").expect("get").expect("some");
        assert_eq!(creds.user, "batch_user");
        assert_eq!(creds.password, "batch_pw");
        assert!(
            storage.list_groups().expect("list")[0].has_credentials,
            "has_credentials reflects the stored secret",
        );

        // Overwrite replaces.
        storage
            .group_credentials_set("g1", "u2", "p2")
            .expect("overwrite");
        assert_eq!(
            storage.group_credentials("g1").expect("creds").expect("some").user,
            "u2",
        );

        // Unknown group errors on set.
        assert!(storage
            .group_credentials_set("ghost", "u", "p")
            .is_err());

        // Members come back in the same order as list_connections.
        for name in ["zeta", "alpha"] {
            let mut req = save_req(None, name, &mssql_sql_cfg(), None);
            req.group_id = Some("g1".into());
            storage.save_connection(&req).expect("save");
        }
        let members = storage.connections_in_group("g1").expect("members");
        assert_eq!(members.len(), 2);
        assert_eq!(members[0].name, "alpha", "name order within the group");
        assert!(storage.connections_in_group("ghost").expect("empty").is_empty());
    }

    #[test]
    fn connections_migration_from_v3_adds_sort_order() {
        let dir = TempDir::new("conn-migration");
        {
            // Seed a v3-era database: connections WITHOUT sort_order (one row)
            // and user_version = 3, exactly what the previous release wrote.
            let conn = Connection::open(dir.0.join("navicator.db")).expect("open raw");
            let cfg_json = serde_json::to_string(&mssql_sql_cfg()).expect("cfg json");
            conn.execute_batch(&format!(
                "CREATE TABLE connections (
                    id          TEXT PRIMARY KEY,
                    name        TEXT NOT NULL,
                    engine      TEXT NOT NULL,
                    host        TEXT,
                    port        INTEGER,
                    database    TEXT,
                    \"user\"      TEXT,
                    auth_mode   TEXT NOT NULL DEFAULT 'windows',
                    tls         INTEGER NOT NULL DEFAULT 1,
                    color       TEXT,
                    note        TEXT,
                    config_json TEXT NOT NULL,
                    created_at  INTEGER NOT NULL,
                    updated_at  INTEGER NOT NULL
                 );
                 INSERT INTO connections
                    (id, name, engine, host, port, database, \"user\", auth_mode, tls,
                     config_json, created_at, updated_at)
                 VALUES ('c1', 'Legacy', 'mssql', 'localhost', 1433, 'master', 'sa',
                         'sql', 1, '{cfg_json}', 100, 100);
                 PRAGMA user_version = 3;"
            ))
            .expect("seed v3 db");
        }
        let storage = Storage::open(&dir.0).expect("open migrated");
        let list = storage.list_connections().expect("list");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "Legacy", "the migrated row survives");
        let order: i64 = storage
            .lock()
            .query_row("SELECT sort_order FROM connections WHERE id = 'c1'", [], |r| r.get(0))
            .expect("sort_order");
        assert_eq!(order, 0, "migrated rows default to the automatic order");

        // Dragging now works on the migrated database too.
        let after = storage.reorder_connections(&["c1".into()]).expect("reorder");
        assert_eq!(after.len(), 1);
        let version: i64 = storage
            .lock()
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .expect("pragma");
        assert_eq!(version, SCHEMA_VERSION);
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

    // -- M8: query history & snippets -----------------------------------------

    fn hist_entry(conn: &str, sql: &str, at: i64) -> HistoryEntry {
        HistoryEntry {
            connection_id: conn.into(),
            database: Some("TestDb".into()),
            sql: sql.into(),
            started_at: at,
            duration_ms: 7,
            row_count: 3,
            status: "ok".into(),
        }
    }

    #[test]
    fn history_roundtrip_and_filters() {
        let (storage, _dir) = store("history-roundtrip");
        storage.history_add(&hist_entry("c1", "SELECT '100%' FROM t", 100)).expect("add");
        storage.history_add(&hist_entry("c1", "SELECT '100x' FROM t", 200)).expect("add");
        storage.history_add(&hist_entry("c2", "SELECT 'x_y' FROM t", 300)).expect("add");
        storage.history_add(&hist_entry("c2", "SELECT 'xay' FROM t", 400)).expect("add");

        // Newest first, all fields intact.
        let all = storage.history_list(None, None, 0).expect("list");
        assert_eq!(all.len(), 4);
        assert_eq!(all[0].started_at, 400);
        assert_eq!(all[3].started_at, 100);
        assert_eq!(all[0].database.as_deref(), Some("TestDb"));
        assert_eq!(all[0].duration_ms, 7);
        assert_eq!(all[0].row_count, 3);
        assert_eq!(all[0].status, "ok");
        assert!(all.iter().all(|r| r.id > 0));

        // Connection filter (blank = ignored).
        let c1 = storage.history_list(Some("c1"), None, 0).expect("list c1");
        assert_eq!(c1.len(), 2);
        assert!(c1.iter().all(|r| r.connection_id == "c1"));
        assert_eq!(storage.history_list(Some("  "), None, 0).expect("blank").len(), 4);

        // Search is a literal substring: "%" and "_" in the term are escaped,
        // never act as LIKE wildcards.
        let pct = storage.history_list(None, Some("100%"), 0).expect("pct");
        assert_eq!(pct.len(), 1);
        assert_eq!(pct[0].sql, "SELECT '100%' FROM t");
        let us = storage.history_list(None, Some("x_y"), 0).expect("underscore");
        assert_eq!(us.len(), 1);
        assert_eq!(us[0].sql, "SELECT 'x_y' FROM t");
        assert_eq!(storage.history_list(None, Some("  "), 0).expect("blank search").len(), 4);

        // Limit: explicit cap, defaults and negatives all behave.
        assert_eq!(storage.history_list(None, None, 2).expect("limit").len(), 2);
        assert_eq!(storage.history_list(None, None, 0).expect("default").len(), 4);
        assert_eq!(storage.history_list(None, None, -5).expect("negative").len(), 4);
    }

    #[test]
    fn history_prune_keeps_newest() {
        let (storage, _dir) = store("history-prune");
        for at in [1, 2, 3, 4, 5] {
            storage.history_add(&hist_entry("c1", "SELECT 1", at)).expect("add");
        }
        assert_eq!(storage.history_prune(3).expect("prune"), 2);
        let kept = storage.history_list(None, None, 0).expect("list");
        assert_eq!(kept.len(), 3);
        assert_eq!(kept[0].started_at, 5, "newest kept");
        assert_eq!(kept[2].started_at, 3);
        // keep <= 0 is treated as 1.
        assert_eq!(storage.history_prune(0).expect("prune0"), 2);
        assert_eq!(storage.history_list(None, None, 0).expect("list").len(), 1);
    }

    #[test]
    fn history_delete_and_clear() {
        let (storage, _dir) = store("history-delete-clear");
        let a = storage.history_add(&hist_entry("c1", "SELECT 1", 1)).expect("add");
        storage.history_add(&hist_entry("c2", "SELECT 2", 2)).expect("add");

        // Delete is idempotent (unknown id is not an error).
        storage.history_delete(a.id).expect("delete");
        storage.history_delete(999_999).expect("delete unknown");
        let left = storage.history_list(None, None, 0).expect("list");
        assert_eq!(left.len(), 1);

        // Clear per connection, then everything.
        assert_eq!(storage.history_clear(Some("c2")).expect("clear c2"), 1);
        assert_eq!(storage.history_list(None, None, 0).expect("list").len(), 0);
        storage.history_add(&hist_entry("c1", "SELECT 1", 3)).expect("add");
        assert_eq!(storage.history_clear(None).expect("clear all"), 1);
        assert_eq!(storage.history_list(None, None, 0).expect("list").len(), 0);
    }

    #[test]
    fn history_migration_from_v2_adds_database_column() {
        let dir = TempDir::new("history-migration");
        {
            // Seed a v2-era database: history WITHOUT the database column,
            // one existing row, user_version = 2.
            let conn = Connection::open(dir.0.join("navicator.db")).expect("open raw");
            conn.execute_batch(
                "CREATE TABLE history (
                    id            INTEGER PRIMARY KEY AUTOINCREMENT,
                    connection_id TEXT NOT NULL,
                    sql           TEXT NOT NULL,
                    started_at    INTEGER NOT NULL,
                    duration_ms   INTEGER,
                    row_count     INTEGER,
                    status        TEXT
                 );
                 INSERT INTO history (connection_id, sql, started_at, duration_ms, row_count, status)
                 VALUES ('c1', 'SELECT 1', 100, 5, 2, 'ok');
                 PRAGMA user_version = 2;",
            )
            .expect("seed v2 db");
        }
        let storage = Storage::open(&dir.0).expect("open migrated");
        let list = storage.history_list(None, None, 0).expect("list");
        assert_eq!(list.len(), 1, "existing row survives the migration");
        assert_eq!(list[0].sql, "SELECT 1");
        assert_eq!(list[0].database, None, "migrated rows have no database");
        // New writes land in the migrated column.
        storage.history_add(&hist_entry("c1", "SELECT 2", 200)).expect("add");
        assert_eq!(
            storage.history_list(None, None, 0).expect("list")[0]
                .database
                .as_deref(),
            Some("TestDb")
        );
        let version: i64 = storage
            .lock()
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .expect("pragma");
        assert_eq!(version, SCHEMA_VERSION);
    }

    #[test]
    fn snippet_roundtrip_and_validation() {
        let (storage, _dir) = store("snippets");

        // Create: id generated, title trimmed, tags round-trip.
        let created = storage
            .snippet_save(&SaveSnippetRequest {
                id: None,
                title: "  Top tables  ".into(),
                sql: "SELECT TOP 100 * FROM sys.tables".into(),
                tags: Some(vec!["schema".into(), "sys".into()]),
            })
            .expect("create");
        assert!(!created.id.is_empty());
        assert_eq!(created.title, "Top tables");
        assert_eq!(created.tags, vec!["schema", "sys"]);

        // Update with the same id keeps created_at and replaces the content.
        let updated = storage
            .snippet_save(&SaveSnippetRequest {
                id: Some(created.id.clone()),
                title: "Renamed".into(),
                sql: "SELECT 1".into(),
                tags: None,
            })
            .expect("update");
        assert_eq!(updated.id, created.id);
        assert_eq!(updated.created_at, created.created_at);
        assert_eq!(updated.title, "Renamed");
        assert!(updated.tags.is_empty(), "absent tags reset to empty");

        // A whitespace-only id creates a NEW row, never collides.
        storage
            .snippet_save(&SaveSnippetRequest {
                id: Some("   ".into()),
                title: "Blank id".into(),
                sql: "SELECT 2".into(),
                tags: None,
            })
            .expect("blank-id create");
        assert_eq!(storage.snippets_list().expect("list").len(), 2);

        // Empty title is rejected.
        assert!(matches!(
            storage.snippet_save(&SaveSnippetRequest {
                id: None,
                title: "   ".into(),
                sql: "SELECT 3".into(),
                tags: None,
            }),
            Err(StorageError::Invalid(_))
        ));

        // Delete is idempotent.
        storage.snippet_delete(&created.id).expect("delete");
        storage.snippet_delete("nope").expect("delete unknown");
        assert_eq!(storage.snippets_list().expect("list").len(), 1);
    }

    #[test]
    fn snippet_update_returns_preserved_created_at_not_now() {
        let (storage, _dir) = store("snippets-created-at");
        let created = storage
            .snippet_save(&SaveSnippetRequest {
                id: None,
                title: "Old".into(),
                sql: "SELECT 1".into(),
                tags: None,
            })
            .expect("create");
        // Backdate the row so "now" is unambiguously different — the same-second
        // timing of the roundtrip test above cannot distinguish the bug.
        storage
            .lock()
            .execute(
                "UPDATE snippets SET created_at = 1000 WHERE id = ?1",
                params![created.id],
            )
            .expect("backdate");
        let updated = storage
            .snippet_save(&SaveSnippetRequest {
                id: Some(created.id.clone()),
                title: "New".into(),
                sql: "SELECT 2".into(),
                tags: None,
            })
            .expect("update");
        assert_eq!(updated.created_at, 1000, "update must report the preserved timestamp");
        assert_ne!(updated.created_at, now_secs());
        // The stored row agrees with the returned value.
        let listed = storage.snippets_list().expect("list");
        assert_eq!(listed.iter().find(|s| s.id == created.id).expect("row").created_at, 1000);
    }

    // -- favorites (R3.3 #23) --------------------------------------------------

    #[test]
    fn favorites_roundtrip_repin_and_connection_cleanup() {
        let (storage, _dir) = store("favorites");
        let conn = storage
            .save_connection(&save_req(None, "Local", &mssql_sql_cfg(), None))
            .expect("save connection");

        // Pin two nodes; the list comes back in sort order. The first carries
        // node extras (meta JSON) that must survive the round trip.
        let first = storage
            .save_favorite(&SaveFavoriteRequest {
                id: None,
                connection_id: conn.id.clone(),
                node_id: "table:TestDb:dbo:Attendance".into(),
                label: "Attendance".into(),
                kind: "table".into(),
                meta: Some(serde_json::json!({ "ancestors": [{ "id": "db:TestDb" }] })),
            })
            .expect("pin");
        assert!(!first.id.is_empty());
        assert_eq!(first.node_id, "table:TestDb:dbo:Attendance");
        assert_eq!(first.sort_order, 1);
        assert_eq!(
            first.meta,
            serde_json::json!({ "ancestors": [{ "id": "db:TestDb" }] }),
            "meta must survive the pin round trip"
        );
        let second = storage
            .save_favorite(&SaveFavoriteRequest {
                id: None,
                connection_id: conn.id.clone(),
                node_id: "db:TestDb".into(),
                label: "TestDb".into(),
                kind: "database".into(),
                meta: None,
            })
            .expect("pin 2");
        assert_eq!(second.sort_order, 2);
        assert_eq!(second.meta, serde_json::Value::Null, "absent meta is Null");
        let listed = storage.list_favorites(&conn.id).expect("list");
        assert_eq!(listed.len(), 2);
        assert_eq!(listed[0].node_id, "table:TestDb:dbo:Attendance");
        assert_eq!(listed[1].node_id, "db:TestDb");

        // Re-pinning the same (connection, node) updates in place — the unique
        // index keeps it one row, and the original id survives. Meta updates too.
        let repinned = storage
            .save_favorite(&SaveFavoriteRequest {
                id: None,
                connection_id: conn.id.clone(),
                node_id: "table:TestDb:dbo:Attendance".into(),
                label: "Attendance (renamed)".into(),
                kind: "table".into(),
                meta: Some(serde_json::json!({ "qualified_name": "dbo.Attendance" })),
            })
            .expect("repin");
        assert_eq!(repinned.id, first.id, "re-pin keeps the row id");
        assert_eq!(repinned.label, "Attendance (renamed)");
        assert_eq!(repinned.created_at, first.created_at, "re-pin keeps created_at");
        assert_eq!(
            repinned.meta,
            serde_json::json!({ "qualified_name": "dbo.Attendance" }),
            "re-pin updates meta in place"
        );
        assert_eq!(storage.list_favorites(&conn.id).expect("list").len(), 2);

        // Favorites are per connection: another server sees none.
        let other = storage
            .save_connection(&save_req(None, "Other", &mssql_sql_cfg(), None))
            .expect("save other");
        assert!(storage.list_favorites(&other.id).expect("list").is_empty());

        // Unknown connection is rejected; empty node id / label are rejected.
        assert!(matches!(
            storage.save_favorite(&SaveFavoriteRequest {
                id: None,
                connection_id: "nope".into(),
                node_id: "db:X".into(),
                label: "X".into(),
                kind: "database".into(),
                meta: None,
            }),
            Err(StorageError::Invalid(_))
        ));
        assert!(matches!(
            storage.save_favorite(&SaveFavoriteRequest {
                id: None,
                connection_id: conn.id.clone(),
                node_id: "  ".into(),
                label: "X".into(),
                kind: "database".into(),
                meta: None,
            }),
            Err(StorageError::Invalid(_))
        ));

        // Unpin is idempotent; deleting the connection drops its favorites.
        storage.delete_favorite(&first.id).expect("unpin");
        storage.delete_favorite("nope").expect("unpin unknown");
        assert_eq!(storage.list_favorites(&conn.id).expect("list").len(), 1);
        storage.delete_connection(&conn.id).expect("delete connection");
        assert!(storage.list_favorites(&conn.id).expect("list").is_empty());
    }
}
