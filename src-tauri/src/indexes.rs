//! R2.5: Index management module — pure SQL builders + result-set parsers,
//! same shape as [`crate::querystore`] (the commands own the session;
//! everything here is testable without a server).
//!
//! SQL Server 2025 facts verified live against TestDb (issue #15):
//! - `sys.indexes` spells the column `fill_factor` (NOT `fillfactor` — the
//!   bare/bracketed name fails with "Incorrect syntax near the keyword
//!   'fillfactor'"); `auto_drop` does not exist on it either.
//! - `ALTER INDEX ... REBUILD WITH (FILLFACTOR = n)` works; `ALTER INDEX ...
//!   REORGANIZE` takes NO fill factor (only LOB_COMPACTION — "FILL_FACTOR is
//!   not a recognized ALTER INDEX option"), so reorganize never sends one.
//! - Filtered indexes (`CREATE INDEX ... WHERE <predicate>`) require
//!   `SET QUOTED_IDENTIFIER ON` on the session — without it the batch fails
//!   with Msg 1934. Every DDL batch here carries the preamble.
//! - Usage stats live in `sys.dm_db_index_usage_stats` (user_seeks /
//!   user_scans / user_lookups / user_updates + last_user_* timestamps);
//!   the view has NO name column — it joins `sys.indexes` on
//!   (object_id, index_id). Rows are missing for never-used indexes, so the
//!   join is a LEFT JOIN with ISNULL(..., 0).
//! - Key/include columns come from `sys.index_columns` joined to
//!   `sys.columns`, grouped client-side by index name (same pattern as the
//!   tree's `list_object_children`).

use serde::{Deserialize, Serialize};

use crate::driver::mssql::quote_ident;
use crate::driver::RowSet;

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

/// One index row of the target database: metadata + definition + usage stats.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct IxInfo {
    pub table: String,
    pub name: String,
    /// `type_desc` (HEAP / CLUSTERED / NONCLUSTERED / ...).
    pub type_desc: String,
    pub unique: bool,
    pub is_primary_key: bool,
    pub is_unique_constraint: bool,
    /// `fill_factor` (0 = the default, no explicit fill factor).
    pub fill_factor: i64,
    pub has_filter: bool,
    /// `filter_definition` (empty when unfiltered).
    pub filter_definition: String,
    /// Key columns, comma-joined in `key_ordinal` order.
    pub key_columns: String,
    /// Include columns, comma-joined in row order.
    pub include_columns: String,
    /// `sys.dm_db_index_usage_stats` counters (0 when the index was never
    /// used or stats were reset by a restart).
    pub seeks: i64,
    pub scans: i64,
    pub lookups: i64,
    pub updates: i64,
    /// Style-121 string of the LATEST user seek/scan/lookup/update (max of
    /// the four), None when the index was never used.
    pub last_usage: Option<String>,
}

/// One index creation request from the panel's form. `filter` is the raw
/// WHERE predicate text; `fill_factor` None = the server default.
#[derive(Debug, Clone, Deserialize)]
pub struct IxCreateReq {
    pub table: String,
    pub name: String,
    pub unique: bool,
    /// Key column entries — each may carry a trailing ASC/DESC
    /// (`"Name DESC"`); identifiers are quoted server-side.
    pub key_columns: Vec<String>,
    pub include_columns: Vec<String>,
    pub filter: Option<String>,
    pub fill_factor: Option<i64>,
}

// ---------------------------------------------------------------------------
// SQL builders (pure — identifiers go through quote_ident, integers are
// validated ranges, the filter predicate is the user's own editor text)
// ---------------------------------------------------------------------------

/// One batch, two result sets: (1) index metadata + usage stats, (2) the
/// key/include columns. Both ordered by table then index name so the parser
/// can group the column rows without re-sorting.
pub fn ix_list_sql() -> String {
    "SELECT t.name AS table_name, i.name AS index_name, i.type_desc, \
            i.is_unique, i.is_primary_key, i.is_unique_constraint, i.fill_factor, \
            i.has_filter, ISNULL(i.filter_definition, N'') AS filter_definition, \
            ISNULL(s.user_seeks, 0) AS seeks, ISNULL(s.user_scans, 0) AS scans, \
            ISNULL(s.user_lookups, 0) AS lookups, ISNULL(s.user_updates, 0) AS updates, \
            CONVERT(varchar(33), s.last_user_seek, 121) AS last_seek, \
            CONVERT(varchar(33), s.last_user_scan, 121) AS last_scan, \
            CONVERT(varchar(33), s.last_user_lookup, 121) AS last_lookup, \
            CONVERT(varchar(33), s.last_user_update, 121) AS last_update \
     FROM sys.indexes i \
     JOIN sys.tables t ON t.object_id = i.object_id \
     LEFT JOIN sys.dm_db_index_usage_stats s \
       ON s.object_id = i.object_id AND s.index_id = i.index_id \
      AND s.database_id = DB_ID() \
     WHERE i.name IS NOT NULL \
     ORDER BY t.name, i.name;\n\
     SELECT t.name AS table_name, i.name AS index_name, c.name AS column_name, \
            ic.is_included_column, ic.key_ordinal \
     FROM sys.indexes i \
     JOIN sys.tables t ON t.object_id = i.object_id \
     JOIN sys.index_columns ic \
       ON ic.object_id = i.object_id AND ic.index_id = i.index_id \
     JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id \
     WHERE i.name IS NOT NULL \
     ORDER BY t.name, i.name, ic.is_included_column, ic.key_ordinal;"
        .to_owned()
}

/// One key-column entry: optional trailing ASC/DESC, the rest is the column
/// name (quoted). `"Name DESC"` -> `[Name] DESC`; `"My Col"` -> `[My Col]`.
fn parse_col(entry: &str) -> Result<String, String> {
    let trimmed = entry.trim();
    if trimmed.is_empty() {
        return Err("column name is empty".to_owned());
    }
    let mut parts: Vec<&str> = trimmed.split_whitespace().collect();
    let mut direction = "";
    if parts.len() > 1 {
        let last = *parts.last().expect("len > 1");
        if last.eq_ignore_ascii_case("asc") || last.eq_ignore_ascii_case("desc") {
            direction = if last.eq_ignore_ascii_case("desc") {
                " DESC"
            } else {
                " ASC"
            };
            parts = parts[..parts.len() - 1].to_vec();
        }
    }
    if parts.is_empty() {
        return Err("column name is empty".to_owned());
    }
    Ok(format!("{}{}", quote_ident(&parts.join(" ")), direction))
}

fn require(label: &str, value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        Err(format!("{label} is required"))
    } else {
        Ok(trimmed.to_owned())
    }
}

fn check_fill_factor(fill_factor: Option<i64>) -> Result<(), String> {
    match fill_factor {
        None => Ok(()),
        Some(ff) if (1..=100).contains(&ff) => Ok(()),
        Some(ff) => Err(format!("fill factor must be 1-100, got {ff}")),
    }
}

/// CREATE INDEX — the `SET QUOTED_IDENTIFIER ON` preamble is required for
/// filtered indexes (Msg 1934 otherwise) and harmless otherwise, so every
/// batch carries it.
pub fn ix_create_sql(req: &IxCreateReq) -> Result<String, String> {
    let table = require("table", &req.table)?;
    let name = require("index name", &req.name)?;
    let mut keys: Vec<String> = Vec::new();
    for entry in &req.key_columns {
        keys.push(parse_col(entry)?);
    }
    if keys.is_empty() {
        return Err("at least one key column is required".to_owned());
    }
    let mut includes: Vec<String> = Vec::new();
    for entry in &req.include_columns {
        includes.push(parse_col(entry)?);
    }
    check_fill_factor(req.fill_factor)?;

    let mut sql = String::from("SET QUOTED_IDENTIFIER ON;\n");
    sql.push_str("CREATE ");
    if req.unique {
        sql.push_str("UNIQUE ");
    }
    sql.push_str(&format!(
        "INDEX {} ON {} ({})",
        quote_ident(&name),
        quote_ident(&table),
        keys.join(", ")
    ));
    if !includes.is_empty() {
        sql.push_str(&format!(" INCLUDE ({})", includes.join(", ")));
    }
    if let Some(filter) = req.filter.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        sql.push_str(&format!(" WHERE {filter}"));
    }
    if let Some(ff) = req.fill_factor {
        sql.push_str(&format!(" WITH (FILLFACTOR = {ff})"));
    }
    sql.push(';');
    Ok(sql)
}

/// EDIT = drop the old index + recreate it in one batch (ALTER INDEX cannot
/// change the key columns). `old_name` is the index being replaced.
pub fn ix_edit_sql(old_name: &str, req: &IxCreateReq) -> Result<String, String> {
    let old = require("index name", old_name)?;
    let drop = format!("DROP INDEX {} ON {};", quote_ident(&old), quote_ident(req.table.trim()));
    let create = ix_create_sql(req)?;
    Ok(format!("{drop}\n{create}"))
}

/// REBUILD — full offline rebuild; the optional fill factor overrides the
/// stored one for this run only.
pub fn ix_rebuild_sql(table: &str, index: &str, fill_factor: Option<i64>) -> Result<String, String> {
    let table = require("table", table)?;
    let index = require("index name", index)?;
    check_fill_factor(fill_factor)?;
    let mut sql = format!("ALTER INDEX {} ON {} REBUILD", quote_ident(&index), quote_ident(&table));
    if let Some(ff) = fill_factor {
        sql.push_str(&format!(" WITH (FILLFACTOR = {ff})"));
    }
    sql.push(';');
    Ok(sql)
}

/// REORGANIZE — leaf-level compaction. Takes NO fill factor (2025: only
/// LOB_COMPACTION is recognized), so the stored fill factor simply stays.
pub fn ix_reorganize_sql(table: &str, index: &str) -> Result<String, String> {
    let table = require("table", table)?;
    let index = require("index name", index)?;
    Ok(format!(
        "ALTER INDEX {} ON {} REORGANIZE;",
        quote_ident(&index),
        quote_ident(&table)
    ))
}

pub fn ix_drop_sql(table: &str, index: &str) -> Result<String, String> {
    let table = require("table", table)?;
    let index = require("index name", index)?;
    Ok(format!(
        "DROP INDEX {} ON {};",
        quote_ident(&index),
        quote_ident(&table)
    ))
}

// ---------------------------------------------------------------------------
// Parsers — columns looked up by NAME (order-insensitive); a missing column
// is a protocol surprise and fails loudly (live.rs / querystore.rs contract).
// ---------------------------------------------------------------------------

fn col(set: &RowSet, name: &str) -> Result<usize, String> {
    set.columns
        .iter()
        .position(|c| c.name == name)
        .ok_or_else(|| format!("index list result is missing column '{name}'"))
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

/// The latest of the four last_user_* timestamps. Style-121 strings compare
/// lexicographically = chronologically; empties (never used) drop out.
fn latest_usage(seek: &str, scan: &str, lookup: &str, update: &str) -> Option<String> {
    [seek, scan, lookup, update]
        .into_iter()
        .filter(|s| !s.is_empty())
        .max()
        .map(str::to_owned)
}

pub fn parse_ix_list(sets: &[RowSet]) -> Result<Vec<IxInfo>, String> {
    let meta = sets
        .first()
        .ok_or_else(|| "index list returned no result set".to_owned())?;
    let cols = sets
        .get(1)
        .ok_or_else(|| "index list returned no column result set".to_owned())?;

    let c_tbl = col(cols, "table_name")?;
    let c_ix = col(cols, "index_name")?;
    let c_col = col(cols, "column_name")?;
    let c_inc = col(cols, "is_included_column")?;

    let t_name = col(meta, "table_name")?;
    let i_name = col(meta, "index_name")?;
    let t_desc = col(meta, "type_desc")?;
    let uniq = col(meta, "is_unique")?;
    let pk = col(meta, "is_primary_key")?;
    let uq = col(meta, "is_unique_constraint")?;
    let ff = col(meta, "fill_factor")?;
    let has_filter = col(meta, "has_filter")?;
    let filter = col(meta, "filter_definition")?;
    let seeks = col(meta, "seeks")?;
    let scans = col(meta, "scans")?;
    let lookups = col(meta, "lookups")?;
    let updates = col(meta, "updates")?;
    let last_seek = col(meta, "last_seek")?;
    let last_scan = col(meta, "last_scan")?;
    let last_lookup = col(meta, "last_lookup")?;
    let last_update = col(meta, "last_update")?;

    // Simple grouping pass: walk the column rows, splitting whenever the
    // (table, index) pair changes (SQL ordered them that way).
    let mut groups: Vec<(String, String, Vec<String>, Vec<String>)> = Vec::new();
    for row in &cols.rows {
        let tbl = str_at(row, c_tbl);
        let ixn = str_at(row, c_ix);
        let cname = str_at(row, c_col);
        let is_inc = bool_at(row, c_inc);
        if groups.last().map(|(t, i, _, _)| t == &tbl && i == &ixn).unwrap_or(false) {
            let g = groups.last_mut().expect("checked above");
            if is_inc {
                g.3.push(cname);
            } else {
                g.2.push(cname);
            }
        } else {
            let mut g: (String, String, Vec<String>, Vec<String>) = (
                tbl.clone(),
                ixn.clone(),
                Vec::new(),
                Vec::new(),
            );
            if is_inc {
                g.3.push(cname);
            } else {
                g.2.push(cname);
            }
            groups.push(g);
        }
    }

    let mut out = Vec::with_capacity(meta.rows.len());
    for row in &meta.rows {
        let tbl = str_at(row, t_name);
        let ixn = str_at(row, i_name);
        let (key_cols, inc_cols) = groups
            .iter()
            .find(|(t, i, _, _)| t == &tbl && i == &ixn)
            .map(|(_, _, k, inc)| (k.join(", "), inc.join(", ")))
            .unwrap_or_default();
        out.push(IxInfo {
            table: tbl,
            name: ixn,
            type_desc: str_at(row, t_desc),
            unique: bool_at(row, uniq),
            is_primary_key: bool_at(row, pk),
            is_unique_constraint: bool_at(row, uq),
            fill_factor: i64_at(row, ff),
            has_filter: bool_at(row, has_filter),
            filter_definition: str_at(row, filter),
            key_columns: key_cols,
            include_columns: inc_cols,
            seeks: i64_at(row, seeks),
            scans: i64_at(row, scans),
            lookups: i64_at(row, lookups),
            updates: i64_at(row, updates),
            last_usage: latest_usage(
                &str_at(row, last_seek),
                &str_at(row, last_scan),
                &str_at(row, last_lookup),
                &str_at(row, last_update),
            ),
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

    fn req() -> IxCreateReq {
        IxCreateReq {
            table: "Student".to_owned(),
            name: "IX_Student_Name".to_owned(),
            unique: false,
            key_columns: vec!["Name".to_owned()],
            include_columns: Vec::new(),
            filter: None,
            fill_factor: None,
        }
    }

    // --- SQL builders -----------------------------------------------------

    #[test]
    fn list_sql_reads_metadata_and_columns_in_one_batch() {
        let sql = ix_list_sql();
        assert!(sql.contains("sys.indexes"), "{sql}");
        assert!(sql.contains("sys.dm_db_index_usage_stats"), "{sql}");
        assert!(sql.contains("fill_factor"), "{sql}");
        assert!(sql.contains("sys.index_columns"), "{sql}");
        // One batch, two statements — the parser needs both sets in order.
        assert_eq!(sql.matches(';').count(), 2, "{sql}");
    }

    #[test]
    fn create_sql_quotes_identifiers_and_adds_the_quoted_identifier_preamble() {
        let sql = ix_create_sql(&req()).expect("build");
        assert!(sql.starts_with("SET QUOTED_IDENTIFIER ON;"), "{sql}");
        assert!(sql.contains("CREATE INDEX [IX_Student_Name] ON [Student] ([Name])"), "{sql}");
    }

    #[test]
    fn create_sql_carries_unique_include_filter_and_fill_factor() {
        let mut r = req();
        r.unique = true;
        r.include_columns = vec!["Grade".to_owned()];
        r.filter = Some("Name IS NOT NULL".to_owned());
        r.fill_factor = Some(70);
        let sql = ix_create_sql(&r).expect("build");
        assert!(sql.contains("CREATE UNIQUE INDEX"), "{sql}");
        assert!(sql.contains("INCLUDE ([Grade])"), "{sql}");
        assert!(sql.contains("WHERE Name IS NOT NULL"), "{sql}");
        assert!(sql.contains("WITH (FILLFACTOR = 70)"), "{sql}");
    }

    #[test]
    fn create_sql_parses_key_column_direction() {
        let mut r = req();
        r.key_columns = vec!["Name DESC".to_owned(), "Id ASC".to_owned()];
        let sql = ix_create_sql(&r).expect("build");
        assert!(sql.contains("([Name] DESC, [Id] ASC)"), "{sql}");
    }

    #[test]
    fn create_sql_rejects_empty_name_table_and_keys() {
        let mut r = req();
        r.name = "  ".to_owned();
        assert!(ix_create_sql(&r).is_err());
        let mut r = req();
        r.table = String::new();
        assert!(ix_create_sql(&r).is_err());
        let mut r = req();
        r.key_columns = vec!["  ".to_owned(), String::new()];
        assert!(ix_create_sql(&r).is_err());
        let mut r = req();
        r.fill_factor = Some(0);
        assert!(ix_create_sql(&r).is_err());
        let mut r = req();
        r.fill_factor = Some(101);
        assert!(ix_create_sql(&r).is_err());
    }

    #[test]
    fn rebuild_sql_adds_the_fill_factor_only_when_given() {
        let plain = ix_rebuild_sql("Student", "IX_Student_Name", None).expect("build");
        assert_eq!(plain, "ALTER INDEX [IX_Student_Name] ON [Student] REBUILD;");
        let with = ix_rebuild_sql("Student", "IX_Student_Name", Some(90)).expect("build");
        assert_eq!(with, "ALTER INDEX [IX_Student_Name] ON [Student] REBUILD WITH (FILLFACTOR = 90);");
        assert!(ix_rebuild_sql("Student", "IX_Student_Name", Some(0)).is_err());
    }

    #[test]
    fn reorganize_sql_never_carries_a_fill_factor() {
        // 2025: REORGANIZE recognizes only LOB_COMPACTION — verified live.
        let sql = ix_reorganize_sql("Student", "IX_Student_Name").expect("build");
        assert_eq!(sql, "ALTER INDEX [IX_Student_Name] ON [Student] REORGANIZE;");
        assert!(!sql.contains("FILL"), "{sql}");
    }

    #[test]
    fn drop_sql_quotes_both_names() {
        let sql = ix_drop_sql("Student", "IX_Student_Name").expect("build");
        assert_eq!(sql, "DROP INDEX [IX_Student_Name] ON [Student];");
        assert!(ix_drop_sql("", "x").is_err());
    }

    #[test]
    fn edit_sql_drops_the_old_index_before_recreating() {
        let mut r = req();
        r.name = "IX_Student_New".to_owned();
        let sql = ix_edit_sql("IX_Student_Old", &r).expect("build");
        assert!(sql.contains("DROP INDEX [IX_Student_Old] ON [Student];"), "{sql}");
        assert!(sql.contains("CREATE INDEX [IX_Student_New] ON [Student] ([Name])"), "{sql}");
        // The create preamble comes after the drop (DROP needs no preamble).
        assert!(sql.find("DROP INDEX") < sql.find("SET QUOTED_IDENTIFIER"), "{sql}");
    }

    // --- Parsers -----------------------------------------------------------

    #[test]
    fn parse_lists_metadata_and_groups_key_and_include_columns() {
        // Metadata columns deliberately shuffled.
        let meta = set(
            &[
                ("updates", "Intn"),
                ("index_name", "Nvarchar"),
                ("has_filter", "Bit"),
                ("last_scan", "Nvarchar"),
                ("seeks", "Intn"),
                ("table_name", "Nvarchar"),
                ("type_desc", "Nvarchar"),
                ("last_update", "Nvarchar"),
                ("fill_factor", "Intn"),
                ("is_unique", "Bit"),
                ("filter_definition", "Nvarchar"),
                ("is_primary_key", "Bit"),
                ("last_lookup", "Nvarchar"),
                ("scans", "Intn"),
                ("lookups", "Intn"),
                ("last_seek", "Nvarchar"),
                ("is_unique_constraint", "Bit"),
            ],
            vec![vec![
                json!(5),                                  // updates
                json!("IX_Student_Name"),                  // index_name
                json!(true),                               // has_filter
                json!(""),                                 // last_scan
                json!(12),                                 // seeks
                json!("Student"),                          // table_name
                json!("NONCLUSTERED"),                     // type_desc
                json!("2027-01-02 10:00:00.000"),          // last_update
                json!(70),                                 // fill_factor
                json!(true),                               // is_unique
                json!("[Name] IS NOT NULL"),               // filter_definition
                json!(false),                              // is_primary_key
                json!(""),                                 // last_lookup
                json!(3),                                  // scans
                json!(0),                                  // lookups
                json!("2027-01-02 09:00:00.000"),          // last_seek
                json!(false),                              // is_unique_constraint
            ]],
        );
        let cols = set(
            &[
                ("column_name", "Nvarchar"),
                ("is_included_column", "Bit"),
                ("index_name", "Nvarchar"),
                ("table_name", "Nvarchar"),
            ],
            vec![
                vec![json!("Name"), json!(false), json!("IX_Student_Name"), json!("Student")],
                vec![json!("Grade"), json!(true), json!("IX_Student_Name"), json!("Student")],
            ],
        );
        let out = parse_ix_list(&[meta, cols]).expect("parse");
        assert_eq!(
            out,
            vec![IxInfo {
                table: "Student".into(),
                name: "IX_Student_Name".into(),
                type_desc: "NONCLUSTERED".into(),
                unique: true,
                is_primary_key: false,
                is_unique_constraint: false,
                fill_factor: 70,
                has_filter: true,
                filter_definition: "[Name] IS NOT NULL".into(),
                key_columns: "Name".into(),
                include_columns: "Grade".into(),
                seeks: 12,
                scans: 3,
                lookups: 0,
                updates: 5,
                last_usage: Some("2027-01-02 10:00:00.000".into()),
            }]
        );
    }

    #[test]
    fn parse_takes_the_latest_of_the_four_usage_timestamps() {
        let meta = set(
            &[
                ("table_name", "Nvarchar"),
                ("index_name", "Nvarchar"),
                ("type_desc", "Nvarchar"),
                ("is_unique", "Bit"),
                ("is_primary_key", "Bit"),
                ("is_unique_constraint", "Bit"),
                ("fill_factor", "Intn"),
                ("has_filter", "Bit"),
                ("filter_definition", "Nvarchar"),
                ("seeks", "Intn"),
                ("scans", "Intn"),
                ("lookups", "Intn"),
                ("updates", "Intn"),
                ("last_seek", "Nvarchar"),
                ("last_scan", "Nvarchar"),
                ("last_lookup", "Nvarchar"),
                ("last_update", "Nvarchar"),
            ],
            vec![vec![
                json!("Student"),
                json!("PK_Student"),
                json!("CLUSTERED"),
                json!(true),
                json!(true),
                json!(true),
                json!(0),
                json!(false),
                json!(null),
                json!(0),
                json!(0),
                json!(0),
                json!(0),
                json!("2027-01-01 08:00:00.000"),
                json!(""),
                json!("2027-01-01 07:00:00.000"),
                json!(""),
            ]],
        );
        let cols = set(&[("table_name", "Nvarchar"), ("index_name", "Nvarchar"), ("column_name", "Nvarchar"), ("is_included_column", "Bit")], vec![]);
        let out = parse_ix_list(&[meta, cols]).expect("parse");
        // last_scan/last_update are empty strings (never used) — the seek wins.
        assert_eq!(out[0].last_usage.as_deref(), Some("2027-01-01 08:00:00.000"));
        assert_eq!(out[0].filter_definition, "");
        assert_eq!(out[0].key_columns, "");
    }

    #[test]
    fn parse_fails_loudly_on_missing_sets_or_columns() {
        let e = parse_ix_list(&[]).expect_err("no sets");
        assert!(e.contains("no result set"), "{e}");
        let e = parse_ix_list(&[set(&[("table_name", "Nvarchar")], vec![])]).expect_err("no column set");
        assert!(e.contains("no column result set"), "{e}");
        let meta = set(&[("table_name", "Nvarchar")], vec![]);
        let cols = set(&[("table_name", "Nvarchar")], vec![]);
        let e = parse_ix_list(&[meta, cols]).expect_err("missing columns");
        assert!(e.contains("missing column"), "{e}");
    }
}
