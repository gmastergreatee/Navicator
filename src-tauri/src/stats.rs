//! R2.6: Statistics management module — pure SQL builders + result-set
//! parsers, same shape as [`crate::indexes`] (the commands own the session;
//! everything here is testable without a server).
//!
//! SQL Server 2025 facts verified live against TestDb (issue #16):
//! - `sys.stats` has NO `is_unique` column (Msg 207); its shape is
//!   object_id / name / stats_id / auto_created / user_created / no_recompute /
//!   has_filter / filter_definition (+ is_temporary / is_incremental / …).
//! - Stats column membership lives in `sys.stats_columns` (NOT
//!   `sys.index_columns`): join on (object_id, stats_id), columns via
//!   (object_id, column_id), ordered by `stats_column_id`.
//! - Per-stat history is the TVF `sys.dm_db_stats_properties(object_id,
//!   stats_id)` → rows / rows_sampled / steps / unfiltered_rows /
//!   modification_counter / last_updated / persisted_sample_percent. It is
//!   CROSS APPLYed in the list batch.
//! - `UPDATE STATISTICS` takes the statistics in PARENTHESSES:
//!   `UPDATE STATISTICS Student (stats)` works; the dotted form
//!   `UPDATE STATISTICS Student.stats` fails with Msg 2706 ("Table 'stats'
//!   does not exist"). `WITH RECOMPUTE` is not an option (Msg 155).
//! - `WITH NORECOMPUTE` sets `sys.stats.no_recompute = 1`; running a plain
//!   update (no NORECOMPUTE) clears it back to 0 (MS docs + verified live).
//! - `CREATE STATISTICS [name] ON [table] ([col]) [WHERE filter] [WITH …]`
//!   works, filtered statistics included (`filter_definition` comes back
//!   parenthesized, e.g. `([IsActive]=(1))`). Bracketed identifiers need the
//!   `SET QUOTED_IDENTIFIER ON` preamble (same rule as filtered indexes).
//! - `DROP STATISTICS [table].[stats]` drops standalone statistics; a
//!   statistics named after an index fails with Msg 3739 ("not a statistics
//!   collection") — that error surfaces to the panel as-is.
//! - Duplicate statistics names on one table fail with Msg 1927.

use serde::{Deserialize, Serialize};

use crate::driver::mssql::quote_ident;
use crate::driver::RowSet;

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

/// One statistics row: metadata + definition + the per-stat DMV history.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct StatsInfo {
    pub table: String,
    pub name: String,
    pub auto_created: bool,
    pub user_created: bool,
    /// Auto-update disabled for this statistic (`sys.stats.no_recompute`).
    pub no_recompute: bool,
    pub has_filter: bool,
    /// `filter_definition` (empty when unfiltered).
    pub filter_definition: String,
    /// Statistic columns, comma-joined in `stats_column_id` order.
    pub columns: String,
    /// Style-121 string of the last update; None when the statistic was
    /// never updated (the DMV returns NULL).
    pub last_updated: Option<String>,
    /// `sys.dm_db_stats_properties` counters.
    pub rows: i64,
    pub rows_sampled: i64,
    pub steps: i64,
    pub modification_counter: i64,
}

/// One statistics creation request from the panel's form. `filter` is the raw
/// WHERE predicate text; sampling: `fullscan` or `sample_percent` (1-100).
#[derive(Debug, Clone, Deserialize)]
pub struct StatsCreateReq {
    pub table: String,
    pub name: String,
    /// Statistic columns — identifiers are quoted server-side.
    pub columns: Vec<String>,
    pub filter: Option<String>,
    pub fullscan: bool,
    pub sample_percent: Option<i64>,
}

/// One statistics update request. `no_recompute` toggles the auto-update flag
/// (set via `WITH NORECOMPUTE`; cleared by any update without it).
#[derive(Debug, Clone, Deserialize)]
pub struct StatsUpdateReq {
    pub fullscan: bool,
    pub sample_percent: Option<i64>,
    pub no_recompute: bool,
}

// ---------------------------------------------------------------------------
// SQL builders (pure — identifiers go through quote_ident, the sample percent
// is a validated range, the filter predicate is the user's own editor text)
// ---------------------------------------------------------------------------

fn require(label: &str, value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        Err(format!("{label} is required"))
    } else {
        Ok(trimmed.to_owned())
    }
}

fn check_sample(fullscan: bool, sample_percent: Option<i64>) -> Result<(), String> {
    if fullscan && sample_percent.is_some() {
        return Err("fullscan and sample percent are mutually exclusive".to_owned());
    }
    if let Some(p) = sample_percent {
        if !(1..=100).contains(&p) {
            return Err(format!("sample percent must be 1-100, got {p}"));
        }
    }
    Ok(())
}

/// Append the sampling clause (`WITH FULLSCAN` / `WITH SAMPLE n PERCENT`).
fn push_sample(sql: &mut String, fullscan: bool, sample_percent: Option<i64>) {
    if fullscan {
        sql.push_str(" WITH FULLSCAN");
    } else if let Some(p) = sample_percent {
        sql.push_str(&format!(" WITH SAMPLE {p} PERCENT"));
    }
}

/// One batch, two result sets: (1) statistics metadata + DMV history, (2) the
/// statistic columns. Both ordered by table then statistics name so the parser
/// can group the column rows without re-sorting.
pub fn stats_list_sql() -> String {
    "SELECT t.name AS table_name, s.name AS stats_name, s.auto_created, s.user_created, \
            s.no_recompute, s.has_filter, ISNULL(s.filter_definition, N'') AS filter_definition, \
            CONVERT(varchar(33), p.last_updated, 121) AS last_updated, \
            p.rows, p.rows_sampled, p.steps, p.modification_counter \
     FROM sys.stats s \
     JOIN sys.tables t ON t.object_id = s.object_id \
     CROSS APPLY sys.dm_db_stats_properties(s.object_id, s.stats_id) p \
     ORDER BY t.name, s.name;\n\
     SELECT t.name AS table_name, s.name AS stats_name, c.name AS column_name, \
            sc.stats_column_id \
     FROM sys.stats s \
     JOIN sys.tables t ON t.object_id = s.object_id \
     JOIN sys.stats_columns sc \
       ON sc.object_id = s.object_id AND sc.stats_id = s.stats_id \
     JOIN sys.columns c ON c.object_id = sc.object_id AND c.column_id = sc.column_id \
     ORDER BY t.name, s.name, sc.stats_column_id;"
        .to_owned()
}

/// CREATE STATISTICS — the `SET QUOTED_IDENTIFIER ON` preamble is required for
/// bracketed identifiers and harmless otherwise, so every batch carries it.
pub fn stats_create_sql(req: &StatsCreateReq) -> Result<String, String> {
    let table = require("table", &req.table)?;
    let name = require("statistics name", &req.name)?;
    let mut cols: Vec<String> = Vec::new();
    for entry in &req.columns {
        let c = entry.trim();
        if c.is_empty() {
            return Err("column name is empty".to_owned());
        }
        cols.push(quote_ident(c));
    }
    if cols.is_empty() {
        return Err("at least one column is required".to_owned());
    }
    check_sample(req.fullscan, req.sample_percent)?;

    let mut sql = String::from("SET QUOTED_IDENTIFIER ON;\n");
    sql.push_str(&format!(
        "CREATE STATISTICS {} ON {} ({})",
        quote_ident(&name),
        quote_ident(&table),
        cols.join(", ")
    ));
    if let Some(filter) = req.filter.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        sql.push_str(&format!(" WHERE {filter}"));
    }
    push_sample(&mut sql, req.fullscan, req.sample_percent);
    sql.push(';');
    Ok(sql)
}

/// UPDATE STATISTICS — the statistics name goes in PARENTHESSES (the dotted
/// form fails with Msg 2706). `no_recompute` sets the auto-update flag; any
/// update without it clears the flag (MS docs, verified live).
pub fn stats_update_sql(table: &str, stats: &str, req: &StatsUpdateReq) -> Result<String, String> {
    let table = require("table", table)?;
    let stats = require("statistics name", stats)?;
    check_sample(req.fullscan, req.sample_percent)?;

    let mut sql = format!("UPDATE STATISTICS {} ({})", quote_ident(&table), quote_ident(&stats));
    if req.no_recompute {
        sql.push_str(" WITH NORECOMPUTE");
    } else {
        push_sample(&mut sql, req.fullscan, req.sample_percent);
    }
    sql.push(';');
    Ok(sql)
}

/// DROP STATISTICS — standalone statistics only; index-named statistics fail
/// server-side with Msg 3739 (surfaced as-is). The dotted `table.stats` form
/// is the accepted shape; `quote_ident` already brackets each part.
pub fn stats_drop_sql(table: &str, stats: &str) -> Result<String, String> {
    let table = require("table", table)?;
    let stats = require("statistics name", stats)?;
    Ok(format!("DROP STATISTICS {}.{};", quote_ident(&table), quote_ident(&stats)))
}

// ---------------------------------------------------------------------------
// Parsers — columns looked up by NAME (order-insensitive); a missing column
// is a protocol surprise and fails loudly (live.rs / querystore.rs contract).
// ---------------------------------------------------------------------------

fn col(set: &RowSet, name: &str) -> Result<usize, String> {
    set.columns
        .iter()
        .position(|c| c.name == name)
        .ok_or_else(|| format!("statistics list result is missing column '{name}'"))
}

fn i64_at(row: &[serde_json::Value], idx: usize) -> i64 {
    row.get(idx).and_then(|v| v.as_i64()).unwrap_or(0)
}

fn str_at(row: &[serde_json::Value], idx: usize) -> String {
    row.get(idx)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned()
}

fn bool_at(row: &[serde_json::Value], idx: usize) -> bool {
    row.get(idx).and_then(|v| v.as_bool()).unwrap_or(false)
}

fn opt_str(row: &[serde_json::Value], idx: usize) -> Option<String> {
    row.get(idx)
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

pub fn parse_stats_list(sets: &[RowSet]) -> Result<Vec<StatsInfo>, String> {
    let meta = sets
        .first()
        .ok_or_else(|| "statistics list returned no result set".to_owned())?;
    let cols = sets
        .get(1)
        .ok_or_else(|| "statistics list returned no column result set".to_owned())?;

    let c_tbl = col(cols, "table_name")?;
    let c_st = col(cols, "stats_name")?;
    let c_col = col(cols, "column_name")?;

    let t_name = col(meta, "table_name")?;
    let s_name = col(meta, "stats_name")?;
    let auto = col(meta, "auto_created")?;
    let user = col(meta, "user_created")?;
    let no_re = col(meta, "no_recompute")?;
    let has_filter = col(meta, "has_filter")?;
    let filter = col(meta, "filter_definition")?;
    let last_upd = col(meta, "last_updated")?;
    let rows = col(meta, "rows")?;
    let rows_sampled = col(meta, "rows_sampled")?;
    let steps = col(meta, "steps")?;
    let mods = col(meta, "modification_counter")?;

    // Simple grouping pass: walk the column rows, splitting whenever the
    // (table, statistics) pair changes (SQL ordered them that way).
    let mut groups: Vec<(String, String, Vec<String>)> = Vec::new();
    for row in &cols.rows {
        let tbl = str_at(row, c_tbl);
        let stn = str_at(row, c_st);
        let cname = str_at(row, c_col);
        if groups
            .last()
            .map(|(t, s, _)| t == &tbl && s == &stn)
            .unwrap_or(false)
        {
            let g = groups.last_mut().expect("checked above");
            g.2.push(cname);
        } else {
            groups.push((tbl.clone(), stn.clone(), vec![cname]));
        }
    }

    let mut out = Vec::with_capacity(meta.rows.len());
    for row in &meta.rows {
        let tbl = str_at(row, t_name);
        let stn = str_at(row, s_name);
        let columns = groups
            .iter()
            .find(|(t, s, _)| t == &tbl && s == &stn)
            .map(|(_, _, c)| c.join(", "))
            .unwrap_or_default();
        out.push(StatsInfo {
            table: tbl,
            name: stn,
            auto_created: bool_at(row, auto),
            user_created: bool_at(row, user),
            no_recompute: bool_at(row, no_re),
            has_filter: bool_at(row, has_filter),
            filter_definition: str_at(row, filter),
            columns,
            last_updated: opt_str(row, last_upd),
            rows: i64_at(row, rows),
            rows_sampled: i64_at(row, rows_sampled),
            steps: i64_at(row, steps),
            modification_counter: i64_at(row, mods),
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

    fn req() -> StatsCreateReq {
        StatsCreateReq {
            table: "Student".to_owned(),
            name: "Stats_Student_FirstName".to_owned(),
            columns: vec!["FirstName".to_owned()],
            filter: None,
            fullscan: true,
            sample_percent: None,
        }
    }

    // --- SQL builders -----------------------------------------------------

    #[test]
    fn list_sql_reads_metadata_columns_and_dmv_history_in_one_batch() {
        let sql = stats_list_sql();
        assert!(sql.contains("sys.stats"), "{sql}");
        assert!(sql.contains("sys.stats_columns"), "{sql}");
        assert!(sql.contains("sys.dm_db_stats_properties"), "{sql}");
        assert!(sql.contains("modification_counter"), "{sql}");
        // One batch, two statements — the parser needs both sets in order.
        assert_eq!(sql.matches(';').count(), 2, "{sql}");
    }

    #[test]
    fn create_sql_quotes_identifiers_and_adds_the_quoted_identifier_preamble() {
        let sql = stats_create_sql(&req()).expect("build");
        assert!(sql.starts_with("SET QUOTED_IDENTIFIER ON;"), "{sql}");
        assert!(
            sql.contains("CREATE STATISTICS [Stats_Student_FirstName] ON [Student] ([FirstName])"),
            "{sql}"
        );
        assert!(sql.contains("WITH FULLSCAN"), "{sql}");
    }

    #[test]
    fn create_sql_carries_multiple_columns_filter_and_sample() {
        let mut r = req();
        r.columns = vec!["FirstName".to_owned(), "LastName".to_owned()];
        r.filter = Some("IsActive = 1".to_owned());
        r.fullscan = false;
        r.sample_percent = Some(30);
        let sql = stats_create_sql(&r).expect("build");
        assert!(sql.contains("([FirstName], [LastName])"), "{sql}");
        assert!(sql.contains("WHERE IsActive = 1"), "{sql}");
        assert!(sql.contains("WITH SAMPLE 30 PERCENT"), "{sql}");
        assert!(!sql.contains("FULLSCAN"), "{sql}");
    }

    #[test]
    fn create_sql_rejects_empty_name_table_columns_and_bad_sample() {
        let mut r = req();
        r.name = "  ".to_owned();
        assert!(stats_create_sql(&r).is_err());
        let mut r = req();
        r.table = String::new();
        assert!(stats_create_sql(&r).is_err());
        let mut r = req();
        r.columns = vec!["  ".to_owned(), String::new()];
        assert!(stats_create_sql(&r).is_err());
        let mut r = req();
        r.fullscan = false;
        r.sample_percent = Some(0);
        assert!(stats_create_sql(&r).is_err());
        let mut r = req();
        r.sample_percent = Some(101);
        assert!(stats_create_sql(&r).is_err());
        let mut r = req();
        r.fullscan = true;
        r.sample_percent = Some(30);
        assert!(stats_create_sql(&r).is_err());
    }

    #[test]
    fn update_sql_parenthesizes_the_statistics_name() {
        // Live fact: `UPDATE STATISTICS Student.stats` fails with Msg 2706;
        // the parenthesized form is the one that works.
        let plain = stats_update_sql(
            "Student",
            "Stats_Student_FirstName",
            &StatsUpdateReq {
                fullscan: false,
                sample_percent: None,
                no_recompute: false,
            },
        )
        .expect("build");
        assert_eq!(plain, "UPDATE STATISTICS [Student] ([Stats_Student_FirstName]);");
        let full = stats_update_sql(
            "Student",
            "Stats_Student_FirstName",
            &StatsUpdateReq {
                fullscan: true,
                sample_percent: None,
                no_recompute: false,
            },
        )
        .expect("build");
        assert_eq!(full, "UPDATE STATISTICS [Student] ([Stats_Student_FirstName]) WITH FULLSCAN;");
        let sample = stats_update_sql(
            "Student",
            "Stats_Student_FirstName",
            &StatsUpdateReq {
                fullscan: false,
                sample_percent: Some(30),
                no_recompute: false,
            },
        )
        .expect("build");
        assert_eq!(
            sample,
            "UPDATE STATISTICS [Student] ([Stats_Student_FirstName]) WITH SAMPLE 30 PERCENT;"
        );
        assert!(stats_update_sql("", "x", &StatsUpdateReq {
            fullscan: false,
            sample_percent: None,
            no_recompute: false,
        })
        .is_err());
    }

    #[test]
    fn update_sql_norecompute_toggles_the_auto_update_flag() {
        // Live fact: WITH NORECOMPUTE sets sys.stats.no_recompute = 1; a plain
        // update (no NORECOMPUTE) clears it back to 0.
        let set = stats_update_sql(
            "Student",
            "Stats_Student_FirstName",
            &StatsUpdateReq {
                fullscan: true,
                sample_percent: None,
                no_recompute: true,
            },
        )
        .expect("build");
        assert_eq!(set, "UPDATE STATISTICS [Student] ([Stats_Student_FirstName]) WITH NORECOMPUTE;");
        assert!(!set.contains("FULLSCAN"), "{set}");
    }

    #[test]
    fn drop_sql_quotes_table_and_statistics() {
        let sql = stats_drop_sql("Student", "Stats_Student_FirstName").expect("build");
        assert_eq!(sql, "DROP STATISTICS [Student].[Stats_Student_FirstName];");
        assert!(stats_drop_sql("", "x").is_err());
    }

    // --- Parsers -----------------------------------------------------------

    #[test]
    fn parse_lists_metadata_and_groups_columns() {
        // Metadata columns deliberately shuffled.
        let meta = set(
            &[
                ("modification_counter", "Intn"),
                ("stats_name", "Nvarchar"),
                ("no_recompute", "Bit"),
                ("rows_sampled", "Intn"),
                ("auto_created", "Bit"),
                ("table_name", "Nvarchar"),
                ("last_updated", "Nvarchar"),
                ("rows", "Intn"),
                ("user_created", "Bit"),
                ("has_filter", "Bit"),
                ("filter_definition", "Nvarchar"),
                ("steps", "Intn"),
            ],
            vec![vec![
                json!(548),                            // modification_counter
                json!("Stats_Student_FirstName"),      // stats_name
                json!(false),                          // no_recompute
                json!(1232),                           // rows_sampled
                json!(false),                          // auto_created
                json!("Student"),                      // table_name
                json!("2027-01-02 10:00:00.000"),      // last_updated
                json!(1232),                           // rows
                json!(true),                           // user_created
                json!(true),                           // has_filter
                json!("[IsActive]=(1)"),               // filter_definition
                json!(199),                            // steps
            ]],
        );
        let cols = set(
            &[
                ("column_name", "Nvarchar"),
                ("stats_name", "Nvarchar"),
                ("table_name", "Nvarchar"),
                ("stats_column_id", "Intn"),
            ],
            vec![
                vec![json!("FirstName"), json!("Stats_Student_FirstName"), json!("Student"), json!(1)],
                vec![json!("LastName"), json!("Stats_Student_FirstName"), json!("Student"), json!(2)],
            ],
        );
        let out = parse_stats_list(&[meta, cols]).expect("parse");
        assert_eq!(
            out,
            vec![StatsInfo {
                table: "Student".into(),
                name: "Stats_Student_FirstName".into(),
                auto_created: false,
                user_created: true,
                no_recompute: false,
                has_filter: true,
                filter_definition: "[IsActive]=(1)".into(),
                columns: "FirstName, LastName".into(),
                last_updated: Some("2027-01-02 10:00:00.000".into()),
                rows: 1232,
                rows_sampled: 1232,
                steps: 199,
                modification_counter: 548,
            }]
        );
    }

    #[test]
    fn parse_maps_null_last_updated_to_none() {
        // A statistic that was never updated: the DMV returns NULL.
        let meta = set(
            &[
                ("table_name", "Nvarchar"),
                ("stats_name", "Nvarchar"),
                ("auto_created", "Bit"),
                ("user_created", "Bit"),
                ("no_recompute", "Bit"),
                ("has_filter", "Bit"),
                ("filter_definition", "Nvarchar"),
                ("last_updated", "Nvarchar"),
                ("rows", "Intn"),
                ("rows_sampled", "Intn"),
                ("steps", "Intn"),
                ("modification_counter", "Intn"),
            ],
            vec![vec![
                json!("Student"),
                json!("_WA_Sys_00000002_6C390A4C"),
                json!(true),
                json!(false),
                json!(false),
                json!(false),
                json!(null),
                json!(null),
                json!(0),
                json!(0),
                json!(0),
                json!(0),
            ]],
        );
        let cols = set(
            &[("table_name", "Nvarchar"), ("stats_name", "Nvarchar"), ("column_name", "Nvarchar"), ("stats_column_id", "Intn")],
            vec![],
        );
        let out = parse_stats_list(&[meta, cols]).expect("parse");
        assert_eq!(out[0].last_updated, None);
        assert_eq!(out[0].columns, "");
        assert_eq!(out[0].filter_definition, "");
    }

    #[test]
    fn parse_fails_loudly_on_missing_sets_or_columns() {
        let e = parse_stats_list(&[]).expect_err("no sets");
        assert!(e.contains("no result set"), "{e}");
        let e = parse_stats_list(&[set(&[("table_name", "Nvarchar")], vec![])]).expect_err("no column set");
        assert!(e.contains("no column result set"), "{e}");
        let meta = set(&[("table_name", "Nvarchar")], vec![]);
        let cols = set(&[("table_name", "Nvarchar")], vec![]);
        let e = parse_stats_list(&[meta, cols]).expect_err("missing columns");
        assert!(e.contains("missing column"), "{e}");
    }
}
