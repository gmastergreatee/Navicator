//! M8 Stage C: the query log.
//!
//! Every statement the process sends — editor batches, grid CRUD saves,
//! internal catalog/DDL/completion/diagram queries — is recorded here by the
//! [`crate::driver::LoggingSession`] wrapper every pooled session passes
//! through. The ring buffer is capped (task 1 policy) and — since GUI fix
//! #13 — **persisted** to a `query_log` table in the app's SQLite store, so
//! the log survives restarts. Persistence is best-effort: when the store is
//! unavailable the log stays purely in-memory, exactly like before.
//!
//! Each entry keeps a size-capped **result snapshot** (first N rows within
//! M bytes) so a logged query is inspectable at a glance; huge results keep
//! only the snapshot, never the full payload (task 7).

use std::collections::VecDeque;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use crate::driver::{ColumnMeta, RowSet};

/// Ring-buffer size. Oldest entries are dropped on overflow (task 1 policy,
/// mirrored for the log).
pub const QUERY_LOG_CAP: usize = 500;
/// Snapshot caps (task 7): at most this many rows …
const SNAPSHOT_MAX_ROWS: usize = 10;
/// … and this many serialized bytes, whichever hits first.
const SNAPSHOT_MAX_BYTES: usize = 64 * 1024;

/// Which surface sent the statement. Wire tag is lowercase.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LogCategory {
    /// Editor batch execution (`Session::query`).
    Editor,
    /// CRUD grid open/save (`Session::grid_open` / `grid_save`).
    Grid,
    /// App-internal catalog / DDL / completion / diagram queries.
    Internal,
}

impl LogCategory {
    /// Parse a wire category string; unknown strings are rejected by callers
    /// as an empty filter result.
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "editor" => Some(Self::Editor),
            "grid" => Some(Self::Grid),
            "internal" => Some(Self::Internal),
            _ => None,
        }
    }
}

/// Size-capped preview of a statement's result (task 7). `total_rows` is the
/// FULL row count of the captured result set; `truncated` says the snapshot
/// holds fewer rows than that (or stopped early on the byte cap).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LogSnapshot {
    pub columns: Vec<ColumnMeta>,
    pub rows: Vec<Vec<serde_json::Value>>,
    pub total_rows: usize,
    pub truncated: bool,
}

/// One logged statement. `status` is `"ok"` or `"error"`; `error` carries the
/// message for failed statements.
#[derive(Debug, Clone, Serialize)]
pub struct LogEntry {
    pub seq: u64,
    /// Wall-clock time at record, unix milliseconds.
    pub at_ms: i64,
    pub connection_id: String,
    pub database: Option<String>,
    pub category: LogCategory,
    /// The SQL sent (editor), or an operation descriptor for engine-internal
    /// calls (`Session::browse` and friends carry no raw SQL).
    pub sql: String,
    pub duration_ms: u64,
    pub status: &'static str,
    pub error: Option<String>,
    pub snapshot: Option<LogSnapshot>,
}

struct State {
    entries: VecDeque<LogEntry>,
    cap: usize,
    seq: AtomicU64,
}

impl State {
    fn new() -> Self {
        Self {
            entries: VecDeque::new(),
            cap: QUERY_LOG_CAP,
            seq: AtomicU64::new(0),
        }
    }
}

static LOG: Mutex<Option<State>> = Mutex::new(None);

fn state() -> std::sync::MutexGuard<'static, Option<State>> {
    LOG.lock().unwrap_or_else(|e| e.into_inner())
}

// ---------------------------------------------------------------------------
// Persistence (GUI fix #13): best-effort SQLite mirror of the ring buffer.
// ---------------------------------------------------------------------------

/// Owns the persistence connection. Kept in its own static so `push` can
/// mirror inserts/evicts under the LOG lock without touching [`Storage`].
static PERSIST: Mutex<Option<Connection>> = Mutex::new(None);

/// Diagnostic (tests only): the most recent persist-insert failure.
#[cfg(test)]
static LAST_PERSIST_ERROR: Mutex<Option<String>> = Mutex::new(None);

/// Diagnostic (tests only): take the recorded persist-insert error, if any.
#[cfg(test)]
fn take_persist_error() -> Option<String> {
    LAST_PERSIST_ERROR.lock().unwrap().take()
}

const PERSIST_TABLE_SQL: &str = r#"
CREATE TABLE IF NOT EXISTS query_log (
    seq           INTEGER PRIMARY KEY,
    at_ms         INTEGER NOT NULL,
    connection_id TEXT NOT NULL,
    database      TEXT,
    category      TEXT NOT NULL,
    sql           TEXT NOT NULL,
    duration_ms   INTEGER NOT NULL,
    status        TEXT NOT NULL,
    error         TEXT,
    snapshot      TEXT
);
"#;

/// One `query_log` row as stored (wire-shaped; `LogEntry` borrows `&'static
/// str` for `status`, which does not deserialize).
#[derive(Serialize, Deserialize)]
struct PersistedRow {
    seq: i64,
    at_ms: i64,
    connection_id: String,
    database: Option<String>,
    category: String,
    sql: String,
    duration_ms: i64,
    status: String,
    error: Option<String>,
    snapshot: Option<LogSnapshot>,
}

impl PersistedRow {
    fn from_entry(e: &LogEntry) -> Self {
        Self {
            seq: e.seq as i64,
            at_ms: e.at_ms,
            connection_id: e.connection_id.clone(),
            database: e.database.clone(),
            category: serde_json::to_string(&e.category)
                .unwrap_or_else(|_| "\"internal\"".into())
                .trim_matches('"')
                .to_string(),
            sql: e.sql.clone(),
            duration_ms: e.duration_ms as i64,
            status: e.status.to_string(),
            error: e.error.clone(),
            snapshot: e.snapshot.clone(),
        }
    }

    fn to_entry(&self) -> LogEntry {
        LogEntry {
            seq: self.seq as u64,
            at_ms: self.at_ms,
            connection_id: self.connection_id.clone(),
            database: self.database.clone(),
            category: LogCategory::parse(&self.category).unwrap_or(LogCategory::Internal),
            sql: self.sql.clone(),
            duration_ms: self.duration_ms as u64,
            status: if self.status == "ok" { "ok" } else { "error" },
            error: self.error.clone(),
            snapshot: self.snapshot.clone(),
        }
    }
}

fn persist_conn() -> std::sync::MutexGuard<'static, Option<Connection>> {
    PERSIST.lock().unwrap_or_else(|e| e.into_inner())
}

/// Open (creating if needed) the persistence table at `db_path`, seed the
/// ring buffer with the newest stored entries, and keep the connection for
/// future inserts. Returns how many entries were restored. Errors are the
/// caller's to treat as "stay in-memory".
pub fn init_persistence(db_path: &Path) -> Result<usize, String> {
    let conn = Connection::open(db_path).map_err(|e| e.to_string())?;
    init_with(conn)
}

/// [`init_persistence`] against an already-open connection (test seam).
pub fn init_with(conn: Connection) -> Result<usize, String> {
    conn.busy_timeout(Duration::from_secs(5)).map_err(|e| e.to_string())?;
    conn.execute_batch(PERSIST_TABLE_SQL).map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT seq, at_ms, connection_id, database, category, sql, duration_ms, \
             status, error, snapshot FROM query_log ORDER BY seq DESC LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![QUERY_LOG_CAP as i64], |row| {
            let snap_raw: Option<String> = row.get(9)?;
            let snapshot = match snap_raw {
                Some(s) => serde_json::from_str(&s).ok(),
                None => None,
            };
            Ok(PersistedRow {
                seq: row.get(0)?,
                at_ms: row.get(1)?,
                connection_id: row.get(2)?,
                database: row.get(3)?,
                category: row.get(4)?,
                sql: row.get(5)?,
                duration_ms: row.get(6)?,
                status: row.get(7)?,
                error: row.get(8)?,
                snapshot,
            })
        })
        .map_err(|e| e.to_string())?;
    // Newest-first query → oldest-first ring (push_back keeps newest at back).
    // Corrupt rows are skipped, never fatal: persistence is best-effort.
    let mut loaded: Vec<LogEntry> = Vec::new();
    let mut max_seq: i64 = -1;
    for row in rows.flatten() {
        max_seq = max_seq.max(row.seq);
        loaded.push(row.to_entry());
    }
    drop(stmt); // end conn's borrow before the connection is moved below.
    loaded.reverse();
    let mut guard = state();
    let mut st = State::new();
    for e in loaded {
        st.entries.push_back(e);
    }
    st.seq = AtomicU64::new((max_seq + 1).max(0) as u64);
    while st.entries.len() > st.cap {
        st.entries.pop_front();
    }
    let restored = st.entries.len();
    *guard = Some(st);
    *persist_conn() = Some(conn);
    Ok(restored)
}

/// Mirror one insert (best-effort; failures never break logging).
fn persist_insert(entry: &LogEntry) {
    let guard = persist_conn();
    let Some(conn) = guard.as_ref() else { return };
    let row = PersistedRow::from_entry(entry);
    let json = serde_json::to_string(&row.snapshot).ok();
    let res = conn.execute(
        "INSERT OR REPLACE INTO query_log \
         (seq, at_ms, connection_id, database, category, sql, duration_ms, status, error, snapshot) \
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            row.seq,
            row.at_ms,
            row.connection_id,
            row.database,
            row.category,
            row.sql,
            row.duration_ms,
            row.status,
            row.error,
            json,
        ],
    );
    #[cfg(test)]
    if let Err(e) = res {
        *LAST_PERSIST_ERROR.lock().unwrap() = Some(format!("insert seq={}: {e}", row.seq));
    }
    #[cfg(not(test))]
    let _ = res;
}

/// Mirror one ring eviction (best-effort).
fn persist_evict(seq: u64) {
    let guard = persist_conn();
    let Some(conn) = guard.as_ref() else { return };
    let _ = conn.execute("DELETE FROM query_log WHERE seq = ?1", params![seq as i64]);
}

/// Mirror a full clear (best-effort).
fn persist_clear() {
    let guard = persist_conn();
    let Some(conn) = guard.as_ref() else { return };
    let _ = conn.execute("DELETE FROM query_log", []);
}

/// Test seam: drop the persistence connection (leaves the ring as-is).
#[cfg(test)]
fn reset_persistence() {
    *persist_conn() = None;
}


/// Test seam: reset the log to a fresh, capped buffer.
pub fn reset() {
    *state() = Some(State::new());
}

/// Test seam: change the ring-buffer cap (re-trims immediately).
pub fn set_cap(cap: usize) {
    let mut guard = state();
    let st = guard.get_or_insert_with(State::new);
    st.cap = cap.max(1);
    while st.entries.len() > st.cap {
        if let Some(evicted) = st.entries.pop_front() {
            persist_evict(evicted.seq);
        }
    }
}

/// One lock acquisition per record: the seq bump and the ring insert happen
/// under the SAME guard, so concurrent pushes can never observe a half-moved
/// state (the old ensure()+take() pair raced on that exact window).
#[allow(clippy::too_many_arguments)]
fn push(
    category: LogCategory,
    connection_id: &str,
    database: Option<String>,
    sql: String,
    start: Instant,
    status: &'static str,
    error: Option<String>,
    snapshot: Option<LogSnapshot>,
) {
    let mut guard = state();
    let st = guard.get_or_insert_with(State::new);
    let entry = LogEntry {
        seq: st.seq.fetch_add(1, Ordering::Relaxed),
        at_ms: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0),
        connection_id: connection_id.to_owned(),
        database,
        category,
        sql,
        duration_ms: start.elapsed().as_millis() as u64,
        status,
        error,
        snapshot,
    };
    let persisted = entry.clone();
    st.entries.push_back(entry);
    while st.entries.len() > st.cap {
        if let Some(evicted) = st.entries.pop_front() {
            persist_evict(evicted.seq);
        }
    }
    drop(guard);
    persist_insert(&persisted);
}

/// Record a successful statement with an optional result snapshot.
pub fn record_ok(
    category: LogCategory,
    connection_id: &str,
    database: Option<String>,
    sql: String,
    start: Instant,
    snapshot: Option<LogSnapshot>,
) {
    push(category, connection_id, database, sql, start, "ok", None, snapshot);
}

/// Record a failed statement.
pub fn record_err(
    category: LogCategory,
    connection_id: &str,
    database: Option<String>,
    sql: String,
    start: Instant,
    error: String,
) {
    push(category, connection_id, database, sql, start, "error", Some(error), None);
}

/// Build the size-capped snapshot of the FIRST result set (task 7: huge
/// results keep only the snapshot). Empty result sets still snapshot
/// (columns survive; zero rows).
pub fn snapshot_rowsets(sets: &[RowSet]) -> Option<LogSnapshot> {
    let first = sets.first()?;
    Some(snapshot_of(&first.columns, &first.rows))
}

/// Snapshot arbitrary columns+rows with the shared caps.
pub fn snapshot_of(columns: &[ColumnMeta], rows: &[Vec<serde_json::Value>]) -> LogSnapshot {
    let mut kept: Vec<Vec<serde_json::Value>> = Vec::new();
    let mut bytes = 0usize;
    let mut truncated = false;
    for row in rows {
        if kept.len() >= SNAPSHOT_MAX_ROWS {
            truncated = true;
            break;
        }
        let row_bytes: usize = row.iter().map(|v| v.to_string().len()).sum();
        if !kept.is_empty() && bytes + row_bytes > SNAPSHOT_MAX_BYTES {
            truncated = true;
            break;
        }
        bytes += row_bytes;
        kept.push(row.clone());
    }
    if rows.len() > kept.len() {
        truncated = true;
    }
    LogSnapshot {
        columns: columns.to_vec(),
        rows: kept,
        total_rows: rows.len(),
        truncated,
    }
}

/// Newest-first log page. `category` filters by wire tag (an UNKNOWN tag
/// matches nothing); `search` is a case-insensitive substring over the SQL;
/// `limit` 0 means "everything".
pub fn list(category: Option<&str>, search: Option<&str>, limit: u64) -> Vec<LogEntry> {
    let guard = state();
    let st = match guard.as_ref() {
        Some(st) => st,
        None => return Vec::new(),
    };
    let needle = search.map(|s| s.to_lowercase());
    let mut out: Vec<LogEntry> = st
        .entries
        .iter()
        .rev()
        .filter(|e| category.is_none_or(|c| LogCategory::parse(c).is_some_and(|cat| cat == e.category)))
        .filter(|e| {
            needle.as_ref().is_none_or(|n| e.sql.to_lowercase().contains(n.as_str()))
        })
        .cloned()
        .collect();
    if limit > 0 {
        out.truncate(limit as usize);
    }
    out
}

/// Drop every entry; returns how many were removed (memory + persisted table).
pub fn clear() -> u64 {
    let mut guard = state();
    let n = match guard.as_mut() {
        Some(st) => {
            let n = st.entries.len() as u64;
            st.entries.clear();
            n
        }
        None => 0,
    };
    drop(guard);
    persist_clear();
    n
}

/// Current entry count (never above the cap).
pub fn len() -> usize {
    state().as_ref().map_or(0, |st| st.entries.len())
}

/// Test seam: serialize EVERY test (this module's and other modules') that
/// touches the process-global buffer. Poison is recovered, never propagated.
#[cfg(test)]
static TEST_LOCK: Mutex<()> = Mutex::new(());

/// Test seam: take the cross-module test lock (see [`TEST_LOCK`]).
#[cfg(test)]
pub(crate) fn test_lock() -> std::sync::MutexGuard<'static, ()> {
    TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::driver::{ColumnMeta, RowSet};

    fn lock() -> std::sync::MutexGuard<'static, ()> {
        crate::querylog::test_lock()
    }

    fn col(name: &str) -> ColumnMeta {
        ColumnMeta {
            name: name.into(),
            type_tag: "int".into(),
        }
    }

    /// `width == 0` yields integer rows; otherwise one string column padded to
    /// `width` bytes so the SNAPSHOT byte cap (not the row cap) is the limiter.
    fn rows(n: usize, width: usize) -> Vec<Vec<serde_json::Value>> {
        (0..n)
            .map(|i| {
                if width == 0 {
                    vec![serde_json::json!(i)]
                } else {
                    vec![serde_json::json!("x".repeat(width))]
                }
            })
            .collect()
    }

    #[test]
    fn ring_buffer_prunes_oldest_and_keeps_seq_monotonic() {
        let _guard = lock();
        reset();
        set_cap(5);
        for i in 0..12 {
            record_ok(
                LogCategory::Editor,
                "c1",
                None,
                format!("SELECT {i}"),
                Instant::now(),
                None,
            );
        }
        let all = list(None, None, 0);
        assert_eq!(all.len(), 5, "cap trims to 5");
        // Newest first; the two newest are 11 and 10.
        assert_eq!(all[0].sql, "SELECT 11");
        assert_eq!(all[4].sql, "SELECT 7");
        assert!(all[0].seq > all[1].seq && all[1].seq > all[2].seq);
        assert_eq!(len(), 5);
    }

    #[test]
    fn set_cap_retrims_immediately() {
        let _guard = lock();
        reset();
        set_cap(3);
        for i in 0..9 {
            record_ok(LogCategory::Editor, "c1", None, format!("Q{i}"), Instant::now(), None);
        }
        set_cap(2);
        assert_eq!(len(), 2);
        let all = list(None, None, 0);
        assert_eq!(all[0].sql, "Q8");
    }

    #[test]
    fn category_filter_is_strict_and_unknown_matches_nothing() {
        let _guard = lock();
        reset();
        set_cap(50);
        record_ok(LogCategory::Editor, "c1", None, "A".into(), Instant::now(), None);
        record_ok(LogCategory::Grid, "c1", None, "B".into(), Instant::now(), None);
        record_ok(LogCategory::Internal, "c1", None, "C".into(), Instant::now(), None);
        assert_eq!(list(Some("editor"), None, 0).len(), 1);
        assert_eq!(list(Some("grid"), None, 0)[0].sql, "B");
        assert!(list(Some("nonsense"), None, 0).is_empty());
    }

    #[test]
    fn search_is_case_insensitive_over_sql_only() {
        let _guard = lock();
        reset();
        set_cap(50);
        record_ok(LogCategory::Editor, "c1", None, "FeeInvoice".into(), Instant::now(), None);
        record_ok(LogCategory::Editor, "c1", None, "Users".into(), Instant::now(), None);
        let hits = list(None, Some("feeINVOICE"), 0);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].sql, "FeeInvoice");
        assert!(list(None, Some("zzz"), 0).is_empty());
    }

    #[test]
    fn limit_truncates_newest_first() {
        let _guard = lock();
        reset();
        set_cap(50);
        for i in 0..10 {
            record_ok(LogCategory::Editor, "c1", None, format!("Q{i}"), Instant::now(), None);
        }
        let page = list(None, None, 3);
        assert_eq!(page.len(), 3);
        assert_eq!(page[0].sql, "Q9");
    }

    #[test]
    fn clear_returns_count_and_empties() {
        let _guard = lock();
        reset();
        set_cap(50);
        record_ok(LogCategory::Editor, "c1", None, "X".into(), Instant::now(), None);
        record_ok(LogCategory::Editor, "c1", None, "Y".into(), Instant::now(), None);
        assert_eq!(clear(), 2);
        assert!(list(None, None, 0).is_empty());
        assert_eq!(clear(), 0);
    }

    #[test]
    fn snapshot_caps_rows_and_bytes() {
        // Row cap: 25 rows -> 10 kept, truncated, total preserved.
        let snap = snapshot_of(&[col("id")], &rows(25, 0));
        assert_eq!(snap.rows.len(), 10);
        assert_eq!(snap.total_rows, 25);
        assert!(snap.truncated);

        // Byte cap: 20KB-wide rows hit the 64KB cap on the 4th row (3 kept),
        // well under the 10-row cap — the byte cap is what bites.
        let wide = snapshot_of(&[col("blob")], &rows(60, 20_000));
        assert_eq!(wide.rows.len(), 3, "byte cap must bite before the row cap");
        assert!(wide.truncated);
        let total_bytes: usize = wide.rows.iter().map(|r| r[0].as_str().unwrap().len()).sum();
        assert!(total_bytes <= SNAPSHOT_MAX_BYTES);

        // Small result: nothing truncated, everything kept.
        let small = snapshot_of(&[col("id")], &rows(3, 0));
        assert_eq!(small.rows.len(), 3);
        assert_eq!(small.total_rows, 3);
        assert!(!small.truncated);
    }

    #[test]
    fn snapshot_rowsets_uses_the_first_set_only() {
        let sets = vec![
            RowSet {
                columns: vec![col("a")],
                rows: rows(20, 0),
            },
            RowSet {
                columns: vec![col("b")],
                rows: rows(1, 0),
            },
        ];
        let snap = snapshot_rowsets(&sets).expect("snapshot");
        assert_eq!(snap.columns[0].name, "a");
        assert_eq!(snap.rows.len(), 10);
        assert_eq!(snap.total_rows, 20);
        assert!(snapshot_rowsets(&[]).is_none());
    }

    #[test]
    fn concurrent_records_never_exceed_cap_and_keep_unique_seqs() {
        let _guard = lock();
        reset();
        set_cap(200);
        let handles: Vec<_> = (0..8)
            .map(|t| {
                std::thread::spawn(move || {
                    for i in 0..100 {
                        record_ok(
                            LogCategory::Editor,
                            "c1",
                            None,
                            format!("T{t}-{i}"),
                            Instant::now(),
                            None,
                        );
                    }
                })
            })
            .collect();
        for h in handles {
            h.join().expect("thread");
        }
        assert_eq!(len(), 200);
        let all = list(None, None, 0);
        let mut seqs: Vec<u64> = all.iter().map(|e| e.seq).collect();
        seqs.sort();
        let uniq: std::collections::HashSet<u64> = seqs.iter().copied().collect();
        assert_eq!(uniq.len(), seqs.len(), "seqs are unique");
    }

    #[test]
    fn error_entries_carry_the_message() {
        let _guard = lock();
        reset();
        set_cap(10);
        record_err(LogCategory::Editor, "c1", Some("db".into()), "BAD".into(), Instant::now(), "boom".into());
        let e = list(None, None, 0).remove(0);
        assert_eq!(e.status, "error");
        assert_eq!(e.error.as_deref(), Some("boom"));
        assert_eq!(e.database.as_deref(), Some("db"));
        assert!(e.snapshot.is_none());
    }

    #[test]
    fn lazy_init_records_without_reset() {
        let _guard = lock();
        // No reset() first: the first record lazily initializes the buffer.
        *state() = None;
        set_cap(5);
        record_ok(LogCategory::Editor, "c1", None, "lazy".into(), Instant::now(), None);
        assert_eq!(list(None, None, 0)[0].sql, "lazy");
    }

    // -- persistence (GUI fix #13) -------------------------------------------

    /// Unique temp-file path per call (process id + counter) so parallel
    /// test runs never collide.
    fn temp_db_path() -> std::path::PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!("navicator-querylog-test-{}-{}.db", std::process::id(), n))
    }

    #[test]
    fn persistence_round_trips_entries_across_reopen() {
        let _guard = lock();
        let path = temp_db_path();
        // "Session 1": record entries through the persistence connection.
        let conn = Connection::open(&path).expect("open");
        init_with(conn).expect("init");
        record_ok(LogCategory::Editor, "c1", None, "SELECT 1".into(), Instant::now(), None);
        record_ok(
            LogCategory::Grid,
            "c2",
            Some("db2".into()),
            "UPDATE t".into(),
            Instant::now(),
            Some(snapshot_of(&[col("a")], &rows(2, 0))),
        );
        record_err(
            LogCategory::Editor,
            "c1",
            Some("db1".into()),
            "BAD".into(),
            Instant::now(),
            "boom".into(),
        );
        reset_persistence();
        // "Session 2": fresh ring, re-init from the same file.
        *state() = None;
        let conn2 = Connection::open(&path).expect("reopen");
        let restored = init_with(conn2).expect("re-init");
        assert_eq!(restored, 3);
        let all = list(None, None, 0);
        assert_eq!(all.len(), 3);
        // Newest first, every field round-tripped.
        assert_eq!(all[0].sql, "BAD");
        assert_eq!(all[0].status, "error");
        assert_eq!(all[0].error.as_deref(), Some("boom"));
        assert_eq!(all[0].database.as_deref(), Some("db1"));
        assert_eq!(all[0].category, LogCategory::Editor);
        assert_eq!(all[1].sql, "UPDATE t");
        assert_eq!(all[1].category, LogCategory::Grid);
        let snap = all[1].snapshot.as_ref().expect("snapshot");
        assert_eq!(snap.columns[0].name, "a");
        assert_eq!(snap.rows.len(), 2);
        assert_eq!(all[2].sql, "SELECT 1");
        assert_eq!(all[2].status, "ok");
        // seq continues past the persisted maximum (no PK collision).
        record_ok(LogCategory::Editor, "c1", None, "SELECT 3".into(), Instant::now(), None);
        assert_eq!(list(None, None, 0)[0].seq, 3);
        reset_persistence();
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn persistence_mirrors_evictions_and_clear() {
        let _guard = lock();
        let path = temp_db_path();
        let conn = Connection::open(&path).expect("open");
        init_with(conn).expect("init");
        set_cap(2);
        for i in 0..5 {
            record_ok(LogCategory::Editor, "c1", None, format!("Q{i}"), Instant::now(), None);
        }
        assert_eq!(len(), 2);
        let err = take_persist_error();
        assert!(err.is_none(), "persist insert failed: {err:?}");
        // The table holds exactly the two surviving entries.
        let probe = Connection::open(&path).expect("probe");
        let count: i64 = probe
            .query_row("SELECT COUNT(*) FROM query_log", [], |r| r.get(0))
            .expect("count");
        assert_eq!(count, 2);
        assert_eq!(clear(), 2);
        let count: i64 = probe
            .query_row("SELECT COUNT(*) FROM query_log", [], |r| r.get(0))
            .expect("count2");
        assert_eq!(count, 0);
        reset_persistence();
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn persistence_skips_corrupt_rows_without_failing() {
        let _guard = lock();
        let path = temp_db_path();
        let conn = Connection::open(&path).expect("open");
        init_with(conn).expect("init");
        record_ok(LogCategory::Editor, "c1", None, "GOOD".into(), Instant::now(), None);
        // Hand-inject a row with a corrupt snapshot payload via a second
        // connection (init_with consumed the first).
        let probe = Connection::open(&path).expect("probe");
        probe
            .execute(
                "INSERT INTO query_log (seq, at_ms, connection_id, database, category, sql, \
                 duration_ms, status, error, snapshot) VALUES (99, 1, 'c9', NULL, 'editor', 'CORRUPT', \
                 0, 'ok', NULL, '{not json')",
                [],
            )
            .expect("inject");
        reset_persistence();
        *state() = None;
        let conn2 = Connection::open(&path).expect("reopen");
        // The corrupt-snapshot row still loads (snapshot degrades to None);
        // the log is usable either way.
        let restored = init_with(conn2).expect("re-init");
        assert_eq!(restored, 2);
        let all = list(None, None, 0);
        assert_eq!(all.len(), 2);
        assert!(all.iter().any(|e| e.sql == "GOOD" && e.snapshot.is_none()));
        reset_persistence();
        std::fs::remove_file(&path).ok();
    }

    #[test]
    fn records_without_persistence_stay_in_memory_only() {
        let _guard = lock();
        reset();
        reset_persistence();
        record_ok(LogCategory::Editor, "c1", None, "NOPERSIST".into(), Instant::now(), None);
        assert_eq!(list(None, None, 0)[0].sql, "NOPERSIST");
    }
}
