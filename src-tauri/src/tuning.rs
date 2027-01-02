//! R2.7: Database tuning advisor module — missing-index suggestions from the
//! `sys.dm_db_missing_index_*` DMVs plus the apply-suggestion workflow, same
//! pure-builder/parser shape as [`crate::stats`] (the commands own the session;
//! everything here is testable without a server).
//!
//! SQL Server 2025 facts verified live against TestDb (issue #17):
//! - `sys.dm_db_missing_index_details` columns: index_handle / database_id /
//!   object_id / equality_columns / inequality_columns / included_columns /
//!   statement (a qualified OBJECT NAME like `[TestDb].[dbo].[Attendance]`, not
//!   SQL text). The column lists are bracketed, comma-separated strings
//!   (`[AcadSessId]`, `[AcadSessId], [PunchingDate]`) or NULL.
//! - `sys.dm_db_missing_index_groups` columns: index_group_handle / index_handle.
//! - `sys.dm_db_missing_index_group_stats` columns: group_handle /
//!   unique_compiles / user_seeks / user_scans / last_user_seek / last_user_scan /
//!   avg_total_user_cost / avg_user_impact / system_* / avg_system_impact.
//!   There is NO uniqueness flag anywhere in the DMVs — applied indexes are
//!   always non-unique.
//! - Joins: details.index_handle = groups.index_handle, and
//!   groups.index_group_handle = group_stats.group_handle (the group_stats key
//!   is `group_handle`, NOT the details handle).
//! - Missing-index rows appear after an unindexed seek actually runs in the
//!   database scope (`database_id = DB_ID()`); they linger until the index is
//!   created or the DMV ages out.

use serde::{Deserialize, Serialize};

use crate::driver::mssql::quote_ident;
use crate::driver::RowSet;

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

/// One missing-index suggestion: the table, the key columns the DMV observed
/// (equality first, then inequality), the included (covering) columns, and the
/// usage stats that justify it.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct TuningSuggestion {
    pub table: String,
    pub equality: Vec<String>,
    pub inequality: Vec<String>,
    pub included: Vec<String>,
    /// `avg_user_impact` percent — the expected improvement of applying it.
    pub impact: f64,
    pub user_seeks: i64,
    pub user_scans: i64,
    /// The qualified object name from `mid.statement` (e.g. `[TestDb].[dbo].[Attendance]`) —
    /// NOT SQL text; the DMV column holds the table the suggestion belongs to.
    pub statement: String,
}

/// Apply request: create the index the DMV suggests. Key order is equality then
/// inequality; `included` becomes the INCLUDE list.
#[derive(Debug, Clone, Deserialize)]
pub struct TuningApplyReq {
    pub table: String,
    pub equality: Vec<String>,
    pub inequality: Vec<String>,
    pub included: Vec<String>,
}

// ---------------------------------------------------------------------------
// SQL builders (pure — identifiers go through quote_ident)
// ---------------------------------------------------------------------------

fn require(label: &str, value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        Err(format!("{label} is required"))
    } else {
        Ok(trimmed.to_owned())
    }
}

/// One result set: every missing-index suggestion in the current database,
/// ordered by expected impact (the SSMS Database Optimization ranking).
pub fn tuning_list_sql() -> String {
    "SELECT t.name AS table_name, \
            ISNULL(mid.equality_columns, '') AS equality_columns, \
            ISNULL(mid.inequality_columns, '') AS inequality_columns, \
            ISNULL(mid.included_columns, '') AS included_columns, \
            gs.avg_user_impact AS impact, gs.user_seeks, gs.user_scans, \
            mid.statement AS statement \
     FROM sys.dm_db_missing_index_details mid \
     JOIN sys.dm_db_missing_index_groups g ON g.index_handle = mid.index_handle \
     JOIN sys.dm_db_missing_index_group_stats gs ON gs.group_handle = g.index_group_handle \
     JOIN sys.tables t ON t.object_id = mid.object_id \
     WHERE mid.database_id = DB_ID() \
     ORDER BY gs.avg_user_impact DESC;"
        .to_owned()
}

/// CREATE INDEX for one suggestion: equality columns lead the key, inequality
/// columns follow, `included` becomes the INCLUDE list. The DMV carries no
/// uniqueness flag, so the index is always non-unique.
pub fn tuning_apply_sql(req: &TuningApplyReq) -> Result<String, String> {
    let table = require("table", &req.table)?;
    let mut key: Vec<String> = req.equality.iter().chain(req.inequality.iter()).cloned().collect();
    key.retain(|c| !c.trim().is_empty());
    if key.is_empty() {
        return Err("at least one key column (equality or inequality) is required".to_owned());
    }
    let name = format!("IX_{}_{}", table, key.iter().map(|c| c.trim()).collect::<Vec<_>>().join("_"));
    let mut sql = String::from("SET QUOTED_IDENTIFIER ON;\n");
    sql.push_str(&format!(
        "CREATE INDEX {} ON {} ({})",
        quote_ident(&name),
        quote_ident(&table),
        key.iter().map(|c| quote_ident(c.trim())).collect::<Vec<_>>().join(", ")
    ));
    let inc: Vec<String> = req.included.iter().map(|c| c.trim()).filter(|c| !c.is_empty()).map(quote_ident).collect();
    if !inc.is_empty() {
        sql.push_str(&format!(" INCLUDE ({})", inc.join(", ")));
    }
    sql.push(';');
    Ok(sql)
}

// ---------------------------------------------------------------------------
// Parsers — columns looked up by NAME (order-insensitive); a missing column
// is a protocol surprise and fails loudly (stats.rs contract).
// ---------------------------------------------------------------------------

fn col(set: &RowSet, name: &str) -> Result<usize, String> {
    set.columns
        .iter()
        .position(|c| c.name == name)
        .ok_or_else(|| format!("tuning list result is missing column '{name}'"))
}

/// Split a DMV column list (`[AcadSessId], [PunchingDate]`) into bare names.
fn split_cols(raw: &str) -> Vec<String> {
    raw.split(',')
        .map(|c| c.trim().trim_matches('[').trim_matches(']').trim().to_owned())
        .filter(|c| !c.is_empty())
        .collect()
}

pub fn parse_tuning_list(sets: &[RowSet]) -> Result<Vec<TuningSuggestion>, String> {
    let set = sets
        .first()
        .ok_or_else(|| "tuning list returned no result set".to_owned())?;

    let c_tbl = col(set, "table_name")?;
    let c_eq = col(set, "equality_columns")?;
    let c_ineq = col(set, "inequality_columns")?;
    let c_inc = col(set, "included_columns")?;
    let c_imp = col(set, "impact")?;
    let c_seeks = col(set, "user_seeks")?;
    let c_scans = col(set, "user_scans")?;
    let c_stmt = col(set, "statement")?;

    let mut out = Vec::with_capacity(set.rows.len());
    for row in &set.rows {
        out.push(TuningSuggestion {
            table: row.get(c_tbl).and_then(|v| v.as_str()).unwrap_or("").to_owned(),
            equality: split_cols(row.get(c_eq).and_then(|v| v.as_str()).unwrap_or("")),
            inequality: split_cols(row.get(c_ineq).and_then(|v| v.as_str()).unwrap_or("")),
            included: split_cols(row.get(c_inc).and_then(|v| v.as_str()).unwrap_or("")),
            impact: row.get(c_imp).and_then(|v| v.as_f64()).unwrap_or(0.0),
            user_seeks: row.get(c_seeks).and_then(|v| v.as_i64()).unwrap_or(0),
            user_scans: row.get(c_scans).and_then(|v| v.as_i64()).unwrap_or(0),
            statement: row.get(c_stmt).and_then(|v| v.as_str()).unwrap_or("").to_owned(),
        });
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

    // --- SQL builders -----------------------------------------------------

    #[test]
    fn list_sql_joins_the_three_dmvs_scoped_to_the_database() {
        let sql = tuning_list_sql();
        assert!(sql.contains("sys.dm_db_missing_index_details"), "{sql}");
        assert!(sql.contains("sys.dm_db_missing_index_groups"), "{sql}");
        assert!(sql.contains("sys.dm_db_missing_index_group_stats"), "{sql}");
        // The group_stats key is group_handle joined to the GROUPS handle.
        assert!(sql.contains("gs.group_handle = g.index_group_handle"), "{sql}");
        assert!(sql.contains("mid.database_id = DB_ID()"), "{sql}");
        assert!(sql.contains("ORDER BY gs.avg_user_impact DESC"), "{sql}");
    }

    #[test]
    fn apply_sql_quotes_key_and_include_lists() {
        let sql = tuning_apply_sql(&TuningApplyReq {
            table: "Attendance".to_owned(),
            equality: vec!["AcadSessId".to_owned()],
            inequality: vec!["PunchingDate".to_owned()],
            included: vec!["Remark".to_owned()],
        })
        .expect("build");
        assert!(sql.starts_with("SET QUOTED_IDENTIFIER ON;"), "{sql}");
        assert!(
            sql.contains("CREATE INDEX [IX_Attendance_AcadSessId_PunchingDate] ON [Attendance] ([AcadSessId], [PunchingDate])"),
            "{sql}"
        );
        assert!(sql.contains("INCLUDE ([Remark])"), "{sql}");
    }

    #[test]
    fn apply_sql_requires_key_columns_and_quotes_everything() {
        let err = tuning_apply_sql(&TuningApplyReq {
            table: "Attendance".to_owned(),
            equality: vec![],
            inequality: vec![],
            included: vec!["Remark".to_owned()],
        })
        .expect_err("no key columns");
        assert!(err.contains("key column"), "{err}");
        let err = tuning_apply_sql(&TuningApplyReq {
            table: "  ".to_owned(),
            equality: vec!["PersonId".to_owned()],
            inequality: vec![],
            included: vec![],
        })
        .expect_err("no table");
        assert!(err.contains("table"), "{err}");
        // Bracket-injection attempt stays quoted (one identifier, not a clause).
        let sql = tuning_apply_sql(&TuningApplyReq {
            table: "dbo.Attendance".to_owned(),
            equality: vec!["PersonId]--, ".to_owned()],
            inequality: vec![],
            included: vec![],
        })
        .expect("build");
        assert!(sql.contains("[PersonId]]--,]"), "{sql}");
    }

    // --- Parsers -----------------------------------------------------------

    #[test]
    fn parse_splits_bracketed_column_lists_and_reads_counters() {
        let s = set(
            &[
                ("statement", "Nvarchar"),
                ("table_name", "Nvarchar"),
                ("equality_columns", "Nvarchar"),
                ("inequality_columns", "Nvarchar"),
                ("included_columns", "Nvarchar"),
                ("impact", "Float"),
                ("user_seeks", "Intn"),
                ("user_scans", "Intn"),
            ],
            vec![vec![
                json!("SELECT COUNT(*) FROM dbo.Attendance WHERE AcadSessId = 1"),
                json!("Attendance"),
                json!("[AcadSessId]"),
                json!("[PunchingDate]"),
                json!(""),
                json!(94.79),
                json!(1),
                json!(0),
            ]],
        );
        let out = parse_tuning_list(&[s]).expect("parse");
        assert_eq!(
            out,
            vec![TuningSuggestion {
                table: "Attendance".into(),
                equality: vec!["AcadSessId".into()],
                inequality: vec!["PunchingDate".into()],
                included: vec![],
                impact: 94.79,
                user_seeks: 1,
                user_scans: 0,
                statement: "SELECT COUNT(*) FROM dbo.Attendance WHERE AcadSessId = 1".into(),
            }]
        );
    }

    #[test]
    fn parse_handles_multi_column_lists_and_empty_result() {
        let s = set(
            &[
                ("table_name", "Nvarchar"),
                ("equality_columns", "Nvarchar"),
                ("inequality_columns", "Nvarchar"),
                ("included_columns", "Nvarchar"),
                ("impact", "Float"),
                ("user_seeks", "Intn"),
                ("user_scans", "Intn"),
                ("statement", "Nvarchar"),
            ],
            vec![vec![
                json!("Attendance"),
                json!("[AcadSessId], [PersonId]"),
                json!(""),
                json!("[Remark], [Coords]"),
                json!(99.92),
                json!(0),
                json!(0),
                json!(""),
            ]],
        );
        let out = parse_tuning_list(&[s]).expect("parse");
        assert_eq!(out[0].equality, vec!["AcadSessId", "PersonId"]);
        assert_eq!(out[0].inequality, Vec::<String>::new());
        assert_eq!(out[0].included, vec!["Remark", "Coords"]);
        let empty = set(
            &[
                ("table_name", "Nvarchar"),
                ("equality_columns", "Nvarchar"),
                ("inequality_columns", "Nvarchar"),
                ("included_columns", "Nvarchar"),
                ("impact", "Float"),
                ("user_seeks", "Intn"),
                ("user_scans", "Intn"),
                ("statement", "Nvarchar"),
            ],
            vec![],
        );
        assert!(parse_tuning_list(&[empty]).expect("parse").is_empty());
    }

    #[test]
    fn parse_fails_loudly_on_missing_set_or_columns() {
        let e = parse_tuning_list(&[]).expect_err("no sets");
        assert!(e.contains("no result set"), "{e}");
        let s = set(&[("table_name", "Nvarchar")], vec![]);
        let e = parse_tuning_list(&[s]).expect_err("missing columns");
        assert!(e.contains("missing column"), "{e}");
    }
}