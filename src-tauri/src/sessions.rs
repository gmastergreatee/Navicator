//! R2.8: Active session monitor module — sp_whoisactive-style session list
//! from `sys.dm_exec_sessions` LEFT JOIN `sys.dm_exec_requests`, plus the
//! KILL workflow and the client-side filters. Same pure-builder/parser shape
//! as [`crate::tuning`] (the commands own the session; everything here is
//! testable without a server).
//!
//! SQL Server 2025 facts verified live against TestDb (issue #18):
//! - `sys.dm_exec_sessions` carries login_name / host_name / program_name /
//!   status / database_id (DB_NAME maps it) / is_user_connection.
//! - `sys.dm_exec_requests` carries wait_type directly for running requests
//!   (no dm_os_waiting_tasks join needed); blocking_session_id = 0 means the
//!   session is not blocked, NULL when the session has no request row.
//! - LEFT JOIN keeps sleeping sessions (request metrics NULL) — the
//!   sp_whoisactive list shows them too.
//! - KILL <id> terminates a session; the DMV read needs VIEW SERVER STATE
//!   (Express grants it to the connecting login).

use serde::Serialize;

use crate::driver::RowSet;

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

/// One active session: identity columns from the sessions DMV plus the
/// request metrics (NULL when the session is sleeping — no request row).
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SessionRow {
    pub session_id: i64,
    pub login_name: String,
    pub host_name: String,
    pub program_name: String,
    /// Database name resolved by the server (DB_NAME(database_id)).
    pub database: String,
    pub status: String,
    /// The session blocking this one; `None` = not blocked (no request row or
    /// blocker 0). `Some(id)` is the blocker's session_id.
    pub blocker: Option<i64>,
    pub wait_type: Option<String>,
    pub wait_time_ms: Option<i64>,
    pub cpu_ms: Option<i64>,
    pub logical_reads: Option<i64>,
    pub physical_reads: Option<i64>,
    pub writes: Option<i64>,
}

// ---------------------------------------------------------------------------
// SQL builders (pure)
// ---------------------------------------------------------------------------

/// One result set: every user session on the server with its request metrics,
/// sleeping sessions included (LEFT JOIN). Ordered by session_id — the
/// sp_whoisactive default ordering.
pub fn sessions_list_sql() -> String {
    "SELECT s.session_id, s.login_name, s.host_name, s.program_name, \
            DB_NAME(s.database_id) AS database_name, s.status, \
            r.blocking_session_id AS blocker, r.wait_type, r.wait_time, \
            r.cpu_time, r.logical_reads, r.reads, r.writes \
     FROM sys.dm_exec_sessions s \
     LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id \
     WHERE s.is_user_connection = 1 \
     ORDER BY s.session_id;"
        .to_owned()
}

/// KILL one session. The id goes in as a bare integer (KILL takes no
/// identifier); anything below 1 is rejected before it reaches the server.
pub fn sessions_kill_sql(session_id: i64) -> Result<String, String> {
    if session_id < 1 {
        return Err("session id must be a positive integer".to_owned());
    }
    Ok(format!("KILL {};", session_id))
}

// ---------------------------------------------------------------------------
// Filters (pure — the panel applies them client-side after each load)
// ---------------------------------------------------------------------------

/// Case-insensitive substring filter across the identity-ish columns (login,
/// host, program, database, status, wait type, session id). Empty query = all.
pub fn filter_sessions(rows: &[SessionRow], query: &str) -> Vec<SessionRow> {
    let q = query.trim().to_lowercase();
    if q.is_empty() {
        return rows.to_vec();
    }
    rows.iter()
        .filter(|r| {
            r.login_name.to_lowercase().contains(&q)
                || r.host_name.to_lowercase().contains(&q)
                || r.program_name.to_lowercase().contains(&q)
                || r.database.to_lowercase().contains(&q)
                || r.status.to_lowercase().contains(&q)
                || r.session_id.to_string().contains(&q)
                || r.wait_type.as_deref().unwrap_or("").to_lowercase().contains(&q)
        })
        .cloned()
        .collect()
}

/// Keep only sessions that are actually blocked (a blocker session is set).
pub fn blocking_only(rows: &[SessionRow]) -> Vec<SessionRow> {
    rows.iter().filter(|r| r.blocker.is_some()).cloned().collect()
}

// ---------------------------------------------------------------------------
// Parsers — columns looked up by NAME (order-insensitive); a missing column
// is a protocol surprise and fails loudly (stats.rs contract).
// ---------------------------------------------------------------------------

fn col(set: &RowSet, name: &str) -> Result<usize, String> {
    set.columns
        .iter()
        .position(|c| c.name == name)
        .ok_or_else(|| format!("sessions list result is missing column '{name}'"))
}

pub fn parse_sessions_list(sets: &[RowSet]) -> Result<Vec<SessionRow>, String> {
    let set = sets
        .first()
        .ok_or_else(|| "sessions list returned no result set".to_owned())?;

    let c_sid = col(set, "session_id")?;
    let c_login = col(set, "login_name")?;
    let c_host = col(set, "host_name")?;
    let c_prog = col(set, "program_name")?;
    let c_db = col(set, "database_name")?;
    let c_status = col(set, "status")?;
    let c_blocker = col(set, "blocker")?;
    let c_wait_type = col(set, "wait_type")?;
    let c_wait_time = col(set, "wait_time")?;
    let c_cpu = col(set, "cpu_time")?;
    let c_logical = col(set, "logical_reads")?;
    let c_reads = col(set, "reads")?;
    let c_writes = col(set, "writes")?;

    let mut out = Vec::with_capacity(set.rows.len());
    for row in &set.rows {
        out.push(SessionRow {
            session_id: row.get(c_sid).and_then(|v| v.as_i64()).unwrap_or(0),
            login_name: row.get(c_login).and_then(|v| v.as_str()).unwrap_or("").to_owned(),
            host_name: row.get(c_host).and_then(|v| v.as_str()).unwrap_or("").to_owned(),
            program_name: row.get(c_prog).and_then(|v| v.as_str()).unwrap_or("").to_owned(),
            database: row.get(c_db).and_then(|v| v.as_str()).unwrap_or("").to_owned(),
            status: row.get(c_status).and_then(|v| v.as_str()).unwrap_or("").to_owned(),
            // 0 = not blocked (running requests report blocker 0); NULL =
            // sleeping (no request row). Both normalize to None.
            blocker: row.get(c_blocker).and_then(|v| v.as_i64()).filter(|b| *b > 0),
            wait_type: row
                .get(c_wait_type)
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_owned),
            wait_time_ms: row.get(c_wait_time).and_then(|v| v.as_i64()),
            cpu_ms: row.get(c_cpu).and_then(|v| v.as_i64()),
            logical_reads: row.get(c_logical).and_then(|v| v.as_i64()),
            physical_reads: row.get(c_reads).and_then(|v| v.as_i64()),
            writes: row.get(c_writes).and_then(|v| v.as_i64()),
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
        ("session_id", "Intn"),
        ("login_name", "Nvarchar"),
        ("host_name", "Nvarchar"),
        ("program_name", "Nvarchar"),
        ("database_name", "Nvarchar"),
        ("status", "Nvarchar"),
        ("blocker", "Intn"),
        ("wait_type", "Nvarchar"),
        ("wait_time", "Intn"),
        ("cpu_time", "Intn"),
        ("logical_reads", "Intn"),
        ("reads", "Intn"),
        ("writes", "Intn"),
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

    /// One row in COLS order: sid, login, host, program, db, status, then the
    /// request metrics (blocker, wait_type, wait_time, cpu, logical, reads,
    /// writes).
    fn row(
        sid: i64,
        blocker: serde_json::Value,
        wait_type: serde_json::Value,
        wait_time: serde_json::Value,
        cpu: serde_json::Value,
        reads: serde_json::Value,
    ) -> Vec<serde_json::Value> {
        vec![
            json!(sid),
            json!("sa"),
            json!("DESKTOP-BDK882B"),
            json!("Navicator"),
            json!("TestDb"),
            json!("runnable"),
            blocker,
            wait_type,
            wait_time,
            cpu,
            json!(null),
            reads,
            json!(0),
        ]
    }

    // --- SQL builders -----------------------------------------------------

    #[test]
    fn list_sql_joins_sessions_and_requests_for_user_connections() {
        let sql = sessions_list_sql();
        assert!(sql.contains("sys.dm_exec_sessions"), "{sql}");
        assert!(sql.contains("sys.dm_exec_requests"), "{sql}");
        // LEFT JOIN keeps sleeping sessions (request metrics NULL).
        assert!(sql.contains("LEFT JOIN"), "{sql}");
        assert!(sql.contains("s.is_user_connection = 1"), "{sql}");
        assert!(sql.contains("ORDER BY s.session_id"), "{sql}");
    }

    #[test]
    fn kill_sql_requires_a_positive_id() {
        assert_eq!(sessions_kill_sql(55).expect("build"), "KILL 55;");
        assert!(sessions_kill_sql(0).is_err(), "0 is not killable");
        assert!(sessions_kill_sql(-3).is_err(), "negative id");
    }

    // --- Parsers -----------------------------------------------------------

    #[test]
    fn parse_reads_request_metrics_and_normalizes_blocker() {
        let s = set(vec![
            // Running, blocked by 58 on LCK_M_S.
            row(62, json!(58), json!("LCK_M_S"), json!(1200), json!(45), json!(100)),
            // Sleeping: every request metric NULL.
            row(
                53,
                serde_json::Value::Null,
                serde_json::Value::Null,
                serde_json::Value::Null,
                serde_json::Value::Null,
                serde_json::Value::Null,
            ),
            // Running, blocker 0 = not blocked.
            row(54, json!(0), serde_json::Value::Null, json!(null), json!(10), json!(7)),
        ]);
        let out = parse_sessions_list(&[s]).expect("parse");
        assert_eq!(out.len(), 3);
        assert_eq!(out[0].session_id, 62);
        assert_eq!(out[0].blocker, Some(58));
        assert_eq!(out[0].wait_type.as_deref(), Some("LCK_M_S"));
        assert_eq!(out[0].wait_time_ms, Some(1200));
        assert_eq!(out[0].cpu_ms, Some(45));
        assert_eq!(out[0].physical_reads, Some(100));
        assert_eq!(out[1].session_id, 53);
        assert_eq!(out[1].blocker, None);
        assert_eq!(out[1].wait_type, None);
        assert_eq!(out[2].blocker, None, "blocker 0 normalizes to None");
    }

    #[test]
    fn parse_handles_null_identity_columns_as_empty_strings() {
        let s = set(vec![vec![
            json!(51),
            serde_json::Value::Null,
            serde_json::Value::Null,
            serde_json::Value::Null,
            json!("master"),
            json!("sleeping"),
            serde_json::Value::Null,
            serde_json::Value::Null,
            serde_json::Value::Null,
            serde_json::Value::Null,
            serde_json::Value::Null,
            serde_json::Value::Null,
            serde_json::Value::Null,
        ]]);
        let out = parse_sessions_list(&[s]).expect("parse");
        assert_eq!(out[0].login_name, "");
        assert_eq!(out[0].host_name, "");
        assert_eq!(out[0].database, "master");
    }

    #[test]
    fn parse_fails_loudly_on_no_sets_or_missing_columns() {
        let e = parse_sessions_list(&[]).expect_err("no sets");
        assert!(e.contains("no result set"), "{e}");
        // A set carrying only the first three columns: program_name onward are
        // genuinely missing, so the by-name lookup fails loudly (protocol
        // surprise contract).
        let s = RowSet {
            columns: vec![
                ColumnMeta { name: "session_id".to_owned(), type_tag: "Intn".to_owned() },
                ColumnMeta { name: "login_name".to_owned(), type_tag: "Nvarchar".to_owned() },
                ColumnMeta { name: "host_name".to_owned(), type_tag: "Nvarchar".to_owned() },
            ],
            rows: vec![vec![json!(52), json!("sa"), json!("HOST")]],
        };
        let e = parse_sessions_list(&[s]).expect_err("missing columns");
        assert!(e.contains("missing column"), "{e}");
    }

    // --- Filters -----------------------------------------------------------

    fn sample() -> Vec<SessionRow> {
        parse_sessions_list(&[set(vec![
            row(62, json!(58), json!("LCK_M_S"), json!(1200), json!(45), json!(100)),
            row(53, serde_json::Value::Null, serde_json::Value::Null, serde_json::Value::Null, serde_json::Value::Null, serde_json::Value::Null),
        ])])
        .expect("parse")
    }

    #[test]
    fn filter_matches_case_insensitively_across_columns() {
        let rows = sample();
        assert_eq!(filter_sessions(&rows, "").len(), 2, "empty query keeps all");
        assert_eq!(filter_sessions(&rows, "lck_m_s").len(), 1, "wait type matches");
        assert_eq!(filter_sessions(&rows, "62").len(), 1, "session id matches");
        assert_eq!(filter_sessions(&rows, "TESTDB").len(), 2, "database matches");
        assert_eq!(filter_sessions(&rows, "navicator").len(), 2, "program matches");
        assert!(filter_sessions(&rows, "nosuchlogin").is_empty());
    }

    #[test]
    fn blocking_only_keeps_blocked_sessions() {
        let rows = sample();
        let blocked = blocking_only(&rows);
        assert_eq!(blocked.len(), 1);
        assert_eq!(blocked[0].session_id, 62);
        assert_eq!(blocked[0].blocker, Some(58));
    }
}
