//! R2.4: Query Store module — pure SQL builders + result-set parsers, same
//! shape as [`crate::live`] (the commands own the session; everything here is
//! testable without a server).
//!
//! SQL Server 2025 facts verified live against TestDb (issue #14):
//! - The `sys.query_store_*` views exist only while Query Store is enabled
//!   for the database; `sys.databases.is_query_store_on` is the flag.
//! - The old `sp_query_store_set_options` / `sp_query_store_flush_db` /
//!   `sp_query_store_remove_plans` procedures are gone; enable/disable is
//!   `ALTER DATABASE <db> SET QUERY_STORE = ON|OFF` (works even when the
//!   views do not exist yet).
//! - `sp_query_store_force_plan` / `sp_query_store_unforce_plan` take
//!   `@query_id` FIRST, then `@plan_id` (both bigint) — plan_id alone is
//!   rejected with "expects parameter '@plan_id' of type 'bigint'".
//! - `sys.query_store_runtime_stats` gained `execution_type` (0 = Regular);
//!   stats must be filtered to Regular or intermediate-result rows pollute
//!   the aggregates. Durations are microseconds.
//! - `sys.query_store_runtime_stats` / `..._interval` are read-only
//!   ("Ad hoc updates to system catalogs are not allowed").

use serde::Serialize;

use crate::driver::mssql::quote_ident;
use crate::driver::RowSet;

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

/// Query Store state for one database (status banner + enable/disable).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct QsStatus {
    /// `sys.databases.is_query_store_on` — whether the catalog views exist.
    pub enabled: bool,
    /// `actual_state_desc` (READ_WRITE / OFF / ...), empty when unknown.
    pub state: String,
    /// `query_capture_mode_desc` (ALL / AUTO / NONE / CUSTOM).
    pub capture_mode: String,
    pub storage_used_mb: i64,
    pub storage_max_mb: i64,
    /// Aggregation interval length in minutes (0 when unknown).
    pub interval_minutes: i64,
}

/// One aggregated query row — top resource queries (R2.4 "top queries").
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct QsQueryStat {
    pub query_id: i64,
    pub query_text: String,
    pub executions: i64,
    /// Weighted average duration per execution, microseconds.
    pub avg_duration_us: f64,
    pub total_duration_us: f64,
    pub avg_cpu_us: f64,
    pub avg_logical_reads: f64,
    /// Style-121 datetime string of the latest execution, None when null.
    pub last_execution: Option<String>,
}

/// One per-(query, interval) aggregate — the raw material for regression
/// detection (baseline vs latest interval is computed in [`regressions`],
/// not in SQL, so the rule is unit-testable).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct QsIntervalStat {
    pub query_id: i64,
    pub query_text: String,
    pub interval_id: i64,
    pub start_time: String,
    pub end_time: String,
    pub executions: i64,
    pub avg_duration_us: f64,
}

/// A query whose LATEST interval average is at least `threshold` times its
/// baseline (the average of all earlier intervals).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct QsRegression {
    pub query_id: i64,
    pub query_text: String,
    pub baseline_avg_us: f64,
    pub latest_avg_us: f64,
    pub ratio: f64,
    /// "start - end" of the latest interval, for the UI row.
    pub interval: String,
}

/// One Query Store plan row (forced-plans tab and the per-query plan list).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct QsPlan {
    pub plan_id: i64,
    pub query_id: i64,
    pub query_text: String,
    pub forced: bool,
    /// `plan_forcing_type_desc` (AUTO / MANUAL / empty).
    pub forcing_type: String,
    pub force_failure_count: i64,
    pub force_failure_reason: String,
    /// Hex `0x...` of `query_plan_hash` (converted in SQL — varbinary wire
    /// shapes vary by driver).
    pub plan_hash: String,
    pub executions: i64,
    pub avg_duration_us: f64,
}

// ---------------------------------------------------------------------------
// SQL builders (pure — ids are integers, the db name goes through the USE
// preamble, so there is no string interpolation surface left to quote)
// ---------------------------------------------------------------------------

/// One batch, two result sets: (1) the on/off flag from `sys.databases`,
/// (2) the options row (exists even when Query Store is off). Kept in one
/// round-trip so the status banner never needs a second query.
pub fn qs_status_sql() -> String {
    "SELECT is_query_store_on FROM sys.databases WHERE name = DB_NAME();\n\
     SELECT actual_state_desc, query_capture_mode_desc, current_storage_size_mb, \
            max_storage_size_mb, interval_length_minutes \
     FROM sys.database_query_store_options;"
        .to_owned()
}

/// Top resource queries: one row per query, aggregates across ALL plans and
/// intervals, Regular execution rows only, worst total duration first.
pub fn qs_top_queries_sql(top: usize) -> String {
    format!(
        "SELECT TOP {top} q.query_id, \
                MAX(qt.query_sql_text) AS query_text, \
                SUM(rs.count_executions) AS executions, \
                SUM(rs.count_executions * rs.avg_duration) AS total_duration_us, \
                SUM(rs.count_executions * rs.avg_duration) \
                    / NULLIF(SUM(rs.count_executions), 0) AS avg_duration_us, \
                SUM(rs.count_executions * rs.avg_cpu_time) \
                    / NULLIF(SUM(rs.count_executions), 0) AS avg_cpu_us, \
                SUM(rs.count_executions * rs.avg_logical_io_reads) \
                    / NULLIF(SUM(rs.count_executions), 0) AS avg_logical_reads, \
                CONVERT(varchar(33), MAX(rs.last_execution_time), 121) AS last_execution \
         FROM sys.query_store_query q \
         JOIN sys.query_store_query_text qt ON qt.query_text_id = q.query_text_id \
         JOIN sys.query_store_plan p ON p.query_id = q.query_id \
         JOIN sys.query_store_runtime_stats rs ON rs.plan_id = p.plan_id \
         WHERE rs.execution_type = 0 \
         GROUP BY q.query_id \
         ORDER BY total_duration_us DESC;"
    )
}

/// Per-(query, interval) aggregates for regression detection. Ordered by
/// query then interval so [`regressions`] can trust the sequence (it also
/// re-sorts defensively).
pub fn qs_interval_stats_sql() -> String {
    "SELECT q.query_id, \
            MAX(qt.query_sql_text) AS query_text, \
            rs.runtime_stats_interval_id AS interval_id, \
            CONVERT(varchar(33), MIN(i.start_time), 121) AS start_time, \
            CONVERT(varchar(33), MAX(i.end_time), 121) AS end_time, \
            SUM(rs.count_executions) AS executions, \
            SUM(rs.count_executions * rs.avg_duration) \
                / NULLIF(SUM(rs.count_executions), 0) AS avg_duration_us \
     FROM sys.query_store_query q \
     JOIN sys.query_store_query_text qt ON qt.query_text_id = q.query_text_id \
     JOIN sys.query_store_plan p ON p.query_id = q.query_id \
     JOIN sys.query_store_runtime_stats rs ON rs.plan_id = p.plan_id \
     JOIN sys.query_store_runtime_stats_interval i \
       ON i.runtime_stats_interval_id = rs.runtime_stats_interval_id \
     WHERE rs.execution_type = 0 \
     GROUP BY q.query_id, rs.runtime_stats_interval_id \
     ORDER BY q.query_id, rs.runtime_stats_interval_id;"
        .to_owned()
}

/// Plan rows. Filters: `query_id` restricts to one query's plans; otherwise
/// `forced_only` keeps just the forced plans; neither lists everything.
pub fn qs_plans_sql(query_id: Option<i64>, forced_only: bool) -> String {
    let mut sql = String::from(
        "SELECT p.plan_id, p.query_id, qt.query_sql_text AS query_text, \
                p.is_forced_plan, p.plan_forcing_type_desc, p.force_failure_count, \
                ISNULL(p.last_force_failure_reason_desc, N'') AS force_failure_reason, \
                CONVERT(varchar(18), p.query_plan_hash, 1) AS plan_hash, \
                ISNULL(SUM(rs.count_executions), 0) AS executions, \
                ISNULL(SUM(rs.count_executions * rs.avg_duration) \
                    / NULLIF(SUM(rs.count_executions), 0), 0) AS avg_duration_us \
         FROM sys.query_store_plan p \
         JOIN sys.query_store_query q ON q.query_id = p.query_id \
         JOIN sys.query_store_query_text qt ON qt.query_text_id = q.query_text_id \
         LEFT JOIN sys.query_store_runtime_stats rs \
           ON rs.plan_id = p.plan_id AND rs.execution_type = 0 \n",
    );
    match (query_id, forced_only) {
        (Some(id), _) => sql.push_str(&format!("WHERE p.query_id = {id} \n")),
        (None, true) => sql.push_str("WHERE p.is_forced_plan = 1 \n"),
        (None, false) => {}
    }
    sql.push_str(
        "GROUP BY p.plan_id, p.query_id, qt.query_sql_text, p.is_forced_plan, \
                 p.plan_forcing_type_desc, p.force_failure_count, \
                 p.last_force_failure_reason_desc, p.query_plan_hash \
         ORDER BY p.query_id, p.plan_id;",
    );
    sql
}

/// Force / unforce — `@query_id` FIRST (2025 signature quirk, see module
/// doc). Both parameters are bigint; integer interpolation is safe.
pub fn qs_force_sql(query_id: i64, plan_id: i64, unforce: bool) -> String {
    let proc = if unforce {
        "sp_query_store_unforce_plan"
    } else {
        "sp_query_store_force_plan"
    };
    format!("EXEC {proc} @query_id = {query_id}, @plan_id = {plan_id};")
}

/// Enable / disable Query Store for the (already USE-d) database. OFF
/// discards the collected data — the UI warns before calling it.
pub fn qs_set_enabled_sql(db: &str, enabled: bool) -> String {
    format!(
        "ALTER DATABASE {} SET QUERY_STORE = {};",
        quote_ident(db),
        if enabled { "ON" } else { "OFF" }
    )
}

// ---------------------------------------------------------------------------
// Parsers — columns looked up by NAME (order-insensitive); a missing column
// is a protocol surprise and fails loudly (live.rs contract).
// ---------------------------------------------------------------------------

fn col(set: &RowSet, name: &str) -> Result<usize, String> {
    set.columns
        .iter()
        .position(|c| c.name == name)
        .ok_or_else(|| format!("query store result is missing column '{name}'"))
}

fn i64_at(row: &[serde_json::Value], idx: usize) -> i64 {
    row.get(idx).and_then(|v| v.as_i64()).unwrap_or(0)
}

fn f64_at(row: &[serde_json::Value], idx: usize) -> f64 {
    row.get(idx).and_then(|v| v.as_f64()).unwrap_or(0.0)
}

fn str_at(row: &[serde_json::Value], idx: usize) -> String {
    row.get(idx)
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned()
}

/// Parse the status batch: set 0 = on/off flag, set 1 = options (optional —
/// an empty/missing options set yields defaults, the banner only shows
/// state/capture/storage when `enabled` is true anyway).
pub fn parse_qs_status(sets: &[RowSet]) -> Result<QsStatus, String> {
    let flag = sets
        .first()
        .ok_or_else(|| "query store status returned no result set".to_owned())?;
    let flag_col = col(flag, "is_query_store_on")?;
    let enabled = flag
        .rows
        .first()
        .map(|row| row.get(flag_col).and_then(|v| v.as_bool()).unwrap_or(false))
        .unwrap_or(false);

    let mut out = QsStatus {
        enabled,
        state: String::new(),
        capture_mode: String::new(),
        storage_used_mb: 0,
        storage_max_mb: 0,
        interval_minutes: 0,
    };
    if let Some(opts) = sets.get(1)
        && let Some(row) = opts.rows.first()
    {
        let state = col(opts, "actual_state_desc")?;
        let capture = col(opts, "query_capture_mode_desc")?;
        let used = col(opts, "current_storage_size_mb")?;
        let max = col(opts, "max_storage_size_mb")?;
        let interval = col(opts, "interval_length_minutes")?;
        out.state = str_at(row, state);
        out.capture_mode = str_at(row, capture);
        out.storage_used_mb = i64_at(row, used);
        out.storage_max_mb = i64_at(row, max);
        out.interval_minutes = i64_at(row, interval);
    }
    Ok(out)
}

pub fn parse_qs_query_stats(sets: &[RowSet]) -> Result<Vec<QsQueryStat>, String> {
    let set = sets
        .first()
        .ok_or_else(|| "query store top-queries returned no result set".to_owned())?;
    let qid = col(set, "query_id")?;
    let text = col(set, "query_text")?;
    let execs = col(set, "executions")?;
    let avg_dur = col(set, "avg_duration_us")?;
    let tot_dur = col(set, "total_duration_us")?;
    let avg_cpu = col(set, "avg_cpu_us")?;
    let avg_reads = col(set, "avg_logical_reads")?;
    let last = col(set, "last_execution")?;
    let mut out = Vec::with_capacity(set.rows.len());
    for row in &set.rows {
        out.push(QsQueryStat {
            query_id: i64_at(row, qid),
            query_text: str_at(row, text),
            executions: i64_at(row, execs),
            avg_duration_us: f64_at(row, avg_dur),
            total_duration_us: f64_at(row, tot_dur),
            avg_cpu_us: f64_at(row, avg_cpu),
            avg_logical_reads: f64_at(row, avg_reads),
            last_execution: row.get(last).and_then(|v| v.as_str()).map(str::to_owned),
        });
    }
    Ok(out)
}

pub fn parse_qs_interval_stats(sets: &[RowSet]) -> Result<Vec<QsIntervalStat>, String> {
    let set = sets
        .first()
        .ok_or_else(|| "query store interval stats returned no result set".to_owned())?;
    let qid = col(set, "query_id")?;
    let text = col(set, "query_text")?;
    let iid = col(set, "interval_id")?;
    let start = col(set, "start_time")?;
    let end = col(set, "end_time")?;
    let execs = col(set, "executions")?;
    let avg_dur = col(set, "avg_duration_us")?;
    let mut out = Vec::with_capacity(set.rows.len());
    for row in &set.rows {
        out.push(QsIntervalStat {
            query_id: i64_at(row, qid),
            query_text: str_at(row, text),
            interval_id: i64_at(row, iid),
            start_time: str_at(row, start),
            end_time: str_at(row, end),
            executions: i64_at(row, execs),
            avg_duration_us: f64_at(row, avg_dur),
        });
    }
    Ok(out)
}

pub fn parse_qs_plans(sets: &[RowSet]) -> Result<Vec<QsPlan>, String> {
    let set = sets
        .first()
        .ok_or_else(|| "query store plans returned no result set".to_owned())?;
    let pid = col(set, "plan_id")?;
    let qid = col(set, "query_id")?;
    let text = col(set, "query_text")?;
    let forced = col(set, "is_forced_plan")?;
    let ftype = col(set, "plan_forcing_type_desc")?;
    let fcount = col(set, "force_failure_count")?;
    let freason = col(set, "force_failure_reason")?;
    let hash = col(set, "plan_hash")?;
    let execs = col(set, "executions")?;
    let avg_dur = col(set, "avg_duration_us")?;
    let mut out = Vec::with_capacity(set.rows.len());
    for row in &set.rows {
        out.push(QsPlan {
            plan_id: i64_at(row, pid),
            query_id: i64_at(row, qid),
            query_text: str_at(row, text),
            forced: row.get(forced).and_then(|v| v.as_bool()).unwrap_or(false),
            forcing_type: str_at(row, ftype),
            force_failure_count: i64_at(row, fcount),
            force_failure_reason: str_at(row, freason),
            plan_hash: str_at(row, hash),
            executions: i64_at(row, execs),
            avg_duration_us: f64_at(row, avg_dur),
        });
    }
    Ok(out)
}

/// Regression detection (pure): group the per-interval rows by query, take
/// the average of every interval EXCEPT the latest as the baseline, and flag
/// queries whose latest average is `threshold` times the baseline or worse.
/// Queries with a single interval (or a non-positive baseline) cannot
/// regress — skipped. Rows are re-sorted by interval id defensively; the
/// result is ordered worst-ratio-first.
pub fn regressions(intervals: &[QsIntervalStat], threshold: f64) -> Vec<QsRegression> {
    let mut by_query: std::collections::BTreeMap<i64, Vec<&QsIntervalStat>> =
        std::collections::BTreeMap::new();
    for row in intervals {
        by_query.entry(row.query_id).or_default().push(row);
    }
    let mut out = Vec::new();
    for rows in by_query.values() {
        let mut sorted = rows.clone();
        sorted.sort_by_key(|r| r.interval_id);
        if sorted.len() < 2 {
            continue;
        }
        let latest = sorted.last().expect("len >= 2");
        let baseline: f64 = sorted[..sorted.len() - 1]
            .iter()
            .map(|r| r.avg_duration_us)
            .sum::<f64>()
            / (sorted.len() - 1) as f64;
        if baseline <= 0.0 {
            continue;
        }
        let ratio = latest.avg_duration_us / baseline;
        if ratio >= threshold {
            out.push(QsRegression {
                query_id: latest.query_id,
                query_text: latest.query_text.clone(),
                baseline_avg_us: baseline,
                latest_avg_us: latest.avg_duration_us,
                ratio,
                interval: format!("{} - {}", latest.start_time, latest.end_time),
            });
        }
    }
    out.sort_by(|a, b| b.ratio.total_cmp(&a.ratio));
    out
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

    fn iv(query_id: i64, interval_id: i64, avg_us: f64) -> QsIntervalStat {
        QsIntervalStat {
            query_id,
            query_text: format!("q{query_id}"),
            interval_id,
            start_time: format!("t{interval_id}"),
            end_time: format!("t{}", interval_id + 1),
            executions: 10,
            avg_duration_us: avg_us,
        }
    }

    // --- SQL builders -----------------------------------------------------

    #[test]
    fn status_sql_reads_the_flag_and_the_options_in_one_batch() {
        let sql = qs_status_sql();
        assert!(sql.contains("is_query_store_on"), "{sql}");
        assert!(sql.contains("sys.database_query_store_options"), "{sql}");
        // One batch, two statements — the parser needs both sets in order.
        assert_eq!(sql.matches(';').count(), 2, "{sql}");
    }

    #[test]
    fn top_queries_sql_caps_orders_and_excludes_non_regular_rows() {
        let sql = qs_top_queries_sql(25);
        assert!(sql.contains("TOP 25"), "{sql}");
        assert!(sql.contains("execution_type = 0"), "{sql}");
        assert!(sql.contains("ORDER BY total_duration_us DESC"), "{sql}");
        assert!(sql.contains("sys.query_store_runtime_stats"), "{sql}");
    }

    #[test]
    fn plans_sql_combines_the_three_filter_shapes() {
        let all = qs_plans_sql(None, false);
        assert!(!all.contains("WHERE"), "{all}");
        let one = qs_plans_sql(Some(7), false);
        assert!(one.contains("WHERE p.query_id = 7"), "{one}");
        let forced = qs_plans_sql(None, true);
        assert!(forced.contains("WHERE p.is_forced_plan = 1"), "{forced}");
        // query_id wins over forced_only (more specific filter).
        let both = qs_plans_sql(Some(7), true);
        assert!(both.contains("WHERE p.query_id = 7"), "{both}");
        assert!(!both.contains("is_forced_plan = 1"), "{both}");
    }

    #[test]
    fn force_sql_puts_query_id_first_like_the_2025_procedure() {
        let force = qs_force_sql(7, 9, false);
        assert_eq!(
            force,
            "EXEC sp_query_store_force_plan @query_id = 7, @plan_id = 9;"
        );
        let unforce = qs_force_sql(7, 9, true);
        assert_eq!(
            unforce,
            "EXEC sp_query_store_unforce_plan @query_id = 7, @plan_id = 9;"
        );
    }

    #[test]
    fn set_enabled_sql_quotes_the_database_name() {
        let on = qs_set_enabled_sql("TestDb", true);
        assert_eq!(on, "ALTER DATABASE [TestDb] SET QUERY_STORE = ON;");
        let off = qs_set_enabled_sql("Test Db]", false);
        assert_eq!(off, "ALTER DATABASE [Test Db]]] SET QUERY_STORE = OFF;");
    }

    // --- Parsers -----------------------------------------------------------

    #[test]
    fn parse_status_reads_both_sets_by_column_name() {
        // Columns deliberately shuffled; values follow each header order.
        let flag = set(
            &[("is_query_store_on", "Bit")],
            vec![vec![json!(true)]],
        );
        let opts = set(
            &[
                ("interval_length_minutes", "Intn"),
                ("actual_state_desc", "Nvarchar"),
                ("max_storage_size_mb", "Intn"),
                ("query_capture_mode_desc", "Nvarchar"),
                ("current_storage_size_mb", "Intn"),
            ],
            vec![vec![json!(60), json!("READ_WRITE"), json!(1000), json!("ALL"), json!(1)]],
        );
        let st = parse_qs_status(&[flag, opts]).expect("parse");
        assert_eq!(
            st,
            QsStatus {
                enabled: true,
                state: "READ_WRITE".into(),
                capture_mode: "ALL".into(),
                storage_used_mb: 1,
                storage_max_mb: 1000,
                interval_minutes: 60,
            }
        );
    }

    #[test]
    fn parse_status_without_options_rows_yields_defaults() {
        let flag = set(&[("is_query_store_on", "Bit")], vec![vec![json!(false)]]);
        let st = parse_qs_status(&[flag, set(&[], vec![])]).expect("parse");
        assert!(!st.enabled);
        assert_eq!(st.state, "");
        assert_eq!(st.interval_minutes, 0);
    }

    #[test]
    fn parse_status_fails_loudly_without_a_result_set() {
        let e = parse_qs_status(&[]).expect_err("no sets");
        assert!(e.contains("no result set"), "{e}");
    }

    #[test]
    fn parse_query_stats_maps_every_row_and_nulls_to_zero() {
        let s = set(
            &[
                ("avg_cpu_us", "Float"),
                ("query_text", "Nvarchar"),
                ("executions", "Intn"),
                ("last_execution", "Nvarchar"),
                ("query_id", "Intn"),
                ("avg_duration_us", "Float"),
                ("total_duration_us", "Float"),
                ("avg_logical_reads", "Float"),
            ],
            vec![vec![
                json!(5.0),
                json!("SELECT 1"),
                json!(3),
                json!("2027-01-01 17:00:00.000"),
                json!(2),
                json!(100.0),
                json!(300.0),
                json!(7.5),
            ]],
        );
        let out = parse_qs_query_stats(&[s]).expect("parse");
        assert_eq!(
            out,
            vec![QsQueryStat {
                query_id: 2,
                query_text: "SELECT 1".into(),
                executions: 3,
                avg_duration_us: 100.0,
                total_duration_us: 300.0,
                avg_cpu_us: 5.0,
                avg_logical_reads: 7.5,
                last_execution: Some("2027-01-01 17:00:00.000".into()),
            }]
        );

        // NULL avg (zero-execution plan) parses as 0.0, NULL last as None.
        let nulls = set(
            &[
                ("query_id", "Intn"),
                ("query_text", "Nvarchar"),
                ("executions", "Intn"),
                ("avg_duration_us", "Float"),
                ("total_duration_us", "Float"),
                ("avg_cpu_us", "Float"),
                ("avg_logical_reads", "Float"),
                ("last_execution", "Nvarchar"),
            ],
            vec![vec![json!(1), json!("x"), json!(0), serde_json::Value::Null, serde_json::Value::Null, serde_json::Value::Null, serde_json::Value::Null, serde_json::Value::Null]],
        );
        let out = parse_qs_query_stats(&[nulls]).expect("parse");
        assert_eq!(out[0].avg_duration_us, 0.0);
        assert_eq!(out[0].last_execution, None);
    }

    #[test]
    fn parse_interval_stats_and_plans_by_name() {
        let ints = set(
            &[
                ("interval_id", "Intn"),
                ("end_time", "Nvarchar"),
                ("query_id", "Intn"),
                ("avg_duration_us", "Float"),
                ("start_time", "Nvarchar"),
                ("executions", "Intn"),
                ("query_text", "Nvarchar"),
            ],
            vec![vec![
                json!(4),
                json!("e"),
                json!(9),
                json!(12.0),
                json!("s"),
                json!(2),
                json!("t"),
            ]],
        );
        let out = parse_qs_interval_stats(&[ints]).expect("parse");
        assert_eq!(out[0].interval_id, 4);
        assert_eq!(out[0].query_id, 9);
        assert_eq!(out[0].avg_duration_us, 12.0);

        let plans = set(
            &[
                ("plan_hash", "Nvarchar"),
                ("is_forced_plan", "Bit"),
                ("force_failure_reason", "Nvarchar"),
                ("plan_id", "Intn"),
                ("query_text", "Nvarchar"),
                ("avg_duration_us", "Float"),
                ("query_id", "Intn"),
                ("executions", "Intn"),
                ("plan_forcing_type_desc", "Nvarchar"),
                ("force_failure_count", "Intn"),
            ],
            vec![vec![
                json!("0xABC"),
                json!(true),
                json!("timeout"),
                json!(3),
                json!("q"),
                json!(9.0),
                json!(1),
                json!(4),
                json!("MANUAL"),
                json!(2),
            ]],
        );
        let out = parse_qs_plans(&[plans]).expect("parse");
        assert_eq!(
            out,
            vec![QsPlan {
                plan_id: 3,
                query_id: 1,
                query_text: "q".into(),
                forced: true,
                forcing_type: "MANUAL".into(),
                force_failure_count: 2,
                force_failure_reason: "timeout".into(),
                plan_hash: "0xABC".into(),
                executions: 4,
                avg_duration_us: 9.0,
            }]
        );
    }

    #[test]
    fn parsers_fail_loudly_on_a_missing_column() {
        let s = set(&[("query_id", "Intn")], vec![vec![json!(1)]]);
        let e = parse_qs_plans(&[s]).expect_err("missing columns");
        assert!(e.contains("missing column"), "{e}");
    }

    // --- Regression detection ----------------------------------------------

    #[test]
    fn regression_flags_only_the_worst_ratio_and_sorts_desc() {
        let rows = vec![
            // query 1: baseline 100/200 = 150, latest 900 -> ratio 6.0
            iv(1, 1, 100.0),
            iv(1, 2, 200.0),
            iv(1, 3, 900.0),
            // query 2: baseline 100, latest 120 -> ratio 1.2 (below 1.5)
            iv(2, 1, 100.0),
            iv(2, 2, 120.0),
            // query 3: single interval -> cannot regress
            iv(3, 1, 5000.0),
            // query 4: zero baseline -> skipped (division guard)
            iv(4, 1, 0.0),
            iv(4, 2, 50.0),
        ];
        let out = regressions(&rows, 1.5);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].query_id, 1);
        assert!((out[0].baseline_avg_us - 150.0).abs() < 1e-9);
        assert!((out[0].ratio - 6.0).abs() < 1e-9);
        assert_eq!(out[0].interval, "t3 - t4");
    }

    #[test]
    fn regression_threshold_boundary_is_inclusive() {
        let rows = vec![iv(1, 1, 100.0), iv(1, 2, 150.0)]; // exactly 1.5
        assert_eq!(regressions(&rows, 1.5).len(), 1);
        assert_eq!(regressions(&rows, 1.6).len(), 0);
    }

    #[test]
    fn regression_of_no_input_is_empty() {
        assert!(regressions(&[], 1.5).is_empty());
    }
}