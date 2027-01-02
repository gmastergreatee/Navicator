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
    DriverRegistry, GridChange, GridOpen, GridSaveResult, GridSort, MssqlAuth, NodeId, QueryRequest,
    RowSet, Session, SessionPool, TreeNode,
};
use crate::driver::mssql::quote_ident;
use crate::editor::{
    CsvOptions, EditorPool, ImportOptions, ImportPreview, ResultPage, ResultStore, RunContext,
    RunOutcome, RunProgress, RunRegistry, chunk_rows, decode_input, eta_ms, field_to_value,
    preview, run_script, split_batches, write_csv,
};
use crate::live::{LiveNodeStat, LivePool, parse_profiles, profiles_sql};
use crate::plan::PlanNode;
use crate::querystore::{
    QsPlan, QsQueryStat, QsRegression, QsStatus, parse_qs_interval_stats, parse_qs_plans,
    parse_qs_query_stats, parse_qs_status, qs_force_sql, qs_interval_stats_sql,
    qs_plans_sql, qs_set_enabled_sql, qs_status_sql, qs_top_queries_sql, regressions,
};
use crate::indexes::{
    IxCreateReq, IxInfo, ix_create_sql, ix_drop_sql, ix_edit_sql, ix_list_sql, ix_rebuild_sql,
    ix_reorganize_sql, parse_ix_list,
};
use crate::stats::{
    StatsCreateReq, StatsInfo, StatsUpdateReq, parse_stats_list, stats_create_sql, stats_drop_sql,
    stats_list_sql, stats_update_sql,
};
use crate::tuning::{TuningApplyReq, TuningSuggestion, parse_tuning_list, tuning_apply_sql, tuning_list_sql};
use crate::sessions::{SessionRow, parse_sessions_list, sessions_kill_sql, sessions_list_sql};
use crate::slow_queries::{
    SLOW_QUERIES_DEFAULT_TOP, SlowQueryRow, parse_slow_queries, slow_queries_list_sql,
    slow_queries_plan_sql,
};
use crate::editor::runner::BatchStatus;
use crate::storage::{
    ConnectionSummary, EditorTab, FavoriteEntry, GroupConnectOutcome, GroupCredentials, GroupSummary,
    HistoryEntry, HistoryRecord, SaveConnectionRequest, SaveEditorTabRequest, SaveFavoriteRequest,
    SaveGroupRequest, SaveModeRequest, SaveSnippetRequest, SettingEntry, Snippet, Storage, StorageError,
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

/// GUI fix #40: persist the sidebar drag order and return the new list.
#[tauri::command]
pub fn connections_reorder(
    storage: State<'_, Storage>,
    ids: Vec<String>,
) -> Result<Vec<ConnectionSummary>, String> {
    storage.reorder_connections(&ids).map_err(err)
}

// ---------------------------------------------------------------------------
// Registered server groups (R3.1 #21, SSMS "Registered Servers")
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn groups_list(storage: State<'_, Storage>) -> Result<Vec<GroupSummary>, String> {
    storage.list_groups().map_err(err)
}

#[tauri::command]
pub fn groups_save(
    storage: State<'_, Storage>,
    request: SaveGroupRequest,
) -> Result<GroupSummary, String> {
    storage.save_group(&request).map_err(err)
}

#[tauri::command]
pub fn groups_delete(storage: State<'_, Storage>, id: String) -> Result<(), String> {
    storage.delete_group(&id).map_err(err)
}

/// Move a connection into a group (`Some`) or out of it (`None`).
#[tauri::command]
pub fn groups_assign(
    storage: State<'_, Storage>,
    connection_id: String,
    group_id: Option<String>,
) -> Result<(), String> {
    storage
        .assign_connection(&connection_id, group_id.as_deref())
        .map_err(err)
}

/// The group's shared credential set (password included — same posture as
/// the connection summaries, which re-inject stored passwords).
#[tauri::command]
pub fn group_credentials_get(
    storage: State<'_, Storage>,
    group_id: String,
) -> Result<Option<GroupCredentials>, String> {
    storage.group_credentials(&group_id).map_err(err)
}

/// Store the group's shared credential set (overwrites any existing).
#[tauri::command]
pub fn group_credentials_set(
    storage: State<'_, Storage>,
    group_id: String,
    user: String,
    password: String,
) -> Result<(), String> {
    storage
        .group_credentials_set(&group_id, &user, &password)
        .map_err(err)
}

/// Drop the group's shared credential set.
#[tauri::command]
pub fn group_credentials_delete(
    storage: State<'_, Storage>,
    group_id: String,
) -> Result<(), String> {
    storage.group_credentials_delete(&group_id).map_err(err)
}

/// Batch connect (SSMS group "Connect"): test every member of the group
/// sequentially. Members keep their own auth unless the group carries a
/// credential set, which overrides SQL-auth members' user/password (SSMS
/// group credentials). One member's failure never aborts the batch.
#[tauri::command]
pub async fn groups_connect(
    storage: State<'_, Storage>,
    registry: State<'_, DriverRegistry>,
    group_id: String,
) -> Result<Vec<GroupConnectOutcome>, String> {
    let groups = storage.list_groups().map_err(err)?;
    if !groups.iter().any(|g| g.id == group_id) {
        return Err(format!("unknown group '{group_id}'"));
    }
    let members = storage.connections_in_group(&group_id).map_err(err)?;
    let creds = storage.group_credentials(&group_id).map_err(err)?;

    let mut outcomes = Vec::with_capacity(members.len());
    for member in &members {
        let mut config = member.config.clone();
        if let Some(c) = &creds {
            let ConnectionConfig::Mssql { auth, .. } = &mut config;
            if matches!(auth, MssqlAuth::SqlServer { .. }) {
                *auth = MssqlAuth::SqlServer {
                    user: c.user.clone(),
                    password: c.password.clone(),
                };
            }
        }
        match connect_test(&config, &registry).await {
            Ok(t) => outcomes.push(GroupConnectOutcome {
                connection_id: member.id.clone(),
                name: member.name.clone(),
                ok: true,
                server_version: Some(t.server_version),
                latency_ms: Some(t.latency_ms),
                error: None,
            }),
            Err(e) => outcomes.push(GroupConnectOutcome {
                connection_id: member.id.clone(),
                name: member.name.clone(),
                ok: false,
                server_version: None,
                latency_ms: None,
                error: Some(e),
            }),
        }
    }
    Ok(outcomes)
}

// ---------------------------------------------------------------------------
// Favorites (R3.3 #23, SSMS "Favorite" pins)
// ---------------------------------------------------------------------------

/// One connection's pinned tree nodes, in manual order then name.
#[tauri::command]
pub fn favorites_list(
    storage: State<'_, Storage>,
    connection_id: String,
) -> Result<Vec<FavoriteEntry>, String> {
    storage.list_favorites(&connection_id).map_err(err)
}

/// Pin a node (or update an existing pin for the same connection+node).
#[tauri::command]
pub fn favorites_save(
    storage: State<'_, Storage>,
    request: SaveFavoriteRequest,
) -> Result<FavoriteEntry, String> {
    storage.save_favorite(&request).map_err(err)
}

/// Unpin a favorite. Idempotent for unknown ids.
#[tauri::command]
pub fn favorites_delete(storage: State<'_, Storage>, id: String) -> Result<(), String> {
    storage.delete_favorite(&id).map_err(err)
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

/// #169 liveness probe for connection `id`'s pooled session: `Ok(())` iff
/// the session answers a ping. A dead (or unknown) session is discarded by
/// the pool, so the next `connection_open` builds a replacement — any error
/// here means "the session died".
#[tauri::command]
pub async fn connection_ping(
    pool: State<'_, SessionPool>,
    id: String,
) -> Result<(), String> {
    pool.reconnect(&id).await.map_err(|e| e.to_string())
}

/// Close the pooled session for `id`. Idempotent: closing an unknown or
/// already-closed id is a no-op, never an error. M3: also tears down the
/// connection's EDITOR side — the dedicated editor session and every result
/// set it stored (a closed connection has no live sessions AND no results).
#[tauri::command]
pub async fn connection_close(
    pool: State<'_, SessionPool>,
    editor_pool: State<'_, EditorPool>,
    live_pool: State<'_, LivePool>,
    results: State<'_, ResultStore>,
    id: String,
) -> Result<(), String> {
    pool.close(&id).await;
    editor_pool.close(&id).await;
    // R2.2: the live-stats poll session lives under "{id}:live".
    live_pool.close(&format!("{id}:live")).await;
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

/// R3.3 #23 (SSMS "Find in Object Explorer" parity): search connection `id`'s
/// catalog for nodes whose name contains `pattern` (substring,
/// case-insensitive). `include_system` mirrors [`catalog_browse`]. Results
/// carry the same deterministic node ids `catalog_browse` produces.
#[tauri::command]
pub async fn catalog_search(
    pool: State<'_, SessionPool>,
    id: String,
    pattern: String,
    include_system: bool,
) -> Result<Vec<TreeNode>, String> {
    let session = pool
        .get(&id)
        .ok_or_else(|| format!("no open session for '{id}' — open it first"))?;
    session
        .catalog_search(&pattern, &BrowseOptions { include_system })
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
///
/// `capture_statistics` (R2.9): when true every executed batch runs wrapped in
/// `SET STATISTICS IO/TIME ON … OFF` (per-batch flags) and the captured counter
/// lines are parsed onto each outcome's `stats`; the outcome SQL stays verbatim.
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
    capture_statistics: bool,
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
        capture_statistics,
        query_timeout_secs: timeout,
        on_progress: &on_progress,
    };
    let outcome = run_script(&*session, &ctx, &sql)
        .await
        .map_err(crate::editor::err)?;
    record_history(&storage, &connection_id, database.as_deref(), &outcome);
    Ok(outcome)
}

/// R2.1: the ESTIMATED execution plan for an editor script (v1 scope — actual
/// plans land with R2.2). Runs the script under `SET SHOWPLAN_XML ON` on the
/// connection's dedicated editor session and returns the parsed plan forest
/// (one root per statement plan).
///
/// `SET SHOWPLAN_XML OFF` runs best-effort afterwards EVEN WHEN a batch
/// fails: a compile error aborts that batch, and leaving the flag on would
/// turn the session's NEXT query's results into plan XML.
#[tauri::command]
pub async fn execution_plan(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    sql: String,
    database: Option<String>,
) -> Result<Vec<PlanNode>, String> {
    let config = storage.connection_config(&connection_id).map_err(err)?;
    config.validate().map_err(|errs| errs.join("; "))?;
    let driver = drivers
        .get(config.engine())
        .ok_or_else(|| format!("unknown engine '{}'", config.engine()))?;
    let session = pool
        .open(driver, &connection_id, &config)
        .await
        .map_err(crate::editor::err)?;
    let timeout = match &config {
        ConnectionConfig::Mssql {
            query_timeout_secs, ..
        } => *query_timeout_secs,
    };

    // USE preamble: same quoting as the runner; failure aborts like a run.
    if let Some(db) = database.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        plan_query(&*session, &format!("USE {};", quote_ident(db)), timeout).await?;
    }
    plan_query(&*session, "SET SHOWPLAN_XML ON", timeout).await?;

    let mut roots: Vec<PlanNode> = Vec::new();
    let mut failure: Option<String> = None;
    // GO splits like a run; `GO n` repeats collapse to one execution (a plan
    // is a compile-time artifact — repeating it adds nothing).
    for batch in split_batches(&sql) {
        if batch.sql.trim().is_empty() {
            continue;
        }
        match plan_query(&*session, &batch.sql, timeout).await {
            Ok(sets) => match crate::plan::plan_roots_from_rowsets(&sets) {
                Ok(mut parsed) => roots.append(&mut parsed),
                Err(e) => {
                    failure = Some(e);
                    break;
                }
            },
            Err(e) => {
                failure = Some(e);
                break;
            }
        }
    }

    // Best-effort restore: its failure is irrelevant once we report `failure`
    // (the session may be gone), and on success it keeps the session clean.
    let _ = plan_query(&*session, "SET SHOWPLAN_XML OFF", timeout).await;

    if let Some(e) = failure {
        return Err(e);
    }
    if roots.is_empty() {
        return Err("the server returned no execution plan for this script".into());
    }
    Ok(roots)
}

/// R2.2: live rows-in-flight for the connection's in-flight editor batch.
/// The editor session's mutex is held for the WHOLE batch, so it cannot poll
/// itself — the DMV read goes through a SECOND connection ([`LivePool`],
/// keyed `"{id}:live"`) and correlates by the editor session's connect-time
/// spid ([`Session::server_spid`]). Empty when no editor session is open or
/// its spid is unknown — the UI simply shows no overlay. Permission errors
/// (dm_exec_query_profiles needs VIEW SERVER STATE / PERFORMANCE STATE)
/// surface as the backend's error string; the frontend hides the overlay.
#[tauri::command]
pub async fn live_stats(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    editor_pool: State<'_, EditorPool>,
    live_pool: State<'_, LivePool>,
    connection_id: String,
) -> Result<Vec<LiveNodeStat>, String> {
    let editor = match editor_pool.get(&connection_id) {
        Some(s) => s,
        None => return Ok(Vec::new()), // no run in flight
    };
    let spid = match editor.server_spid() {
        Some(s) => s,
        None => return Ok(Vec::new()), // engine cannot correlate
    };
    let config = storage.connection_config(&connection_id).map_err(err)?;
    config.validate().map_err(|errs| errs.join("; "))?;
    let driver = drivers
        .get(config.engine())
        .ok_or_else(|| format!("unknown engine '{}'", config.engine()))?;
    let poller = live_pool
        .open(driver, &format!("{connection_id}:live"), &config)
        .await
        .map_err(crate::editor::err)?;
    let sets = poller
        .query(&QueryRequest::sql(profiles_sql(spid)))
        .await
        .map_err(crate::editor::err)?;
    parse_profiles(&sets)
}

/// One SHOWPLAN session query with the configured timeout. The request is
/// bound to a local: via `&dyn Session` the returned future borrows it.
/// Plain-batch path: the `SET SHOWPLAN_XML ON` this enables must survive to
/// the NEXT query on the connection, which the counted `sp_executesql` path
/// breaks (R2.1 probe).
async fn plan_query(
    session: &dyn Session,
    sql: &str,
    timeout_secs: Option<u64>,
) -> Result<Vec<RowSet>, String> {
    let req = QueryRequest::plain(sql);
    let query = session.query(&req);
    let sets = match timeout_secs {
        Some(secs) => tokio::time::timeout(std::time::Duration::from_secs(secs), query)
            .await
            .map_err(|_| format!("query timed out after {secs}s"))?
            .map_err(crate::editor::err)?,
        None => query.await.map_err(crate::editor::err)?,
    };
    Ok(sets)
}

/// R1.6: SET STATISTICS IO/TIME output for an editor script (Ctrl+Alt+Z
/// "Client Statistics"). Every GO batch runs wrapped in [`wrap_statistics`]
/// as ONE plain batch — the flags are per-batch (R2.1 lesson), so each
/// execution sets them, runs the batch, and restores the session. GO repeats
/// expand like a run. The captured tiberius INFO messages (the statistics
/// lines) are parsed into structured IO/time rows; the raw lines are always
/// returned too, so wording variants lose nothing.
#[tauri::command]
pub async fn client_statistics(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    sql: String,
    database: Option<String>,
) -> Result<crate::clientstats::ClientStats, String> {
    let config = storage.connection_config(&connection_id).map_err(err)?;
    config.validate().map_err(|errs| errs.join("; "))?;
    let driver = drivers
        .get(config.engine())
        .ok_or_else(|| format!("unknown engine '{}'", config.engine()))?;
    let session = pool
        .open(driver, &connection_id, &config)
        .await
        .map_err(crate::editor::err)?;
    let timeout = match &config {
        ConnectionConfig::Mssql {
            query_timeout_secs, ..
        } => *query_timeout_secs,
    };

    // USE preamble: same quoting as the runner; failure aborts like a run.
    if let Some(db) = database.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        stats_query(&*session, &format!("USE {};", quote_ident(db)), timeout).await?;
    }

    let mut messages: Vec<String> = Vec::new();
    for batch in split_batches(&sql) {
        if batch.sql.trim().is_empty() {
            continue;
        }
        for _ in 0..batch.repeats {
            let wrapped = crate::clientstats::wrap_statistics(&batch.sql);
            messages.extend(stats_query(&*session, &wrapped, timeout).await?);
        }
    }
    Ok(crate::clientstats::parse(&messages))
}

/// One wrapped batch with capture attached: runs the plain-batch request
/// under [`CaptureSubscriber`] (the statistics lines arrive as tiberius INFO
/// tokens) and returns the captured messages. Same plain-batch + timeout
/// discipline as [`plan_query`]; the request is bound to a local because via
/// `&dyn Session` the returned future borrows it.
async fn stats_query(
    session: &dyn Session,
    sql: &str,
    timeout_secs: Option<u64>,
) -> Result<Vec<String>, String> {
    use tracing::instrument::WithSubscriber;

    use crate::editor::capture::{CaptureSubscriber, drain};
    let capture = CaptureSubscriber::new();
    let shared = capture.shared();
    let req = QueryRequest::plain(sql);
    let query = session.query(&req).with_subscriber(capture);
    let _sets = match timeout_secs {
        Some(secs) => tokio::time::timeout(std::time::Duration::from_secs(secs), query)
            .await
            .map_err(|_| format!("query timed out after {secs}s"))?
            .map_err(crate::editor::err)?,
        None => query.await.map_err(crate::editor::err)?,
    };
    Ok(drain(&shared))
}

// ---------------------------------------------------------------------------
// R2.4: Query Store (issue #14) — status/enable, top resource queries,
// regressions, plans, force/unforce. The catalog views are MSSQL-only and
// exist only while Query Store is on for the database; [`crate::querystore`]
// owns the SQL shapes and parsers. All reads/writes run on the connection's
// editor session (same USE-preamble + timeout discipline as execution_plan).
// ---------------------------------------------------------------------------

/// Open the editor session for a Query Store read and USE the requested
/// database. Returns the session plus the configured query timeout.
async fn qs_open(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
) -> Result<(std::sync::Arc<dyn Session>, Option<u64>), String> {
    let config = storage.connection_config(&connection_id).map_err(err)?;
    config.validate().map_err(|errs| errs.join("; "))?;
    let driver = drivers
        .get(config.engine())
        .ok_or_else(|| format!("unknown engine '{}'", config.engine()))?;
    let session = pool
        .open(driver, &connection_id, &config)
        .await
        .map_err(crate::editor::err)?;
    let timeout = match &config {
        ConnectionConfig::Mssql {
            query_timeout_secs, ..
        } => *query_timeout_secs,
    };
    if let Some(db) = database.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        qs_run(&*session, &format!("USE {};", quote_ident(db)), timeout).await?;
    }
    Ok((session, timeout))
}

/// One Query Store batch with the configured timeout (plain-batch path,
/// same contract as [`plan_query`]).
async fn qs_run(
    session: &dyn Session,
    sql: &str,
    timeout_secs: Option<u64>,
) -> Result<Vec<RowSet>, String> {
    let req = QueryRequest::plain(sql);
    let query = session.query(&req);
    let sets = match timeout_secs {
        Some(secs) => tokio::time::timeout(std::time::Duration::from_secs(secs), query)
            .await
            .map_err(|_| format!("query timed out after {secs}s"))?
            .map_err(crate::editor::err)?,
        None => query.await.map_err(crate::editor::err)?,
    };
    Ok(sets)
}

/// Query Store status for one database (banner + enable/disable state).
#[tauri::command]
pub async fn query_store_status(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
) -> Result<QsStatus, String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sets = qs_run(&*session, &qs_status_sql(), timeout).await?;
    parse_qs_status(&sets)
}

/// Enable (or disable — OFF discards the collected data) Query Store for the
/// database, then report the new status.
#[tauri::command]
pub async fn query_store_set_enabled(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    enabled: bool,
) -> Result<QsStatus, String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database.clone()).await?;
    let db = database
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "query store needs a database to enable".to_owned())?;
    qs_run(&*session, &qs_set_enabled_sql(db, enabled), timeout).await?;
    let sets = qs_run(&*session, &qs_status_sql(), timeout).await?;
    parse_qs_status(&sets)
}

/// Top resource queries (worst total duration first). `top` clamps to 1..=500.
#[tauri::command]
pub async fn query_store_top_queries(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    top: Option<i64>,
) -> Result<Vec<QsQueryStat>, String> {
    let top = top.unwrap_or(25).clamp(1, 500) as usize;
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sets = qs_run(&*session, &qs_top_queries_sql(top), timeout).await?;
    parse_qs_query_stats(&sets)
}

/// Queries whose latest interval average is at least `threshold` times their
/// baseline (average of all earlier intervals). Detection is computed in the
/// backend (pure, unit-tested) — the SQL only ships per-interval aggregates.
#[tauri::command]
pub async fn query_store_regressions(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    threshold: Option<f64>,
) -> Result<Vec<QsRegression>, String> {
    let threshold = threshold.unwrap_or(1.5);
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sets = qs_run(&*session, &qs_interval_stats_sql(), timeout).await?;
    let intervals = parse_qs_interval_stats(&sets)?;
    Ok(regressions(&intervals, threshold))
}

/// Plan rows: one query's plans (`query_id`), only the forced ones
/// (`forced_only`), or everything.
#[tauri::command]
pub async fn query_store_plans(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    query_id: Option<i64>,
    forced_only: Option<bool>,
) -> Result<Vec<QsPlan>, String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sets = qs_run(
        &*session,
        &qs_plans_sql(query_id, forced_only.unwrap_or(false)),
        timeout,
    )
    .await?;
    parse_qs_plans(&sets)
}

/// Force one plan (sp_query_store_force_plan — query_id first, 2025
/// signature). The frontend refreshes the plan list afterwards.
#[tauri::command]
pub async fn query_store_force_plan(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    query_id: i64,
    plan_id: i64,
) -> Result<(), String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    qs_run(&*session, &qs_force_sql(query_id, plan_id, false), timeout).await?;
    Ok(())
}

/// Unforce a previously forced plan.
#[tauri::command]
pub async fn query_store_unforce_plan(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    query_id: i64,
    plan_id: i64,
) -> Result<(), String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    qs_run(&*session, &qs_force_sql(query_id, plan_id, true), timeout).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// R2.5: Index management (issue #15) — per-table index list with usage stats,
// create / edit (drop+recreate) / rebuild / reorganize / drop. MSSQL-only
// catalog views; [`crate::indexes`] owns the SQL shapes and parsers. Same
// session + timeout discipline as Query Store (qs_open/qs_run).
// ---------------------------------------------------------------------------

/// Every named index in the target database: metadata, definition (key/include
/// columns, filter, fill factor) and usage stats (seeks/scans/lookups/updates).
#[tauri::command]
pub async fn indexes_list(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
) -> Result<Vec<IxInfo>, String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sets = qs_run(&*session, &ix_list_sql(), timeout).await?;
    parse_ix_list(&sets)
}

/// Create one index (optional unique / include / filter / fill factor).
#[tauri::command]
pub async fn indexes_create(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    req: IxCreateReq,
) -> Result<(), String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sql = ix_create_sql(&req)?;
    qs_run(&*session, &sql, timeout).await?;
    Ok(())
}

/// Edit = drop the old index and recreate it in one batch (ALTER INDEX cannot
/// change the key columns, so the panel prefills the create form and swaps).
#[tauri::command]
pub async fn indexes_edit(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    old_name: String,
    req: IxCreateReq,
) -> Result<(), String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sql = ix_edit_sql(&old_name, &req)?;
    qs_run(&*session, &sql, timeout).await?;
    Ok(())
}

/// Full offline rebuild; the optional fill factor overrides the stored one for
/// this run only.
// Tauri injects the three `State` resources plus the command's own arguments,
// so the count is dictated by the signature, not by us.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn indexes_rebuild(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    table: String,
    index: String,
    fill_factor: Option<i64>,
) -> Result<(), String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sql = ix_rebuild_sql(&table, &index, fill_factor)?;
    qs_run(&*session, &sql, timeout).await?;
    Ok(())
}

/// Leaf-level compaction. No fill factor (2025 REORGANIZE only accepts
/// LOB_COMPACTION), so the stored fill factor simply stays.
#[tauri::command]
pub async fn indexes_reorganize(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    table: String,
    index: String,
) -> Result<(), String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sql = ix_reorganize_sql(&table, &index)?;
    qs_run(&*session, &sql, timeout).await?;
    Ok(())
}

/// Drop one index.
#[tauri::command]
pub async fn indexes_drop(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    table: String,
    index: String,
) -> Result<(), String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sql = ix_drop_sql(&table, &index)?;
    qs_run(&*session, &sql, timeout).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// R2.6: Statistics management (issue #16) — per-table statistics list with
// DMV history (rows / steps / modification counter), create (optionally
// filtered / sampled), update (fullscan / sample / NORECOMPUTE toggle) and
// drop. [`crate::stats`] owns the SQL shapes and parsers.
// ---------------------------------------------------------------------------

/// Every statistic in the target database: metadata, statistic columns and
/// the `sys.dm_db_stats_properties` history counters.
#[tauri::command]
pub async fn stats_list(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
) -> Result<Vec<StatsInfo>, String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sets = qs_run(&*session, &stats_list_sql(), timeout).await?;
    parse_stats_list(&sets)
}

/// Create one statistic on a table (optional WHERE filter, FULLSCAN or
/// SAMPLE n PERCENT).
#[tauri::command]
pub async fn stats_create(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    req: StatsCreateReq,
) -> Result<(), String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sql = stats_create_sql(&req)?;
    qs_run(&*session, &sql, timeout).await?;
    Ok(())
}

/// Refresh one statistic: fullscan / sample sampling, plus the NORECOMPUTE
/// flag toggle (set with `WITH NORECOMPUTE`; cleared by a plain update).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn stats_update(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    table: String,
    stats: String,
    req: StatsUpdateReq,
) -> Result<(), String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sql = stats_update_sql(&table, &stats, &req)?;
    qs_run(&*session, &sql, timeout).await?;
    Ok(())
}

/// Drop one (standalone) statistic. Statistics named after an index fail
/// server-side with Msg 3739 and surface as-is.
#[tauri::command]
pub async fn stats_drop(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    table: String,
    stats: String,
) -> Result<(), String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sql = stats_drop_sql(&table, &stats)?;
    qs_run(&*session, &sql, timeout).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// R2.7: Database tuning advisor (issue #17) — missing-index suggestions from
// the sys.dm_db_missing_index_* DMVs plus the apply-suggestion workflow: each
// suggestion maps to a CREATE INDEX (equality columns lead the key, inequality
// follows, included becomes INCLUDE).
// ---------------------------------------------------------------------------

/// Every missing-index suggestion in the target database, ranked by expected
/// impact (avg_user_impact desc) — the SSMS Database Optimization ranking.
#[tauri::command]
pub async fn tuning_list(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
) -> Result<Vec<TuningSuggestion>, String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sets = qs_run(&*session, &tuning_list_sql(), timeout).await?;
    parse_tuning_list(&sets)
}

/// Apply one suggestion: create the index it recommends. The DMV carries no
/// uniqueness flag, so the index is always non-unique; name collisions surface
/// as-is from the server.
#[tauri::command]
pub async fn tuning_apply(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    database: Option<String>,
    req: TuningApplyReq,
) -> Result<(), String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, database).await?;
    let sql = tuning_apply_sql(&req)?;
    qs_run(&*session, &sql, timeout).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// R2.8: Active session monitor (issue #18) — sp_whoisactive-style list from
// sys.dm_exec_sessions LEFT JOIN sys.dm_exec_requests (sleeping sessions
// included), plus the KILL workflow. Server-wide: no database scoping.
// ---------------------------------------------------------------------------

/// Every user session on the server with its request metrics (blocker, wait,
/// CPU/IO) — the sp_whoisactive list. Needs VIEW SERVER STATE on the login.
#[tauri::command]
pub async fn sessions_list(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
) -> Result<Vec<SessionRow>, String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, None).await?;
    let sets = qs_run(&*session, &sessions_list_sql(), timeout).await?;
    parse_sessions_list(&sets)
}

/// KILL one session (server message — e.g. "cannot kill process id itself" —
/// surfaces as-is from the server).
#[tauri::command]
pub async fn sessions_kill(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    session_id: i64,
) -> Result<(), String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, None).await?;
    let sql = sessions_kill_sql(session_id)?;
    qs_run(&*session, &sql, timeout).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// R2.10: Slow queries from the plan cache (issue #20) — top-N statements by
// total elapsed time (sys.dm_exec_query_stats CROSS APPLY dm_exec_sql_text)
// plus the cached-plan drill-down (dm_exec_query_plan) into the plan viewer.
// Server-scoped: the DMV carries no database attribution.
// ---------------------------------------------------------------------------

/// The top-N cached statements ranked by total elapsed time. `top_n` is
/// clamped server-side (1..=500; None = the default of 100).
#[tauri::command]
pub async fn slow_queries_list(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    top_n: Option<i64>,
) -> Result<Vec<SlowQueryRow>, String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, None).await?;
    let sql = slow_queries_list_sql(top_n.unwrap_or(SLOW_QUERIES_DEFAULT_TOP));
    let sets = qs_run(&*session, &sql, timeout).await?;
    parse_slow_queries(&sets)
}

/// The cached plan XML for one query hash (lowercase hex, optional `0x`
/// prefix — the string wire keeps all 8 bytes, issue #71), parsed into the
/// plan forest the plan viewer renders (several plans may share a hash — they
/// all come back). A malformed hash surfaces as an error.
#[tauri::command]
pub async fn slow_queries_plan(
    storage: State<'_, Storage>,
    drivers: State<'_, DriverRegistry>,
    pool: State<'_, EditorPool>,
    connection_id: String,
    query_hash: String,
) -> Result<Vec<PlanNode>, String> {
    let (session, timeout) = qs_open(storage, drivers, pool, connection_id, None).await?;
    let sql = slow_queries_plan_sql(&query_hash)?;
    let sets = qs_run(&*session, &sql, timeout).await?;
    crate::plan::plan_roots_from_rowsets(&sets)
}

/// Record one editor run's batches into query history (M8 Stage A). Best
/// effort: a history failure never breaks the run. Honors `history.enabled`
/// (default on; `false` records nothing) and prunes to `history.cap`
/// (default 500, minimum 1) after recording.
fn record_history(
    storage: &Storage,
    connection_id: &str,
    database: Option<&str>,
    outcome: &RunOutcome,
) {
    let enabled = storage
        .setting_get("history.enabled")
        .ok()
        .flatten()
        .and_then(|v| v.as_bool())
        != Some(false);
    if !enabled {
        return;
    }
    let cap = storage
        .setting_get("history.cap")
        .ok()
        .flatten()
        .and_then(|v| v.as_i64())
        .unwrap_or(500)
        .max(1);
    let started_at = std::time::UNIX_EPOCH.elapsed().unwrap_or_default().as_secs() as i64;
    for batch in &outcome.outcomes {
        if batch.sql.trim().is_empty() {
            continue;
        }
        let status = match batch.status {
            BatchStatus::Ok => "ok",
            BatchStatus::Error => "error",
            BatchStatus::Cancelled => "cancelled",
        };
        let _ = storage.history_add(&HistoryEntry {
            connection_id: connection_id.to_string(),
            database: database.map(str::to_string),
            sql: batch.sql.clone(),
            started_at,
            duration_ms: batch.duration_ms as i64,
            row_count: batch.row_count as i64,
            status: status.to_string(),
        });
    }
    let _ = storage.history_prune(cap);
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

/// Fix #15: sort one stored result set by a column (header click). Display-only
/// in-memory reorder — the query itself is untouched. Returns the row count.
#[tauri::command]
pub fn result_sort(
    results: State<'_, ResultStore>,
    result_id: String,
    column: String,
    direction: crate::driver::types::SortDirection,
) -> Result<usize, String> {
    let id =
        Uuid::parse_str(&result_id).map_err(|e| format!("invalid result id '{result_id}': {e}"))?;
    results
        .sort_result(id, &column, direction)
        .map_err(crate::editor::err)
}

/// Fix #15: restore a sorted result set's original row order (sort cycle's
/// third step). Idempotent for never-sorted sets. Returns the row count.
#[tauri::command]
pub fn result_unsort(
    results: State<'_, ResultStore>,
    result_id: String,
) -> Result<usize, String> {
    let id =
        Uuid::parse_str(&result_id).map_err(|e| format!("invalid result id '{result_id}': {e}"))?;
    results.unsort_result(id).map_err(crate::editor::err)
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
    export_result_csv(&results, &result_id, &path, opts)
}

/// The export body, split from the command wrapper so tests can drive it with
/// a plain `&ResultStore` (the truncate-before-validate ordering matters).
pub fn export_result_csv(
    results: &ResultStore,
    result_id: &str,
    path: &str,
    opts: Option<CsvOptions>,
) -> Result<usize, String> {
    let id =
        Uuid::parse_str(result_id).map_err(|e| format!("invalid result id '{result_id}': {e}"))?;
    let opts = opts.unwrap_or_default();

    // Stream in chunks: each query_page clones at most CHUNK rows, writes them,
    // and the clone is dropped before the next page. Stops when a page comes
    // back empty (offset at/after the end). The FIRST page is fetched before
    // the target file is created: an invalid or evicted result id (the store
    // evicts whole connections at MAX_RUNS_PER_CONNECTION) must not truncate
    // an existing export — the error returns before the file is touched.
    const CHUNK: i64 = 20_000;
    let mut offset: i64 = 0;
    let mut written = 0usize;
    let mut page = results.query_page(id, offset, CHUNK).map_err(crate::editor::err)?;
    let file = std::fs::File::create(path).map_err(|e| format!("cannot create '{path}': {e}"))?;
    let mut writer = std::io::BufWriter::new(file);
    loop {
        if page.rows.is_empty() {
            break;
        }
        write_csv(&mut writer, &page.columns, &page.rows, &opts)
            .map_err(|e| format!("CSV write failed: {e}"))?;
        written += page.rows.len();
        offset += page.rows.len() as i64;
        page = results.query_page(id, offset, CHUNK).map_err(crate::editor::err)?;
    }

    writer
        .flush()
        .map_err(|e| format!("CSV flush failed: {e}"))?;
    Ok(written)
}

// ---------------------------------------------------------------------------
// R1.4: file output mode — export straight into the app data directory
// ---------------------------------------------------------------------------

/// What a file-mode export produced: the written path + row count, surfaced
/// as Messages lines by the frontend.
#[derive(Debug, Serialize)]
pub struct AppDataExport {
    pub path: String,
    pub rows: usize,
}

/// UTC timestamp for export file names (`YYYYMMDD-HHMMSS`), computed from raw
/// epoch seconds — pure and testable without a clock dependency. Uses the
/// days-since-civil-epoch algorithm (Hinnant); valid for every non-negative
/// input and for negative ones too (pre-1970, only used by tests).
pub fn utc_file_stamp(epoch_secs: i64) -> String {
    let days = epoch_secs.div_euclid(86_400);
    let secs = epoch_secs.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    format!(
        "{y:04}{m:02}{d:02}-{:02}{:02}{:02}",
        secs / 3600,
        (secs / 60) % 60,
        secs % 60
    )
}

/// Civil date (year, month, day — all 1-based) from days since 1970-01-01.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097; // [0, 146097)
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    (if m <= 2 { y + 1 } else { y }, m as u32, d as u32)
}

fn now_epoch_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

/// Export one stored result set as CSV into `<out_dir>/results/` under a
/// timestamped, set-numbered name — the file output mode (no save dialog).
/// The name stays unique even when two exports of the same set land in the
/// same second (`-2`, `-3`, … suffixes). Validate-before-create ordering is
/// inherited from [`export_result_csv`]: an unknown result id fails before
/// anything is written.
pub fn export_result_to_app_data(
    results: &ResultStore,
    result_id: &str,
    set_number: u32,
    opts: Option<CsvOptions>,
    out_dir: &std::path::Path,
) -> Result<AppDataExport, String> {
    let id =
        Uuid::parse_str(result_id).map_err(|e| format!("invalid result id '{result_id}': {e}"))?;
    let dir = out_dir.join("results");
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("cannot create '{}': {e}", dir.display()))?;
    let stamp = utc_file_stamp(now_epoch_secs());
    let mut path = dir.join(format!("{stamp}-set{set_number}.csv"));
    let mut suffix = 2u32;
    while path.exists() {
        path = dir.join(format!("{stamp}-set{set_number}-{suffix}.csv"));
        suffix += 1;
    }
    let p = path_str(&path)?;
    let rows = export_result_csv(results, &id.to_string(), &p, opts)?;
    Ok(AppDataExport {
        path: path.to_string_lossy().into_owned(),
        rows,
    })
}

fn path_str(path: &std::path::Path) -> Result<String, String> {
    path.to_str()
        .map(str::to_string)
        .ok_or_else(|| format!("path is not valid unicode: {}", path.display()))
}

/// R1.4 file output mode: write one result set to
/// `<app data>/results/<timestamp>-set<N>.csv` and report the path + rows.
#[tauri::command]
pub fn result_export_app_data(
    app: AppHandle,
    results: State<'_, ResultStore>,
    result_id: String,
    set_number: u32,
    opts: Option<CsvOptions>,
) -> Result<AppDataExport, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("cannot resolve app data dir: {e}"))?;
    export_result_to_app_data(&results, &result_id, set_number, opts, &dir)
}

// ---------------------------------------------------------------------------
// CSV import (M7 Stage B)
// ---------------------------------------------------------------------------

/// One CSV-column -> table-column mapping decision from the wizard's step 2.
/// Unmapped CSV columns are simply absent; duplicate `csv_index` entries are
/// superseded by their last occurrence.
#[derive(Debug, Clone, serde::Deserialize)]
pub struct ImportColumnMap {
    /// 0-based index of the CSV column in the file.
    pub csv_index: usize,
    /// Target table column name (validated by the engine on save).
    pub column: String,
}

/// Final report of one import run (m7-import-export.md task 2).
#[derive(Debug, Clone, Serialize)]
pub struct ImportReport {
    /// Rows committed to the table.
    pub inserted: usize,
    /// Rows in failed batches (committed count excludes them).
    pub failed: usize,
    pub batches_committed: usize,
    pub batches_failed: usize,
    /// True when a cancel stopped the run mid-file.
    pub cancelled: bool,
    pub elapsed_ms: u64,
    /// First few batch error texts (capped at 5) for the report dialog.
    pub errors: Vec<String>,
}

/// Progress event (`import-progress`), emitted after each committed/failed
/// batch. The frontend learns the `import_id` from the first one and can
/// cancel mid-run via `import_cancel`.
#[derive(Debug, Clone, Serialize)]
pub struct ImportProgress {
    pub import_id: Uuid,
    pub connection_id: String,
    /// Data rows processed so far (committed + failed).
    pub rows_done: usize,
    /// Estimated total data rows (records minus header rows).
    pub total_rows: usize,
    /// 0-based batch index.
    pub batch: usize,
    pub elapsed_ms: u64,
    pub eta_ms: u64,
}

/// Read + decode + sniff + preview one CSV file. Pure filesystem + parse: no
/// database, no state. `opts.delimiter: None` sniffs. Returns the step-2
/// payload (header, per-column guesses, 50-row sample, total row count).
#[tauri::command]
pub fn import_preview(path: String, opts: Option<ImportOptions>) -> Result<ImportPreview, String> {
    let opts = opts.unwrap_or_default();
    let bytes = std::fs::read(&path).map_err(|e| format!("cannot read '{path}': {e}"))?;
    let text = decode_input(&bytes, opts.encoding);
    Ok(preview(&text, &opts))
}

/// Signal one in-flight import to cancel. Unknown or already-finished ids are
/// an error (the frontend treats it as "already done"). Same registry as
/// [`editor_cancel`] — one `RunRegistry`, two event families.
#[tauri::command]
pub fn import_cancel(runs: State<'_, RunRegistry>, import_id: String) -> Result<(), String> {
    let id =
        Uuid::parse_str(&import_id).map_err(|e| format!("invalid import id '{import_id}': {e}"))?;
    if runs.cancel(id) {
        Ok(())
    } else {
        Err(format!(
            "no import '{import_id}' in flight (unknown or already finished)"
        ))
    }
}

/// Execute the import (m7-import-export.md task 2): parse the CSV, map each
/// row onto the target table through `mapping`, and insert in chunks through
/// the proven M4 `grid_save` mega-batch path (one transaction per batch;
/// every value binds as a text parameter — the grid's own convention — so SQL
/// Server's implicit conversion does the type work). Chunk size is capped by
/// the TDS 2100-parameter limit. Progress events carry an ETA; a cancel stops
/// between batches; a failed batch aborts the run when `rollback_on_error`
/// (default) and is skipped otherwise. Returns the report.
// Tauri injects the `AppHandle` plus one `State` per managed resource, so the
// argument count is dictated by the command signature, not by us.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn import_execute(
    app: AppHandle,
    storage: State<'_, Storage>,
    registry: State<'_, DriverRegistry>,
    pool: State<'_, SessionPool>,
    runs: State<'_, RunRegistry>,
    id: String,
    node: String,
    path: String,
    opts: Option<ImportOptions>,
    mapping: Vec<ImportColumnMap>,
) -> Result<ImportReport, String> {
    import_execute_inner(
        &storage,
        &registry,
        &pool,
        &runs,
        &id,
        &node,
        &path,
        opts,
        mapping,
        &|progress: &ImportProgress| {
            let _ = app.emit("import-progress", progress);
        },
    )
    .await
}

/// The import body, split from the command wrapper so tests can drive it with
/// plain references and a recording progress closure (no AppHandle required).
// The allow is a macro false positive: the `aborted` write happens inside the
// flush_batch expansion and the read inside another expansion, which the
// unused-assignment pass cannot connect.
#[allow(unused_assignments)]
#[allow(clippy::too_many_arguments)]
async fn import_execute_inner(
    storage: &Storage,
    registry: &DriverRegistry,
    pool: &SessionPool,
    runs: &RunRegistry,
    id: &str,
    node: &str,
    path: &str,
    opts: Option<ImportOptions>,
    mapping: Vec<ImportColumnMap>,
    on_progress: &(dyn Fn(&ImportProgress) + Send + Sync),
) -> Result<ImportReport, String> {
    let opts = opts.unwrap_or_default();
    if mapping.is_empty() {
        return Err("no columns mapped — nothing to import".into());
    }
    // target_by_index[i] = Some(table column) for mapped CSV columns; last
    // duplicate wins (same convention as the grid's duplicate-cell handling).
    let mut target_by_index: Vec<Option<String>> = Vec::new();
    for m in &mapping {
        while target_by_index.len() <= m.csv_index {
            target_by_index.push(None);
        }
        target_by_index[m.csv_index] = Some(m.column.clone());
    }
    let mapped_cols = target_by_index.iter().filter(|c| c.is_some()).count();

    let config = storage.connection_config(id).map_err(err)?;
    config.validate().map_err(|errs| errs.join("; "))?;
    let driver = registry
        .get(config.engine())
        .ok_or_else(|| format!("unknown engine '{}'", config.engine()))?;
    let session = pool
        .open(driver, id, &config)
        .await
        .map_err(crate::editor::err)?;

    let bytes = std::fs::read(path).map_err(|e| format!("cannot read '{path}': {e}"))?;
    let text = decode_input(&bytes, opts.encoding);
    let quote = opts.quote.chars().next().unwrap_or('"');
    let delim = match opts.delimiter.as_deref().and_then(|d| d.chars().next()) {
        Some(d) => d,
        None => crate::editor::importcsv::sniff_delimiter(&text, quote),
    };

    let (import_id, cancel_rx) = runs.new_run();
    let started = std::time::Instant::now();
    let mut report = ImportReport {
        inserted: 0,
        failed: 0,
        batches_committed: 0,
        batches_failed: 0,
        cancelled: false,
        elapsed_ms: 0,
        errors: Vec::new(),
    };
    // Total count for the ETA (records minus header rows). Blank rows are
    // skipped at insert time, so this is an estimate — documented.
    let total_rows = crate::editor::importcsv::records_iter(&text, delim, quote)
        .count()
        .saturating_sub(opts.header_rows as usize);
    let chunk_size = chunk_rows(opts.batch_size, mapped_cols);

    let mut chunk: Vec<GridChange> = Vec::new();
    let mut batch = 0usize;
    let mut done = 0usize;
    // Set when the engine times out: the session is desynced, so the run ends
    // after the current batch. A bool instead of a numeric sentinel — an
    // earlier `usize::MAX` marker overflowed on the unconditional `batch += 1`
    // that follows every flush (debug panic, release wrap-around defeating the
    // loop guard and letting batches stream through the closed session).
    let mut aborted = false;

    // One batch: grid_save in its own transaction; fold the outcome into the
    // report. A Timeout discards the pooled session (M0 policy) and ends the
    // run — the session is desynced and unusable either way.
    macro_rules! flush_batch {
        () => {
            if !chunk.is_empty() {
                let rows_in_batch = chunk.len();
                let changes = std::mem::take(&mut chunk);
                match session.grid_save(NodeId::new(node.to_owned()), changes, false).await {
                    Ok(res) if res.committed => {
                        report.inserted += rows_in_batch;
                        report.batches_committed += 1;
                    }
                    Ok(_) => {
                        // Insert-only changes never conflict in practice; a
                        // non-committed result still counts as a failed batch.
                        report.failed += rows_in_batch;
                        report.batches_failed += 1;
                        push_error(&mut report, "batch rolled back by the engine");
                    }
                    Err(e) => {
                        report.failed += rows_in_batch;
                        report.batches_failed += 1;
                        let timed_out = matches!(e, DriverError::Timeout { .. });
                        push_error(&mut report, &crate::editor::err(e));
                        if timed_out {
                            pool.close(&id).await;
                            aborted = true;
                            report.cancelled = true;
                        }
                    }
                }
                chunk.clear();
                batch += 1;
                done += rows_in_batch;
                on_progress(&ImportProgress {
                    import_id,
                    connection_id: id.to_owned(),
                    rows_done: done,
                    total_rows,
                    batch: batch - 1,
                    elapsed_ms: started.elapsed().as_millis() as u64,
                    eta_ms: eta_ms(
                        done,
                        total_rows.saturating_sub(done),
                        started.elapsed().as_millis() as u64,
                    ),
                });
            }
        };
    }

    for record in
        crate::editor::importcsv::records_iter(&text, delim, quote).skip(opts.header_rows as usize)
    {
        if aborted || *cancel_rx.borrow() {
            report.cancelled = true;
            break;
        }
        // Blank line (every field NULL) — skipped, never counted as a row.
        if record.iter().all(Option::is_none) {
            continue;
        }
        let mut cells: Vec<(String, serde_json::Value)> = Vec::new();
        for (i, field) in record.iter().enumerate() {
            if let Some(column) = target_by_index.get(i).and_then(|c| c.as_ref()) {
                cells.push((column.clone(), field_to_value(field, &opts.null_repr)));
            }
        }
        if cells.is_empty() {
            continue; // nothing mapped for this row
        }
        chunk.push(GridChange::Insert { cells });
        if chunk.len() >= chunk_size {
            flush_batch!();
            if opts.rollback_on_error && report.batches_failed > 0 {
                break;
            }
        }
    }
    if !aborted {
        flush_batch!();
    }

    runs.finish(import_id);
    report.elapsed_ms = started.elapsed().as_millis() as u64;
    Ok(report)
}

/// Keep the first 5 batch errors — the report dialog summarizes, the engine
/// log has the rest.
fn push_error(report: &mut ImportReport, text: &str) {
    if report.errors.len() < 5 {
        report.errors.push(text.to_owned());
    }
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
#[allow(clippy::too_many_arguments)]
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

// ---------------------------------------------------------------------------
// Query history & snippets (M8 Stage A)
// ---------------------------------------------------------------------------

/// Newest-first history page; blank connection/search filters are ignored,
/// `limit` defaults to 200 and is capped at 5000.
#[tauri::command]
pub fn history_list(
    storage: State<'_, Storage>,
    connection_id: Option<String>,
    search: Option<String>,
    limit: Option<i64>,
) -> Result<Vec<HistoryRecord>, String> {
    storage
        .history_list(
            connection_id.as_deref(),
            search.as_deref(),
            limit.unwrap_or(0),
        )
        .map_err(err)
}

#[tauri::command]
pub fn history_delete(storage: State<'_, Storage>, id: i64) -> Result<(), String> {
    storage.history_delete(id).map_err(err)
}

#[tauri::command]
pub fn history_clear(
    storage: State<'_, Storage>,
    connection_id: Option<String>,
) -> Result<u64, String> {
    storage.history_clear(connection_id.as_deref()).map_err(err)
}

// ---------------------------------------------------------------------------
// Query log (M8 Stage C) — persisted ring buffer (GUI fix #13)
// ---------------------------------------------------------------------------

/// Newest-first page of the query log. `category` filters by wire tag
/// (`editor` / `grid` / `internal`; an UNKNOWN tag matches nothing),
/// `search` is a case-insensitive substring over the statement text. `limit`
/// defaults to 200; 0 means "everything held".
#[tauri::command]
pub fn query_log_list(
    category: Option<String>,
    search: Option<String>,
    limit: Option<u64>,
) -> Vec<crate::querylog::LogEntry> {
    crate::querylog::list(category.as_deref(), search.as_deref(), limit.unwrap_or(200))
}

/// Drop every log entry; returns how many were removed. The log is persisted
/// to the app's SQLite store, so clearing empties the table too.
#[tauri::command]
pub fn query_log_clear() -> u64 {
    crate::querylog::clear()
}

#[tauri::command]
pub fn snippets_list(storage: State<'_, Storage>) -> Result<Vec<Snippet>, String> {
    storage.snippets_list().map_err(err)
}

#[tauri::command]
pub fn snippet_save(
    storage: State<'_, Storage>,
    request: SaveSnippetRequest,
) -> Result<Snippet, String> {
    storage.snippet_save(&request).map_err(err)
}

#[tauri::command]
pub fn snippet_delete(storage: State<'_, Storage>, id: String) -> Result<(), String> {
    storage.snippet_delete(&id).map_err(err)
}

/// M8 Stage B: write every snippet as a pretty-printed JSON array to `path`
/// (export = full snapshot, readable by hand and by `snippets_import`).
/// Returns the number of snippets exported.
fn export_snippets_to(storage: &Storage, path: &str) -> Result<u64, String> {
    let snippets = storage.snippets_list().map_err(err)?;
    let json = serde_json::to_string_pretty(&snippets).map_err(|e| e.to_string())?;
    std::fs::write(path, json).map_err(|e| e.to_string())?;
    Ok(snippets.len() as u64)
}

/// M8 Stage B: read a JSON array of snippets from `path` and create them as
/// NEW rows (imported ids are dropped, so importing never overwrites local
/// snippets). Returns the number of snippets imported.
fn import_snippets_from(storage: &Storage, path: &str) -> Result<u64, String> {
    let json = std::fs::read_to_string(path).map_err(|e| e.to_string())?;
    let parsed: Vec<SaveSnippetRequest> = serde_json::from_str(&json).map_err(|e| e.to_string())?;
    let mut count = 0u64;
    for mut request in parsed {
        request.id = None; // always create fresh rows on import
        storage.snippet_save(&request).map_err(err)?;
        count += 1;
    }
    Ok(count)
}

#[tauri::command]
pub fn snippets_export(storage: State<'_, Storage>, path: String) -> Result<u64, String> {
    export_snippets_to(&storage, &path)
}

#[tauri::command]
pub fn snippets_import(storage: State<'_, Storage>, path: String) -> Result<u64, String> {
    import_snippets_from(&storage, &path)
}

// --- SSMS parity: File > Open / Save file (.sql round-trip) -------------------

/// Read a text file (SQL script) from disk. Backs File > Open: the frontend
/// picks the path via the native open dialog, then loads the text into a new
/// editor tab. Errors carry the path so the UI can name the failed file.
#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    std::fs::read_to_string(&path).map_err(|e| format!("{path}: {e}"))
}

/// Write a text file (SQL script) to disk, creating or overwriting it. Backs
/// File > Save file. The parent directory must already exist (the save dialog
/// always proposes a path inside an existing directory).
#[tauri::command]
pub fn write_text_file(path: String, contents: String) -> Result<(), String> {
    std::fs::write(&path, contents).map_err(|e| format!("{path}: {e}"))
}

/// Fix #34: whether a path exists on disk (files and directories). Backs the
/// overwrite confirmation before File > Save file clobbers a remembered path.
#[tauri::command]
pub fn file_exists(path: String) -> bool {
    std::path::Path::new(&path).exists()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::driver::{MssqlTls, RowSet, Transport};
    use crate::editor::runner::BatchOutcome;
    use serde_json::json;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU32, Ordering};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new(tag: &str) -> Self {
            static COUNTER: AtomicU32 = AtomicU32::new(0);
            let n = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path =
                std::env::temp_dir().join(format!("navicator-cmd-{tag}-{}-{n}", std::process::id()));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn outcome(batches: Vec<(&str, BatchStatus)>) -> RunOutcome {
        RunOutcome {
            outcomes: batches
                .into_iter()
                .enumerate()
                .map(|(index, (sql, status))| BatchOutcome {
                    index,
                    sql: sql.into(),
                    status,
                    error: None,
                    duration_ms: 5,
                    row_count: 2,
                    result_ids: Vec::new(),
                    message: None,
                    stats: None,
                })
                .collect(),
            connection_discarded: false,
        }
    }

    #[test]
    fn record_history_stores_every_batch_with_status() {
        let dir = TempDir::new("record-history");
        let storage = Storage::open(&dir.0).expect("open");
        record_history(
            &storage,
            "c1",
            Some("TestDb"),
            &outcome(vec![
                ("SELECT 1", BatchStatus::Ok),
                ("SELECT 2", BatchStatus::Error),
                ("   ", BatchStatus::Ok), // blank batch is skipped
            ]),
        );
        let list = storage.history_list(None, None, 0).expect("list");
        assert_eq!(list.len(), 2, "blank batch not recorded");
        assert_eq!(list[0].status, "error", "newest first");
        assert_eq!(list[1].status, "ok");
        assert_eq!(list[0].connection_id, "c1");
        assert_eq!(list[0].database.as_deref(), Some("TestDb"));
        assert_eq!(list[0].duration_ms, 5);
        assert_eq!(list[0].row_count, 2);
    }

    #[test]
    fn record_history_honors_enabled_and_cap() {
        let dir = TempDir::new("record-history-settings");
        let storage = Storage::open(&dir.0).expect("open");

        // Explicit off records nothing.
        storage.setting_set("history.enabled", &json!(false)).expect("set");
        record_history(&storage, "c1", None, &outcome(vec![("SELECT 1", BatchStatus::Ok)]));
        assert!(storage.history_list(None, None, 0).expect("list").is_empty());

        // Explicit on records again.
        storage.setting_set("history.enabled", &json!(true)).expect("set");
        record_history(&storage, "c1", None, &outcome(vec![("SELECT 1", BatchStatus::Ok)]));
        assert_eq!(storage.history_list(None, None, 0).expect("list").len(), 1);

        // Cap prunes to the newest entry (two runs, cap 1).
        storage.setting_set("history.cap", &json!(1)).expect("set cap");
        record_history(&storage, "c1", None, &outcome(vec![("SELECT 2", BatchStatus::Ok)]));
        let list = storage.history_list(None, None, 0).expect("list");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].sql, "SELECT 2");
    }

    fn save_snippet(storage: &Storage, title: &str, sql: &str, tags: Vec<String>) -> Snippet {
        storage
            .snippet_save(&SaveSnippetRequest {
                id: None,
                title: title.into(),
                sql: sql.into(),
                tags: Some(tags),
            })
            .expect("save snippet")
    }

    #[test]
    fn snippets_export_import_round_trip_creates_fresh_rows() {
        let dir = TempDir::new("snippets-roundtrip");
        let source = Storage::open(&dir.0).expect("open source");
        let a = save_snippet(&source, "Alpha", "SELECT 1", vec!["x".into()]);
        let b = save_snippet(&source, "Beta", "SELECT 2", Vec::new());

        let file = dir.0.join("snippets.json");
        let path = file.to_str().expect("utf-8 path");
        assert_eq!(export_snippets_to(&source, path).expect("export"), 2);

        // The file is a hand-readable JSON array of the stored snippets.
        let on_disk: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).expect("read")).expect("json");
        assert_eq!(on_disk.as_array().expect("array").len(), 2);

        // Import into a FRESH database: ids are dropped, rows are new.
        let target = Storage::open(&dir.0.join("target")).expect("open target");
        assert_eq!(import_snippets_from(&target, path).expect("import"), 2);
        let imported = target.snippets_list().expect("list");
        assert_eq!(imported.len(), 2);
        assert!(imported.iter().all(|s| s.id != a.id && s.id != b.id));
        assert_eq!(imported.iter().filter(|s| s.title == "Alpha").count(), 1);
        assert_eq!(imported.iter().find(|s| s.title == "Alpha").expect("alpha").tags, vec!["x"]);
        assert!(imported.iter().find(|s| s.title == "Beta").expect("beta").tags.is_empty());
    }

    #[test]
    fn snippets_import_into_the_same_database_duplicates_not_overwrites() {
        let dir = TempDir::new("snippets-duplicate");
        let storage = Storage::open(&dir.0).expect("open");
        let original = save_snippet(&storage, "Same", "SELECT 9", Vec::new());

        let file = dir.0.join("out.json");
        let path = file.to_str().expect("utf-8 path");
        export_snippets_to(&storage, path).expect("export");
        assert_eq!(import_snippets_from(&storage, path).expect("import"), 1);

        let list = storage.snippets_list().expect("list");
        assert_eq!(list.len(), 2, "import must create a second row");
        assert!(list.iter().all(|s| s.title == "Same"));
        assert!(list.iter().any(|s| s.id == original.id), "original untouched");
    }

    #[test]
    fn snippets_export_of_an_empty_library_is_an_empty_array() {
        let dir = TempDir::new("snippets-empty");
        let storage = Storage::open(&dir.0).expect("open");
        let file = dir.0.join("empty.json");
        let path = file.to_str().expect("utf-8 path");
        assert_eq!(export_snippets_to(&storage, path).expect("export"), 0);
        assert_eq!(
            std::fs::read_to_string(path).expect("read").trim(),
            "[]",
            "empty library exports as []"
        );
        assert_eq!(import_snippets_from(&storage, path).expect("import"), 0);
    }

    #[test]
    fn snippets_import_is_non_atomic_and_pins_the_partial_behavior() {
        let dir = TempDir::new("snippets-partial");
        let storage = Storage::open(&dir.0).expect("open");
        // First entry is valid, second has an empty title (backend-invalid).
        let file = dir.0.join("partial.json");
        std::fs::write(
            &file,
            r#"[{"id":"ignored","title":"Good","sql":"SELECT 1","tags":null},{"id":null,"title":"  ","sql":"x","tags":null}]"#,
        )
        .expect("write");
        let path = file.to_str().expect("utf-8 path");
        assert!(import_snippets_from(&storage, path).is_err());
        let list = storage.snippets_list().expect("list");
        assert_eq!(list.len(), 1, "entries before the failure stay committed");
        assert_eq!(list[0].title, "Good");
    }

    #[test]
    fn snippets_import_errors_on_missing_file_and_bad_json() {
        let dir = TempDir::new("snippets-bad");
        let storage = Storage::open(&dir.0).expect("open");

        let missing = dir.0.join("nope.json");
        assert!(import_snippets_from(&storage, missing.to_str().expect("path")).is_err());

        let bad = dir.0.join("bad.json");
        std::fs::write(&bad, "not json").expect("write");
        assert!(import_snippets_from(&storage, bad.to_str().expect("path")).is_err());

        // Wrong shape (object instead of array) is also rejected.
        let obj = dir.0.join("obj.json");
        std::fs::write(&obj, r#"{"title":"x"}"#).expect("write");
        assert!(import_snippets_from(&storage, obj.to_str().expect("path")).is_err());
    }

    // ------------------------------------------------------------------
    // result_export_csv — validate-before-truncate ordering
    // ------------------------------------------------------------------

    fn rowset(values: &[&str]) -> RowSet {
        RowSet {
            columns: vec![crate::driver::ColumnMeta {
                name: "c".into(),
                type_tag: "Intn".into(),
            }],
            rows: values
                .iter()
                .map(|v| vec![serde_json::Value::from(*v)])
                .collect(),
        }
    }

    #[test]
    fn export_csv_unknown_result_id_leaves_existing_file_untouched() {
        let dir = TempDir::new("export-unknown");
        let store = ResultStore::new();
        let path = dir.0.join("out.csv");
        std::fs::write(&path, b"OLD CONTENT").expect("seed file");
        let p = path.to_str().expect("path");

        // Well-formed uuid, not in the store (query_page errors).
        let err = export_result_csv(&store, "00000000-0000-0000-0000-000000000001", p, None)
            .expect_err("unknown id must fail");
        assert!(err.contains("no result set"), "driver error surfaces: {err}");
        assert_eq!(std::fs::read(&path).expect("read"), b"OLD CONTENT");

        // Malformed id fails the same way, file untouched.
        assert!(export_result_csv(&store, "not-a-uuid", p, None).is_err());
        assert_eq!(std::fs::read(&path).expect("read"), b"OLD CONTENT");
    }

    #[test]
    fn export_csv_writes_every_row_for_a_stored_result() {
        let dir = TempDir::new("export-known");
        let store = ResultStore::new();
        let ids = store.insert_run(
            "conn",
            Uuid::new_v4(),
            vec![rowset(&["1", "2", "3"])],
        );
        let path = dir.0.join("out.csv");
        let p = path.to_str().expect("path");
        assert_eq!(export_result_csv(&store, &ids[0].to_string(), p, None).expect("export"), 3);
        let text = std::fs::read_to_string(path).expect("read");
        assert!(text.lines().next() == Some("c"), "header written first: {text}");
        for v in ["1", "2", "3"] {
            assert!(text.contains(v), "row {v} missing: {text}");
        }
    }

    // ------------------------------------------------------------------
    // R1.4: utc_file_stamp + export_result_to_app_data (file output mode)
    // ------------------------------------------------------------------

    #[test]
    fn utc_file_stamp_formats_epoch_seconds_as_utc() {
        // Epoch itself, and a known civil date (2026-01-01T00:00:00Z is
        // 1767225600).
        assert_eq!(super::utc_file_stamp(0), "19700101-000000");
        assert_eq!(super::utc_file_stamp(1_767_225_600), "20260101-000000");
        // Sub-second precision is dropped; the time part wraps at midnight.
        assert_eq!(super::utc_file_stamp(86_399), "19700101-235959");
        assert_eq!(super::utc_file_stamp(86_400), "19700102-000000");
    }

    #[test]
    fn export_to_app_data_writes_timestamped_set_file() {
        let dir = TempDir::new("export-appdata");
        let store = ResultStore::new();
        let ids = store.insert_run("conn", Uuid::new_v4(), vec![rowset(&["7"])]);
        let out = super::export_result_to_app_data(
            &store,
            &ids[0].to_string(),
            2,
            None,
            &dir.0,
        )
        .expect("export");
        assert_eq!(out.rows, 1);
        let written = std::path::Path::new(&out.path);
        assert_eq!(written.parent(), Some(dir.0.join("results").as_path()));
        let name = written.file_name().expect("file name").to_string_lossy();
        let parts: Vec<&str> = name.split('-').collect();
        assert_eq!(parts.len(), 3, "stamp + set suffix: {name}");
        assert_eq!(parts[0].len(), 8, "date part: {name}");
        assert_eq!(parts[1].len(), 6, "time part: {name}");
        assert!(parts.iter().take(2).all(|p| p.chars().all(|c| c.is_ascii_digit())));
        assert_eq!(parts[2], "set2.csv", "set suffix: {name}");
        let text = std::fs::read_to_string(written).expect("read");
        assert!(text.contains('7'), "row missing: {text}");
    }

    #[test]
    fn export_to_app_data_unknown_id_fails_before_writing() {
        let dir = TempDir::new("export-appdata-unknown");
        let store = ResultStore::new();
        let err = super::export_result_to_app_data(
            &store,
            "00000000-0000-0000-0000-000000000001",
            1,
            None,
            &dir.0,
        )
        .expect_err("unknown id must fail");
        assert!(err.contains("no result set"), "driver error surfaces: {err}");
        // The results dir may exist, but nothing was written into it.
        let entries: Vec<_> = std::fs::read_dir(dir.0.join("results"))
            .map(|rd| rd.map(|e| e.unwrap()).collect())
            .unwrap_or_default();
        assert!(entries.is_empty(), "no files written: {entries:?}");
    }

    #[test]
    fn export_to_app_data_same_second_exports_get_unique_names() {
        let dir = TempDir::new("export-appdata-collision");
        let store = ResultStore::new();
        let ids = store.insert_run("conn", Uuid::new_v4(), vec![rowset(&["9"])]);
        let a = super::export_result_to_app_data(&store, &ids[0].to_string(), 1, None, &dir.0)
            .expect("first");
        let b = super::export_result_to_app_data(&store, &ids[0].to_string(), 1, None, &dir.0)
            .expect("second");
        assert_ne!(a.path, b.path, "same-second exports must not collide");
        assert!(b.path.ends_with("-set1-2.csv"), "suffix form: {}", b.path);
    }

    // ------------------------------------------------------------------
    // import_execute — timeout aborts the run (no batch streaming)
    // ------------------------------------------------------------------

    /// Driver/session stub for import tests: `grid_save` answers from a
    /// script (`fail_n` first calls fail with `err`, everything after
    /// succeeds committed), so the abort/skip paths are driven offline.
    /// Driver/session stub for import tests: `grid_save` answers from a
    /// script (`fail_n` first calls fail with `err`, everything after
    /// succeeds committed), so the abort/skip paths are driven offline.
    struct ImportStub {
        fail_n: std::sync::atomic::AtomicU32,
        err: DriverError,
        calls: std::sync::atomic::AtomicU32,
    }

    impl Clone for ImportStub {
        fn clone(&self) -> Self {
            Self {
                fail_n: std::sync::atomic::AtomicU32::new(self.fail_n.load(Ordering::SeqCst)),
                err: self.err.clone(),
                calls: std::sync::atomic::AtomicU32::new(self.calls.load(Ordering::SeqCst)),
            }
        }
    }

    impl ImportStub {
        fn new(fail_n: u32, err: DriverError) -> Self {
            Self {
                fail_n: std::sync::atomic::AtomicU32::new(fail_n),
                err,
                calls: std::sync::atomic::AtomicU32::new(0),
            }
        }
    }

    #[async_trait::async_trait]
    impl crate::driver::Session for ImportStub {
        async fn query(&self, _q: &QueryRequest) -> crate::driver::DriverResult<Vec<RowSet>> {
            Ok(Vec::new())
        }
        async fn browse(
            &self,
            _parent: NodeId,
            _opts: &BrowseOptions,
        ) -> crate::driver::DriverResult<Vec<TreeNode>> {
            Ok(Vec::new())
        }
        async fn ddl(&self, _node: NodeId) -> crate::driver::DriverResult<String> {
            Ok(String::new())
        }
        async fn completion_context(
            &self,
            _database: Option<&str>,
        ) -> crate::driver::DriverResult<Vec<CompletionItem>> {
            Ok(Vec::new())
        }
        async fn grid_save(
            &self,
            _node: NodeId,
            _changes: Vec<GridChange>,
            _force: bool,
        ) -> crate::driver::DriverResult<GridSaveResult> {
            let n = self.calls.fetch_add(1, Ordering::SeqCst);
            if n < self.fail_n.load(Ordering::SeqCst) {
                Err(match &self.err {
                    DriverError::Timeout { secs } => DriverError::Timeout { secs: *secs },
                    other => DriverError::Config(other.to_string()),
                })
            } else {
                Ok(GridSaveResult {
                    committed: true,
                    conflict_indices: Vec::new(),
                    inserted_ids: Vec::new(),
                })
            }
        }
        async fn close(&self) -> crate::driver::DriverResult<()> {
            Ok(())
        }
    }

    struct ImportDriver {
        session: ImportStub,
    }

    #[async_trait::async_trait]
    impl crate::driver::Driver for ImportDriver {
        fn id(&self) -> &'static str {
            "mssql"
        }
        fn display_name(&self) -> &'static str {
            "Stub"
        }
        fn capabilities(&self) -> Capabilities {
            Capabilities {
                sql_editor: true,
                catalog_browser: true,
                crud_grid: true,
                er_diagrams: true,
                transactions: true,
                bulk_import: true,
                batch_execution: true,
            }
        }
        async fn connect(&self, _cfg: &ConnectionConfig) -> crate::driver::DriverResult<Box<dyn crate::driver::Session>> {
            Ok(Box::new(self.session.clone()))
        }
    }

    fn timeout_cfg() -> ConnectionConfig {
        ConnectionConfig::Mssql {
            version: crate::driver::CONFIG_SCHEMA_VERSION,
            host: "localhost".into(),
            port: Some(1433),
            instance: None,
            database: None,
            auth: MssqlAuth::Windows,
            tls: MssqlTls::default(),
            transport: Transport::Tcp,
            query_timeout_secs: None,
            application_name: "navicator-test".into(),
        }
    }

    /// One import scenario end-to-end against the stub, returns the report.
    async fn run_import(
        stub: ImportStub,
        rows: usize,
        batch_size: usize,
    ) -> (ImportReport, SessionPool, Vec<ImportProgress>) {
        let dir = TempDir::new("import-run");
        let storage = Storage::open(&dir.0).expect("open");
        storage
            .save_connection(&SaveConnectionRequest {
                id: Some("imp".into()),
                name: "Stub".into(),
                config: timeout_cfg(),
                password: None,
                color: None,
                note: None,
                group_id: None,
            })
            .expect("save conn");

        // header + rows
        let mut csv = String::from("c\n");
        for i in 0..rows {
            csv.push_str(&format!("{i}\n"));
        }
        let path = dir.0.join("in.csv");
        std::fs::write(&path, csv).expect("write csv");

        let mut registry = DriverRegistry::new();
        registry.register(Box::new(ImportDriver { session: stub }));
        let pool = SessionPool::new();
        let runs = RunRegistry::new();
        let progress = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let p2 = progress.clone();
        let report = import_execute_inner(
            &storage,
            &registry,
            &pool,
            &runs,
            "imp",
            "dbo.tbl",
            path.to_str().expect("path"),
            Some(ImportOptions {
                batch_size,
                rollback_on_error: false,
                ..ImportOptions::default()
            }),
            vec![ImportColumnMap {
                csv_index: 0,
                column: "c".into(),
            }],
            &|pr| p2.lock().unwrap().push(pr.clone()),
        )
        .await
        .expect("import ok");
        (report, pool, progress.lock().unwrap().clone())
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn import_timeout_aborts_run_and_closes_session() {
        // The import path records every statement through LoggingSession —
        // hold the query-log lock so concurrent log-asserting tests (fix #13
        // persistence mirrors) never see interleaved pushes/evicts.
        let _guard = crate::querylog::test_lock();
        // 10 rows, batch_size 2 -> first batch times out: the run must end
        // with ONE failed batch, cancelled=true, and the pooled session gone
        // (a sentinel bug streamed every batch through the closed session).
        let (report, pool, progress) = run_import(
            ImportStub::new(u32::MAX, DriverError::Timeout { secs: 1 }),
            10,
            2,
        )
        .await;
        assert!(report.cancelled, "timeout marks the run cancelled");
        assert_eq!(report.batches_failed, 1, "exactly one batch attempted");
        assert_eq!(report.batches_committed, 0);
        assert_eq!(report.inserted, 0);
        assert_eq!(report.failed, 2, "the in-flight batch counts as failed");
        assert_eq!(report.errors.len(), 1);
        assert_eq!(progress.len(), 1, "one progress event, then silence");
        assert!(!pool.contains("imp"), "desynced session discarded");
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn import_skipped_batch_continues_when_rollback_is_off() {
        // Same LoggingSession recording as the timeout test: hold the lock.
        let _guard = crate::querylog::test_lock();
        // First batch fails with a non-timeout error; rollback_on_error=false
        // must skip it and stream the remaining batches to completion.
        let (report, pool, progress) = run_import(
            ImportStub::new(1, DriverError::Config("boom".into())),
            6,
            2,
        )
        .await;
        assert!(!report.cancelled);
        assert_eq!(report.batches_failed, 1);
        assert_eq!(report.batches_committed, 2);
        assert_eq!(report.inserted, 4);
        assert_eq!(report.failed, 2);
        assert_eq!(progress.len(), 3, "all three batches report progress");
        assert!(pool.contains("imp"), "non-timeout error keeps the session");
    }

    // --- SSMS parity: File > Open / Save file (.sql round-trip) ---------------

    #[test]
    fn text_file_round_trip_preserves_unicode_content() {
        let dir = TempDir::new("textfile-roundtrip");
        let file = dir.0.join("script.sql");
        let path = file.to_str().expect("utf-8 path");
        let content = "SELECT N'héllo — 日本語' AS greeting;\nGO\n";
        write_text_file(path.to_string(), content.to_string()).expect("write");
        assert_eq!(read_text_file(path.to_string()).expect("read"), content);
    }

    #[test]
    fn text_file_write_overwrites_and_empty_round_trips() {
        let dir = TempDir::new("textfile-overwrite");
        let file = dir.0.join("notes.sql");
        let path = file.to_str().expect("utf-8 path");
        write_text_file(path.to_string(), "old".to_string()).expect("write");
        write_text_file(path.to_string(), String::new()).expect("overwrite");
        assert_eq!(read_text_file(path.to_string()).expect("read"), "");
        write_text_file(path.to_string(), "new".to_string()).expect("rewrite");
        assert_eq!(read_text_file(path.to_string()).expect("read"), "new");
    }

    #[test]
    fn file_exists_reports_presence() {
        let dir = TempDir::new("file-exists");
        let file = dir.0.join("probe.sql");
        let path = file.to_str().expect("utf-8 path");
        assert!(!file_exists(path.to_string()), "missing file");
        write_text_file(path.to_string(), "x".to_string()).expect("write");
        assert!(file_exists(path.to_string()), "written file");
        // A directory counts as existing too.
        assert!(file_exists(dir.0.to_str().expect("utf-8 path").to_string()));
    }

    #[test]
    fn text_file_errors_name_the_path() {
        let dir = TempDir::new("textfile-errors");
        let missing = dir.0.join("nope.sql");
        let path = missing.to_str().expect("utf-8 path");
        let read_err = read_text_file(path.to_string()).expect_err("missing file");
        assert!(read_err.contains("nope.sql"), "error names the file: {read_err}");
        // Write into a directory that does not exist (parent missing).
        let bad = dir.0.join("no-dir").join("out.sql");
        let bad_path = bad.to_str().expect("utf-8 path");
        let write_err = write_text_file(bad_path.to_string(), "x".to_string())
            .expect_err("missing parent dir");
        assert!(write_err.contains("out.sql"), "error names the file: {write_err}");
    }
}
