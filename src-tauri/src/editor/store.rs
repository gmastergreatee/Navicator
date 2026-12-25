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
use crate::driver::types::{ColumnMeta, RowSet, SortDirection};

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
    /// result id -> the row ORDER AS INSERTED, as a permutation
    /// (`sorted[k] = original index of row k`) stashed on the FIRST sort so
    /// the header-sort cycle can restore the engine's original order.
    /// Only present for result sets that have been sorted at least once.
    originals: HashMap<Uuid, Vec<usize>>,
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
                inner.originals.remove(&id);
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

    /// Sort one stored result set in place by `column` (header-click sort,
    /// fix #15). `column` is matched case-insensitively against the stored
    /// column names; an unknown column is a clean [`DriverError::Config`].
    /// Values are compared by their JSON text form (the driver sends numerics
    /// as full-precision strings); NULLs sort first on ASC and last on DESC,
    /// matching SQL Server. The first sort of a set stashes its permutation for
    /// [`Self::unsort_result`]; returns the row count.
    pub fn sort_result(
        &self,
        result_id: Uuid,
        column: &str,
        direction: SortDirection,
    ) -> DriverResult<usize> {
        let mut inner = self.lock();
        // Resolve the column index first; the `record` borrow ends before
        // `inner.originals` is touched (no overlapping borrows through the
        // mutex guard).
        let idx = {
            let record = inner.results.get(&result_id).ok_or_else(|| {
                DriverError::Config(format!("no result set '{result_id}' (evicted or unknown)"))
            })?;
            record
                .columns
                .iter()
                .position(|c| c.name.eq_ignore_ascii_case(column))
                .ok_or_else(|| {
                    DriverError::Config(format!("no column '{column}' in result set '{result_id}'"))
                })?
        };
        let record = inner.results.get_mut(&result_id).ok_or_else(|| {
            DriverError::Config(format!("no result set '{result_id}' (evicted or unknown)"))
        })?;
        let key = |row: &Vec<serde_json::Value>| -> String {
            row.get(idx).map(sort_key).unwrap_or_default()
        };
        let mut perm: Vec<usize> = (0..record.rows.len()).collect();
        let asc = direction == SortDirection::Asc;
        perm.sort_by(|&a, &b| {
            if asc {
                key(&record.rows[a]).cmp(&key(&record.rows[b]))
            } else {
                key(&record.rows[b]).cmp(&key(&record.rows[a]))
            }
        });
        if !asc {
            // DESC: NULLs last (SQL Server). Null keys are "" and would land
            // first under the reversed text sort, so a stable re-sort by the
            // null flag pushes them to the end.
            perm.sort_by_key(|&i| record.rows[i].get(idx).is_some_and(|v| v.is_null()));
        }
        let sorted: Vec<Vec<serde_json::Value>> =
            perm.iter().map(|&i| record.rows[i].clone()).collect();
        record.rows = sorted;
        let count = record.rows.len();
        // (NLL: the mutable borrow of `record` ends at its last use above,
        // so the `originals` stash below re-borrows `inner` freely.)
        // Stash maps sorted index -> original row index. First sort of a set:
        // the permutation itself. Later sorts: compose into the existing map
        // (`to_orig_new[k] = to_orig[perm[k]]`) so the cycle's third step
        // still restores the TRUE original order. [`Self::unsort_result`]
        // restores with `restored[to_orig[k]] = rows[k]`.
        match inner.originals.get_mut(&result_id) {
            // Later sort: compose into the existing map.
            Some(to_orig) => {
                let composed: Vec<usize> = perm.iter().map(|&k| to_orig[k]).collect();
                *to_orig = composed;
            }
            // First sort of the set: the permutation itself.
            None => {
                inner.originals.insert(result_id, perm);
            }
        }
        Ok(count)
    }

    /// Restore one result set's original (pre-sort) row order — the third
    /// step of the header-sort cycle. Idempotent: a never-sorted set is a
    /// no-op. Returns the row count.
    pub fn unsort_result(&self, result_id: Uuid) -> DriverResult<usize> {
        let mut inner = self.lock();
        // Remove the stash first; the borrow ends before `record` is taken
        // (no overlapping mutable borrows through the mutex guard).
        let perm = inner.originals.remove(&result_id);
        let record = inner.results.get_mut(&result_id).ok_or_else(|| {
            DriverError::Config(format!("no result set '{result_id}' (evicted or unknown)"))
        })?;
        if let Some(perm) = perm {
            let mut restored: Vec<Vec<serde_json::Value>> =
                vec![Vec::new(); record.rows.len()];
            for (k, &orig) in perm.iter().enumerate() {
                if orig < restored.len() {
                    restored[orig] = record.rows[k].clone();
                }
            }
            record.rows = restored;
        }
        Ok(record.rows.len())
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
                        inner.originals.remove(&id);
                    }
                }
                inner.run_connection.remove(&run_id);
            }
        }
    }
}

/// Comparable text form of a stored value for header sorting: strings stay
/// as-is, everything else uses its JSON text form. Nulls map to "" and are
/// positioned by [`Self::sort_result`]'s NULL rules, never by this key.
fn sort_key(v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::String(s) => s.clone(),
        serde_json::Value::Null => String::new(),
        other => other.to_string(),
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

    // -- header-click sort / unsort (GUI fix #15) -----------------------------

    /// A RowSet with explicit column names/types and explicit rows.
    fn rowset_of(
        columns: &[(&str, &str)],
        rows: Vec<Vec<serde_json::Value>>,
    ) -> RowSet {
        RowSet {
            columns: columns
                .iter()
                .map(|&(n, t)| ColumnMeta { name: n.to_owned(), type_tag: t.to_owned() })
                .collect(),
            rows,
        }
    }

    fn first_row_of(page: &ResultPage) -> Vec<serde_json::Value> {
        page.rows[0].clone()
    }

    #[test]
    fn sort_asc_orders_rows_and_unsort_restores_original() {
        let store = ResultStore::new();
        let rows = vec![
            vec![serde_json::json!("5")],
            vec![serde_json::json!("1")],
            vec![serde_json::json!("3")],
        ];
        let ids = store.insert_run(
            "conn-a",
            Uuid::new_v4(),
            vec![rowset_of(&[("c", "NVarChar")], rows.clone())],
        );
        assert_eq!(store.sort_result(ids[0], "c", SortDirection::Asc).expect("asc"), 3);
        let page = store.query_page(ids[0], 0, 10).expect("page");
        assert_eq!(
            page.rows,
            vec![
                vec![serde_json::json!("1")],
                vec![serde_json::json!("3")],
                vec![serde_json::json!("5")]
            ]
        );
        // Unsort restores the original (server) order byte-for-byte.
        assert_eq!(store.unsort_result(ids[0]).expect("unsort"), 3);
        let page = store.query_page(ids[0], 0, 10).expect("page2");
        assert_eq!(page.rows, rows);
    }

    #[test]
    fn nulls_sort_first_on_asc_and_last_on_desc() {
        let store = ResultStore::new();
        let rows = vec![
            vec![serde_json::json!("b")],
            vec![serde_json::Value::Null],
            vec![serde_json::json!("a")],
        ];
        let ids = store.insert_run(
            "conn-a",
            Uuid::new_v4(),
            vec![rowset_of(&[("c", "NVarChar")], rows)],
        );
        store.sort_result(ids[0], "c", SortDirection::Asc).expect("asc");
        let page = store.query_page(ids[0], 0, 10).expect("page");
        assert_eq!(first_row_of(&page), vec![serde_json::Value::Null]);
        assert_eq!(page.rows[1][0], serde_json::json!("a"));
        assert_eq!(page.rows[2][0], serde_json::json!("b"));
        store.unsort_result(ids[0]).expect("unsort");
        store.sort_result(ids[0], "c", SortDirection::Desc).expect("desc");
        let page = store.query_page(ids[0], 0, 10).expect("page2");
        assert_eq!(page.rows[0][0], serde_json::json!("b"));
        assert_eq!(page.rows[1][0], serde_json::json!("a"));
        assert_eq!(page.rows[2], vec![serde_json::Value::Null]);
    }

    #[test]
    fn sort_matches_column_case_insensitively_and_prefers_first_duplicate() {
        let store = ResultStore::new();
        let rows = vec![
            vec![serde_json::json!("2"), serde_json::json!("z")],
            vec![serde_json::json!("1"), serde_json::json!("y")],
        ];
        let ids = store.insert_run(
            "conn-a",
            Uuid::new_v4(),
            vec![rowset_of(&[("a", "NVarChar"), ("a", "NVarChar")], rows.clone())],
        );
        // Duplicate name: the FIRST match wins; case does not matter.
        store.sort_result(ids[0], "A", SortDirection::Asc).expect("asc");
        let page = store.query_page(ids[0], 0, 10).expect("page");
        assert_eq!(first_row_of(&page), vec![serde_json::json!("1"), serde_json::json!("y")]);
        store.unsort_result(ids[0]).expect("unsort");
        let page = store.query_page(ids[0], 0, 10).expect("page2");
        assert_eq!(page.rows, rows);
    }

    #[test]
    fn repeated_sorts_keep_the_original_stash_until_unsort() {
        let store = ResultStore::new();
        let rows = vec![
            vec![serde_json::json!("c")],
            vec![serde_json::json!("a")],
            vec![serde_json::json!("b")],
        ];
        let ids = store.insert_run(
            "conn-a",
            Uuid::new_v4(),
            vec![rowset_of(&[("c", "NVarChar")], rows.clone())],
        );
        // Asc then Desc: only the FIRST sort stashes; unsort must restore
        // the true original order, not the post-asc order.
        store.sort_result(ids[0], "c", SortDirection::Asc).expect("asc");
        store.sort_result(ids[0], "c", SortDirection::Desc).expect("desc");
        let page = store.query_page(ids[0], 0, 10).expect("page");
        assert_eq!(page.rows[0][0], serde_json::json!("c"));
        assert_eq!(page.rows[2][0], serde_json::json!("a"));
        store.unsort_result(ids[0]).expect("unsort");
        let page = store.query_page(ids[0], 0, 10).expect("page2");
        assert_eq!(page.rows, rows);
    }

    #[test]
    fn unknown_column_and_unknown_result_are_clean_errors() {
        let store = ResultStore::new();
        let ids = store.insert_run(
            "conn-a",
            Uuid::new_v4(),
            vec![rowset_of(&[("c", "NVarChar")], vec![vec![serde_json::json!("x")]])],
        );
        assert!(matches!(
            store.sort_result(ids[0], "nope", SortDirection::Asc),
            Err(DriverError::Config(_))
        ));
        // An unknown result id is an error for both sort and unsort.
        assert!(matches!(
            store.sort_result(Uuid::new_v4(), "c", SortDirection::Asc),
            Err(DriverError::Config(_))
        ));
        assert!(matches!(
            store.unsort_result(Uuid::new_v4()),
            Err(DriverError::Config(_))
        ));
        // The failed sorts left the single set untouched.
        let page = store.query_page(ids[0], 0, 10).expect("page");
        assert_eq!(first_row_of(&page), vec![serde_json::json!("x")]);
    }

    #[test]
    fn unsort_never_sorted_and_empty_sets_are_safe_noops() {
        let store = ResultStore::new();
        let rows = vec![vec![serde_json::json!("x")], vec![serde_json::json!("y")]];
        let ids = store.insert_run(
            "conn-a",
            Uuid::new_v4(),
            vec![rowset_of(&[("c", "NVarChar")], rows.clone())],
        );
        assert_eq!(store.unsort_result(ids[0]).expect("noop"), 2);
        let page = store.query_page(ids[0], 0, 10).expect("page");
        assert_eq!(page.rows, rows);
        // Empty set: sort/unsort both succeed with zero rows.
        let ids = store.insert_run(
            "conn-a",
            Uuid::new_v4(),
            vec![rowset_of(&[("c", "NVarChar")], vec![])],
        );
        assert_eq!(store.sort_result(ids[0], "c", SortDirection::Asc).expect("empty"), 0);
        assert_eq!(store.unsort_result(ids[0]).expect("empty-unsort"), 0);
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
