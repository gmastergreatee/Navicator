//! R2.10: Slow-query panel module — the top-N statements of the plan cache
//! (`sys.dm_exec_query_stats` CROSS APPLY `sys.dm_exec_sql_text`) ranked by
//! total elapsed time, plus the cached-plan drill-down
//! (`sys.dm_exec_query_plan(qs.plan_handle)`) that feeds the plan viewer.
//! Same pure-builder/parser shape as [`crate::sessions`]: the commands own
//! the session; everything here is testable without a server.
//!
//! SQL Server 2025 facts verified live against TestDb (issue #20):
//! - `sys.dm_exec_query_stats` has NO database attribution column (verified:
//!   `database_id` does not exist) — the panel is server-scoped like the
//!   session monitor.
//! - Elapsed/cpu columns are MICROSECONDS (bigint); the wire carries ms.
//! - `query_hash` is varbinary(8) — the driver delivers binary cells as
//!   lowercase hex strings (no `0x` prefix); the parser accepts both.
//! - The hash travels on the wire as a lowercase hex STRING, never an integer:
//!   half of all hashes have the high bit set and an i64 rendered as a JS
//!   number (float64) loses its low bits above 2^53 (issue #71 — the displayed
//!   hash diverged from the DMV's and the drill-down matched no plan).
//! - `sys.dm_exec_query_plan(plan_handle)` returns ShowPlan XML — the same
//!   document [`crate::plan::parse_plan_xml`] already parses, so the
//!   drill-down reuses [`crate::plan::plan_roots_from_rowsets`].
//! - Both DMVs need VIEW SERVER STATE (Express grants it to the login).

use serde::Serialize;

use crate::driver::RowSet;

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

/// One cached statement: identity (hash) plus the metrics of its heaviest
/// cached plan (the list dedupes by hash — issue #72), and the SQL text of
/// the batch it came from. Elapsed and
/// CPU figures areMilliseconds (the DMV reports microseconds; the parser
/// converts so the UI never does µs math). `query_hash` is the varbinary(8)
/// identity as a lowercase 16-char hex string — an integer would lose its low
/// bits crossing the JS float64 boundary (issue #71).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SlowQueryRow {
    pub query_hash: String,
    pub execution_count: i64,
    pub total_elapsed_ms: i64,
    pub min_elapsed_ms: i64,
    pub max_elapsed_ms: i64,
    pub total_cpu_ms: i64,
    pub logical_reads: i64,
    pub rows: i64,
    pub sql_text: String,
}

/// Default/top-N bound for the list (SSMS "Top Queries" convention: a page,
/// not the whole cache). Clamped server-side so a bogus frontend value cannot
/// pull an unbounded result set.
pub const SLOW_QUERIES_DEFAULT_TOP: i64 = 100;
pub const SLOW_QUERIES_MAX_TOP: i64 = 500;

// ---------------------------------------------------------------------------
// SQL builders (pure)
// ---------------------------------------------------------------------------

/// Top-N cached STATEMENTS by total elapsed time, with their SQL text. The
/// DMV holds one row per cached PLAN and several plans can share a hash, so
/// the rows are deduped first (`ROW_NUMBER() OVER (PARTITION BY query_hash
/// ORDER BY total_elapsed_time DESC)`, keeping `plan_rank = 1` — each
/// statement's heaviest plan); the top-N is then embedded as a bare integer
/// after clamping to 1..=500. Dedupe keeps the frontend's per-hash React
/// keys unique (issue #72).
pub fn slow_queries_list_sql(top_n: i64) -> String {
    let n = top_n.clamp(1, SLOW_QUERIES_MAX_TOP);
    format!(
        "SELECT TOP ({n}) query_hash, execution_count, total_elapsed_time, \
                min_elapsed_time, max_elapsed_time, total_worker_time, \
                total_logical_reads, total_rows, sql_text \
         FROM (SELECT qs.query_hash, qs.execution_count, qs.total_elapsed_time, \
                      qs.min_elapsed_time, qs.max_elapsed_time, qs.total_worker_time, \
                      qs.total_logical_reads, qs.total_rows, st.text AS sql_text, \
                      ROW_NUMBER() OVER (PARTITION BY qs.query_hash \
                                         ORDER BY qs.total_elapsed_time DESC) AS plan_rank \
                FROM sys.dm_exec_query_stats qs \
                CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) st) ranked \
         WHERE plan_rank = 1 \
         ORDER BY total_elapsed_time DESC;"
    )
}

/// The cached plan XML(s) for one query hash — the drill-down into the plan
/// viewer. The hash arrives as hex (optionally `0x`-prefixed, any case) and is
/// normalized to a fixed-width lowercase varbinary(8) literal; when several
/// plans share a hash they all come back, ordered like the list (most total
/// elapsed first). Returns `Err` for a malformed hash so a bad drill-down
/// surfaces instead of silently matching nothing.
pub fn slow_queries_plan_sql(query_hash: &str) -> Result<String, String> {
    let hex = normalize_hash(query_hash)?;
    Ok(format!(
        "SELECT qp.query_plan \
         FROM sys.dm_exec_query_stats qs \
         CROSS APPLY sys.dm_exec_query_plan(qs.plan_handle) qp \
         WHERE qs.query_hash = 0x{hex} \
         ORDER BY qs.total_elapsed_time DESC;"
    ))
}

// ---------------------------------------------------------------------------
// Parsers — columns looked up by NAME (order-insensitive); a missing column
// is a protocol surprise and fails loudly (sessions.rs contract).
// ---------------------------------------------------------------------------

fn col(set: &RowSet, name: &str) -> Result<usize, String> {
    set.columns
        .iter()
        .position(|c| c.name == name)
        .ok_or_else(|| format!("slow queries result is missing column '{name}'"))
}

/// Normalize a varbinary(8) hash to a fixed-width lowercase hex string.
/// Accepts an optional `0x`/`0X` prefix and any case; rejects anything that is
/// not 1..=16 hex digits (empty, non-hex, or too long).
fn normalize_hash(value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    let body = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    if body.is_empty() || body.len() > 16 || !body.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!(
            "'{value}' is not a varbinary(8) hash (expected 16 hex digits)"
        ));
    }
    Ok(format!(
        "{:016x}",
        u64::from_str_radix(body, 16).map_err(|e| e.to_string())?
    ))
}

/// The list parser is tolerant: a hash is an identity, never worth failing the
/// whole list over — anything malformed degrades to the zero hash.
fn parse_hash(value: Option<&serde_json::Value>) -> String {
    let Some(serde_json::Value::String(s)) = value else {
        return "0000000000000000".to_owned();
    };
    normalize_hash(s).unwrap_or_else(|_| "0000000000000000".to_owned())
}

pub fn parse_slow_queries(sets: &[RowSet]) -> Result<Vec<SlowQueryRow>, String> {
    let set = sets
        .first()
        .ok_or_else(|| "slow queries list returned no result set".to_owned())?;

    let c_hash = col(set, "query_hash")?;
    let c_execs = col(set, "execution_count")?;
    let c_total = col(set, "total_elapsed_time")?;
    let c_min = col(set, "min_elapsed_time")?;
    let c_max = col(set, "max_elapsed_time")?;
    let c_cpu = col(set, "total_worker_time")?;
    let c_reads = col(set, "total_logical_reads")?;
    let c_rows = col(set, "total_rows")?;
    let c_text = col(set, "sql_text")?;

    let mut out = Vec::with_capacity(set.rows.len());
    for row in &set.rows {
        out.push(SlowQueryRow {
            query_hash: parse_hash(row.get(c_hash)),
            execution_count: row.get(c_execs).and_then(|v| v.as_i64()).unwrap_or(0),
            // DMV microseconds → milliseconds (integer division: sub-ms
            // precision is noise for a ranking panel).
            total_elapsed_ms: row.get(c_total).and_then(|v| v.as_i64()).unwrap_or(0) / 1000,
            min_elapsed_ms: row.get(c_min).and_then(|v| v.as_i64()).unwrap_or(0) / 1000,
            max_elapsed_ms: row.get(c_max).and_then(|v| v.as_i64()).unwrap_or(0) / 1000,
            total_cpu_ms: row.get(c_cpu).and_then(|v| v.as_i64()).unwrap_or(0) / 1000,
            logical_reads: row.get(c_reads).and_then(|v| v.as_i64()).unwrap_or(0),
            rows: row.get(c_rows).and_then(|v| v.as_i64()).unwrap_or(0),
            sql_text: row.get(c_text).and_then(|v| v.as_str()).unwrap_or("").to_owned(),
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::driver::types::ColumnMeta;
    use serde_json::json;

    const COLS: &[(&str, &str)] = &[
        ("query_hash", "Varbinary"),
        ("execution_count", "Intn"),
        ("total_elapsed_time", "Intn"),
        ("min_elapsed_time", "Intn"),
        ("max_elapsed_time", "Intn"),
        ("total_worker_time", "Intn"),
        ("total_logical_reads", "Intn"),
        ("total_rows", "Intn"),
        ("sql_text", "Nvarchar"),
    ];

    fn set(rows: Vec<Vec<serde_json::Value>>) -> RowSet {
        RowSet {
            columns: COLS
                .iter()
                .map(|(name, tag)| ColumnMeta {
                    name: (*name).to_owned(),
                    type_tag: (*tag).to_owned(),
                })
                .collect(),
            rows,
        }
    }

    /// One row in COLS order: hash (driver hex string), execs, µs metrics,
    /// text. Mirrors the live TestDb seed: COUNT(*) over Attendance ran 3×
    /// at ~46 ms each → total 148153 µs.
    fn row(hash: &str, execs: i64, total_us: i64, text: &str) -> Vec<serde_json::Value> {
        vec![
            json!(hash),
            json!(execs),
            json!(total_us),
            json!(total_us / execs),
            json!(total_us * 3 / 2),
            json!(total_us),
            json!(2580),
            json!(3),
            json!(text),
        ]
    }

    // --- SQL builders -----------------------------------------------------

    #[test]
    fn list_sql_ranks_the_plan_cache_by_total_elapsed() {
        let sql = slow_queries_list_sql(100);
        assert!(sql.contains("sys.dm_exec_query_stats"), "{sql}");
        assert!(sql.contains("sys.dm_exec_sql_text(qs.sql_handle)"), "{sql}");
        assert!(sql.contains("ORDER BY total_elapsed_time DESC"), "{sql}");
        assert!(sql.contains("TOP (100)"), "{sql}");
        // Issue #72: one row per statement — dedupe by hash keeping the
        // heaviest cached plan, then rank the distinct statements.
        assert!(sql.contains("PARTITION BY qs.query_hash"), "{sql}");
        assert!(sql.contains("ORDER BY qs.total_elapsed_time DESC) AS plan_rank"), "{sql}");
        assert!(sql.contains("WHERE plan_rank = 1"), "{sql}");
    }

    #[test]
    fn list_sql_clamps_the_top_n() {
        assert!(slow_queries_list_sql(0).contains("TOP (1)"), "0 clamps to 1");
        assert!(
            slow_queries_list_sql(-7).contains("TOP (1)"),
            "negative clamps to 1"
        );
        assert!(
            slow_queries_list_sql(99_999).contains("TOP (500)"),
            "huge clamps to the max"
        );
    }

    #[test]
    fn plan_sql_selects_the_cached_plan_xml_for_one_hash() {
        let sql = slow_queries_plan_sql("e590cf703c2774b3").expect("plain hex");
        assert!(sql.contains("sys.dm_exec_query_plan(qs.plan_handle)"), "{sql}");
        assert!(sql.contains("WHERE qs.query_hash = 0xe590cf703c2774b3"), "{sql}");
    }

    #[test]
    fn plan_sql_accepts_prefix_and_case_and_rejects_garbage() {
        // 0X prefix + upper case normalize to the same fixed-width literal.
        let sql = slow_queries_plan_sql("0XE590CF703C2774B3").expect("prefixed");
        assert!(sql.contains("WHERE qs.query_hash = 0xe590cf703c2774b3"), "{sql}");
        // Surrounding whitespace is trimmed.
        let sql = slow_queries_plan_sql("  e590cf703c2774b3  ").expect("padded");
        assert!(sql.contains("WHERE qs.query_hash = 0xe590cf703c2774b3"), "{sql}");
        // Malformed hashes surface as errors instead of silently matching
        // nothing (the drill-down must never send a corrupted literal).
        assert!(slow_queries_plan_sql("zz").is_err(), "non-hex rejected");
        assert!(slow_queries_plan_sql("").is_err(), "empty rejected");
        assert!(
            slow_queries_plan_sql("e590cf703c2774b30").is_err(),
            "17 hex digits rejected"
        );
    }

    // --- Parsers -----------------------------------------------------------

    #[test]
    fn parse_converts_microseconds_to_milliseconds() {
        let s = set(vec![row("e590cf703c2774b3", 3, 148_153, "SELECT COUNT(*) FROM Attendance")]);
        let out = parse_slow_queries(&[s]).expect("parse");
        assert_eq!(out.len(), 1);
        let r = &out[0];
        assert_eq!(r.query_hash, "e590cf703c2774b3");
        assert_eq!(r.execution_count, 3);
        assert_eq!(r.total_elapsed_ms, 148, "148153 µs → 148 ms");
        assert_eq!(r.min_elapsed_ms, 49, "49384 µs → 49 ms (truncates)");
        assert_eq!(r.max_elapsed_ms, 222, "222229 µs → 222 ms");
        assert_eq!(r.total_cpu_ms, 148);
        assert_eq!(r.logical_reads, 2580);
        assert_eq!(r.rows, 3);
        assert_eq!(r.sql_text, "SELECT COUNT(*) FROM Attendance");
    }

    #[test]
    fn parse_tolerates_null_text_and_malformed_hash() {
        let s = set(vec![vec![
            json!(null),
            json!(1),
            json!(5000),
            json!(5000),
            json!(5000),
            json!(4000),
            json!(10),
            json!(1),
            serde_json::Value::Null,
        ]]);
        let out = parse_slow_queries(&[s]).expect("parse");
        assert_eq!(out[0].query_hash, "0000000000000000", "NULL hash → zero hash");
        assert_eq!(out[0].sql_text, "", "NULL text → empty string");
        assert_eq!(out[0].total_elapsed_ms, 5);

        // 0x-prefixed hex (SQLCMD style) parses too, normalized to lowercase.
        let s2 = set(vec![row("0XE590CF703C2774B3", 1, 1000, "SELECT 1")]);
        let out2 = parse_slow_queries(&[s2]).expect("parse");
        assert_eq!(out2[0].query_hash, "e590cf703c2774b3");

        // Malformed hashes degrade to the zero hash, never fail the list.
        let s3 = set(vec![row("not-a-hash", 1, 1000, "SELECT 2")]);
        let out3 = parse_slow_queries(&[s3]).expect("parse");
        assert_eq!(out3[0].query_hash, "0000000000000000", "non-hex → zero hash");
    }

    #[test]
    fn parse_keeps_high_bit_hashes_exact_all_8_bytes() {
        // Issue #71 regression: the live seed hash 0x802A818352575F51 has the
        // high bit set — as an i64 through JS float64 it lost its low bits
        // (shown -9211407686810771000 vs the exact 0x802a818352575f51). The
        // hex-string wire must preserve all 8 bytes verbatim.
        let s = set(vec![row("802a818352575f51", 1, 3_000_000, "SELECT * INTO #r210seed FROM Attendance")]);
        let out = parse_slow_queries(&[s]).expect("parse");
        assert_eq!(out[0].query_hash, "802a818352575f51");
        // And the drill-down literal built from it matches byte-for-byte.
        let sql = slow_queries_plan_sql(&out[0].query_hash).expect("hash");
        assert!(sql.contains("WHERE qs.query_hash = 0x802a818352575f51"), "{sql}");
    }

    #[test]
    fn parse_fails_loudly_on_no_sets_or_missing_columns() {
        let e = parse_slow_queries(&[]).expect_err("no sets");
        assert!(e.contains("no result set"), "{e}");
        let s = RowSet {
            columns: vec![ColumnMeta {
                name: "query_hash".to_owned(),
                type_tag: "Varbinary".to_owned(),
            }],
            rows: vec![vec![json!("ab")]],
        };
        let e = parse_slow_queries(&[s]).expect_err("missing columns");
        assert!(e.contains("missing column"), "{e}");
    }
}
