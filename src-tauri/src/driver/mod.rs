//! The driver abstraction (architecture.md, "The driver interface").
//!
//! Every engine implements [`Driver`] + [`Session`]; capabilities are declared
//! and the UI adapts to them. Adding an engine = one new module + one
//! [`DriverRegistry`] line — no changes to commands, storage, or frontend.

pub mod mssql;
pub mod types;

pub use mssql::MssqlDriver;
pub use types::{
    BrowseOptions, CONFIG_SCHEMA_VERSION, Capabilities, ColumnMeta, CompletionItem,
    ConnectionConfig, DiagramColumn, DiagramEdge, DiagramGraph, DiagramTable, GridChange,
    GridColumn, GridMeta, GridOpen, GridPage, GridSaveResult, GridSort, MssqlAuth, MssqlTls,
    NodeId, QueryRequest, RowSet, SortDirection, Transport, TreeNode,
};

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

/// Build the registry with every driver Navicator ships. v1 ships SQL Server
/// only; each new engine adds one line here and nothing else.
pub fn default_registry() -> DriverRegistry {
    let mut reg = DriverRegistry::new();
    reg.register(Box::new(MssqlDriver));
    reg
}

use async_trait::async_trait;

/// Result alias for everything crossing the driver boundary.
pub type DriverResult<T> = Result<T, DriverError>;

// ---------------------------------------------------------------------------
// Query-log recording wrapper (M8 Stage C)
// ---------------------------------------------------------------------------

/// Decorates a pooled session and records EVERY statement it sends into the
/// process-wide [`crate::querylog`] ring buffer. The wrapper is applied once,
/// inside [`SessionPool::open`], so both the browse pool and the dedicated
/// editor pool log through the same chokepoint — and the wrapper knows the
/// connection id, which the engine sessions do not.
///
/// Categories follow the roadmap: `Session::query` is `editor` (both pools
/// run user SQL through it), grid open/save is `grid`, and the catalog /
/// DDL / completion / diagram calls are `internal` — those carry engine-
/// internal SQL, so their log entry holds an operation descriptor instead of
/// a raw statement.
pub struct LoggingSession {
    inner: std::sync::Arc<dyn Session>,
    connection_id: String,
    database: Option<String>,
}

impl LoggingSession {
    pub fn new(
        inner: std::sync::Arc<dyn Session>,
        connection_id: String,
        database: Option<String>,
    ) -> Self {
        Self {
            inner,
            connection_id,
            database,
        }
    }
}

#[async_trait]
impl Session for LoggingSession {
    async fn query(&self, q: &QueryRequest) -> DriverResult<Vec<RowSet>> {
        let (sets, _) = self.query_with_rows_affected(q).await?;
        Ok(sets)
    }

    async fn query_with_rows_affected(&self, q: &QueryRequest) -> DriverResult<(Vec<RowSet>, u64)> {
        let start = std::time::Instant::now();
        let out = self.inner.query_with_rows_affected(q).await;
        match out {
            Ok((sets, rows)) => {
                crate::querylog::record_ok(
                    crate::querylog::LogCategory::Editor,
                    &self.connection_id,
                    self.database.clone(),
                    q.sql.clone(),
                    start,
                    crate::querylog::snapshot_rowsets(&sets),
                );
                Ok((sets, rows))
            }
            Err(e) => {
                crate::querylog::record_err(
                    crate::querylog::LogCategory::Editor,
                    &self.connection_id,
                    self.database.clone(),
                    q.sql.clone(),
                    start,
                    e.to_string(),
                );
                Err(e)
            }
        }
    }

    async fn ping(&self) -> DriverResult<()> {
        // #169: the liveness probe is pool plumbing, not a user statement —
        // delegate to the engine's own probe so it stays out of the query log.
        self.inner.ping().await
    }

    async fn browse(&self, parent: NodeId, opts: &BrowseOptions) -> DriverResult<Vec<TreeNode>> {
        let target = if parent.is_root() {
            "(root)".to_owned()
        } else {
            parent.as_str().to_owned()
        };
        self.log_internal("browse", &target, self.inner.browse(parent, opts))
            .await
    }

    async fn ddl(&self, node: NodeId) -> DriverResult<String> {
        let target = node.as_str().to_owned();
        self.log_internal("ddl", &target, self.inner.ddl(node)).await
    }

    /// R3.3 #23: catalog search runs through the pool's session, so it is
    /// logged like browse/ddl (category: editor-adjacent catalog work).
    async fn catalog_search(
        &self,
        pattern: &str,
        opts: &BrowseOptions,
    ) -> DriverResult<Vec<TreeNode>> {
        let target = format!("search '{pattern}'");
        self.log_internal("search", &target, self.inner.catalog_search(pattern, opts))
            .await
    }

    async fn completion_context(
        &self,
        database: Option<&str>,
    ) -> DriverResult<Vec<CompletionItem>> {
        let target = database.unwrap_or("(databases)").to_owned();
        self.log_internal("completion", &target, self.inner.completion_context(database))
            .await
    }

    async fn grid_open(
        &self,
        node: NodeId,
        offset: i64,
        limit: i64,
        sort: Option<GridSort>,
    ) -> DriverResult<GridOpen> {
        let start = std::time::Instant::now();
        let target = format!("{} offset={offset} limit={limit}", node.as_str());
        let out = self.inner.grid_open(node, offset, limit, sort).await;
        let snapshot = out
            .as_ref()
            .ok()
            .map(|open| crate::querylog::snapshot_of(&open.page.columns, &open.page.rows));
        self.record(crate::querylog::LogCategory::Grid, "grid open", &target, &out, start, snapshot);
        out
    }

    async fn grid_save(
        &self,
        node: NodeId,
        changes: Vec<GridChange>,
        force: bool,
    ) -> DriverResult<GridSaveResult> {
        let start = std::time::Instant::now();
        let target = format!("{} ({} changes, force={force})", node.as_str(), changes.len());
        let out = self.inner.grid_save(node, changes, force).await;
        self.record(crate::querylog::LogCategory::Grid, "grid save", &target, &out, start, None);
        out
    }

    async fn diagram_graph(&self, database: &str) -> DriverResult<DiagramGraph> {
        let target = database.to_owned();
        self.log_internal("diagram", &target, self.inner.diagram_graph(database))
            .await
    }

    /// R2.2: pass the engine spid through — the pool hands out THIS wrapper,
    /// so a dropped delegation here silently empties the live-stats overlay
    /// (probe: 19 DMV rows visible from a second connection, overlay empty).
    fn server_spid(&self) -> Option<u32> {
        self.inner.server_spid()
    }

    async fn close(&self) -> DriverResult<()> {
        self.inner.close().await
    }
}

impl LoggingSession {
    /// Shared shape: run an internal call through a closure and record it.
    async fn log_internal<T>(
        &self,
        verb: &str,
        target: &str,
        f: impl std::future::Future<Output = DriverResult<T>>,
    ) -> DriverResult<T> {
        let start = std::time::Instant::now();
        let out = f.await;
        self.record(crate::querylog::LogCategory::Internal, verb, target, &out, start, None);
        out
    }

    /// Record one already-completed call: `Ok` → `record_ok`, `Err` →
    /// `record_err`. The caller picks the category — `internal` for the
    /// catalog/DDL/completion/diagram paths, `grid` for grid open/save.
    fn record<T>(
        &self,
        category: crate::querylog::LogCategory,
        verb: &str,
        target: &str,
        out: &DriverResult<T>,
        start: std::time::Instant,
        snapshot: Option<crate::querylog::LogSnapshot>,
    ) {
        let sql = format!("{verb}: {target}");
        match out {
            Ok(_) => crate::querylog::record_ok(
                category,
                &self.connection_id,
                self.database.clone(),
                sql,
                start,
                snapshot,
            ),
            Err(e) => crate::querylog::record_err(
                category,
                &self.connection_id,
                self.database.clone(),
                sql,
                start,
                e.to_string(),
            ),
        }
    }
}

/// All errors that can cross the driver boundary. Engine errors carry the
/// engine tag so the UI can attribute them; `Config` means the caller passed
/// something invalid (fixable by the user), `Timeout` means the operation
/// exceeded its bound (connection should be discarded, not retried blindly —
/// M0 timeout policy).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DriverError {
    /// Invalid or unusable connection configuration.
    #[error("invalid connection config: {0}")]
    Config(String),
    /// An engine-level failure. `engine` is the driver id (e.g. "mssql").
    #[error("{engine}: {message}")]
    Engine {
        engine: &'static str,
        message: String,
    },
    /// An operation exceeded its time bound.
    #[error("timed out after {secs}s")]
    Timeout { secs: u64 },
    /// No driver is registered for the requested engine.
    #[error("unknown engine '{0}'")]
    UnknownEngine(String),
}

impl DriverError {
    /// Wrap any `Display` error as an engine error for the given driver id.
    pub fn engine(engine: &'static str, message: impl std::fmt::Display) -> Self {
        DriverError::Engine {
            engine,
            message: message.to_string(),
        }
    }
}

/// One engine. Implementations are stateless; all state lives in sessions.
#[async_trait]
pub trait Driver: Send + Sync {
    /// Stable engine tag, e.g. `"mssql"`, `"postgresql"`.
    fn id(&self) -> &'static str;
    /// Human-readable name for UI labels.
    fn display_name(&self) -> &'static str;
    /// What this engine can do; drives UI visibility.
    fn capabilities(&self) -> Capabilities;
    /// Open a session. The config must already pass `validate()`.
    async fn connect(&self, cfg: &ConnectionConfig) -> DriverResult<Box<dyn Session>>;
}

/// A live connection. Generic operations only — no relational vocabulary.
#[async_trait]
pub trait Session: Send + Sync {
    /// Execute and return every result set the batch produces, in order.
    async fn query(&self, q: &QueryRequest) -> DriverResult<Vec<RowSet>>;
    /// Like [`Session::query`], plus the engine-reported DML rows-affected
    /// total for the batch (SSMS "(N rows affected)" parity, post-v1 F1).
    /// Only counts statements that produced NO result set — a SELECT's own
    /// Done count is the row count, already reported separately. Engines
    /// that cannot observe Done counts (or batches they route through a
    /// count-blind path) answer 0. Default: delegate to [`Session::query`].
    async fn query_with_rows_affected(&self, q: &QueryRequest) -> DriverResult<(Vec<RowSet>, u64)> {
        Ok((self.query(q).await?, 0))
    }
    /// #169 liveness probe: a trivial round trip that answers `Ok(())` iff the
    /// session is alive. Default: `SELECT 1` through [`Session::query`]; an
    /// engine with a cheaper native probe may override.
    async fn ping(&self) -> DriverResult<()> {
        self.query(&QueryRequest::sql("SELECT 1")).await.map(|_| ())
    }
    /// Fetch children of `parent` (root for the top level). Engines return
    /// whatever tree shape they have; the frontend renders it generically.
    /// `opts` controls system-object visibility (default: hidden).
    async fn browse(&self, parent: NodeId, opts: &BrowseOptions) -> DriverResult<Vec<TreeNode>>;
    /// DDL text for one node. Engines that cannot produce DDL for the node's
    /// kind answer [`DriverError::Config`] (fixable by the caller's choice of
    /// node, not by retrying).
    async fn ddl(&self, node: NodeId) -> DriverResult<String>;
    /// R3.3 #23 (SSMS "Find in Object Explorer" parity): search the engine's
    /// catalog for nodes whose name CONTAINS `pattern` (case-insensitive
    /// substring). Returns full [`TreeNode`]s carrying the SAME deterministic
    /// ids `browse` produces, so the frontend can select a hit and expand its
    /// ancestors without a second request. `opts` controls system-object
    /// visibility with the same semantics as [`Session::browse`]. Engines
    /// without catalog search answer [`DriverError::Config`] — same default
    /// posture as [`Session::grid_open`], so an engine opts in by overriding.
    async fn catalog_search(
        &self,
        pattern: &str,
        opts: &BrowseOptions,
    ) -> DriverResult<Vec<TreeNode>> {
        let _ = (pattern, opts);
        Err(DriverError::Config(
            "catalog search is not supported by this engine".into(),
        ))
    }
    /// Autocomplete metadata for editor IntelliSense (M3 Stage B). `None`
    /// lists databases; `Some(db)` lists that database's schemas, objects,
    /// and table/view columns. System objects stay hidden (tree-consistent
    /// default). Engines without catalog metadata answer
    /// [`DriverError::Config`].
    async fn completion_context(&self, database: Option<&str>)
    -> DriverResult<Vec<CompletionItem>>;
    /// M4 CRUD grid: open `node` for editing — edit metadata plus one page of
    /// rows (`offset`/`limit`, both 0-based; negative is a caller mistake).
    /// `sort` optionally overrides the ORDER BY for the page query (Stage F);
    /// engines without grid support answer [`DriverError::Config`] (fixable by
    /// the caller's choice of engine/node, not by retrying) — that default is
    /// exactly this impl, so an engine opts in by overriding it alone.
    async fn grid_open(
        &self,
        node: NodeId,
        offset: i64,
        limit: i64,
        sort: Option<GridSort>,
    ) -> DriverResult<GridOpen> {
        let _ = (node, offset, limit, sort);
        Err(DriverError::Config(
            "grid editing is not supported by this engine".into(),
        ))
    }
    /// M4 CRUD grid: apply pending edits to `node`'s target in one transaction
    /// (M4 Stage B). Any conflict rolls back EVERY change and reports the
    /// conflicting indices; `force` relaxes the conflict check (engine decides
    /// what that means — for SQL Server it keeps key-only WHERE conditions).
    /// Engines without grid support answer [`DriverError::Config`] — same
    /// default as [`Session::grid_open`], so an engine opts in by overriding.
    async fn grid_save(
        &self,
        node: NodeId,
        changes: Vec<GridChange>,
        force: bool,
    ) -> DriverResult<GridSaveResult> {
        let _ = (node, changes, force);
        Err(DriverError::Config(
            "grid editing is not supported by this engine".into(),
        ))
    }
    /// M6 ER diagram: the whole database's graph — every user table as a card
    /// (columns with type + PK/nullable flags) and every FK as an edge
    /// (m6-er-diagrams.md task 1). Engines without graph support answer
    /// [`DriverError::Config`] — same default as [`Session::grid_open`], so an
    /// engine opts in by overriding this alone.
    async fn diagram_graph(&self, database: &str) -> DriverResult<DiagramGraph> {
        let _ = database;
        Err(DriverError::Config(
            "ER diagrams are not supported by this engine".into(),
        ))
    }
    /// R2.2: the engine-side session id of this session (SQL Server spid),
    /// for correlating `sys.dm_exec_query_profiles` rows with the session.
    /// `None` = unknown (engines cache it at connect time; never a round
    /// trip — the session may be mid-batch behind its own mutex). The live
    /// stats overlay hides itself when this is `None`.
    fn server_spid(&self) -> Option<u32> {
        None
    }
    /// Close the session. Idempotent.
    async fn close(&self) -> DriverResult<()>;
}

/// Opaque `Debug` for the trait object so `Arc<dyn Session>` satisfies
/// `Debug` (enables `expect`/`unwrap`/`expect_err` on pooled results in
/// tests). The underlying session is engine-private; there is nothing
/// meaningful to print.
impl std::fmt::Debug for dyn Session {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Session")
    }
}

/// Engine registry. Drivers self-register; lookup is by engine tag.
#[derive(Default)]
pub struct DriverRegistry {
    drivers: Vec<Box<dyn Driver>>,
}

impl DriverRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a driver. Last registration for an id wins on lookup.
    pub fn register(&mut self, driver: Box<dyn Driver>) {
        self.drivers.push(driver);
    }

    /// Look up a driver by engine tag.
    pub fn get(&self, engine: &str) -> Option<&dyn Driver> {
        self.drivers
            .iter()
            .map(|d| d.as_ref())
            .rev()
            .find(|d| d.id() == engine)
    }

    /// All registered engine tags, in registration order.
    pub fn engines(&self) -> Vec<&'static str> {
        self.drivers.iter().map(|d| d.id()).collect()
    }
}

// ---------------------------------------------------------------------------
// Session pool
// ---------------------------------------------------------------------------

/// Live sessions keyed by connection id (M2: one pooled session per open
/// connection, shared by every browse/DDL command).
///
/// Opening is two-phase — check, unlock, connect, relock, insert-if-absent —
/// so concurrent duplicate opens race freely: the first writer wins and the
/// loser closes its own duplicate (best effort). `get` clones the `Arc`;
/// `close` removes the entry and closes it, idempotently. Poisoned locks are
/// recovered via `into_inner`, never propagated.
#[derive(Default)]
pub struct SessionPool {
    inner: Mutex<HashMap<String, Arc<dyn Session>>>,
}

/// The initial database named in a connection config, for query-log tagging.
/// A config without one (server default database) answers `None`.
fn config_database(cfg: &ConnectionConfig) -> Option<String> {
    match cfg {
        ConnectionConfig::Mssql { database, .. } => database.clone(),
    }
}

impl SessionPool {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Arc<dyn Session>>> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The pooled session for `id`, if open. Cloned `Arc` — the caller holds
    /// its own reference independent of the pool entry.
    pub fn get(&self, id: &str) -> Option<Arc<dyn Session>> {
        self.lock().get(id).cloned()
    }

    /// Whether a session is pooled for `id`.
    pub fn contains(&self, id: &str) -> bool {
        self.lock().contains_key(id)
    }

    /// Open (or reuse) the session for `id`. See the type docs for the race
    /// semantics: a concurrent duplicate open loses and its fresh session is
    /// closed, never pooled.
    ///
    /// The lock guard is scoped to a block with no await inside it, so the
    /// future stays `Send` (std `MutexGuard` is not `Send`); the race loser's
    /// best-effort close happens only after the guard is released.
    pub async fn open(
        &self,
        driver: &dyn Driver,
        id: &str,
        cfg: &ConnectionConfig,
    ) -> DriverResult<Arc<dyn Session>> {
        if let Some(existing) = self.get(id) {
            // #169: a pooled session may have died while idle (server restart,
            // dropped connection). Probe before handing it out so no caller
            // ever receives a dead handle; a dead one is discarded here and
            // the fresh-connect path below builds its replacement.
            if existing.ping().await.is_ok() {
                return Ok(existing);
            }
            {
                let mut map = self.lock();
                if matches!(map.get(id), Some(cur) if Arc::ptr_eq(cur, &existing)) {
                    map.remove(id);
                }
            }
            let _ = existing.close().await;
        }
        // Connect outside the lock (connect is slow; the lock must not be
        // held across an await).
        let fresh: Arc<dyn Session> = Arc::from(driver.connect(cfg).await?);
        // M8 Stage C: every pooled session — browse AND editor, both pools
        // open through this method — is wrapped in a LoggingSession so the
        // process-wide query log sees every statement this connection sends.
        let logged: Arc<dyn Session> = Arc::new(LoggingSession::new(
            fresh.clone(),
            id.to_owned(),
            config_database(cfg),
        ));
        // Phase 2: insert-if-absent under the lock.
        let raced: Option<Arc<dyn Session>> = {
            let mut map = self.lock();
            match map.get(id) {
                Some(existing) => Some(existing.clone()),
                None => {
                    map.insert(id.to_owned(), logged.clone());
                    None
                }
            }
        };
        if let Some(winner) = raced {
            // Race loser: keep the winner, close our duplicate best-effort.
            let _ = logged.close().await;
            return Ok(winner);
        }
        Ok(logged)
    }

    /// Remove and close the session for `id`. Idempotent: closing an
    /// unknown/closed id is a no-op, never an error.
    pub async fn close(&self, id: &str) {
        let taken = self.lock().remove(id);
        if let Some(session) = taken {
            let _ = session.close().await;
        }
    }

    /// #169 liveness probe for the pooled session `id`. `Ok(())` iff a
    /// session exists for `id` and answers [`Session::ping`]; a dead one is
    /// removed and closed (best-effort) so the next [`SessionPool::open`]
    /// builds a replacement, and the engine's error propagates so callers
    /// know the session died. An unknown id counts as dead.
    pub async fn reconnect(&self, id: &str) -> DriverResult<()> {
        let session = self
            .get(id)
            .ok_or_else(|| DriverError::Config(format!("no open session for '{id}'")))?;
        match session.ping().await {
            Ok(()) => {
                // Alive: the slot still holds this exact session unless a
                // concurrent close removed it or an open replaced it — in
                // both cases our clone is an extra copy to discard. The
                // guard is scoped with no await inside it (Send future);
                // the discard close happens only after it is released.
                let discard = {
                    let mut map = self.lock();
                    match map.get(id) {
                        None => {
                            map.insert(id.to_owned(), session.clone());
                            false
                        }
                        Some(cur) if !Arc::ptr_eq(cur, &session) => true,
                        _ => false,
                    }
                };
                if discard {
                    let _ = session.close().await;
                }
                Ok(())
            }
            Err(e) => {
                {
                    let mut map = self.lock();
                    if matches!(map.get(id), Some(cur) if Arc::ptr_eq(cur, &session)) {
                        map.remove(id);
                    }
                }
                let _ = session.close().await;
                Err(e)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::sync::mpsc;

    struct FakeDriver;

    #[async_trait]
    impl Driver for FakeDriver {
        fn id(&self) -> &'static str {
            "fake"
        }
        fn display_name(&self) -> &'static str {
            "Fake"
        }
        fn capabilities(&self) -> Capabilities {
            Capabilities {
                sql_editor: false,
                catalog_browser: false,
                crud_grid: false,
                er_diagrams: false,
                transactions: false,
                bulk_import: false,
                batch_execution: false,
            }
        }
        async fn connect(&self, _cfg: &ConnectionConfig) -> DriverResult<Box<dyn Session>> {
            Err(DriverError::Config("not implemented in tests".into()))
        }
    }

    /// Minimal session for pool tests: tracks whether `close` was called.
    struct FakeSession {
        closed: Arc<AtomicBool>,
    }

    #[async_trait]
    impl Session for FakeSession {
        async fn query(&self, _q: &QueryRequest) -> DriverResult<Vec<RowSet>> {
            Ok(Vec::new())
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
        ) -> DriverResult<Vec<CompletionItem>> {
            Ok(Vec::new())
        }
        async fn close(&self) -> DriverResult<()> {
            self.closed.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    /// #169 probe fixture: sessions whose liveness the test flips through a
    /// shared `dead` flag. Every `connect` makes a fresh session and records
    /// its closed flag in `made` so tests can watch discards.
    struct PingDriver {
        dead: Arc<AtomicBool>,
        made: Arc<Mutex<Vec<Arc<AtomicBool>>>>,
    }

    #[async_trait]
    impl Driver for PingDriver {
        fn id(&self) -> &'static str {
            "ping-fixture"
        }
        fn display_name(&self) -> &'static str {
            "Ping fixture"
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
            let closed = Arc::new(AtomicBool::new(false));
            self.made.lock().unwrap().push(closed.clone());
            Ok(Box::new(PingSession {
                closed,
                dead: self.dead.clone(),
            }))
        }
    }

    struct PingSession {
        closed: Arc<AtomicBool>,
        dead: Arc<AtomicBool>,
    }

    #[async_trait]
    impl Session for PingSession {
        async fn query(&self, _q: &QueryRequest) -> DriverResult<Vec<RowSet>> {
            Ok(Vec::new())
        }
        async fn ping(&self) -> DriverResult<()> {
            if self.dead.load(Ordering::SeqCst) {
                Err(DriverError::Engine {
                    engine: "ping-fixture",
                    message: "connection reset by peer".into(),
                })
            } else {
                Ok(())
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
        ) -> DriverResult<Vec<CompletionItem>> {
            Ok(Vec::new())
        }
        async fn close(&self) -> DriverResult<()> {
            self.closed.store(true, Ordering::SeqCst);
            Ok(())
        }
    }

    /// Driver whose `connect` blocks until the test lets it through: both
    /// concurrent opens enter `connect`, then the test releases them so the
    /// race resolves deterministically. `proceed` is a tokio mutex so its
    /// guard is `Send` (the connect future is spawned).
    struct GatedDriver {
        started: mpsc::Sender<()>,
        proceed: tokio::sync::Mutex<mpsc::Receiver<()>>,
        made: Arc<Mutex<Vec<Arc<AtomicBool>>>>,
    }

    #[async_trait]
    impl Driver for GatedDriver {
        fn id(&self) -> &'static str {
            "gated"
        }
        fn display_name(&self) -> &'static str {
            "Gated"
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
            let _ = self.started.send(()).await;
            let _ = self.proceed.lock().await.recv().await;
            let flag = Arc::new(AtomicBool::new(false));
            // std mutex, but no await while the guard is held.
            self.made.lock().unwrap().push(flag.clone());
            Ok(Box::new(FakeSession { closed: flag }))
        }
    }

    fn dummy_cfg() -> ConnectionConfig {
        ConnectionConfig::Mssql {
            version: CONFIG_SCHEMA_VERSION,
            host: "localhost".to_owned(),
            port: None,
            instance: None,
            database: None,
            auth: MssqlAuth::Windows,
            tls: MssqlTls::default(),
            transport: Transport::Tcp,
            query_timeout_secs: None,
            application_name: "test".to_owned(),
        }
    }

    #[test]
    fn registry_lookup_and_order() {
        let mut reg = DriverRegistry::new();
        assert!(reg.get("fake").is_none());
        assert!(reg.engines().is_empty());

        reg.register(Box::new(FakeDriver));
        assert_eq!(reg.engines(), vec!["fake"]);
        let d = reg.get("fake").expect("registered");
        assert_eq!(d.display_name(), "Fake");
        assert!(!d.capabilities().sql_editor);
    }

    #[test]
    fn registry_last_registration_wins() {
        let mut reg = DriverRegistry::new();
        reg.register(Box::new(FakeDriver));
        reg.register(Box::new(FakeDriver));
        assert_eq!(reg.engines().len(), 2);
        assert!(reg.get("fake").is_some());
        assert!(reg.get("nope").is_none());
    }

    #[test]
    fn error_display() {
        let e = DriverError::Config("bad host".into());
        assert_eq!(e.to_string(), "invalid connection config: bad host");
        let e = DriverError::Engine {
            engine: "mssql",
            message: "boom".into(),
        };
        assert_eq!(e.to_string(), "mssql: boom");
        let e = DriverError::Timeout { secs: 20 };
        assert_eq!(e.to_string(), "timed out after 20s");
        let e = DriverError::UnknownEngine("mongo".into());
        assert_eq!(e.to_string(), "unknown engine 'mongo'");
    }

    // -- SessionPool ----------------------------------------------------------

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn pool_open_reuses_and_get_clones_arc() {
        // The wrapped session records into the global query log (line: s3.query
        // below), so this test must hold the cross-module test lock.
        let _guard = crate::querylog::test_lock();
        let pool = SessionPool::new();
        let cfg = dummy_cfg();
        // FakeDriver's connect errors; use a trivial inline driver instead.
        struct TrivialDriver;
        #[async_trait]
        impl Driver for TrivialDriver {
            fn id(&self) -> &'static str {
                "trivial"
            }
            fn display_name(&self) -> &'static str {
                "Trivial"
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
                Ok(Box::new(FakeSession {
                    closed: Arc::new(AtomicBool::new(false)),
                }))
            }
        }

        assert!(!pool.contains("c1"));
        assert!(pool.get("c1").is_none());
        let s1 = pool.open(&TrivialDriver, "c1", &cfg).await.expect("open");
        assert!(pool.contains("c1"));
        // Second open reuses the pooled session (same Arc identity).
        let s2 = pool.open(&TrivialDriver, "c1", &cfg).await.expect("reuse");
        assert!(Arc::ptr_eq(&s1, &s2));
        // get clones the Arc; the clone stays usable after removal.
        let s3 = pool.get("c1").expect("get");
        assert!(Arc::ptr_eq(&s1, &s3));
        pool.close("c1").await;
        assert!(!pool.contains("c1"));
        // The cloned Arc still answers (its own close is independent).
        s3.query(&QueryRequest::sql("SELECT 1"))
            .await
            .expect("clone alive");
        s3.close().await.expect("clone close");
    }

    #[tokio::test]
    async fn pool_close_is_idempotent() {
        let pool = SessionPool::new();
        // Closing an unknown id is a no-op, never an error.
        pool.close("never-opened").await;
        pool.close("never-opened").await;
        assert!(!pool.contains("never-opened"));
    }

    // -- #169 liveness probe ---------------------------------------------------

    #[tokio::test]
    async fn reconnect_reports_alive_and_discards_dead() {
        let pool = SessionPool::new();
        let dead = Arc::new(AtomicBool::new(false));
        let driver = PingDriver {
            dead: dead.clone(),
            made: Arc::new(Mutex::new(Vec::new())),
        };
        pool.open(&driver, "c1", &dummy_cfg()).await.expect("open");
        // Alive: stays pooled, untouched.
        pool.reconnect("c1").await.expect("alive");
        assert!(pool.contains("c1"));
        assert!(!driver.made.lock().unwrap()[0].load(Ordering::SeqCst));
        // Dead: removed from the pool, closed, engine error propagates.
        dead.store(true, Ordering::SeqCst);
        let err = pool.reconnect("c1").await.expect_err("dead");
        assert!(err.to_string().contains("connection reset by peer"));
        assert!(!pool.contains("c1"));
        assert!(driver.made.lock().unwrap()[0].load(Ordering::SeqCst));
        // Unknown id is dead too — and never panics.
        assert!(pool.reconnect("ghost").await.is_err());
    }

    #[tokio::test]
    async fn open_replaces_a_dead_pooled_session() {
        let dead = Arc::new(AtomicBool::new(false));
        let driver = PingDriver {
            dead: dead.clone(),
            made: Arc::new(Mutex::new(Vec::new())),
        };
        let pool = SessionPool::new();
        let first = pool.open(&driver, "c1", &dummy_cfg()).await.expect("open");
        dead.store(true, Ordering::SeqCst);
        // The reuse path pings before handing out: the dead entry is
        // discarded (and closed) and the caller gets a fresh replacement.
        let second = pool.open(&driver, "c1", &dummy_cfg()).await.expect("reopen");
        assert!(!Arc::ptr_eq(&first, &second));
        assert!(pool.contains("c1"));
        assert!(driver.made.lock().unwrap()[0].load(Ordering::SeqCst));
        assert!(!driver.made.lock().unwrap()[1].load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn reconnect_alive_session_is_not_duplicated() {
        let dead = Arc::new(AtomicBool::new(false));
        let driver = PingDriver {
            dead: dead.clone(),
            made: Arc::new(Mutex::new(Vec::new())),
        };
        let pool = SessionPool::new();
        let first = pool.open(&driver, "c1", &dummy_cfg()).await.expect("open");
        pool.reconnect("c1").await.expect("alive");
        // The alive probe restored the very same Arc — no duplicate session.
        assert!(Arc::ptr_eq(&first, &pool.get("c1").expect("still pooled")));
        assert_eq!(driver.made.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    // The test lock is a std mutex held across awaits; safe here because the
    // tokio test runtime is single-threaded and no locked resource is awaited.
    #[allow(clippy::await_holding_lock)]
    async fn logging_session_records_every_statement_with_categories() {
        use crate::querylog::LogCategory;
        let _guard = crate::querylog::test_lock();
        crate::querylog::reset();
        crate::querylog::set_cap(50);
        let inner: Arc<dyn Session> = Arc::new(FakeSession {
            closed: Arc::new(AtomicBool::new(false)),
        });
        let logged = LoggingSession::new(inner, "c-log".into(), Some("db".into()));
        logged
            .query(&QueryRequest::sql("SELECT 1"))
            .await
            .expect("query");
        logged
            .browse(NodeId::root(), &BrowseOptions::default())
            .await
            .expect("browse");
        let all = crate::querylog::list(None, None, 0);
        assert_eq!(all.len(), 2, "both statements recorded");
        // Newest first: the browse (internal) entry is on top.
        assert_eq!(all[0].category, LogCategory::Internal);
        assert!(all[0].sql.starts_with("browse:"), "descriptor, not raw SQL");
        assert_eq!(all[0].connection_id, "c-log");
        assert_eq!(all[0].database.as_deref(), Some("db"));
        assert_eq!(all[1].category, LogCategory::Editor);
        assert_eq!(all[1].sql, "SELECT 1");
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn pool_open_wraps_sessions_so_statements_are_logged() {
        let _guard = crate::querylog::test_lock();
        crate::querylog::reset();
        crate::querylog::set_cap(50);
        struct WrapDriver;
        #[async_trait]
        impl Driver for WrapDriver {
            fn id(&self) -> &'static str {
                "wrap"
            }
            fn display_name(&self) -> &'static str {
                "Wrap"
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
                Ok(Box::new(FakeSession {
                    closed: Arc::new(AtomicBool::new(false)),
                }))
            }
        }
        let pool = SessionPool::new();
        let s = pool
            .open(&WrapDriver, "c-wrap", &dummy_cfg())
            .await
            .expect("open");
        s.query(&QueryRequest::sql("SELECT 2")).await.expect("query");
        let all = crate::querylog::list(None, None, 0);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].connection_id, "c-wrap");
        assert_eq!(all[0].sql, "SELECT 2");
    }

    /// R2.2 regression: the pool wraps every session in `LoggingSession`, and
    /// `live_stats` reads the spid through that wrapper. A wrapper that drops
    /// the delegation makes the live overlay silently empty (probe: 19 DMV
    /// rows visible from a second connection, `live_stats` returned none).
    #[tokio::test]
    async fn pooled_session_preserves_server_spid() {
        struct SpidSession {
            spid: Option<u32>,
            closed: Arc<AtomicBool>,
        }
        #[async_trait]
        impl Session for SpidSession {
            async fn query(&self, _q: &QueryRequest) -> DriverResult<Vec<RowSet>> {
                Ok(Vec::new())
            }
            async fn browse(&self, _parent: NodeId, _opts: &BrowseOptions) -> DriverResult<Vec<TreeNode>> {
                Ok(Vec::new())
            }
            async fn ddl(&self, _node: NodeId) -> DriverResult<String> {
                Ok(String::new())
            }
            async fn completion_context(&self, _database: Option<&str>) -> DriverResult<Vec<CompletionItem>> {
                Ok(Vec::new())
            }
            fn server_spid(&self) -> Option<u32> {
                self.spid
            }
            async fn close(&self) -> DriverResult<()> {
                self.closed.store(true, Ordering::SeqCst);
                Ok(())
            }
        }
        struct SpidDriver {
            spid: Option<u32>,
        }
        #[async_trait]
        impl Driver for SpidDriver {
            fn id(&self) -> &'static str {
                "spid-fixture"
            }
            fn display_name(&self) -> &'static str {
                "Spid fixture"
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
                Ok(Box::new(SpidSession {
                    spid: self.spid,
                    closed: Arc::new(AtomicBool::new(false)),
                }))
            }
        }
        // The wrapper alone must delegate …
        let bare: Arc<dyn Session> = Arc::new(SpidSession {
            spid: Some(52),
            closed: Arc::new(AtomicBool::new(false)),
        });
        assert_eq!(
            LoggingSession::new(bare, "c-spid".into(), None).server_spid(),
            Some(52),
            "wrapper delegation"
        );
        // … and the pool's open path (the wrapper the app actually hands out)
        // must preserve it — including the None (unknown) case.
        let pool = SessionPool::new();
        let known = pool
            .open(&SpidDriver { spid: Some(63) }, "c-spid-known", &dummy_cfg())
            .await
            .expect("open");
        assert_eq!(known.server_spid(), Some(63), "pooled delegation");
        let unknown = pool
            .open(&SpidDriver { spid: None }, "c-spid-unknown", &dummy_cfg())
            .await
            .expect("open");
        assert_eq!(unknown.server_spid(), None, "pooled unknown stays None");
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn grid_calls_record_as_grid_category_and_snapshot_the_page() {
        use crate::querylog::LogCategory;
        let _guard = crate::querylog::test_lock();
        crate::querylog::reset();
        crate::querylog::set_cap(50);
        // A session with grid support: grid_open succeeds with one row; the
        // trait-default grid_save is NOT overridden (Err — unsupported engine).
        struct GridSession;
        #[async_trait]
        impl Session for GridSession {
            async fn query(&self, _q: &QueryRequest) -> DriverResult<Vec<RowSet>> {
                Ok(Vec::new())
            }
            async fn browse(&self, _parent: NodeId, _opts: &BrowseOptions) -> DriverResult<Vec<TreeNode>> {
                Ok(Vec::new())
            }
            async fn ddl(&self, _node: NodeId) -> DriverResult<String> {
                Ok(String::new())
            }
            async fn completion_context(&self, _db: Option<&str>) -> DriverResult<Vec<CompletionItem>> {
                Ok(Vec::new())
            }
            async fn grid_open(
                &self,
                _node: NodeId,
                _offset: i64,
                _limit: i64,
                _sort: Option<GridSort>,
            ) -> DriverResult<GridOpen> {
                Ok(GridOpen {
                    meta: GridMeta {
                        columns: Vec::new(),
                        key_columns: Vec::new(),
                        read_only_reason: None,
                    },
                    page: GridPage {
                        columns: vec![ColumnMeta {
                            name: "id".into(),
                            type_tag: "int".into(),
                        }],
                        rows: vec![vec![serde_json::json!(7)]],
                        total_rows: Some(1),
                        warning: None,
                    },
                })
            }
            async fn close(&self) -> DriverResult<()> {
                Ok(())
            }
        }
        let logged = LoggingSession::new(Arc::new(GridSession), "c-grid".into(), None);
        let node = NodeId::new("dbo.T");
        logged.grid_open(node, 0, 10, None).await.expect("grid_open");
        // Trait-default grid_save errors — that failure must log too.
        let err = logged.grid_save(NodeId::new("dbo.T"), Vec::new(), false).await;
        assert!(err.is_err(), "unsupported engine must surface the error");

        let all = crate::querylog::list(None, None, 0);
        assert_eq!(all.len(), 2, "both grid calls recorded");
        assert_eq!(all[0].category, LogCategory::Grid, "grid_save (newest first)");
        assert_eq!(all[0].status, "error");
        assert!(all[0].sql.starts_with("grid save: dbo.T"), "descriptor: {}", all[0].sql);
        assert_eq!(all[1].category, LogCategory::Grid, "grid_open");
        assert_eq!(all[1].status, "ok");
        let snap = all[1].snapshot.as_ref().expect("grid_open snapshot");
        assert_eq!(snap.total_rows, 1);
        assert_eq!(snap.rows, vec![vec![serde_json::json!(7)]]);
        assert!(!snap.truncated);
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn query_errors_record_with_editor_category_and_status_error() {
        use crate::querylog::LogCategory;
        let _guard = crate::querylog::test_lock();
        crate::querylog::reset();
        crate::querylog::set_cap(50);
        struct FailSession;
        #[async_trait]
        impl Session for FailSession {
            async fn query(&self, _q: &QueryRequest) -> DriverResult<Vec<RowSet>> {
                Err(DriverError::Engine {
                    engine: "mssql",
                    message: "bad grammar".into(),
                })
            }
            async fn browse(&self, _parent: NodeId, _opts: &BrowseOptions) -> DriverResult<Vec<TreeNode>> {
                Ok(Vec::new())
            }
            async fn ddl(&self, _node: NodeId) -> DriverResult<String> {
                Ok(String::new())
            }
            async fn completion_context(&self, _db: Option<&str>) -> DriverResult<Vec<CompletionItem>> {
                Ok(Vec::new())
            }
            async fn close(&self) -> DriverResult<()> {
                Ok(())
            }
        }
        let logged = LoggingSession::new(Arc::new(FailSession), "c-fail".into(), None);
        let out = logged.query(&QueryRequest::sql("SELECT (")).await;
        assert!(out.is_err(), "the error must propagate unchanged");
        let all = crate::querylog::list(None, None, 0);
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].category, LogCategory::Editor);
        assert_eq!(all[0].status, "error");
        assert!(all[0].error.as_deref().unwrap().contains("bad grammar"));
        assert!(all[0].snapshot.is_none(), "failed statements carry no snapshot");
    }

    #[tokio::test]
    #[allow(clippy::await_holding_lock)]
    async fn pool_concurrent_open_first_writer_wins() {
        // s1.query at the end records into the global query log: hold the lock.
        let _guard = crate::querylog::test_lock();
        let (started_tx, mut started_rx) = mpsc::channel::<()>(4);
        let (proceed_tx, proceed_rx) = mpsc::channel::<()>(4);
        let made: Arc<Mutex<Vec<Arc<AtomicBool>>>> = Arc::new(Mutex::new(Vec::new()));
        let driver = Arc::new(GatedDriver {
            started: started_tx,
            proceed: tokio::sync::Mutex::new(proceed_rx),
            made: made.clone(),
        });

        let pool = Arc::new(SessionPool::new());
        let cfg = dummy_cfg();
        // Spawned futures must be 'static: move Arc clones into the block.
        let h1 = tokio::spawn({
            let pool = pool.clone();
            let driver = driver.clone();
            let cfg = cfg.clone();
            async move { pool.open(driver.as_ref(), "race", &cfg).await }
        });
        // Wait until the first open is inside connect.
        started_rx.recv().await.expect("first enter");
        let h2 = tokio::spawn({
            let pool = pool.clone();
            let driver = driver.clone();
            let cfg = cfg.clone();
            async move { pool.open(driver.as_ref(), "race", &cfg).await }
        });
        started_rx.recv().await.expect("second enter");

        // Release both connects.
        proceed_tx.send(()).await.expect("release 1");
        proceed_tx.send(()).await.expect("release 2");

        let s1 = h1.await.expect("task 1").expect("open 1");
        let s2 = h2.await.expect("task 2").expect("open 2");
        // Both callers got the SAME (first-writer) session.
        assert!(Arc::ptr_eq(&s1, &s2));
        assert!(pool.contains("race"));
        // Exactly one of the two created sessions was closed: the loser's.
        // Guard is scoped so it is not held across the await below.
        let closed_count = {
            let flags = made.lock().unwrap();
            assert_eq!(flags.len(), 2);
            flags.iter().filter(|f| f.load(Ordering::SeqCst)).count()
        };
        assert_eq!(closed_count, 1, "exactly the race loser must be closed");
        // The winner stays open.
        assert!(!s1.query(&QueryRequest::sql("SELECT 1")).await.is_err());
    }

    #[tokio::test]
    async fn pool_open_error_propagates_and_pools_nothing() {
        let pool = SessionPool::new();
        // FakeDriver::connect always errors.
        let err = pool
            .open(&FakeDriver, "bad", &dummy_cfg())
            .await
            .expect_err("connect fails");
        assert!(
            err.to_string().contains("not implemented"),
            "unexpected: {err}"
        );
        assert!(!pool.contains("bad"));
        assert!(pool.get("bad").is_none());
    }
}
