//! The driver abstraction (architecture.md, "The driver interface").
//!
//! Every engine implements [`Driver`] + [`Session`]; capabilities are declared
//! and the UI adapts to them. Adding an engine = one new module + one
//! [`DriverRegistry`] line — no changes to commands, storage, or frontend.

pub mod mssql;
pub mod types;

pub use mssql::MssqlDriver;
pub use types::{
    Capabilities, ColumnMeta, ConnectionConfig, MssqlAuth, MssqlTls, NodeId, QueryRequest, RowSet,
    TreeNode, Transport, CONFIG_SCHEMA_VERSION,
};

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
    Engine { engine: &'static str, message: String },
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
        DriverError::Engine { engine, message: message.to_string() }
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
    async fn browse(&self, parent: NodeId) -> DriverResult<Vec<TreeNode>>;
    /// Close the session. Idempotent.
    async fn close(&self) -> DriverResult<()>;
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
        self.drivers.iter().map(|d| d.as_ref()).rev().find(|d| d.id() == engine)
    }

    /// All registered engine tags, in registration order.
    pub fn engines(&self) -> Vec<&'static str> {
        self.drivers.iter().map(|d| d.id()).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        let e = DriverError::Engine { engine: "mssql", message: "boom".into() };
        assert_eq!(e.to_string(), "mssql: boom");
        let e = DriverError::Timeout { secs: 20 };
        assert_eq!(e.to_string(), "timed out after 20s");
        let e = DriverError::UnknownEngine("mongo".into());
        assert_eq!(e.to_string(), "unknown engine 'mongo'");
    }
}