//! The Tauri command layer (architecture.md, "Commands"). Thin wrappers:
//! every command delegates to [`Storage`] or the driver registry and maps
//! errors to strings for the frontend. Long-running work (queries, imports)
//! will emit progress events in later milestones; these stay request/response.

use serde::Serialize;
use std::io::Write as _;
use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;

use crate::driver::{
    BrowseOptions, Capabilities, CompletionItem, ConnectionConfig, DiagramGraph, DriverError,
    DriverRegistry, GridChange, GridOpen, GridSaveResult, GridSort, MssqlAuth, NodeId,
    QueryRequest, SessionPool, TreeNode,
};
use crate::editor::{
    CsvOptions, EditorPool, ResultPage, ResultStore, RunContext, RunOutcome, RunProgress,
    RunRegistry, run_script, write_csv,
};
use crate::storage::{
    ConnectionSummary, EditorTab, SaveConnectionRequest, SaveEditorTabRequest, SaveModeRequest,
    SettingEntry, Storage, StorageError, UiMode,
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
                .map(|server_version| ConnectTest {
                    server_version,
                    latency_ms,
                })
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
                        *auth = MssqlAuth::SqlServer {
                            user,
                            password: stored,
                        };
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
    pool.open(driver, &id, &config)
        .await
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Close the pooled session for `id`. Idempotent: closing an unknown or
/// already-closed id is a no-op, never an error. M3: also tears down the
/// connection's EDITOR side — the dedicated editor session and every result
/// set it stored (a closed connection has no live sessions AND no results).
#[tauri::command]
pub async fn connection_close(
    pool: State<'_, SessionPool>,
    editor_pool: State<'_, EditorPool>,
    results: State<'_, ResultStore>,
    id: String,
) -> Result<(), String> {
    pool.close(&id).await;
    editor_pool.close(&id).await;
    results.drop_connection(&id);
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
    session
        .ddl(NodeId::new(node))
        .await
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// M3: SQL editor — run / cancel / paged results / CSV export
// ---------------------------------------------------------------------------

/// Run one editor script on connection `id`'s DEDICATED editor session.
/// Progress events (`editor-progress`) are emitted before each batch starts;
/// the frontend learns the `run_id` from the first one and can cancel
/// mid-run via [`editor_cancel`]. A `USE [database]` preamble runs first when
/// `database` is set (its failure aborts the whole run). Returns the final
/// outcome: one entry per execution slot (`GO n` repeats included).
///
/// `statement_line` (M3 Stage F, optional): a 1-based editor line for
/// statement-at-caret runs. Only the batch whose recorded span contains it
/// executes; if none does (cursor on a GO separator or blank area) ALL batches
/// run — the documented v1 fallback. The `USE` preamble is unaffected.
// Tauri injects the `AppHandle` plus one `State` per managed resource, so the
// argument count is dictated by the command signature, not by us.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn editor_run(
    app: AppHandle,
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    results: State<'_, ResultStore>,
    runs: State<'_, RunRegistry>,
    connection_id: String,
    sql: String,
    database: Option<String>,
    statement_line: Option<u32>,
) -> Result<RunOutcome, String> {
    // Config (with password re-injected) is fetched under the storage lock,
    // then the guard is dropped before any await (same discipline as
    // connection_open).
    let config = storage.connection_config(&connection_id).map_err(err)?;
    config.validate().map_err(|errs| errs.join("; "))?;
    let driver = drivers
        .get(config.engine())
        .ok_or_else(|| format!("unknown engine '{}'", config.engine()))?;
    // Open (or reuse) the dedicated editor session. The browse pool is
    // untouched, so a cancel/timeout discard can't break catalog browsing.
    let session = pool
        .open(driver, &connection_id, &config)
        .await
        .map_err(crate::editor::err)?;
    let timeout = match &config {
        // Exhaustive today (one engine); a second engine variant will force
        // this match to grow instead of silently defaulting to None.
        ConnectionConfig::Mssql {
            query_timeout_secs, ..
        } => *query_timeout_secs,
    };
    // Sync emitter -> the runner's `&dyn Fn` contract. `app.emit` is cheap,
    // and AppHandle is Send+Sync so the command future stays Send.
    let app_emit = app.clone();
    let on_progress = move |prog: RunProgress| {
        let _ = app_emit.emit("editor-progress", &prog);
    };
    let ctx = RunContext {
        pool: &pool,
        store: &results,
        registry: &runs,
        connection_id: &connection_id,
        database: database.as_deref(),
        statement_line,
        query_timeout_secs: timeout,
        on_progress: &on_progress,
    };
    run_script(&*session, &ctx, &sql)
        .await
        .map_err(crate::editor::err)
}

/// Signal one in-flight run to cancel. Unknown or already-finished ids are an
/// error (the frontend treats it as "already done").
#[tauri::command]
pub fn editor_cancel(runs: State<'_, RunRegistry>, run_id: String) -> Result<(), String> {
    let id = Uuid::parse_str(&run_id).map_err(|e| format!("invalid run id '{run_id}': {e}"))?;
    if runs.cancel(id) {
        Ok(())
    } else {
        Err(format!(
            "no run '{run_id}' in flight (unknown or already finished)"
        ))
    }
}

/// One page of a stored result set (the grid's virtualized window). Negative
/// offset/limit and unknown/evicted ids are clean errors, never panics.
#[tauri::command]
pub fn query_page(
    results: State<'_, ResultStore>,
    result_id: String,
    offset: i64,
    limit: i64,
) -> Result<ResultPage, String> {
    let id =
        Uuid::parse_str(&result_id).map_err(|e| format!("invalid result id '{result_id}': {e}"))?;
    results
        .query_page(id, offset, limit)
        .map_err(crate::editor::err)
}

/// Export one stored result set as CSV under [`CsvOptions`] (M7: delimiter /
/// quote / header / NULL repr / encoding / line ending / date format all
/// configurable; defaults = RFC 4180). Rows stream from the store in chunks so
/// a 1M-row export never materializes the file in memory. The path comes from
/// the frontend save dialog (tauri-plugin-dialog, M3 Stage D). Returns the
/// number of rows written.
#[tauri::command]
pub fn result_export_csv(
    results: State<'_, ResultStore>,
    result_id: String,
    path: String,
    opts: Option<CsvOptions>,
) -> Result<usize, String> {
    let id =
        Uuid::parse_str(&result_id).map_err(|e| format!("invalid result id '{result_id}': {e}"))?;
    let opts = opts.unwrap_or_default();
    let file = std::fs::File::create(&path).map_err(|e| format!("cannot create '{path}': {e}"))?;
    let mut writer = std::io::BufWriter::new(file);

    // Stream in chunks: each query_page clones at most CHUNK rows, writes them,
    // and the clone is dropped before the next page. Stops when a page comes
    // back empty (offset at/after the end).
    const CHUNK: i64 = 20_000;
    let mut offset: i64 = 0;
    let mut written = 0usize;
    loop {
        let page = results
            .query_page(id, offset, CHUNK)
            .map_err(crate::editor::err)?;
        if page.rows.is_empty() {
            break;
        }
        write_csv(&mut writer, &page.columns, &page.rows, &opts)
            .map_err(|e| format!("CSV write failed: {e}"))?;
        written += page.rows.len();
        offset += page.rows.len() as i64;
    }

    writer
        .flush()
        .map_err(|e| format!("CSV flush failed: {e}"))?;
    Ok(written)
}

/// Autocomplete metadata for the editor (M3 Stage B): databases when
/// `database` is None, otherwise that database's schemas + objects +
/// table/view columns. Runs on the connection's pooled BROWSE session
/// (opened on demand), so a long editor run never blocks completions and a
/// timed-out completion discards only the browse session per the M0 policy.
#[tauri::command]
pub async fn completion_context(
    storage: State<'_, Storage>,
    registry: State<'_, DriverRegistry>,
    pool: State<'_, SessionPool>,
    id: String,
    database: Option<String>,
) -> Result<Vec<CompletionItem>, String> {
    // Config (with password re-injected) is fetched under the storage lock,
    // then the guard is dropped before any await (same discipline as
    // editor_run).
    let config = storage.connection_config(&id).map_err(err)?;
    config.validate().map_err(|errs| errs.join("; "))?;
    let driver = registry
        .get(config.engine())
        .ok_or_else(|| format!("unknown engine '{}'", config.engine()))?;
    let session = pool
        .open(driver, &id, &config)
        .await
        .map_err(crate::editor::err)?;
    match session.completion_context(database.as_deref()).await {
        Ok(items) => Ok(items),
        Err(e) => {
            // M0 timeout policy: a timed-out query leaves the connection
            // desynced mid-response — discard it, never reuse.
            if matches!(e, DriverError::Timeout { .. }) {
                pool.close(&id).await;
            }
            Err(crate::editor::err(e))
        }
    }
}

// ---------------------------------------------------------------------------
// CRUD grid (M4)
// ---------------------------------------------------------------------------

/// M4 Stage A: open a table/view node for editing on connection `id`'s pooled
/// session (opened on demand): edit metadata plus one page of rows. Runs on
/// the BROWSE pool — grid reads are short; a timed-out read discards only the
/// browse session per the M0 policy. Frontend sends camelCase `offset`/`limit`.
/// `sort` (M4 Stage F) is an optional `{column, direction}` ORDER BY override;
/// `null` keeps the engine's default ordering.
#[tauri::command]
pub async fn table_open(
    storage: State<'_, Storage>,
    registry: State<'_, DriverRegistry>,
    pool: State<'_, SessionPool>,
    id: String,
    node: String,
    offset: i64,
    limit: i64,
    sort: Option<GridSort>,
) -> Result<GridOpen, String> {
    // Config (with password re-injected) is fetched under the storage lock,
    // then the guard is dropped before any await (same discipline as
    // completion_context).
    let config = storage.connection_config(&id).map_err(err)?;
    config.validate().map_err(|errs| errs.join("; "))?;
    let driver = registry
        .get(config.engine())
        .ok_or_else(|| format!("unknown engine '{}'", config.engine()))?;
    let session = pool
        .open(driver, &id, &config)
        .await
        .map_err(crate::editor::err)?;
    match session.grid_open(NodeId::new(node), offset, limit, sort).await {
        Ok(open) => Ok(open),
        Err(e) => {
            // M0 timeout policy: a timed-out query leaves the connection
            // desynced mid-response — discard it, never reuse.
            if matches!(e, DriverError::Timeout { .. }) {
                pool.close(&id).await;
            }
            Err(crate::editor::err(e))
        }
    }
}

/// M4 Stage B: apply pending grid edits to a table node on connection `id`'s
/// pooled session in ONE transaction (architecture.md line 134: "Transactional
/// diff-save with conflict check"). Any conflict rolls back EVERY change; the
/// result reports bare change indices and the UI offers reload / retry / force.
/// `force` relaxes the conflict check to key-only WHERE conditions (engine-
/// specific; a no-op without keys). Same pool + timeout discipline as
/// [`table_open`]. Frontend sends camelCase `changes`; `force` may be omitted.
#[tauri::command]
pub async fn table_save(
    storage: State<'_, Storage>,
    registry: State<'_, DriverRegistry>,
    pool: State<'_, SessionPool>,
    id: String,
    node: String,
    changes: Vec<GridChange>,
    force: Option<bool>,
) -> Result<GridSaveResult, String> {
    // Config (with password re-injected) is fetched under the storage lock,
    // then the guard is dropped before any await (same discipline as
    // completion_context).
    let config = storage.connection_config(&id).map_err(err)?;
    config.validate().map_err(|errs| errs.join("; "))?;
    let driver = registry
        .get(config.engine())
        .ok_or_else(|| format!("unknown engine '{}'", config.engine()))?;
    let session = pool
        .open(driver, &id, &config)
        .await
        .map_err(crate::editor::err)?;
    match session
        .grid_save(NodeId::new(node), changes, force.unwrap_or(false))
        .await
    {
        Ok(result) => Ok(result),
        Err(e) => {
            // M0 timeout policy: a timed-out query leaves the connection
            // desynced mid-response — discard it, never reuse. A save that
            // timed out may or may not have committed; the UI re-reads on
            // retry either way (conflict check makes replay safe).
            if matches!(e, DriverError::Timeout { .. }) {
                pool.close(&id).await;
            }
            Err(crate::editor::err(e))
        }
    }
}

// ---------------------------------------------------------------------------
// M6: ER diagrams
// ---------------------------------------------------------------------------

/// The whole database's ER graph on connection `id`'s pooled BROWSE session
/// (m6-er-diagrams.md task 1): every user table as a card and every FK as an
/// edge. Engines without graph support answer a Config error. Same pool +
/// timeout discipline as [`catalog_browse`].
#[tauri::command]
pub async fn diagram_graph(
    pool: State<'_, SessionPool>,
    id: String,
    database: String,
) -> Result<DiagramGraph, String> {
    let session = pool
        .get(&id)
        .ok_or_else(|| format!("no open session for '{id}' — open it first"))?;
    session
        .diagram_graph(&database)
        .await
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Settings (theme engine, preferences)
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn settings_get(
    storage: State<'_, Storage>,
    key: String,
) -> Result<Option<serde_json::Value>, String> {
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

// ---------------------------------------------------------------------------
// Editor tabs (M3 Stage C — SQLite persistence of the tab workspace)
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn editor_tabs_list(
    storage: State<'_, Storage>,
    connection_id: String,
) -> Result<Vec<EditorTab>, String> {
    storage.editor_tabs_list(&connection_id).map_err(err)
}

#[tauri::command]
pub fn editor_tab_save(
    storage: State<'_, Storage>,
    request: SaveEditorTabRequest,
) -> Result<EditorTab, String> {
    storage.editor_tab_save(&request).map_err(err)
}

#[tauri::command]
pub fn editor_tab_delete(storage: State<'_, Storage>, id: String) -> Result<(), String> {
    storage.editor_tab_delete(&id).map_err(err)
}
