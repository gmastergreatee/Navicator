//! The Tauri command layer (architecture.md, "Commands"). Thin wrappers:
//! every command delegates to [`Storage`] or the driver registry and maps
//! errors to strings for the frontend. Long-running work (queries, imports)
//! will emit progress events in later milestones; these stay request/response.

use serde::Serialize;
use tauri::State;

use crate::driver::{
    BrowseOptions, Capabilities, ConnectionConfig, DriverRegistry, MssqlAuth, NodeId, QueryRequest,
    SessionPool, TreeNode,
};
use crate::storage::{
    ConnectionSummary, SaveConnectionRequest, SaveModeRequest, SettingEntry, Storage, StorageError,
    UiMode,
};

fn err(e: StorageError) -> String {
    e.to_string()
}

// ---------------------------------------------------------------------------
// Connections
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn connections_list(storage: State<'_, Storage>) -> Result<Vec<ConnectionSummary>, String> {
    storage.list_connections().map_err(err)
}

#[tauri::command]
pub fn connections_save(
    storage: State<'_, Storage>,
    request: SaveConnectionRequest,
) -> Result<ConnectionSummary, String> {
    storage.save_connection(&request).map_err(err)
}

#[tauri::command]
pub fn connections_delete(storage: State<'_, Storage>, id: String) -> Result<(), String> {
    storage.delete_connection(&id).map_err(err)
}

/// Result of the connection-manager "Test" button: connect, run
/// `SELECT @@VERSION`, report server version + round-trip latency
/// (M1 acceptance: create -> test -> save -> reconnect).
#[derive(Debug, Serialize)]
pub struct ConnectTest {
    pub server_version: String,
    pub latency_ms: u128,
}

/// Connect with `config`, run `SELECT @@VERSION`, report server version +
/// round-trip latency. Shared by the saved-connection test and the
/// unsaved-form test so both paths behave identically.
async fn connect_test(
    config: &ConnectionConfig,
    registry: &DriverRegistry,
) -> Result<ConnectTest, String> {
    config.validate().map_err(|errs| errs.join("; "))?;

    let driver = registry
        .get(config.engine())
        .ok_or_else(|| format!("unknown engine '{}'", config.engine()))?;

    let started = std::time::Instant::now();
    let session = driver.connect(config).await.map_err(|e| e.to_string())?;

    let outcome = session.query(&QueryRequest::sql("SELECT @@VERSION")).await;
    let latency_ms = started.elapsed().as_millis();
    // Best-effort close; the error (if any) is never more important than the
    // outcome we are reporting.
    let _ = session.close().await;

    match outcome {
        Ok(sets) => {
            let version = sets
                .first()
                .and_then(|set| set.rows.first())
                .and_then(|row| row.first())
                .and_then(|value| value.as_str())
                .map(str::to_owned);
            version
                .map(|server_version| ConnectTest { server_version, latency_ms })
                .ok_or_else(|| "server returned no version".to_string())
        }
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub async fn connections_connect(
    storage: State<'_, Storage>,
    registry: State<'_, DriverRegistry>,
    id: String,
) -> Result<ConnectTest, String> {
    // Config (with password re-injected) is fetched under the lock, then the
    // guard is dropped before any await.
    let config = storage.connection_config(&id).map_err(err)?;
    connect_test(&config, &registry).await
}

/// Test a (possibly unsaved) connection-form config without persisting it.
/// Semantics of `request.password` (mirrors [`SaveConnectionRequest`]):
/// `Some` uses the supplied password; `None` means "keep the stored secret"
/// for an existing id (fetched from the secret store here); for a brand-new
/// config `None` simply means no password.
#[tauri::command]
pub async fn connections_test_config(
    storage: State<'_, Storage>,
    registry: State<'_, DriverRegistry>,
    request: SaveConnectionRequest,
) -> Result<ConnectTest, String> {
    let mut config = request.config.clone();
    match &request.password {
        Some(pw) => {
            // Irrefutable: ConnectionConfig currently has a single variant.
            let ConnectionConfig::Mssql { auth, .. } = &mut config;
            if let MssqlAuth::SqlServer { user, .. } = auth {
                let user = user.clone();
                *auth = MssqlAuth::SqlServer {
                    user,
                    password: pw.clone(),
                };
            }
        }
        None => {
            if let Some(id) = request.id.as_deref() {
                // Empty password field on an existing connection: fall back
                // to the stored secret rather than failing validation.
                if let Some(stored) = storage.secret(id).map_err(err)? {
                    let ConnectionConfig::Mssql { auth, .. } = &mut config;
                    if let MssqlAuth::SqlServer { user, .. } = auth {
                        let user = user.clone();
                        *auth = MssqlAuth::SqlServer { user, password: stored };
                    }
                }
            }
        }
    }
    connect_test(&config, &registry).await
}

/// Registered engines for the connection form (engine selector).
#[derive(Debug, Serialize)]
pub struct EngineInfo {
    pub id: &'static str,
    pub display_name: &'static str,
    pub capabilities: Capabilities,
}

#[tauri::command]
pub fn engines_list(registry: State<'_, DriverRegistry>) -> Vec<EngineInfo> {
    registry
        .engines()
        .iter()
        .filter_map(|id| registry.get(id))
        .map(|driver| EngineInfo {
            id: driver.id(),
            display_name: driver.display_name(),
            capabilities: driver.capabilities(),
        })
        .collect()
}

// ---------------------------------------------------------------------------
// M2: schema browser — pooled sessions + catalog browse + DDL
// ---------------------------------------------------------------------------

/// Open (or reuse) the pooled session for connection `id`. One session per
/// connection is shared by every browse/DDL command until it is closed.
#[tauri::command]
pub async fn connection_open(
    storage: State<'_, Storage>,
    registry: State<'_, DriverRegistry>,
    pool: State<'_, SessionPool>,
    id: String,
) -> Result<(), String> {
    // Config (with password re-injected) is fetched under the storage lock,
    // then the guard is dropped before any await (same discipline as
    // connections_connect).
    let config = storage.connection_config(&id).map_err(err)?;
    config.validate().map_err(|errs| errs.join("; "))?;
    let driver = registry
        .get(config.engine())
        .ok_or_else(|| format!("unknown engine '{}'", config.engine()))?;
    pool.open(driver, &id, &config).await.map_err(|e| e.to_string())?;
    Ok(())
}

/// Close the pooled session for `id`. Idempotent: closing an unknown or
/// already-closed id is a no-op, never an error.
#[tauri::command]
pub async fn connection_close(pool: State<'_, SessionPool>, id: String) -> Result<(), String> {
    pool.close(&id).await;
    Ok(())
}

/// Children of `parent` on connection `id`'s pooled session. An empty `parent`
/// is the tree root (online databases). `include_system` reveals shipped
/// objects (frontend sends camelCase `includeSystem`).
#[tauri::command]
pub async fn catalog_browse(
    pool: State<'_, SessionPool>,
    id: String,
    parent: String,
    include_system: bool,
) -> Result<Vec<TreeNode>, String> {
    let session = pool
        .get(&id)
        .ok_or_else(|| format!("no open session for '{id}' — open it first"))?;
    session
        .browse(NodeId::new(parent), &BrowseOptions { include_system })
        .await
        .map_err(|e| e.to_string())
}

/// DDL text for one node on connection `id`'s pooled session.
#[tauri::command]
pub async fn object_ddl(
    pool: State<'_, SessionPool>,
    id: String,
    node: String,
) -> Result<String, String> {
    let session = pool
        .get(&id)
        .ok_or_else(|| format!("no open session for '{id}' — open it first"))?;
    session.ddl(NodeId::new(node)).await.map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Settings (theme engine, preferences)
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn settings_get(storage: State<'_, Storage>, key: String) -> Result<Option<serde_json::Value>, String> {
    storage.setting_get(&key).map_err(err)
}

#[tauri::command]
pub fn settings_set(
    storage: State<'_, Storage>,
    key: String,
    value: serde_json::Value,
) -> Result<(), String> {
    storage.setting_set(&key, &value).map_err(err)
}

#[tauri::command]
pub fn settings_delete(storage: State<'_, Storage>, key: String) -> Result<(), String> {
    storage.setting_delete(&key).map_err(err)
}

#[tauri::command]
pub fn settings_list(storage: State<'_, Storage>) -> Result<Vec<SettingEntry>, String> {
    storage.settings_list().map_err(err)
}

// ---------------------------------------------------------------------------
// UI modes (custom modes; the two defaults live in frontend code)
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn modes_list(storage: State<'_, Storage>) -> Result<Vec<UiMode>, String> {
    storage.modes_list().map_err(err)
}

#[tauri::command]
pub fn modes_save(storage: State<'_, Storage>, request: SaveModeRequest) -> Result<UiMode, String> {
    storage.mode_save(&request).map_err(err)
}

#[tauri::command]
pub fn modes_delete(storage: State<'_, Storage>, id: String) -> Result<(), String> {
    storage.mode_delete(&id).map_err(err)
}