//! Live query statistics (roadmap R2.2).
//!
//! While an editor batch is executing, SQL Server fills
//! `sys.dm_exec_query_profiles` with one row per operator (per thread, for
//! parallel plans) of the in-flight query — each row carries a live
//! `row_count`. The editor session itself CANNOT be polled mid-batch (its
//! single `Conn` sits behind a mutex for the whole batch), so the poller
//! reads the DMV from a SECOND connection — [`LivePool`] — keyed
//! `"{connection_id}:live"` and correlates rows by the editor session's
//! server spid (captured once at connect time, [`crate::driver::Session::server_spid`]).
//!
//! The frontend overlays the counts onto the estimated plan by node id
//! (planStore → PlanViewerPanel); this module is the engine-side half:
//! the DMV column names are read here, everything past this boundary is
//! engine-neutral (architecture.md "no engine vocabulary in wire types").

use serde::Serialize;

use crate::driver::types::RowSet;
use crate::driver::{DriverResult, Session, SessionPool};

/// One operator's live rows-in-flight. `node_id` correlates with the
/// estimated plan's `PlanNode.node_id` (SQL Server emits the same ids in
/// both); `row_count` is the server's count at poll time — it only grows
/// within one query, and rows vanish when the query completes.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct LiveNodeStat {
    pub node_id: i64,
    pub operator: String,
    pub row_count: u64,
}

/// Dedicated poll sessions, keyed `"{connection_id}:live"`. Same shape as
/// [`crate::editor::EditorPool`] (a newtype keeps the two `State<_>`
/// entries distinct while sharing one implementation): two-phase open,
/// idempotent close, poisoned locks recovered.
#[derive(Default)]
pub struct LivePool {
    inner: SessionPool,
}

impl LivePool {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, id: &str) -> Option<std::sync::Arc<dyn Session>> {
        self.inner.get(id)
    }

    pub fn contains(&self, id: &str) -> bool {
        self.inner.contains(id)
    }

    /// Open (or reuse) the poll session for `id`.
    pub async fn open(
        &self,
        driver: &dyn crate::driver::Driver,
        id: &str,
        cfg: &crate::driver::ConnectionConfig,
    ) -> DriverResult<std::sync::Arc<dyn Session>> {
        self.inner.open(driver, id, cfg).await
    }

    /// Remove and close the poll session for `id`. Idempotent.
    pub async fn close(&self, id: &str) {
        self.inner.close(id).await
    }
}

/// The DMV query for one session's in-flight profiles. The spid is a
/// positive integer — inlining it is safe (no injection surface). No
/// request_id filter: a session has exactly one batch in flight at a time,
/// and profile rows exist ONLY while a query executes, so the session
/// filter is precise (probe: 19 clean operator rows for a heavy query).
pub fn profiles_sql(spid: u32) -> String {
    format!(
        "SELECT node_id, physical_operator_name, row_count \
         FROM sys.dm_exec_query_profiles WHERE session_id = {spid}"
    )
}

/// Map the profiles result set onto engine-neutral stats. Columns are
/// looked up by NAME (order-insensitive — the DMV's column order is not a
/// contract); a missing column is a protocol surprise and fails loudly,
/// the UI hides the overlay on error rather than showing a wrong number.
pub fn parse_profiles(sets: &[RowSet]) -> Result<Vec<LiveNodeStat>, String> {
    let mut out = Vec::new();
    for (i, set) in sets.iter().enumerate() {
        let idx = |name: &str| set.columns.iter().position(|c| c.name == name);
        let (node_col, op_col, rows_col) =
            match (idx("node_id"), idx("physical_operator_name"), idx("row_count")) {
                (Some(a), Some(b), Some(c)) => (a, b, c),
                _ => {
                    return Err(format!(
                        "live stats result set #{i} is missing node_id/physical_operator_name/row_count"
                    ));
                }
            };
        for (r, row) in set.rows.iter().enumerate() {
            let node_id = row
                .get(node_col)
                .and_then(|v| v.as_i64())
                .ok_or_else(|| format!("live stats row #{i}#{r}: node_id is not an integer"))?;
            let operator = row
                .get(op_col)
                .and_then(|v| v.as_str())
                .ok_or_else(|| format!("live stats row #{i}#{r}: operator is not a string"))?;
            let row_count = row
                .get(rows_col)
                .and_then(|v| v.as_u64())
                .ok_or_else(|| format!("live stats row #{i}#{r}: row_count is not a count"))?;
            out.push(LiveNodeStat {
                node_id,
                operator: operator.to_owned(),
                row_count,
            });
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::driver::types::ColumnMeta;
    use serde_json::json;

    fn set(columns: &[(&str, &str)], rows: Vec<Vec<serde_json::Value>>) -> RowSet {
        RowSet {
            columns: columns
                .iter()
                .map(|(name, tag)| ColumnMeta {
                    name: (*name).to_owned(),
                    type_tag: (*tag).to_owned(),
                })
                .collect(),
            rows,
        }
    }

    #[test]
    fn profiles_sql_names_the_dmv_and_filters_by_spid() {
        let sql = profiles_sql(52);
        assert!(sql.contains("sys.dm_exec_query_profiles"), "{sql}");
        assert!(sql.contains("session_id = 52"), "{sql}");
        assert!(sql.contains("node_id") && sql.contains("physical_operator_name") && sql.contains("row_count"), "{sql}");
    }

    #[test]
    fn parse_profiles_maps_every_row_by_column_name() {
        // Column order deliberately shuffled: lookup must be by name. Row
        // values follow the column order (row_count, node_id, operator).
        let s = set(
            &[("row_count", "Intn"), ("node_id", "Intn"), ("physical_operator_name", "Nvarchar")],
            vec![
                vec![json!(7), json!(0), json!("Stream Aggregate")],
                vec![json!(4096), json!(1), json!("Nested Loops")],
            ],
        );
        let out = parse_profiles(&[s]).expect("parse");
        assert_eq!(
            out,
            vec![
                LiveNodeStat { node_id: 0, operator: "Stream Aggregate".into(), row_count: 7 },
                LiveNodeStat { node_id: 1, operator: "Nested Loops".into(), row_count: 4096 },
            ]
        );
    }

    #[test]
    fn parse_profiles_of_no_rows_is_empty() {
        let s = set(
            &[("node_id", "Intn"), ("physical_operator_name", "Nvarchar"), ("row_count", "Intn")],
            vec![],
        );
        assert_eq!(parse_profiles(&[s]).expect("parse"), Vec::new());
        assert_eq!(parse_profiles(&[]).expect("parse"), Vec::new());
    }

    #[test]
    fn parse_profiles_fails_loudly_on_a_missing_column_or_bad_value() {
        // Missing row_count column.
        let s = set(
            &[("node_id", "Intn"), ("physical_operator_name", "Nvarchar")],
            vec![vec![json!(0), json!("X")]],
        );
        let err = parse_profiles(&[s]).expect_err("missing column");
        assert!(err.contains("missing"), "{err}");
        // node_id as text: not an integer.
        let s2 = set(
            &[("node_id", "Nvarchar"), ("physical_operator_name", "Nvarchar"), ("row_count", "Intn")],
            vec![vec![json!("zero"), json!("X"), json!(1)]],
        );
        assert!(parse_profiles(&[s2]).is_err());
    }
}