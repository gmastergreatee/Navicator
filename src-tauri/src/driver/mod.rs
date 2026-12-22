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
    /// Fetch children of `parent` (root for the top level). Engines return
    /// whatever tree shape they have; the frontend renders it generically.
    /// `opts` controls system-object visibility (default: hidden).
    async fn browse(&self, parent: NodeId, opts: &BrowseOptions) -> DriverResult<Vec<TreeNode>>;
    /// DDL text for one node. Engines that cannot produce DDL for the node's
    /// kind answer [`DriverError::Config`] (fixable by the caller's choice of
    /// node, not by retrying).
    async fn ddl(&self, node: NodeId) -> DriverResult<String>;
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
            return Ok(existing);
        }
        // Connect outside the lock (connect is slow; the lock must not be
        // held across an await).
        let fresh: Arc<dyn Session> = Arc::from(driver.connect(cfg).await?);
        // Phase 2: insert-if-absent under the lock.
        let raced: Option<Arc<dyn Session>> = {
            let mut map = self.lock();
            match map.get(id) {
                Some(existing) => Some(existing.clone()),
                None => {
                    map.insert(id.to_owned(), fresh.clone());
                    None
                }
            }
        };
        if let Some(winner) = raced {
            // Race loser: keep the winner, close our duplicate best-effort.
            let _ = fresh.close().await;
            return Ok(winner);
        }
        Ok(fresh)
    }

    /// Remove and close the session for `id`. Idempotent: closing an
    /// unknown/closed id is a no-op, never an error.
    pub async fn close(&self, id: &str) {
        let taken = self.lock().remove(id);
        if let Some(session) = taken {
            let _ = session.close().await;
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
    async fn pool_open_reuses_and_get_clones_arc() {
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

    #[tokio::test]
    async fn pool_concurrent_open_first_writer_wins() {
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
