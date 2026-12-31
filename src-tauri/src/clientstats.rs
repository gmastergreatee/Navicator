//! R1.6: SET STATISTICS IO/TIME capture and parsing (Ctrl+Alt+Z "Client
//! Statistics").
//!
//! The command layer ([`crate::commands::client_statistics`]) wraps each GO
//! batch in [`wrap_statistics`] — ONE plain batch per execution — runs it on
//! the editor session under the [`CaptureSubscriber`], and feeds the captured
//! tiberius INFO messages here. [`parse`] extracts the two SSMS shapes
//! regex-free (line-prefix matching, case-insensitive):
//!
//! - `Table 'x'. Scan count N, logical reads M, physical reads P, ...`
//! - `SQL Server Execution Times:` / `SQL Server parse and compile time:`
//!
//! Everything captured stays in [`ClientStats::messages`] verbatim, so a
//! wording variant (localized server, future format) never loses data — the
//! structured extracts are best-effort extras.

use serde::Serialize;

/// One parsed `Table 'x'. Scan count N, logical reads M, physical reads P`
/// line from SET STATISTICS IO output.
#[derive(Debug, Clone, Serialize)]
pub struct TableIo {
    pub table: String,
    pub scan_count: u64,
    pub logical_reads: u64,
    pub physical_reads: u64,
}

/// Parsed client-statistics output for one script run. `messages` always
/// carries the raw captured lines (SSMS prints them verbatim in the Messages
/// pane); `io` and `times` are best-effort structured extracts.
#[derive(Debug, Clone, Serialize)]
pub struct ClientStats {
    pub messages: Vec<String>,
    pub io: Vec<TableIo>,
    pub times: Vec<String>,
}

/// Wrap one GO-free batch so the STATISTICS flags apply within THIS batch:
/// the flags are per-batch (R2.1 lesson — session settings set inside one
/// `sp_executesql` call do not survive to the next), and the trailing OFF
/// restores the session afterwards. The script text stays verbatim between
/// the markers.
pub fn wrap_statistics(sql: &str) -> String {
    format!(
        "SET STATISTICS IO ON; SET STATISTICS TIME ON; {sql}; SET STATISTICS IO OFF; SET STATISTICS TIME OFF"
    )
}

/// Parse captured statistics lines. Regex-free and resilient: a line that
/// does not match the expected wording stays in `messages` untouched.
pub fn parse(messages: &[String]) -> ClientStats {
    let mut io = Vec::new();
    let mut times = Vec::new();
    for line in messages {
        let lower = line.to_lowercase();
        if let Some(entry) = parse_io_line(line, &lower) {
            io.push(entry);
        } else if lower.starts_with("sql server execution time")
            || lower.starts_with("sql server parse and compile time")
        {
            times.push(line.clone());
        }
    }
    ClientStats {
        messages: messages.to_vec(),
        io,
        times,
    }
}

/// Parse one `Table '…'` IO line. Requires the table name AND all three
/// counters; anything else returns None (the raw line is kept regardless).
fn parse_io_line(line: &str, lower: &str) -> Option<TableIo> {
    if !lower.starts_with("table '") {
        return None;
    }
    let open = line.find('\'')? + 1;
    let close = line[open..].find('\'')? + open;
    let table = line[open..close].to_string();
    if table.is_empty() {
        // The server never prints an empty name; treat it as a malformed line.
        return None;
    }
    // First occurrence wins: the real counters precede the "lob ..." repeats
    // in the server's line, so "logical reads " never matches a lob line.
    let scan_count = number_after(lower, "scan count ")?;
    let logical_reads = number_after(lower, "logical reads ")?;
    let physical_reads = number_after(lower, "physical reads ")?;
    Some(TableIo {
        table,
        scan_count,
        logical_reads,
        physical_reads,
    })
}

/// The integer immediately after `marker` in lower-cased input.
fn number_after(lower: &str, marker: &str) -> Option<u64> {
    let idx = lower.find(marker)? + marker.len();
    let digits: String = lower[idx..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        None
    } else {
        digits.parse().ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn wrap_statistics_keeps_the_batch_verbatim_between_markers() {
        let wrapped = wrap_statistics("SELECT 1");
        assert_eq!(
            wrapped,
            "SET STATISTICS IO ON; SET STATISTICS TIME ON; SELECT 1; SET STATISTICS IO OFF; SET STATISTICS TIME OFF"
        );
        // ONE batch: no GO separators sneak in, and both ON/OFF pairs close.
        assert!(!wrapped.contains("GO"));
        assert!(wrapped.matches("SET STATISTICS IO").count() == 2);
        assert!(wrapped.matches("SET STATISTICS TIME").count() == 2);
        // Verbatim even with trailing/leading whitespace and semicolons.
        let ws = wrap_statistics("  SELECT 2;\n  ");
        assert!(ws.contains("  SELECT 2;\n  ;"));
    }

    #[test]
    fn parse_extracts_the_full_server_io_line() {
        let stats = parse(&lines(&[
            "Table 'dbo.t'. Scan count 1, logical reads 3, physical reads 0, read-ahead reads 0, lob logical reads 0, lob physical reads 0, lob read-ahead reads 0.",
        ]));
        assert_eq!(stats.io.len(), 1);
        let io = &stats.io[0];
        assert_eq!(io.table, "dbo.t");
        assert_eq!(io.scan_count, 1);
        assert_eq!(io.logical_reads, 3);
        assert_eq!(io.physical_reads, 0);
        // The raw line is always preserved.
        assert_eq!(stats.messages.len(), 1);
        assert!(stats.times.is_empty());
    }

    #[test]
    fn parse_takes_the_first_counters_not_the_lob_repeats() {
        let stats = parse(&lines(&[
            "Table 'Worktable'. Scan count 2, logical reads 5, physical reads 1, read-ahead reads 0, lob logical reads 99, lob physical reads 98, lob read-ahead reads 0.",
        ]));
        assert_eq!(stats.io.len(), 1);
        assert_eq!(stats.io[0].table, "Worktable");
        assert_eq!(stats.io[0].scan_count, 2);
        assert_eq!(stats.io[0].logical_reads, 5);
        assert_eq!(stats.io[0].physical_reads, 1);
    }

    #[test]
    fn parse_is_case_insensitive_on_the_markers() {
        let stats = parse(&lines(&[
            "TABLE 'dbo.t'. SCAN COUNT 4, LOGICAL READS 7, PHYSICAL READS 2.",
        ]));
        assert_eq!(stats.io.len(), 1);
        assert_eq!(stats.io[0].scan_count, 4);
        assert_eq!(stats.io[0].logical_reads, 7);
        assert_eq!(stats.io[0].physical_reads, 2);
    }

    #[test]
    fn parse_keeps_unparseable_io_shapes_in_messages_only() {
        // Missing "physical reads"; non-table chatter; empty table name.
        let stats = parse(&lines(&[
            "Table 'dbo.t'. Scan count 1, logical reads 3.",
            "Table ''. Scan count 1, logical reads 2, physical reads 0.",
            "(3 rows affected)",
        ]));
        assert!(stats.io.is_empty());
        assert_eq!(stats.messages.len(), 3);
        assert!(stats.times.is_empty());
    }

    #[test]
    fn parse_captures_both_time_line_wordings() {
        let stats = parse(&lines(&[
            "SQL Server parse and compile time: ",
            "   CPU time = 0 ms, elapsed time = 1 ms.",
            "SQL Server Execution Times:",
            "   CPU time = 0 ms, elapsed time = 15 ms.",
        ]));
        assert_eq!(
            stats.times,
            vec!["SQL Server parse and compile time: ", "SQL Server Execution Times:"]
        );
        assert_eq!(stats.messages.len(), 4);
        assert!(stats.io.is_empty());
    }

    #[test]
    fn parse_of_empty_or_foreign_output_is_all_raw() {
        let empty = parse(&[]);
        assert!(empty.messages.is_empty() && empty.io.is_empty() && empty.times.is_empty());

        let foreign = parse(&lines(&["Server message one", "Server message two"]));
        assert_eq!(foreign.messages.len(), 2);
        assert!(foreign.io.is_empty());
        assert!(foreign.times.is_empty());
    }

    #[test]
    fn parse_handles_mixed_realistic_output() {
        let stats = parse(&lines(&[
            "Table 'sys.objects'. Scan count 1, logical reads 3, physical reads 0, read-ahead reads 0.",
            "Table 'sys.indexes'. Scan count 1, logical reads 4, physical reads 0, read-ahead reads 0.",
            "SQL Server Execution Times:",
            "   CPU time = 0 ms, elapsed time = 15 ms.",
            "(2 rows affected)",
        ]));
        assert_eq!(stats.io.len(), 2);
        assert_eq!(stats.io[0].table, "sys.objects");
        assert_eq!(stats.io[1].table, "sys.indexes");
        assert_eq!(stats.times.len(), 1);
        assert_eq!(stats.messages.len(), 5);
    }

    #[test]
    fn number_after_rejects_non_digit_followers() {
        assert_eq!(number_after("scan count x", "scan count "), None);
        assert_eq!(number_after("scan count -1", "scan count "), None);
        assert_eq!(number_after("scan count 42x", "scan count "), Some(42));
    }
}