//! In-memory result store (M3 Stage A).
//!
//! The backend holds FULL [`RowSet`]s keyed by uuid result ids so the results
//! grid can page without re-running the query. The cap is the most recent
//! [`MAX_RUNS_PER_CONNECTION`] runs per connection; eviction is wholesale —
//! dropping the oldest run drops every result set it produced. Unknown or
//! evicted ids answer a clean [`DriverError::Config`], never a panic.
//!
//! Locking discipline mirrors [`crate::driver::SessionPool`]: std `Mutex`,
//! guard scoped to a block, poisoned locks recovered via `into_inner`.

use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, MutexGuard};

use serde::Serialize;
use uuid::Uuid;

use crate::driver::DriverError;
use crate::driver::DriverResult;
use crate::driver::types::{ColumnMeta, RowSet};

/// Runs retained per connection before the oldest is evicted wholesale.
pub const MAX_RUNS_PER_CONNECTION: usize = 5;

/// One stored result set, with the connection it belongs to.
#[derive(Debug, Clone, Serialize)]
pub struct ResultSetRecord {
    pub connection_id: String,
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<serde_json::Value>>,
}

/// A self-contained page of one result set. `offset`/`limit` echo the
/// request; `total_rows` is the full row count of the stored set.
#[derive(Debug, Clone, Serialize)]
pub struct ResultPage {
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<serde_json::Value>>,
    pub offset: i64,
    pub limit: i64,
    pub total_rows: usize,
}

#[derive(Default)]
pub struct ResultStore {
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    /// Per-connection run order, oldest first.
    runs: HashMap<String, VecDeque<Uuid>>,
    /// run id -> connection id (for O(1) queue lookup on eviction).
    run_connection: HashMap<Uuid, String>,
    /// run id -> its result ids, in execution order.
    run_results: HashMap<Uuid, Vec<Uuid>>,
    /// result id -> the stored set.
    results: HashMap<Uuid, ResultSetRecord>,
}

impl ResultStore {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Store one run's result sets (in order) and return the generated result
    /// ids. Enforces the per-connection cap: pushing a new run evicts the
    /// oldest when the queue exceeds [`MAX_RUNS_PER_CONNECTION`]. Re-inserting
    /// an existing `run_id` replaces the old record (defensive; uuid v4 ids
    /// make this unreachable in practice).
    pub fn insert_run(&self, connection_id: &str, run_id: Uuid, sets: Vec<RowSet>) -> Vec<Uuid> {
        let mut inner = self.lock();
        Self::evict_run(&mut inner, &run_id);

        let mut ids = Vec::with_capacity(sets.len());
        for set in sets {
            let id = Uuid::new_v4();
            ids.push(id);
            inner.results.insert(
                id,
                ResultSetRecord {
                    connection_id: connection_id.to_owned(),
                    columns: set.columns,
                    rows: set.rows,
                },
            );
        }

        inner.run_results.insert(run_id, ids.clone());
        inner
            .run_connection
            .insert(run_id, connection_id.to_owned());
        // No `mut` binding needed: `queue: &mut VecDeque`, and dereferencing a
        // `&mut` reference is already a mutable place.
        let queue = inner.runs.entry(connection_id.to_owned()).or_default();
        queue.push_back(run_id);
        // Collect over-cap ids first, then evict: `evict_run` takes `&mut
        // Inner` (the whole struct), which clashes with `queue`'s borrow of
        // `inner.runs` — so pop everything over the cap into `evicted`, let
        // NLL end the queue borrow at its last use, then evict.
        let mut evicted: Vec<Uuid> = Vec::new();
        while queue.len() > MAX_RUNS_PER_CONNECTION {
            if let Some(old) = queue.pop_front() {
                evicted.push(old);
            }
        }
        for old in evicted {
            Self::evict_run(&mut inner, &old);
        }
        ids
    }

    /// Remove one run's record and every result set it produced.
    fn evict_run(inner: &mut Inner, run_id: &Uuid) {
        if let Some(ids) = inner.run_results.remove(run_id) {
            for id in ids {
                inner.results.remove(&id);
            }
        }
        if let Some(conn) = inner.run_connection.remove(run_id)
            && let Some(queue) = inner.runs.get_mut(&conn)
        {
            queue.retain(|r| r != run_id);
        }
    }

    /// Page one result set. Negative `offset`/`limit` are a caller mistake
    /// ([`DriverError::Config`]); an offset beyond the end is a valid empty
    /// page; an unknown/evicted id is a clean [`DriverError::Config`].
    pub fn query_page(&self, result_id: Uuid, offset: i64, limit: i64) -> DriverResult<ResultPage> {
        if offset < 0 {
            return Err(DriverError::Config(format!(
                "offset must be >= 0, got {offset}"
            )));
        }
        if limit < 0 {
            return Err(DriverError::Config(format!(
                "limit must be >= 0, got {limit}"
            )));
        }
        let inner = self.lock();
        let record = inner.results.get(&result_id).ok_or_else(|| {
            DriverError::Config(format!("no result set '{result_id}' (evicted or unknown)"))
        })?;

        let total = record.rows.len();
        // i64 -> usize is lossless on 64-bit; on 32-bit targets a value above
        // usize::MAX saturates to usize::MAX (which slices as "past the end").
        let start = usize::try_from(offset).unwrap_or(usize::MAX);
        let span = usize::try_from(limit).unwrap_or(usize::MAX);
        let rows = if start >= total {
            Vec::new()
        } else {
            let end = start.saturating_add(span).min(total);
            record.rows[start..end].to_vec()
        };

        Ok(ResultPage {
            columns: record.columns.clone(),
            rows,
            offset,
            limit,
            total_rows: total,
        })
    }

    /// Drop every stored result for `connection_id` (called when a connection
    /// closes: closed connection = no live sessions AND no stored results).
    /// Idempotent: an unknown id is a no-op.
    pub fn drop_connection(&self, connection_id: &str) {
        let mut inner = self.lock();
        if let Some(runs) = inner.runs.remove(connection_id) {
            for run_id in runs {
                if let Some(ids) = inner.run_results.remove(&run_id) {
                    for id in ids {
                        inner.results.remove(&id);
                    }
                }
                inner.run_connection.remove(&run_id);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rowset(rows: usize) -> RowSet {
        RowSet {
            columns: vec![ColumnMeta {
                name: "c".to_owned(),
                type_tag: "Intn".to_owned(),
            }],
            rows: (0..rows).map(|i| vec![serde_json::json!(i)]).collect(),
        }
    }

    #[test]
    fn insert_then_page_returns_full_set() {
        let store = ResultStore::new();
        let run_id = Uuid::new_v4();
        let ids = store.insert_run("conn-a", run_id, vec![rowset(3), rowset(2)]);
        assert_eq!(ids.len(), 2);

        let page = store.query_page(ids[0], 0, 10).expect("page 0");
        assert_eq!(page.total_rows, 3);
        assert_eq!(page.rows.len(), 3);
        assert_eq!(page.offset, 0);
        assert_eq!(page.limit, 10);
        assert_eq!(page.columns[0].name, "c");

        let page = store.query_page(ids[1], 0, 10).expect("page 1");
        assert_eq!(page.total_rows, 2);
        assert_eq!(page.rows.len(), 2);
    }

    #[test]
    fn sixth_run_evicts_oldest_wholesale() {
        let store = ResultStore::new();
        let mut first_ids = Vec::new();
        for i in 0..6 {
            let ids = store.insert_run("conn-a", Uuid::new_v4(), vec![rowset(i + 1)]);
            if i == 0 {
                first_ids = ids;
            }
        }
        // The oldest run is gone, wholesale (its result set is gone too).
        assert!(matches!(
            store.query_page(first_ids[0], 0, 10),
            Err(DriverError::Config(_))
        ));
        // The newest five are all present.
        assert_eq!(store.stored_count(), 5);
    }

    #[test]
    fn eviction_is_per_connection() {
        let store = ResultStore::new();
        let mut a_first = Vec::new();
        let mut b_first = Vec::new();
        for i in 0..6 {
            let a = store.insert_run("conn-a", Uuid::new_v4(), vec![rowset(1)]);
            let b = store.insert_run("conn-b", Uuid::new_v4(), vec![rowset(2)]);
            if i == 0 {
                a_first = a;
                b_first = b;
            }
        }
        assert!(matches!(
            store.query_page(a_first[0], 0, 10),
            Err(DriverError::Config(_))
        ));
        assert!(matches!(
            store.query_page(b_first[0], 0, 10),
            Err(DriverError::Config(_))
        ));
    }

    #[test]
    fn page_edges() {
        let store = ResultStore::new();
        let ids = store.insert_run("conn-a", Uuid::new_v4(), vec![rowset(3)]);
        let id = ids[0];

        // Offset exactly at the end: valid empty page, columns still present.
        let page = store.query_page(id, 3, 10).expect("at end");
        assert!(page.rows.is_empty());
        assert_eq!(page.total_rows, 3);
        assert_eq!(page.columns.len(), 1);

        // Offset beyond the end: empty.
        assert!(
            store
                .query_page(id, 99, 10)
                .expect("past end")
                .rows
                .is_empty()
        );

        // i64::MAX offset does not overflow.
        assert!(
            store
                .query_page(id, i64::MAX, 10)
                .expect("huge")
                .rows
                .is_empty()
        );

        // Limit 0: empty page.
        assert!(store.query_page(id, 0, 0).expect("limit 0").rows.is_empty());

        // Limit beyond remaining: truncated to the end.
        let page = store.query_page(id, 2, 100).expect("clamp");
        assert_eq!(page.rows.len(), 1);

        // Negative offset / limit: caller mistakes.
        assert!(matches!(
            store.query_page(id, -1, 10),
            Err(DriverError::Config(_))
        ));
        assert!(matches!(
            store.query_page(id, 0, -5),
            Err(DriverError::Config(_))
        ));
    }

    #[test]
    fn unknown_id_is_clean_config_error() {
        let store = ResultStore::new();
        match store.query_page(Uuid::new_v4(), 0, 10) {
            Err(DriverError::Config(msg)) => assert!(msg.contains("evicted or unknown"), "{msg}"),
            other => panic!("expected Config error, got {other:?}"),
        }
    }

    #[test]
    fn drop_connection_removes_only_that_connection() {
        let store = ResultStore::new();
        let a = store.insert_run("conn-a", Uuid::new_v4(), vec![rowset(1)]);
        let b = store.insert_run("conn-b", Uuid::new_v4(), vec![rowset(2)]);

        store.drop_connection("conn-a");
        assert!(matches!(
            store.query_page(a[0], 0, 10),
            Err(DriverError::Config(_))
        ));
        assert_eq!(store.query_page(b[0], 0, 10).expect("b").total_rows, 2);

        // Idempotent on unknown id.
        store.drop_connection("never-existed");
    }

    #[test]
    fn reinserting_run_id_replaces_the_old_record() {
        let store = ResultStore::new();
        let run_id = Uuid::new_v4();
        let first = store.insert_run("conn-a", run_id, vec![rowset(1)]);
        let second = store.insert_run("conn-a", run_id, vec![rowset(4)]);
        assert_ne!(first[0], second[0]);
        assert!(matches!(
            store.query_page(first[0], 0, 10),
            Err(DriverError::Config(_))
        ));
        assert_eq!(
            store.query_page(second[0], 0, 10).expect("new").total_rows,
            4
        );
    }

    #[test]
    fn empty_run_still_counts_toward_the_cap() {
        let store = ResultStore::new();
        for _ in 0..6 {
            let ids = store.insert_run("conn-a", Uuid::new_v4(), vec![]);
            assert!(ids.is_empty());
            assert!(ids.is_empty());
        }
        // Six empty runs pushed the first out; five remain (queued, zero rows).
        assert_eq!(store.run_count("conn-a"), MAX_RUNS_PER_CONNECTION);
        assert_eq!(store.stored_count(), 0);
    }

    impl ResultStore {
        fn run_count(&self, connection_id: &str) -> usize {
            self.lock()
                .runs
                .get(connection_id)
                .map(VecDeque::len)
                .unwrap_or(0)
        }

        fn stored_count(&self) -> usize {
            self.lock().results.len()
        }
    }
}
