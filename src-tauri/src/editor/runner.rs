//! SQL execution runner (M3 Stage A).
//!
//! Execution model (docs/roadmap/m3-sql-editor.md):
//!
//! - Ad-hoc editor SQL runs as PLAIN batches (`simple_query`, no params), so
//!   a script's temp tables survive for the editor session's lifetime.
//! - [`split_batches`] cuts the script into structural batches; each batch
//!   runs `repeats` times (`GO n`), one outcome slot per repeat. A batch with
//!   `repeats == 0` (`GO 0`) contributes no slot.
//! - A `USE [db]` preamble (when a database is set) runs OUTSIDE the batch
//!   loop and produces no outcome; its failure aborts the whole run before
//!   any outcome exists (no session discard).
//! - Cancellation is a per-run level-based `watch<bool>`: the runner races
//!   each batch's query against the cancel signal. On cancel OR timeout the
//!   editor session is DISCARDED (`pool.close`) — never reused — the current
//!   and remaining batches are marked Cancelled, and `connection_discarded`
//!   is set. Non-timeout errors mark that batch Error and execution
//!   CONTINUES (SSMS parity).
//! - Full RowSets land in the [`ResultStore`] once per run (one uuid per
//!   set); the returned ids are sliced back onto their outcome slots.
//! - Progress is emitted before each batch starts; the frontend learns the
//!   run_id from the first event and can cancel mid-run.

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::Mutex;
use std::sync::MutexGuard;
use std::time::Duration;

use serde::Serialize;
use tokio::sync::watch;
use tracing::instrument::WithSubscriber;
use uuid::Uuid;

use crate::driver::mssql::quote_ident;
use crate::driver::types::{QueryRequest, RowSet};
use crate::driver::{DriverError, DriverResult, Session};

use super::EditorPool;
use super::batches::{Batch, split_batches};
use super::capture::{CaptureSubscriber, drain};
use super::store::ResultStore;

/// Lifecycle state of one executed batch (slot). Serializes lowercase so the
/// frontend can compare against `"ok"`/`"error"`/`"cancelled"` directly.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum BatchStatus {
    Ok,
    Error,
    Cancelled,
}

/// One outcome slot. Each `GO n` repeat is its own slot, in execution order.
#[derive(Debug, Clone, Serialize)]
pub struct BatchOutcome {
    /// Sequential outcome-slot index (0-based).
    pub index: usize,
    /// The batch SQL exactly as written (verbatim).
    pub sql: String,
    pub status: BatchStatus,
    /// Error text for Error/Cancelled slots; `None` for Ok.
    pub error: Option<String>,
    pub duration_ms: u64,
    /// Sum of rows across every result set an Ok batch produced.
    pub row_count: u64,
    /// Result-set ids this slot produced (filled from the store after the run).
    pub result_ids: Vec<Uuid>,
    /// Captured tiberius messages for this batch (joined), if any.
    pub message: Option<String>,
    /// R2.9: parsed SET STATISTICS IO/TIME output for this batch when the run
    /// was launched with capture enabled; `None` otherwise.
    pub stats: Option<crate::clientstats::ClientStats>,
}

/// Final result of one run.
#[derive(Debug, Clone, Serialize)]
pub struct RunOutcome {
    pub outcomes: Vec<BatchOutcome>,
    /// True when a cancel/timeout discarded the editor session mid-run.
    pub connection_discarded: bool,
}

/// Progress event, emitted before each batch starts. The frontend learns the
/// `run_id` from the first one and can cancel mid-run via `editor_cancel`.
#[derive(Debug, Clone, Serialize)]
pub struct RunProgress {
    pub connection_id: String,
    pub run_id: Uuid,
    pub batch_index: usize,
    pub batch_count: usize,
    pub elapsed_ms: u64,
}

/// Tracks in-flight runs so `editor_cancel` can signal them. A run's sender
/// lives from `new_run` until `finish`; `cancel` after `finish` is a miss.
#[derive(Default)]
pub struct RunRegistry {
    runs: Mutex<HashMap<Uuid, watch::Sender<bool>>>,
}

impl RunRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<Uuid, watch::Sender<bool>>> {
        self.runs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Register a fresh run; returns its id and the cancel receiver.
    pub fn new_run(&self) -> (Uuid, watch::Receiver<bool>) {
        let (tx, rx) = watch::channel(false);
        let id = Uuid::new_v4();
        self.lock().insert(id, tx);
        (id, rx)
    }

    /// Signal one run to cancel. `false` = unknown or already-finished id.
    pub fn cancel(&self, id: Uuid) -> bool {
        match self.lock().get(&id) {
            Some(tx) => tx.send(true).is_ok(),
            None => false,
        }
    }

    /// Release a run's entry (idempotent). Called on every exit path.
    pub fn finish(&self, id: Uuid) {
        self.lock().remove(&id);
    }

    /// Number of in-flight runs. Diagnostics, plus tests pinning the
    /// finish-on-every-exit-path contract.
    pub fn len(&self) -> usize {
        self.lock().len()
    }

    /// Whether no runs are in flight.
    pub fn is_empty(&self) -> bool {
        self.lock().is_empty()
    }
}

/// Everything the runner needs for one run. Built by the command layer.
pub struct RunContext<'a> {
    /// Editor pool — used to DISCARD the session on cancel/timeout.
    pub pool: &'a EditorPool,
    /// Result store — full RowSets land here once per run.
    pub store: &'a ResultStore,
    /// Run registry — creates the run id and the cancel channel.
    pub registry: &'a RunRegistry,
    /// The connection being run against (outcome + progress + store key).
    pub connection_id: &'a str,
    /// Optional database for the `USE` preamble (trimmed; empty = skip).
    pub database: Option<&'a str>,
    /// Statement-at-caret narrowing (M3 Stage F): when `Some(line)`, only the
    /// batch whose recorded span CONTAINS this 1-based line runs. If NO batch
    /// contains it (cursor parked on a GO separator or blank area), ALL batches
    /// run — the documented v1 fallback. The `USE` preamble is unaffected.
    pub statement_line: Option<u32>,
    /// R2.9: when true every executed batch runs wrapped in
    /// [`crate::clientstats::wrap_statistics`] (per-batch flags; the trailing
    /// OFF restores the session) and the captured counter lines are parsed onto
    /// the outcome's `stats`. The outcome SQL stays verbatim.
    pub capture_statistics: bool,
    /// Per-batch time bound; `None` = rely on the engine default.
    pub query_timeout_secs: Option<u64>,
    /// Progress emitter (the command layer wraps it in `app.emit`). `Send +
    /// Sync` so the Tauri async command's future stays `Send`.
    pub on_progress: &'a (dyn Fn(RunProgress) + Send + Sync),
}

/// Run one editor script to completion. Returns the final [`RunOutcome`];
/// progress events flow through `ctx.on_progress` as batches start. A
/// whole-run failure (the USE preamble) returns `Err` before any outcome
/// exists. The registry entry is released on every exit path.
pub async fn run_script(
    session: &dyn Session,
    ctx: &RunContext<'_>,
    sql: &str,
) -> DriverResult<RunOutcome> {
    let (run_id, cancel) = ctx.registry.new_run();
    let outcome = run_script_inner(session, ctx, sql, run_id, cancel).await;
    ctx.registry.finish(run_id);
    outcome
}

// Positional builder for BatchOutcome — eight fields, all meaningful; a struct
// parameter would only shuffle the same values around the call sites.
#[allow(clippy::too_many_arguments)]
fn build_outcome(
    index: usize,
    sql: &str,
    status: BatchStatus,
    error: Option<String>,
    duration_ms: u64,
    row_count: u64,
    message: Option<String>,
    stats: Option<crate::clientstats::ClientStats>,
) -> BatchOutcome {
    BatchOutcome {
        index,
        sql: sql.to_owned(),
        status,
        error,
        duration_ms,
        row_count,
        result_ids: Vec::new(),
        message,
        stats,
    }
}

fn cancelled_outcome(index: usize, sql: &str, error: &str) -> BatchOutcome {
    build_outcome(
        index,
        sql,
        BatchStatus::Cancelled,
        Some(error.to_owned()),
        0,
        0,
        None,
        None,
    )
}

fn join_messages(messages: Vec<String>) -> Option<String> {
    if messages.is_empty() {
        None
    } else {
        Some(messages.join("\n"))
    }
}

/// Outcome of racing one batch's query against the cancel signal and the
/// per-run time bound.
enum Verdict {
    /// The cancel signal won (or was already set at the boundary check).
    Cancelled,
    /// The per-run time bound expired.
    TimedOut(u64),
    /// The query completed with a result (Ok) or an engine error.
    Query(DriverResult<(Vec<RowSet>, u64)>),
}

/// Final result of one execution slot.
enum SlotResult {
    Ok {
        sets: Vec<RowSet>,
        /// Engine-reported DML rows affected (F1); 0 = none/unreported.
        rows_affected: u64,
        duration_ms: u64,
        messages: Vec<String>,
    },
    Error {
        error: DriverError,
        duration_ms: u64,
        messages: Vec<String>,
    },
    TimedOut {
        secs: u64,
        duration_ms: u64,
        messages: Vec<String>,
    },
    Cancelled {
        duration_ms: u64,
        messages: Vec<String>,
    },
}

/// Resolve when the cancel signal fires. `watch` is level-based, so no wakeup
/// is ever lost; `changed()` errors only once every sender is gone, which
/// (the registry drops the sender only after the run ends) means the caller
/// is done racing — park forever.
async fn cancelled(rx: &mut watch::Receiver<bool>) {
    loop {
        if *rx.borrow() {
            return;
        }
        if rx.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

/// Execute one batch: race `session.query_with_rows_affected` against cancel
/// and the time bound.
///
/// The query future is wrapped in [`CaptureSubscriber`] so tiberius messages
/// emitted during THIS batch are captured (the session was opened outside the
/// wrapped region, so connect-phase events fall outside capture). Captured
/// messages are drained once the race resolves, whichever branch wins.
async fn execute_batch(
    session: &dyn Session,
    ctx: &RunContext<'_>,
    sql: &str,
    cancel: &mut watch::Receiver<bool>,
) -> SlotResult {
    let capture = CaptureSubscriber::new();
    let shared = capture.shared();
    // Bind the request to a local: via `dyn Session` the returned future
    // BORROWS the request, so a temporary would be dropped while borrowed.
    let req = QueryRequest::sql(sql);
    let query = session
        .query_with_rows_affected(&req)
        .with_subscriber(capture);

    let started = std::time::Instant::now();
    let verdict = match ctx.query_timeout_secs {
        Some(secs) => {
            tokio::select! {
                biased;
                _ = cancelled(cancel) => Verdict::Cancelled,
                res = tokio::time::timeout(Duration::from_secs(secs), query) => match res {
                    Ok(q) => Verdict::Query(q),
                    Err(_) => Verdict::TimedOut(secs),
                },
            }
        }
        None => {
            tokio::select! {
                biased;
                _ = cancelled(cancel) => Verdict::Cancelled,
                q = query => Verdict::Query(q),
            }
        }
    };

    let duration_ms = started.elapsed().as_millis() as u64;
    let messages = drain(&shared);

    match verdict {
        Verdict::Cancelled => SlotResult::Cancelled {
            duration_ms,
            messages,
        },
        Verdict::TimedOut(secs) => SlotResult::TimedOut {
            secs,
            duration_ms,
            messages,
        },
        Verdict::Query(q) => match q {
            Ok((sets, rows)) => SlotResult::Ok {
                sets,
                rows_affected: rows,
                duration_ms,
                messages,
            },
            Err(e) => match e {
                // A tiberius command-timeout surfaces as DriverError::Timeout;
                // it discards the session exactly like our own bound (M0
                // timeout policy: discard, never retry blindly).
                DriverError::Timeout { secs } => SlotResult::TimedOut {
                    secs,
                    duration_ms,
                    messages,
                },
                other => SlotResult::Error {
                    error: other,
                    duration_ms,
                    messages,
                },
            },
        },
    }
}

async fn run_script_inner(
    session: &dyn Session,
    ctx: &RunContext<'_>,
    sql: &str,
    run_id: Uuid,
    mut cancel: watch::Receiver<bool>,
) -> DriverResult<RunOutcome> {
    // Structural batches -> one execution slot per repeat (`GO n`). A
    // `repeats == 0` batch (`GO 0`) contributes no slot; each repeat of a
    // batch is its own slot, in execution order.
    let batches = split_batches(sql);
    // Statement-at-caret narrowing: keep only the batch that CONTAINS the
    // requested 1-based line. Containment uses the splitter's recorded spans —
    // faithful even when a batch starts inside an unclosed block comment
    // (re-splitting extracted text would mis-split it). When no batch contains
    // the line (cursor on a GO separator or blank area), run ALL batches.
    let selected: Vec<&Batch> = match ctx.statement_line {
        Some(line) => {
            let hits: Vec<&Batch> = batches
                .iter()
                .filter(|b| b.start_line <= line && line <= b.end_line)
                .collect();
            if hits.is_empty() {
                batches.iter().collect()
            } else {
                hits
            }
        }
        None => batches.iter().collect(),
    };
    let slot_sql: Vec<&str> = selected
        .iter()
        .flat_map(|b| std::iter::repeat_n(b.sql.as_str(), b.repeats as usize))
        .collect();

    // USE preamble: OUTSIDE the batch loop, produces no outcome. Its failure
    // aborts the whole run before any outcome exists (no session discard).
    // Empty/whitespace database = skip.
    if let Some(db) = ctx.database.map(str::trim).filter(|s| !s.is_empty()) {
        let use_sql = format!("USE {};", quote_ident(db));
        session.query(&QueryRequest::sql(use_sql)).await?;
    }

    let started = std::time::Instant::now();
    let mut outcomes: Vec<BatchOutcome> = Vec::new();
    // Parallel bookkeeping so the collected RowSets can be stored once and
    // their generated ids sliced back onto the right outcome slots.
    let mut collected_slots: Vec<usize> = Vec::new();
    let mut collected_sets: Vec<RowSet> = Vec::new();
    let mut connection_discarded = false;

    for (slot, sql_text) in slot_sql.iter().enumerate() {
        if connection_discarded {
            // Everything after a cancel/timeout is marked Cancelled.
            outcomes.push(cancelled_outcome(slot, sql_text, "cancelled by user"));
            continue;
        }

        // Progress BEFORE the batch starts; the frontend learns the run_id
        // from the first event and can cancel mid-run.
        (ctx.on_progress)(RunProgress {
            connection_id: ctx.connection_id.to_owned(),
            run_id,
            batch_index: slot,
            batch_count: slot_sql.len(),
            elapsed_ms: started.elapsed().as_millis() as u64,
        });

        // Boundary cancel check: skip starting the query entirely.
        if *cancel.borrow() {
            outcomes.push(cancelled_outcome(slot, sql_text, "cancelled by user"));
            connection_discarded = true;
            ctx.pool.close(ctx.connection_id).await;
            continue;
        }

        // R2.9: with capture on, the WIRE text gets the per-batch STATISTICS
        // markers; the outcome keeps the verbatim batch SQL.
        let wire_sql: Cow<str> = if ctx.capture_statistics {
            Cow::Owned(crate::clientstats::wrap_statistics(sql_text))
        } else {
            Cow::Borrowed(sql_text)
        };
        match execute_batch(session, ctx, &wire_sql, &mut cancel).await {
            SlotResult::Ok {
                sets,
                rows_affected,
                duration_ms,
                mut messages,
            } => {
                let row_count: u64 = sets.iter().map(|s| s.rows.len() as u64).sum();
                for set in sets {
                    collected_slots.push(slot);
                    collected_sets.push(set);
                }
                // F1: SSMS-parity "(N rows affected)" line for DML batches.
                // Only when the engine reported a non-zero count — SELECTs
                // and SET NOCOUNT ON batches never produce one.
                if rows_affected > 0 {
                    let noun = if rows_affected == 1 { "row" } else { "rows" };
                    messages.push(format!("({rows_affected} {noun} affected)"));
                }
                // R2.9: parse the captured statistics lines BEFORE they are
                // joined into the outcome message (parse borrows them).
                let stats = ctx
                    .capture_statistics
                    .then(|| crate::clientstats::parse(&messages));
                outcomes.push(build_outcome(
                    slot,
                    sql_text,
                    BatchStatus::Ok,
                    None,
                    duration_ms,
                    row_count,
                    join_messages(messages),
                    stats,
                ));
            }
            SlotResult::Error {
                error,
                duration_ms,
                messages,
            } => {
                // Non-timeout errors: mark Error and CONTINUE (SSMS parity).
                // The portion of the batch that ran still produced statistics.
                let stats = ctx
                    .capture_statistics
                    .then(|| crate::clientstats::parse(&messages));
                outcomes.push(build_outcome(
                    slot,
                    sql_text,
                    BatchStatus::Error,
                    Some(error.to_string()),
                    duration_ms,
                    0,
                    join_messages(messages),
                    stats,
                ));
            }
            SlotResult::TimedOut {
                secs,
                duration_ms,
                messages,
            } => {
                outcomes.push(build_outcome(
                    slot,
                    sql_text,
                    BatchStatus::Cancelled,
                    Some(format!("query timed out after {secs}s")),
                    duration_ms,
                    0,
                    join_messages(messages),
                    None,
                ));
                connection_discarded = true;
                ctx.pool.close(ctx.connection_id).await;
            }
            SlotResult::Cancelled {
                duration_ms,
                messages,
            } => {
                outcomes.push(build_outcome(
                    slot,
                    sql_text,
                    BatchStatus::Cancelled,
                    Some("cancelled by user".to_owned()),
                    duration_ms,
                    0,
                    join_messages(messages),
                    None,
                ));
                connection_discarded = true;
                ctx.pool.close(ctx.connection_id).await;
            }
        }
    }

    // Store every collected RowSet once; slice the generated ids back onto
    // their outcome slots. An empty collection is still recorded (the run
    // happened), it just produces no result ids.
    let ids = ctx
        .store
        .insert_run(ctx.connection_id, run_id, collected_sets);
    for (i, slot) in collected_slots.iter().enumerate() {
        outcomes[*slot].result_ids.push(ids[i]);
    }

    Ok(RunOutcome {
        outcomes,
        connection_discarded,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::driver::{
        BrowseOptions, CONFIG_SCHEMA_VERSION, Capabilities, ColumnMeta, ConnectionConfig, Driver,
        DriverError, MssqlAuth, MssqlTls, NodeId, Transport, TreeNode,
    };
    use async_trait::async_trait;
    use std::collections::VecDeque;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::sync::{Notify, oneshot};

    const CONN: &str = "conn-1";

    // ------------------------------------------------------------------
    // Fixtures: a scripted session drives every runner behaviour offline.
    // ------------------------------------------------------------------

    /// One scripted response for the stub session's query plan.
    enum Step {
        /// Succeed with these result sets.
        Ok(Vec<RowSet>),
        /// Succeed with these result sets AND an engine-reported DML
        /// rows-affected count (F1 message wiring).
        OkCounted(Vec<RowSet>, u64),
        /// Fail with this error (drives the timeout-vs-error mapping).
        Err(DriverError),
        /// Succeed after sleeping (drives the wall-clock timeout path).
        Sleep(Duration),
        /// Enter a query that parks until `release` resolves, signalling
        /// entry through `started` (deterministic mid-query cancel).
        Hang {
            started: Option<Arc<Notify>>,
            release: oneshot::Receiver<()>,
        },
        /// Emit tiberius-style chatter events, then succeed with these sets.
        Chatter(Vec<RowSet>),
        /// Emit the given lines as tiberius INFO messages (R2.9 statistics
        /// lines), then succeed with these sets.
        Stats(Vec<String>, Vec<RowSet>),
    }

    /// Stub session: pops one plan step per query, records every call.
    #[derive(Clone)]
    struct StubSession {
        plan: Arc<Mutex<VecDeque<Step>>>,
        calls: Arc<Mutex<Vec<String>>>,
        closed: Arc<AtomicBool>,
        log: Arc<Mutex<Vec<String>>>,
    }

    impl StubSession {
        fn new(plan: Vec<Step>, log: Arc<Mutex<Vec<String>>>) -> Self {
            Self {
                plan: Arc::new(Mutex::new(VecDeque::from(plan))),
                calls: Arc::new(Mutex::new(Vec::new())),
                closed: Arc::new(AtomicBool::new(false)),
                log,
            }
        }
    }

    #[async_trait]
    impl Session for StubSession {
        async fn query(&self, q: &QueryRequest) -> DriverResult<Vec<RowSet>> {
            Ok(self.query_with_rows_affected(q).await?.0)
        }

        async fn query_with_rows_affected(&self, q: &QueryRequest) -> DriverResult<(Vec<RowSet>, u64)> {
            self.calls.lock().unwrap().push(q.sql.clone());
            self.log.lock().unwrap().push(format!("query:{}", q.sql));
            let step = self.plan.lock().unwrap().pop_front();
            match step {
                None => Ok((Vec::new(), 0)),
                Some(Step::Ok(sets)) => Ok((sets, 0)),
                Some(Step::OkCounted(sets, n)) => Ok((sets, n)),
                Some(Step::Err(e)) => Err(e),
                Some(Step::Sleep(d)) => {
                    tokio::time::sleep(d).await;
                    Ok((Vec::new(), 0))
                }
                Some(Step::Hang { started, release }) => {
                    if let Some(n) = started {
                        n.notify_one();
                    }
                    let _ = release.await;
                    Ok((Vec::new(), 0))
                }
                Some(Step::Chatter(sets)) => {
                    use tracing::Level;
                    // Captured: tiberius target + INFO/WARN/DEBUG, non-noise.
                    tracing::event!(target: "tiberius", Level::INFO, "{}", "Server message one");
                    tracing::event!(target: "tiberius", Level::WARN, "{}", "Server message two");
                    // Dropped: noise prefix (env change).
                    tracing::event!(
                        target: "tiberius",
                        Level::INFO,
                        "{}",
                        "Packet size change from 4096 to 8192"
                    );
                    // Dropped: login ACK ("<prog> version <u32>").
                    tracing::event!(target: "tiberius", Level::DEBUG, "{}", "Navicator version 170000");
                    // Dropped: other crate.
                    tracing::event!(target: "othercrate", Level::INFO, "{}", "ignored");
                    // Dropped: ERROR and TRACE are outside the capture set.
                    tracing::event!(target: "tiberius", Level::ERROR, "{}", "error excluded");
                    tracing::event!(target: "tiberius", Level::TRACE, "{}", "trace excluded");
                    Ok((sets, 0))
                }
                Some(Step::Stats(lines, sets)) => {
                    use tracing::Level;
                    for line in &lines {
                        tracing::event!(target: "tiberius", Level::INFO, "{}", line);
                    }
                    Ok((sets, 0))
                }
            }
        }

        async fn browse(
            &self,
            _parent: NodeId,
            _opts: &BrowseOptions,
        ) -> DriverResult<Vec<TreeNode>> {
            Ok(Vec::new())
        }

        async fn ddl(&self, _node: NodeId) -> DriverResult<String> {
            Ok(String::new())
        }

        async fn completion_context(
            &self,
            _database: Option<&str>,
        ) -> DriverResult<Vec<crate::driver::CompletionItem>> {
            Ok(Vec::new())
        }

        async fn close(&self) -> DriverResult<()> {
            self.closed.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    /// Stub driver: hands out clones of the shared stub session.
    #[derive(Clone)]
    struct StubDriver {
        session: StubSession,
    }

    #[async_trait]
    impl Driver for StubDriver {
        fn id(&self) -> &'static str {
            "stub"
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
        async fn connect(&self, _cfg: &ConnectionConfig) -> DriverResult<Box<dyn Session>> {
            Ok(Box::new(self.session.clone()))
        }
    }

    fn dummy_cfg() -> ConnectionConfig {
        ConnectionConfig::Mssql {
            version: CONFIG_SCHEMA_VERSION,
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

    /// One-column result set with `Intn` columns, one row per value.
    fn rowset(values: &[&str]) -> RowSet {
        RowSet {
            columns: vec![ColumnMeta {
                name: "c".into(),
                type_tag: "Intn".into(),
            }],
            rows: values
                .iter()
                .map(|v| vec![serde_json::Value::from(*v)])
                .collect(),
        }
    }

    /// Test harness: owns the pool/store/registry/session and exposes the
    /// runner exactly as the command layer will.
    struct Harness {
        session: StubSession,
        pool: EditorPool,
        store: ResultStore,
        registry: Arc<RunRegistry>,
        progress: Arc<Mutex<Vec<RunProgress>>>,
        log: Arc<Mutex<Vec<String>>>,
        emit: Box<dyn Fn(RunProgress) + Send + Sync>,
    }

    impl Harness {
        fn new(
            plan: Vec<Step>,
            progress: Arc<Mutex<Vec<RunProgress>>>,
            log: Arc<Mutex<Vec<String>>>,
            emit: Box<dyn Fn(RunProgress) + Send + Sync>,
        ) -> Self {
            let session = StubSession::new(plan, log.clone());
            Self {
                session,
                pool: EditorPool::new(),
                store: ResultStore::new(),
                registry: Arc::new(RunRegistry::new()),
                progress,
                log,
                emit,
            }
        }

        /// Harness with a recording emitter: pushes every progress event into
        /// `progress` and logs `progress:{index}` into the shared log.
        fn recording(plan: Vec<Step>) -> Self {
            let progress: Arc<Mutex<Vec<RunProgress>>> = Arc::new(Mutex::new(Vec::new()));
            let log: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
            let p = progress.clone();
            let l = log.clone();
            let emit: Box<dyn Fn(RunProgress) + Send + Sync> =
                Box::new(move |prog: RunProgress| {
                    l.lock()
                        .unwrap()
                        .push(format!("progress:{}", prog.batch_index));
                    p.lock().unwrap().push(prog);
                });
            Self::new(plan, progress, log, emit)
        }

        /// Seed the editor pool through the stub driver so discard assertions
        /// observe real `close`/`contains` transitions.
        async fn seed(&mut self) {
            let driver = StubDriver {
                session: self.session.clone(),
            };
            self.pool.open(&driver, CONN, &dummy_cfg()).await.unwrap();
        }

        fn ctx<'a>(&'a self, database: Option<&'a str>, timeout: Option<u64>) -> RunContext<'a> {
            RunContext {
                pool: &self.pool,
                store: &self.store,
                // `&Arc<RunRegistry>` coerces to `&RunRegistry`.
                registry: &self.registry,
                connection_id: CONN,
                database,
                statement_line: None,
                capture_statistics: false,
                query_timeout_secs: timeout,
                on_progress: &*self.emit,
            }
        }

        async fn run(
            &self,
            sql: &str,
            database: Option<&str>,
            timeout: Option<u64>,
        ) -> DriverResult<RunOutcome> {
            run_script(&self.session, &self.ctx(database, timeout), sql).await
        }

        /// Statement-at-caret run: narrow to the batch containing `line`.
        async fn run_stmt(
            &self,
            sql: &str,
            database: Option<&str>,
            line: u32,
        ) -> DriverResult<RunOutcome> {
            let mut ctx = self.ctx(database, None);
            ctx.statement_line = Some(line);
            run_script(&self.session, &ctx, sql).await
        }

        /// R2.9 capture run: every batch wrapped, stats parsed onto outcomes.
        async fn run_capture(&self, sql: &str, database: Option<&str>) -> DriverResult<RunOutcome> {
            let mut ctx = self.ctx(database, None);
            ctx.capture_statistics = true;
            run_script(&self.session, &ctx, sql).await
        }

        fn calls(&self) -> Vec<String> {
            self.session.calls.lock().unwrap().clone()
        }
        fn progress_events(&self) -> Vec<RunProgress> {
            self.progress.lock().unwrap().clone()
        }
        fn log_entries(&self) -> Vec<String> {
            self.log.lock().unwrap().clone()
        }
    }
    // ------------------------------------------------------------------
    // (a) GO count expansion: slots, verbatim sql, sequential indices.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn go_count_expands_slots_verbatim_with_sequential_indices() {
        let h = Harness::recording(vec![
            Step::Ok(vec![rowset(&["1"])]),
            Step::Ok(vec![rowset(&["1"])]),
            Step::Ok(vec![rowset(&["3"])]),
        ]);
        let out = h
            .run("SELECT 1\nGO 2\nSELECT 2\nGO 0\nSELECT 3\n", None, None)
            .await
            .unwrap();

        // GO 2 -> two slots for "SELECT 1\n"; GO 0 -> "SELECT 2\n" discarded;
        // trailing batch -> one slot for "SELECT 3\n".
        let expected = ["SELECT 1\n", "SELECT 1\n", "SELECT 3\n"];
        assert_eq!(out.outcomes.len(), 3);
        for (i, o) in out.outcomes.iter().enumerate() {
            assert_eq!(o.index, i, "indices must be sequential slots");
            assert_eq!(o.sql, expected[i], "batch text must be verbatim");
            assert_eq!(o.status, BatchStatus::Ok);
        }
        assert_eq!(h.calls(), expected.map(String::from));
        assert!(!out.connection_discarded);
    }

    // ------------------------------------------------------------------
    // (R2.9) capture_statistics: wire text wrapped per batch; parsed stats
    // land on the outcome; the outcome SQL stays verbatim.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn capture_statistics_wraps_each_batch_and_parses_its_stats() {
        let h = Harness::recording(vec![
            Step::Stats(
                vec![
                    "Table 'dbo.t'. Scan count 1, logical reads 3, physical reads 0, read-ahead reads 0, lob logical reads 0, lob physical reads 0, lob read-ahead reads 0.".to_string(),
                    "SQL Server Execution Times:".to_string(),
                ],
                vec![rowset(&["1"])],
            ),
            Step::Stats(
                vec!["Table 'dbo.u'. Scan count 2, logical reads 5, physical reads 1.".to_string()],
                Vec::new(),
            ),
        ]);
        let out = h.run_capture("SELECT 1\nGO\nSELECT 2\n", None).await.unwrap();

        // The session saw the wrapped (marker) text for both slots.
        assert_eq!(
            h.calls(),
            vec![
                "SET STATISTICS IO ON; SET STATISTICS TIME ON; SELECT 1\n; SET STATISTICS IO OFF; SET STATISTICS TIME OFF",
                "SET STATISTICS IO ON; SET STATISTICS TIME ON; SELECT 2\n; SET STATISTICS IO OFF; SET STATISTICS TIME OFF",
            ]
        );
        // Outcomes keep the verbatim batch SQL.
        assert_eq!(out.outcomes[0].sql, "SELECT 1\n");
        assert_eq!(out.outcomes[1].sql, "SELECT 2\n");
        let s0 = out.outcomes[0].stats.as_ref().expect("batch 0 stats");
        assert_eq!(s0.io.len(), 1);
        assert_eq!(s0.io[0].table, "dbo.t");
        assert_eq!(s0.io[0].logical_reads, 3);
        assert_eq!(s0.times.len(), 1);
        let s1 = out.outcomes[1].stats.as_ref().expect("batch 1 stats");
        assert_eq!(s1.io.len(), 1);
        assert_eq!(s1.io[0].table, "dbo.u");
        assert_eq!(s1.io[0].logical_reads, 5);
    }

    #[tokio::test]
    async fn capture_off_sends_plain_sql_and_leaves_stats_null() {
        let h = Harness::recording(vec![Step::Ok(vec![rowset(&["1"])])]);
        let out = h.run("SELECT 1\n", None, None).await.unwrap();
        assert_eq!(h.calls(), vec!["SELECT 1\n"]);
        assert!(out.outcomes[0].stats.is_none());
    }

    // ------------------------------------------------------------------
    // (b) USE preamble: trims, brackets, escapes; produces no outcome.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn use_preamble_runs_first_and_produces_no_outcome() {
        let h = Harness::recording(vec![Step::Ok(Vec::new())]);
        let out = h.run("SELECT 1\n", Some(" My DB ]x "), None).await.unwrap();

        // quote_ident trims and escapes "]" as "]]".
        assert_eq!(h.calls()[0], "USE [My DB ]]x];");
        assert_eq!(out.outcomes.len(), 1);
        assert_eq!(out.outcomes[0].index, 0);
        assert_eq!(out.outcomes[0].sql, "SELECT 1\n");
        assert_eq!(out.outcomes[0].status, BatchStatus::Ok);
    }

    // ------------------------------------------------------------------
    // (c) None / blank database skips the USE preamble entirely.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn none_and_blank_database_skip_the_use_preamble() {
        let h = Harness::recording(vec![Step::Ok(Vec::new()), Step::Ok(Vec::new())]);
        h.run("SELECT 1\n", None, None).await.unwrap();
        h.run("SELECT 2\n", Some("   "), None).await.unwrap();
        assert_eq!(h.calls(), vec!["SELECT 1\n", "SELECT 2\n"]);
    }

    // ------------------------------------------------------------------
    // (d) USE failure aborts the whole run: Err, no outcomes, NO discard.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn use_failure_aborts_the_whole_run_without_discard() {
        let mut h = Harness::recording(vec![Step::Err(DriverError::Config("no db".into()))]);
        h.seed().await;
        let err = h
            .run("SELECT 1\n", Some("db"), None)
            .await
            .expect_err("USE failure must abort the run");
        assert!(matches!(err, DriverError::Config(_)));
        assert_eq!(h.calls(), vec!["USE [db];"]);
        assert!(
            h.pool.contains(CONN),
            "USE failure must not discard the session"
        );
        assert!(
            h.registry.is_empty(),
            "registry entry must be released on Err"
        );
        assert!(h.progress_events().is_empty());
    }

    // ------------------------------------------------------------------
    // (e) Boundary cancel: progress emitted, then cancel lands BEFORE the
    // boundary check -> the query never starts; session discarded.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn cancel_at_a_batch_boundary_skips_the_query_and_discards() {
        let progress: Arc<Mutex<Vec<RunProgress>>> = Arc::new(Mutex::new(Vec::new()));
        let log: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let reg = Arc::new(RunRegistry::new());
        let p = progress.clone();
        let l = log.clone();
        let r = reg.clone();
        // Deterministic: the emitter cancels synchronously, so the runner's
        // boundary check observes the cancel before the query starts.
        let emit: Box<dyn Fn(RunProgress) + Send + Sync> = Box::new(move |prog: RunProgress| {
            l.lock()
                .unwrap()
                .push(format!("progress:{}", prog.batch_index));
            p.lock().unwrap().push(prog.clone());
            if prog.batch_index == 1 {
                r.cancel(prog.run_id);
            }
        });
        let mut h = Harness::new(vec![Step::Ok(vec![rowset(&["1"])])], progress, log, emit);
        // Point the harness at our registry so the emitter cancels the run
        // the runner actually registered (a fresh registry cancels nothing).
        h.registry = reg.clone();
        h.seed().await;
        let out = h.run("SELECT 1\nGO\nSELECT 2\n", None, None).await.unwrap();

        assert_eq!(
            h.calls(),
            vec!["SELECT 1\n"],
            "cancelled batch must not query"
        );
        assert_eq!(out.outcomes.len(), 2);
        assert_eq!(out.outcomes[0].status, BatchStatus::Ok);
        assert_eq!(out.outcomes[1].status, BatchStatus::Cancelled);
        assert_eq!(out.outcomes[1].error.as_deref(), Some("cancelled by user"));
        assert!(out.connection_discarded);
        assert!(
            !h.pool.contains(CONN),
            "cancel must discard the editor session"
        );
        assert!(h.session.closed.load(Ordering::SeqCst));
        // Batch 0's result survives in the store.
        assert_eq!(out.outcomes[0].result_ids.len(), 1);
        let page = h
            .store
            .query_page(out.outcomes[0].result_ids[0], 0, 10)
            .unwrap();
        assert_eq!(page.total_rows, 1);
    }

    // ------------------------------------------------------------------
    // (f) Mid-query cancel: the Hang query signals entry, a watcher task
    // cancels, the race resolves Cancelled; remaining batches follow.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn cancel_mid_query_marks_current_and_remaining_batches_cancelled() {
        let progress: Arc<Mutex<Vec<RunProgress>>> = Arc::new(Mutex::new(Vec::new()));
        let log: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let reg = Arc::new(RunRegistry::new());

        // Handshake: the Hang step signals once it has entered, proving the
        // cancel lands mid-query. `Notify::notify_one` stores a permit when
        // no waiter exists yet, so the watcher below wakes deterministically
        // whether it registers before or after query entry. `release` is
        // NEVER sent, so the query parks until the race discards it.
        let started = Arc::new(Notify::new());
        let (release_tx, release_rx) = oneshot::channel::<()>();
        let _keep_alive = release_tx; // keep the sender alive: park forever.

        let target = 1usize;
        let p = progress.clone();
        let l = log.clone();
        let r = reg.clone();
        let n = started.clone();
        let emit: Box<dyn Fn(RunProgress) + Send + Sync> = Box::new(move |prog: RunProgress| {
            l.lock()
                .unwrap()
                .push(format!("progress:{}", prog.batch_index));
            p.lock().unwrap().push(prog.clone());
            if prog.batch_index == target {
                let reg = r.clone();
                let notifier = n.clone();
                let run_id = prog.run_id;
                tokio::spawn(async move {
                    notifier.notified().await;
                    reg.cancel(run_id);
                });
            }
        });
        let mut h = Harness::new(
            vec![
                Step::Ok(vec![rowset(&["1"])]),
                Step::Hang {
                    started: Some(started),
                    release: release_rx,
                },
                Step::Ok(vec![rowset(&["3"])]),
            ],
            progress,
            log,
            emit,
        );
        // Point the harness at our registry so the watcher cancels the run
        // the runner actually registered (a fresh registry cancels nothing).
        h.registry = reg.clone();
        h.seed().await;
        let out = h
            .run("SELECT 1\nGO\nSELECT 2\nGO\nSELECT 3\n", None, None)
            .await
            .unwrap();

        assert_eq!(h.calls(), vec!["SELECT 1\n", "SELECT 2\n"]);
        assert_eq!(out.outcomes.len(), 3);
        assert_eq!(out.outcomes[0].status, BatchStatus::Ok);
        assert_eq!(out.outcomes[1].status, BatchStatus::Cancelled);
        assert_eq!(out.outcomes[1].error.as_deref(), Some("cancelled by user"));
        assert_eq!(out.outcomes[2].status, BatchStatus::Cancelled);
        assert_eq!(out.outcomes[2].error.as_deref(), Some("cancelled by user"));
        assert!(out.connection_discarded);
        assert!(!h.pool.contains(CONN));
        // Discarded-path batches get NO progress event: only slots 0 and 1.
        let events = h.progress_events();
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].batch_index, 0);
        assert_eq!(events[1].batch_index, 1);
        assert_eq!(events[0].run_id, events[1].run_id);
        assert_eq!(events[0].batch_count, 3);
        assert_eq!(events[0].connection_id, CONN);
        // Batch 0's result survives.
        assert_eq!(out.outcomes[0].result_ids.len(), 1);
    }

    // ------------------------------------------------------------------
    // (g) Wall-clock timeout: Sleep outruns the bound -> Cancelled, the
    // elapsed time is real, and the session is discarded.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn query_timeout_marks_cancelled_with_real_elapsed_and_discards() {
        let mut h = Harness::recording(vec![
            Step::Sleep(Duration::from_millis(1100)),
            Step::Ok(Vec::new()),
        ]);
        h.seed().await;
        let out = h
            .run("SELECT 1\nGO\nSELECT 2\n", None, Some(1))
            .await
            .unwrap();

        assert_eq!(out.outcomes.len(), 2);
        assert_eq!(out.outcomes[0].status, BatchStatus::Cancelled);
        assert_eq!(
            out.outcomes[0].error.as_deref(),
            Some("query timed out after 1s")
        );
        assert!(
            out.outcomes[0].duration_ms >= 1_000,
            "elapsed must reflect the bound"
        );
        assert_eq!(out.outcomes[1].status, BatchStatus::Cancelled);
        assert_eq!(out.outcomes[1].error.as_deref(), Some("cancelled by user"));
        assert!(out.connection_discarded);
        assert!(!h.pool.contains(CONN));
        // Batch 0 timed out -> session discarded -> batch 1 never queries.
        assert_eq!(h.calls(), vec!["SELECT 1\n"]);
    }
    // ------------------------------------------------------------------
    // (h) Engine-reported timeout (DriverError::Timeout) discards exactly
    // like our own bound, carrying the engine's secs in the message.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn engine_timeout_error_discards_like_our_own_bound() {
        let mut h = Harness::recording(vec![
            Step::Err(DriverError::Timeout { secs: 5 }),
            Step::Ok(Vec::new()),
        ]);
        h.seed().await;
        let out = h.run("SELECT 1\nGO\nSELECT 2\n", None, None).await.unwrap();

        assert_eq!(out.outcomes[0].status, BatchStatus::Cancelled);
        assert_eq!(
            out.outcomes[0].error.as_deref(),
            Some("query timed out after 5s")
        );
        assert_eq!(out.outcomes[1].status, BatchStatus::Cancelled);
        assert_eq!(out.outcomes[1].error.as_deref(), Some("cancelled by user"));
        assert!(out.connection_discarded);
        assert!(!h.pool.contains(CONN));
    }

    // ------------------------------------------------------------------
    // (i) Non-timeout engine error: mark Error and CONTINUE (SSMS parity).
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn engine_error_marks_error_and_execution_continues() {
        let mut h = Harness::recording(vec![
            Step::Err(DriverError::engine("mssql", "bad token")),
            Step::Ok(vec![rowset(&["x"])]),
        ]);
        h.seed().await;
        let out = h.run("SELECT 1\nGO\nSELECT 2\n", None, None).await.unwrap();

        assert_eq!(out.outcomes.len(), 2);
        assert_eq!(out.outcomes[0].status, BatchStatus::Error);
        assert_eq!(out.outcomes[0].error.as_deref(), Some("mssql: bad token"));
        assert_eq!(out.outcomes[0].row_count, 0);
        assert!(out.outcomes[0].result_ids.is_empty());
        assert_eq!(out.outcomes[1].status, BatchStatus::Ok);
        assert!(!out.connection_discarded, "a plain error must not discard");
        assert!(h.pool.contains(CONN));
    }

    // ------------------------------------------------------------------
    // (j) Result ids slice per slot; multi-set batches sum row counts.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn result_ids_slice_per_slot_and_multi_set_batches_sum_row_counts() {
        let h = Harness::recording(vec![
            Step::Ok(vec![rowset(&["a"])]),
            Step::Ok(vec![rowset(&["b"]), rowset(&["c1"]), rowset(&["c2"])]),
        ]);
        let out = h.run("SELECT 1\nGO\nSELECT 2\n", None, None).await.unwrap();

        assert_eq!(out.outcomes.len(), 2);
        // Slot 0: one set, one row.
        assert_eq!(out.outcomes[0].row_count, 1);
        assert_eq!(out.outcomes[0].result_ids.len(), 1);
        // Slot 1: three sets, one row each -> row_count 3, three ids.
        assert_eq!(out.outcomes[1].row_count, 3);
        assert_eq!(out.outcomes[1].result_ids.len(), 3);
        // Each stored id pages back to exactly its own set.
        let p0 = h
            .store
            .query_page(out.outcomes[0].result_ids[0], 0, 10)
            .unwrap();
        assert_eq!(p0.rows, vec![vec![serde_json::Value::from("a")]]);
        assert_eq!(p0.total_rows, 1);
        let expected = ["b", "c1", "c2"];
        for (i, id) in out.outcomes[1].result_ids.iter().enumerate() {
            let page = h.store.query_page(*id, 0, 10).unwrap();
            assert_eq!(page.rows[0][0].as_str(), Some(expected[i]));
        }
    }

    // ------------------------------------------------------------------
    // (k) Progress ordering: one event per batch, before each query, with
    // stable run identity and monotonic elapsed.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn progress_events_are_ordered_with_stable_run_identity() {
        let h = Harness::recording(vec![Step::Ok(Vec::new()), Step::Ok(Vec::new())]);
        let out = h.run("SELECT 1\nGO\nSELECT 2\n", None, None).await.unwrap();

        assert_eq!(h.calls(), vec!["SELECT 1\n", "SELECT 2\n"]);
        // Interleaving: progress fires before each query starts.
        assert_eq!(
            h.log_entries(),
            vec![
                "progress:0",
                "query:SELECT 1\n",
                "progress:1",
                "query:SELECT 2\n"
            ]
        );
        let events = h.progress_events();
        assert_eq!(events.len(), 2);
        let run_id = events[0].run_id;
        assert_eq!(events[1].run_id, run_id, "one run id across all events");
        for e in &events {
            assert_eq!(e.connection_id, CONN);
            assert_eq!(e.batch_count, 2);
        }
        assert_eq!(events[0].batch_index, 0);
        assert_eq!(events[1].batch_index, 1);
        assert!(events[1].elapsed_ms >= events[0].elapsed_ms);
        assert!(!out.connection_discarded);
    }

    // ------------------------------------------------------------------
    // (l) Empty and whitespace-only scripts: no queries, no outcomes.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn empty_and_whitespace_only_scripts_produce_no_queries_or_outcomes() {
        let h = Harness::recording(vec![Step::Ok(Vec::new())]);
        let empty = h.run("", None, None).await.unwrap();
        assert!(empty.outcomes.is_empty());
        assert!(!empty.connection_discarded);
        let ws = h.run("  \n\t\n  ", None, None).await.unwrap();
        assert!(ws.outcomes.is_empty());
        assert!(h.calls().is_empty());
        assert!(h.progress_events().is_empty());
    }

    // ------------------------------------------------------------------
    // (m) Registry lifecycle: exactly one run in flight during a run,
    // released on every exit path; unknown-id cancel is a miss.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn registry_holds_exactly_one_run_during_a_run_and_releases_after() {
        let reg = Arc::new(RunRegistry::new());
        assert!(reg.is_empty());
        assert!(!reg.cancel(Uuid::new_v4()), "unknown id must be a miss");

        let progress: Arc<Mutex<Vec<RunProgress>>> = Arc::new(Mutex::new(Vec::new()));
        let observed: Arc<Mutex<Vec<usize>>> = Arc::new(Mutex::new(Vec::new()));
        let obs = observed.clone();
        let r = reg.clone();
        let emit: Box<dyn Fn(RunProgress) + Send + Sync> = Box::new(move |_| {
            obs.lock().unwrap().push(r.len());
        });
        let mut h = Harness::new(
            vec![Step::Ok(Vec::new()), Step::Ok(Vec::new())],
            progress,
            Arc::new(Mutex::new(Vec::new())),
            emit,
        );
        // Point the harness at our registry so the emit closure observes it.
        h.registry = reg.clone();
        let out = h.run("SELECT 1\nGO\nSELECT 2\n", None, None).await.unwrap();

        assert_eq!(out.outcomes.len(), 2);
        // During every progress event, exactly this one run is in flight.
        assert_eq!(*observed.lock().unwrap(), vec![1, 1]);
        // finish-on-every-exit-path: the registry is empty afterwards.
        assert!(reg.is_empty());
        assert_eq!(reg.len(), 0);
        assert!(!reg.cancel(Uuid::new_v4()));
    }

    // ------------------------------------------------------------------
    // (n) Chatter capture: only tiberius DEBUG/INFO/WARN non-noise, non-ACK
    // messages land in the batch message; isolation per batch is pinned by
    // the second (silent) batch having None.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn chatter_is_captured_per_batch_and_joined() {
        crate::editor::capture::install_global_subscriber();
        let h = Harness::recording(vec![
            Step::Chatter(vec![rowset(&["1"])]),
            Step::Ok(Vec::new()),
        ]);
        let out = h.run("SELECT 1\nGO\nSELECT 2\n", None, None).await.unwrap();

        assert_eq!(out.outcomes.len(), 2);
        assert_eq!(
            out.outcomes[0].message.as_deref(),
            Some("Server message one\nServer message two"),
            "noise, login ACK, other targets, ERROR and TRACE must be dropped"
        );
        assert_eq!(out.outcomes[0].status, BatchStatus::Ok);
        assert_eq!(
            out.outcomes[1].message, None,
            "per-batch capture must not leak"
        );
    }

    // ------------------------------------------------------------------
    // (n2) F1 rows-affected messages: the engine-reported DML count is
    // appended as an SSMS-style "(N rows affected)" info line; singular
    // for 1; silent when the count is 0 (SELECTs / SET NOCOUNT ON).
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn rows_affected_appends_counted_message() {
        let h = Harness::recording(vec![
            Step::OkCounted(vec![rowset(&["1"])], 3),
            Step::OkCounted(Vec::new(), 1),
            Step::Ok(Vec::new()),
        ]);
        let out = h.run("UPDATE t SET x=1\nGO\nDELETE FROM t WHERE x=2\nGO\nSELECT 1\n", None, None)
            .await
            .unwrap();

        assert_eq!(out.outcomes.len(), 3);
        assert_eq!(
            out.outcomes[0].message.as_deref(),
            Some("(3 rows affected)"),
            "plural for N > 1"
        );
        assert_eq!(
            out.outcomes[1].message.as_deref(),
            Some("(1 row affected)"),
            "singular for N == 1"
        );
        assert_eq!(
            out.outcomes[2].message, None,
            "count 0 must stay silent"
        );
        // The count never corrupts the row data.
        assert_eq!(out.outcomes[0].row_count, 1);
    }

    #[tokio::test]
    async fn rows_affected_message_stands_alone_without_chatter() {
        let h = Harness::recording(vec![Step::OkCounted(Vec::new(), 7)]);
        // No captured chatter: the count line is the whole message.
        let out = h.run("TRUNCATE TABLE t\n", None, None).await.unwrap();
        assert_eq!(out.outcomes[0].message.as_deref(), Some("(7 rows affected)"));
    }

    // ------------------------------------------------------------------
    // (o) Statement-at-caret narrowing: containment over recorded spans,
    // run-all fallback, repeat preservation, USE preamble independence.
    // ------------------------------------------------------------------
    #[tokio::test]
    async fn statement_at_caret_runs_only_the_containing_batch() {
        let h = Harness::recording(vec![Step::Ok(vec![rowset(&["2"])])]);
        // Line 3 is "SELECT 2": only that batch runs.
        let out = h
            .run_stmt("SELECT 1\nGO\nSELECT 2\nGO\nSELECT 3\n", None, 3)
            .await
            .unwrap();

        assert_eq!(out.outcomes.len(), 1);
        assert_eq!(out.outcomes[0].index, 0);
        assert_eq!(out.outcomes[0].sql, "SELECT 2\n");
        assert_eq!(h.calls(), vec!["SELECT 2\n".to_string()]);
        // Progress reflects the narrowed slot count.
        let prog = h.progress_events();
        assert_eq!(prog.len(), 1);
        assert_eq!(prog[0].batch_count, 1);
    }

    #[tokio::test]
    async fn statement_at_caret_on_separator_or_out_of_range_falls_back_to_run_all() {
        let sql = "SELECT 1\nGO\nSELECT 2\nGO\nSELECT 3\n";
        // Line 2 is the GO separator: no batch contains it -> run ALL.
        let h = Harness::recording(vec![
            Step::Ok(Vec::new()),
            Step::Ok(Vec::new()),
            Step::Ok(Vec::new()),
        ]);
        let out = h.run_stmt(sql, None, 2).await.unwrap();
        assert_eq!(out.outcomes.len(), 3);

        // Line 0 (below the first line) also falls back to run all.
        let h2 = Harness::recording(vec![
            Step::Ok(Vec::new()),
            Step::Ok(Vec::new()),
            Step::Ok(Vec::new()),
        ]);
        let out2 = h2.run_stmt(sql, None, 0).await.unwrap();
        assert_eq!(out2.outcomes.len(), 3);

        // Far beyond the document also falls back.
        let h3 = Harness::recording(vec![
            Step::Ok(Vec::new()),
            Step::Ok(Vec::new()),
            Step::Ok(Vec::new()),
        ]);
        let out3 = h3.run_stmt(sql, None, 99).await.unwrap();
        assert_eq!(out3.outcomes.len(), 3);
    }

    #[tokio::test]
    async fn narrowed_batch_keeps_its_repeat_count() {
        let h = Harness::recording(vec![Step::Ok(Vec::new()), Step::Ok(Vec::new())]);
        // `GO 2` on the containing batch: both repeats run.
        let out = h
            .run_stmt("SELECT 1\nGO 2\nSELECT 2\n", None, 1)
            .await
            .unwrap();
        assert_eq!(out.outcomes.len(), 2);
        assert_eq!(
            h.calls(),
            vec!["SELECT 1\n".to_string(), "SELECT 1\n".to_string()]
        );
    }

    #[tokio::test]
    async fn use_preamble_still_runs_with_narrowing() {
        let h = Harness::recording(vec![Step::Ok(Vec::new()), Step::Ok(Vec::new())]);
        let out = h
            .run_stmt("SELECT 1\nGO\nSELECT 2\n", Some("MyDb"), 3)
            .await
            .unwrap();
        assert_eq!(h.calls()[0], "USE [MyDb];");
        assert_eq!(out.outcomes.len(), 1);
        assert_eq!(out.outcomes[0].sql, "SELECT 2\n");
    }

    #[tokio::test]
    async fn narrowing_uses_faithful_spans_across_unclosed_comments() {
        let h = Harness::recording(vec![Step::Ok(Vec::new())]);
        // Batch 2 spans lines 3-6 (its inner GO on line 4 sits inside the block
        // comment opened by `GO /* x`). A caret on line 4 selects batch 2 —
        // re-splitting the extracted text would have mis-selected it.
        let out = h
            .run_stmt("SELECT 1\nGO /* x\nSELECT 2\nGO\n*/\nSELECT 3\n", None, 4)
            .await
            .unwrap();
        assert_eq!(out.outcomes.len(), 1);
        assert_eq!(out.outcomes[0].sql, "SELECT 2\nGO\n*/\nSELECT 3\n");
    }

    #[tokio::test]
    async fn caret_in_a_go_zero_discarded_batch_runs_nothing() {
        // Faithful semantics: the containing batch has repeats == 0 (`GO 0`),
        // so zero slots run and the outcome is empty. Documented v1 behaviour.
        let h = Harness::recording(Vec::new());
        let out = h
            .run_stmt("SELECT 1\nGO 0\nSELECT 2\n", None, 1)
            .await
            .unwrap();
        assert!(out.outcomes.is_empty());
        assert!(h.calls().is_empty());
    }
}
