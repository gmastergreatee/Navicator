//! SQL editor execution core (M3 Stage A).
//!
//! The editor runs **ad-hoc, parameter-less batches** over a dedicated
//! per-connection session (separate from the M2 browse/DDL [`crate::driver::SessionPool`]),
//! so a cancel/timeout can discard it without breaking catalog browsing, and
//! an editor-issued `USE` can't pollute the browser. This module is
//! plugin-free and mostly pure so it stays unit-testable offline:
//!
//! - [`batches`]: the `GO` batch splitter (structural — no repeat expansion).
//! - [`csv`]: RFC 4180 writer for result export.
//! - [`store`]: in-memory result store keyed by uuid result ids.
//! - [`capture`]: per-batch tiberius message capture via a tracing subscriber.
//! - [`runner`]: the execution loop (cancel/timeout/continue-on-error).

pub mod batches;
pub mod capture;
pub mod csv;
pub mod importcsv;
pub mod runner;
pub mod store;

pub use batches::{Batch, split_batches};
pub use csv::{CsvOptions, write_csv};
pub use importcsv::{
    ImportOptions, ImportPreview, chunk_rows, decode_input, eta_ms, field_to_value, preview,
    records_iter, sniff_delimiter,
};
pub use runner::{RunContext, RunOutcome, RunProgress, RunRegistry, run_script};
pub use store::{ResultPage, ResultSetRecord, ResultStore};

use crate::driver::{DriverError, DriverResult, Session, SessionPool};

/// Dedicated editor sessions, keyed by connection id. Reuses the exact
/// [`SessionPool`] type (a newtype would only rename it) so the two pools are
/// distinct `State<_>` entries while sharing one implementation: opening is
/// two-phase, `get` clones the `Arc`, `close` is idempotent, poisoned locks are
/// recovered. The editor pool is managed separately in `lib.rs` and never
/// shares an `Arc` with the browse pool.
#[derive(Default)]
pub struct EditorPool {
    inner: SessionPool,
}

impl EditorPool {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, id: &str) -> Option<std::sync::Arc<dyn Session>> {
        self.inner.get(id)
    }

    pub fn contains(&self, id: &str) -> bool {
        self.inner.contains(id)
    }

    /// Open (or reuse) the editor session for `id`.
    pub async fn open(
        &self,
        driver: &dyn crate::driver::Driver,
        id: &str,
        cfg: &crate::driver::ConnectionConfig,
    ) -> DriverResult<std::sync::Arc<dyn Session>> {
        self.inner.open(driver, id, cfg).await
    }

    /// Remove and close the editor session for `id`. Idempotent.
    pub async fn close(&self, id: &str) {
        self.inner.close(id).await
    }
}

/// Convenience: map a [`DriverError`] to the string the command layer returns.
pub(crate) fn err(e: DriverError) -> String {
    e.to_string()
}
