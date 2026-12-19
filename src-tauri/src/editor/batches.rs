//! The `GO` batch splitter (M3 Stage A, pure function — no I/O).
//!
//! Splits editor SQL into structural [`Batch`]es. `GO` separators follow
//! SSMS/sqlcmd semantics, verified empirically against SQL Server 2025
//! Express + sqlcmd ODBC 170 (see docs/roadmap/m3-sql-editor.md):
//!
//! - A separator is a line whose trimmed content is `GO` (case-insensitive),
//!   optionally followed by whitespace and a positive-integer repeat count,
//!   optionally followed by whitespace and a same-line comment (`-- ...` or
//!   `/* ... */`).
//! - The count applies to the batch the separator TERMINATES (replaces the
//!   default of 1). A count on an empty/absent preceding batch is dropped.
//! - `GO 0` discards the preceding batch (runs it zero times).
//! - No-space suffixes are NOT separators: `GO2`, `GO1x`, `GOIX` (server
//!   Msg 102 confirms they are plain SQL). Likewise `GO -1`, `GO 3x`,
//!   `GO 5 junk` are not separators — the line stays SQL and the server
//!   errors per batch; execution continues (deliberate divergence from
//!   sqlcmd's abort).
//! - `GO` inside single/double-quoted strings, `[bracket]` identifiers, `--`
//!   line comments and `/* */` block comments is not a separator. An unclosed
//!   block comment swallows following `GO` lines.
//! - Batch text is VERBATIM (original newlines preserved; CRLF-safe). Empty or
//!   whitespace-only batches are discarded at split time.
//!
//! Repeat expansion is NOT done here: each [`Batch`] carries `repeats` and
//! the runner executes it that many times, one outcome entry per repeat.

/// One structural batch: verbatim SQL text plus how many times to run it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Batch {
    /// The batch SQL exactly as written (newlines included). Empty only if the
    /// splitter ever emitted one — it discards empty batches, so this is never
    /// empty or whitespace-only in practice.
    pub sql: String,
    /// Execution count (1 by default, 0 = discard). Saturates at `u32::MAX`.
    pub repeats: u32,
}

/// Internal scanner state carried across line boundaries. Line comments do
/// not carry (they end at the newline); everything else can span lines.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScanState {
    Normal,
    SingleQuote,
    DoubleQuote,
    Bracket,
    BlockComment,
}

/// Split `input` into structural batches. See the module docs for the exact
/// `GO` contract. Pure function: same input always yields the same batches.
pub fn split_batches(input: &str) -> Vec<Batch> {
    let mut batches: Vec<Batch> = Vec::new();
    let mut state = ScanState::Normal;
    // Byte offset where the current (unterminated) batch text begins; None
    // when no batch is accumulating (start of file or just after a separator).
    let mut batch_start: Option<usize> = None;
    let mut pos = 0usize;

    while pos < input.len() {
        let (line_start, line_end, term_len) = next_line(input, pos);
        let line = &input[line_start..line_end];

        // A GO separator is only recognised when the line STARTS in normal
        // code (not inside a string/comment/bracket carried from earlier lines).
        if state == ScanState::Normal && let Some(repeats) = parse_go_line(line.trim()) {
            // Terminate the batch accumulated so far (verbatim text).
            if let Some(start) = batch_start.take() {
                let text = &input[start..line_start];
                if !text.trim().is_empty() {
                    batches.push(Batch { sql: text.to_owned(), repeats });
                }
            }
            // The separator line itself still updates scanner state (e.g.
            // `GO /* unclosed` opens a block comment that carries on).
            state = scan_line(line, ScanState::Normal);
            pos = line_end + term_len;
            continue;
        }

        // Ordinary (or string-continuation) line: advance the scanner and mark
        // the batch start lazily so verbatim text begins at the first line.
        state = scan_line(line, state);
        if batch_start.is_none() {
            batch_start = Some(line_start);
        }
        pos = line_end + term_len;
    }

    // Trailing batch (EOF), if any non-whitespace content remains.
    if let Some(start) = batch_start {
        let text = &input[start..];
        if !text.trim().is_empty() {
            batches.push(Batch { sql: text.to_owned(), repeats: 1 });
        }
    }

    batches
}

/// Advance the scanner across one line (no newline included), starting from
/// `start`. Returns the state at the END of the line, carried to the next.
fn scan_line(line: &str, start: ScanState) -> ScanState {
    let chars: Vec<char> = line.chars().collect();
    let mut state = start;
    let mut in_line_comment = false;
    let mut i = 0usize;

    while i < chars.len() {
        if in_line_comment {
            i += 1;
            continue;
        }
        let c = chars[i];
        let next = if i + 1 < chars.len() { Some(chars[i + 1]) } else { None };

        match state {
            ScanState::Normal => match c {
                '\'' => state = ScanState::SingleQuote,
                '"' => state = ScanState::DoubleQuote,
                '[' => state = ScanState::Bracket,
                '-' if next == Some('-') => {
                    in_line_comment = true;
                    i += 1;
                }
                '/' if next == Some('*') => {
                    state = ScanState::BlockComment;
                    i += 1;
                }
                _ => {}
            },
            // Doubling is the escape: `''`, `""`, `]]` each denote one literal.
            ScanState::SingleQuote => {
                if c == '\'' {
                    if next == Some('\'') {
                        i += 2;
                        continue;
                    }
                    state = ScanState::Normal;
                }
            }
            ScanState::DoubleQuote => {
                if c == '"' {
                    if next == Some('"') {
                        i += 2;
                        continue;
                    }
                    state = ScanState::Normal;
                }
            }
            ScanState::Bracket => {
                if c == ']' {
                    if next == Some(']') {
                        i += 2;
                        continue;
                    }
                    state = ScanState::Normal;
                }
            }
            ScanState::BlockComment => {
                if c == '*' && next == Some('/') {
                    state = ScanState::Normal;
                    i += 2;
                    continue;
                }
            }
        }
        i += 1;
    }

    state
}

/// Parse a trimmed candidate line. Returns the repeat count if it is a `GO`
/// separator, else `None`. `trimmed` must start with `GO` (case-insensitive)
/// for any `Some` to be returned.
fn parse_go_line(trimmed: &str) -> Option<u32> {
    // Must begin with the two ASCII letters "GO" (case-insensitive). Using
    // `split_at_checked` avoids slicing at byte index 2 when a non-ASCII char
    // straddles it (e.g. a line whose first glyph is multi-byte); a string
    // shorter than two bytes yields `None`, propagated by `?`.
    let (prefix, rest) = trimmed.split_at_checked(2)?;
    if !prefix.eq_ignore_ascii_case("GO") {
        return None;
    }
    if rest.is_empty() {
        return Some(1);
    }

    let first = rest.chars().next().expect("non-empty rest");
    if first.is_whitespace() {
        let r = rest.trim_start();
        if r.is_empty() {
            return Some(1);
        }
        if r.starts_with("--") || r.starts_with("/*") {
            return Some(1);
        }
        // Count path: leading ASCII digits, then end-of-line / whitespace /
        // same-line comment only. Anything else (`3x`, `5 junk`, `-1`) is not
        // a separator.
        let dig_end = r.find(|c: char| !c.is_ascii_digit()).unwrap_or(r.len());
        if dig_end == 0 {
            return None;
        }
        let after = &r[dig_end..];
        if after.is_empty() {
            return Some(saturating_count(&r[..dig_end]));
        }
        let after_ws = after.trim_start_matches([' ', '\t']);
        if after_ws.starts_with("--") || after_ws.starts_with("/*") {
            return Some(saturating_count(&r[..dig_end]));
        }
        return None;
    }

    // No leading whitespace: only a directly-attached comment is accepted
    // (`GO--c`, `GO/*c*/`). Digits/letters right after GO (`GO2`, `GOIX`) are
    // NOT separators (sqlcmd + server Msg 102 confirm).
    if rest.starts_with("--") || rest.starts_with("/*") {
        return Some(1);
    }
    None
}

/// Parse an all-digit count, saturating at `u32::MAX` for absurd values.
fn saturating_count(digits: &str) -> u32 {
    digits.parse::<u32>().unwrap_or(u32::MAX)
}

/// Split off the next line. Returns `(line_start, line_end, term_len)` where
/// the line text is `input[line_start..line_end]` (terminator excluded) and
/// `term_len` is the byte length of the terminator (`\n`, `\r\n`, `\r`) or 0
/// at EOF. CRLF-safe; a lone `\r` also terminates.
fn next_line(input: &str, pos: usize) -> (usize, usize, usize) {
    let bytes = input.as_bytes();
    let mut i = pos;
    while i < bytes.len() {
        match bytes[i] {
            b'\n' => return (pos, i, 1),
            b'\r' => {
                if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                    return (pos, i, 2);
                }
                return (pos, i, 1);
            }
            _ => i += 1,
        }
    }
    (pos, bytes.len(), 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    // -- basic splitting ----------------------------------------------------

    #[test]
    fn splits_on_go_preserving_verbatim_text() {
        let out = split_batches("SELECT 1\nGO\nSELECT 2");
        assert_eq!(
            out,
            vec![
                Batch { sql: "SELECT 1\n".into(), repeats: 1 },
                Batch { sql: "SELECT 2".into(), repeats: 1 },
            ]
        );
    }

    #[test]
    fn empty_and_whitespace_only_inputs_yield_no_batches() {
        assert_eq!(split_batches(""), Vec::new());
        assert_eq!(split_batches("   \n\t \n  "), Vec::new());
        assert_eq!(split_batches("\n\n\n"), Vec::new());
    }

    #[test]
    fn whitespace_only_batches_are_discarded() {
        // Leading whitespace-only batch before GO is dropped.
        let out = split_batches("   \nGO\nSELECT 1");
        assert_eq!(out, vec![Batch { sql: "SELECT 1".into(), repeats: 1 }]);
        // Trailing whitespace after the last GO is dropped too.
        let out = split_batches("SELECT 1\nGO\n   \n");
        assert_eq!(out, vec![Batch { sql: "SELECT 1\n".into(), repeats: 1 }]);
    }

    #[test]
    fn single_batch_without_go() {
        let out = split_batches("SELECT 1");
        assert_eq!(out, vec![Batch { sql: "SELECT 1".into(), repeats: 1 }]);
    }

    // -- GO repeat counts ---------------------------------------------------

    #[test]
    fn go_count_sets_repeats_on_preceding_batch() {
        let out = split_batches("SELECT 1\nGO 5");
        assert_eq!(out, vec![Batch { sql: "SELECT 1\n".into(), repeats: 5 }]);
    }

    #[test]
    fn go_zero_discards_preceding_batch_but_still_emits_it_with_zero() {
        // `GO 0` runs the preceding batch zero times; the runner skips it.
        let out = split_batches("SELECT 1\nGO 0\nSELECT 2");
        assert_eq!(
            out,
            vec![
                Batch { sql: "SELECT 1\n".into(), repeats: 0 },
                Batch { sql: "SELECT 2".into(), repeats: 1 },
            ]
        );
    }

    #[test]
    fn go_count_on_empty_preceding_batch_is_dropped() {
        // No preceding batch: the count has nothing to repeat.
        let out = split_batches("GO 3\nSELECT 1");
        assert_eq!(out, vec![Batch { sql: "SELECT 1".into(), repeats: 1 }]);
    }

    #[test]
    fn huge_go_count_saturates_at_u32_max() {
        let out = split_batches("SELECT 1\nGO 99999999999");
        assert_eq!(out, vec![Batch { sql: "SELECT 1\n".into(), repeats: u32::MAX }]);
        let out = split_batches("SELECT 1\nGO 4294967296");
        assert_eq!(out, vec![Batch { sql: "SELECT 1\n".into(), repeats: u32::MAX }]);
        let out = split_batches("SELECT 1\nGO 4294967295");
        assert_eq!(out, vec![Batch { sql: "SELECT 1\n".into(), repeats: 4294967295 }]);
    }

    #[test]
    fn go_count_with_tab_and_leading_zeroes() {
        let out = split_batches("SELECT 1\nGO\t3");
        assert_eq!(out, vec![Batch { sql: "SELECT 1\n".into(), repeats: 3 }]);
        let out = split_batches("SELECT 1\nGO 007");
        assert_eq!(out, vec![Batch { sql: "SELECT 1\n".into(), repeats: 7 }]);
    }

    #[test]
    fn go_case_and_surrounding_whitespace() {
        for line in ["GO", "go", "Go", "gO", "  GO  ", "\tGO\t"] {
            let out = split_batches(&format!("SELECT 1\n{line}\nSELECT 2"));
            assert_eq!(
                out,
                vec![
                    Batch { sql: "SELECT 1\n".into(), repeats: 1 },
                    Batch { sql: "SELECT 2".into(), repeats: 1 },
                ],
                "line {line:?} must be a separator"
            );
        }
    }

    #[test]
    fn consecutive_gos_and_count_then_bare_go() {
        // First GO terminates the batch; second GO has an empty batch -> dropped.
        let out = split_batches("SELECT 1\nGO\nGO\nSELECT 2");
        assert_eq!(
            out,
            vec![
                Batch { sql: "SELECT 1\n".into(), repeats: 1 },
                Batch { sql: "SELECT 2".into(), repeats: 1 },
            ]
        );
        // `GO 5` then bare `GO`: the count stays on the first batch.
        let out = split_batches("SELECT 1\nGO 5\nGO\nSELECT 2");
        assert_eq!(
            out,
            vec![
                Batch { sql: "SELECT 1\n".into(), repeats: 5 },
                Batch { sql: "SELECT 2".into(), repeats: 1 },
            ]
        );
    }

    // -- trailing comments on GO lines --------------------------------------

    #[test]
    fn go_with_same_line_comments_is_a_separator() {
        let cases = [
            ("SELECT 1\nGO -- trailing\nSELECT 2", 1usize),
            ("SELECT 1\nGO /* block */\nSELECT 2", 1),
            ("SELECT 1\nGO 2 -- count plus comment\nSELECT 2", 2),
            ("SELECT 1\nGO\t/* tabbed comment */\nSELECT 2", 1),
            ("SELECT 1\nGO--no-space comment\nSELECT 2", 1),
        ];
        for (input, repeats) in cases {
            let out = split_batches(input);
            assert_eq!(
                out.len(),
                2,
                "expected 2 batches for {input:?}, got {out:?}"
            );
            assert_eq!(out[0].repeats, repeats as u32, "repeats for {input:?}");
            assert_eq!(out[1].sql, "SELECT 2");
        }
    }

    // -- NOT separators (stay as SQL) ---------------------------------------

    #[test]
    fn no_space_suffixes_are_not_separators() {
        // Confirmed empirically: server Msg 102 for GO2/GO1x/GOIX.
        for line in ["GO2", "GO1x", "GOIX", "GO-1", "GO3x", "GOTO", "GO 3x", "GO 5 junk", "GO 2x"] {
            let out = split_batches(&format!("SELECT 1\n{line}\nSELECT 2"));
            // Everything stays in ONE batch: the candidate line is plain SQL.
            assert_eq!(out.len(), 1, "line {line:?} must not split, got {out:?}");
            assert_eq!(out[0].sql, format!("SELECT 1\n{line}\nSELECT 2"));
            assert_eq!(out[0].repeats, 1);
        }
    }

    #[test]
    fn go_word_inside_longer_identifier_is_not_a_separator() {
        let out = split_batches("SELECT GOTO\nGO\nSELECT 2");
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].sql, "SELECT GOTO\n");
    }

    // -- GO inside strings, comments, brackets ------------------------------

    #[test]
    fn go_inside_single_quoted_string_is_not_a_separator() {
        // The middle GO is string content (multi-line string literal).
        let input = "SELECT '\nGO\n'\nGO\nSELECT 2\n";
        let out = split_batches(input);
        assert_eq!(
            out,
            vec![
                Batch { sql: "SELECT '\nGO\n'\n".into(), repeats: 1 },
                Batch { sql: "SELECT 2\n".into(), repeats: 1 },
            ]
        );
    }

    #[test]
    fn go_inside_double_quoted_identifier_is_not_a_separator() {
        let input = "SELECT \"\nGO\n\"\nGO\nSELECT 2\n";
        let out = split_batches(input);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].sql, "SELECT \"\nGO\n\"\n");
        assert_eq!(out[1].sql, "SELECT 2\n");
    }

    #[test]
    fn go_inside_bracket_identifier_is_not_a_separator() {
        let input = "SELECT [\nGO\n]\nGO\nSELECT 2\n";
        let out = split_batches(input);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].sql, "SELECT [\nGO\n]\n");
        assert_eq!(out[1].sql, "SELECT 2\n");
    }

    #[test]
    fn doubled_escapes_do_not_close_the_span_early() {
        // `'it''s'` — the doubled quote must not end the string.
        let out = split_batches("SELECT 'it''s'\nGO\nSELECT 2");
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].sql, "SELECT 'it''s'\n");
        // `[a]]b]` — doubled bracket is a literal `]`, identifier stays open.
        let out = split_batches("SELECT [a]]b]\nGO\nSELECT 2");
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].sql, "SELECT [a]]b]\n");
        // `"a""b"` — doubled double-quote.
        let out = split_batches("SELECT \"a\"\"b\"\nGO\nSELECT 2");
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].sql, "SELECT \"a\"\"b\"\n");
    }

    #[test]
    fn go_inside_line_comment_is_not_a_separator() {
        let out = split_batches("-- GO\nSELECT 1\nGO\nSELECT 2");
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].sql, "-- GO\nSELECT 1\n");
        assert_eq!(out[1].sql, "SELECT 2");
    }

    #[test]
    fn go_inside_block_comment_is_not_a_separator() {
        let input = "/*\nGO\n*/\nGO\nSELECT 2\n";
        let out = split_batches(input);
        assert_eq!(
            out,
            vec![
                Batch { sql: "/*\nGO\n*/\n".into(), repeats: 1 },
                Batch { sql: "SELECT 2\n".into(), repeats: 1 },
            ]
        );
    }

    #[test]
    fn unclosed_block_comment_swallowed_go_lines() {
        // The first GO is inside an unterminated block comment; only the GO
        // after `*/` separates.
        let input = "/* start\nGO\nstill comment\n*/\nGO\nSELECT 2\n";
        let out = split_batches(input);
        assert_eq!(
            out,
            vec![
                Batch { sql: "/* start\nGO\nstill comment\n*/\n".into(), repeats: 1 },
                Batch { sql: "SELECT 2\n".into(), repeats: 1 },
            ]
        );
    }

    #[test]
    fn unterminated_string_swallows_go_until_closed() {
        // String opens and stays open across a GO line; closes later.
        let input = "SELECT 'oops\nGO\nstill string'\nGO\nSELECT 2\n";
        let out = split_batches(input);
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].sql, "SELECT 'oops\nGO\nstill string'\n");
        assert_eq!(out[1].sql, "SELECT 2\n");
    }

    #[test]
    fn block_comment_opening_on_a_go_line_carries_state() {
        // `GO /*` opens an unterminated block comment. The NEXT `GO` (inside
        // the comment) is swallowed; only the `GO` after `*/` separates.
        let input = "SELECT 1\nGO /* note\nSELECT 2\nGO\n*/\nSELECT 3\n";
        let out = split_batches(input);
        // Batch 1: "SELECT 1\n" (terminated by the first GO).
        // Batch 2: everything after it — the inner GO sits inside the block
        //   comment (opened by `/* note`, closed by `*/`), so it is not a
        //   separator and the whole remainder stays in one batch.
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].sql, "SELECT 1\n");
        assert_eq!(out[0].repeats, 1);
        assert_eq!(out[1].sql, "SELECT 2\nGO\n*/\nSELECT 3\n");

        // Once the comment closes, a later GO separates again.
        let input = "SELECT 1\nGO /* open\nSELECT 2\n*/\nGO\nSELECT 3\nGO\nSELECT 4\n";
        let out = split_batches(input);
        // After `*/` closes the comment, BOTH later GO lines separate:
        // SELECT 1 | SELECT 2 + */ | SELECT 3 | SELECT 4.
        assert_eq!(out.len(), 4);
        assert_eq!(out[0].sql, "SELECT 1\n");
        assert_eq!(out[1].sql, "SELECT 2\n*/\n");
        assert_eq!(out[2].sql, "SELECT 3\n");
        assert_eq!(out[3].sql, "SELECT 4\n");
    }

    // -- CRLF / line-terminator handling ------------------------------------

    #[test]
    fn crlf_line_endings_are_preserved_verbatim() {
        let out = split_batches("SELECT 1\r\nGO\r\nSELECT 2\r\n");
        assert_eq!(
            out,
            vec![
                Batch { sql: "SELECT 1\r\n".into(), repeats: 1 },
                Batch { sql: "SELECT 2\r\n".into(), repeats: 1 },
            ]
        );
    }

    #[test]
    fn lone_cr_terminates_lines() {
        let out = split_batches("SELECT 1\rGO\rSELECT 2");
        assert_eq!(
            out,
            vec![
                Batch { sql: "SELECT 1\r".into(), repeats: 1 },
                Batch { sql: "SELECT 2".into(), repeats: 1 },
            ]
        );
    }

    #[test]
    fn mixed_line_endings_split_consistently() {
        let out = split_batches("SELECT 1\r\nGO\nSELECT 2\rGO\nSELECT 3");
        assert_eq!(out.len(), 3);
        assert_eq!(out[0].sql, "SELECT 1\r\n");
        assert_eq!(out[1].sql, "SELECT 2\r");
        assert_eq!(out[2].sql, "SELECT 3");
    }

    #[test]
    fn no_trailing_newline_still_produces_final_batch() {
        let out = split_batches("SELECT 1\nGO\nSELECT 2");
        assert_eq!(out.last().unwrap().sql, "SELECT 2");
        assert_eq!(out.last().unwrap().repeats, 1);
    }

    // -- realistic multi-result scripts -------------------------------------

    #[test]
    fn realistic_script_with_setup_teardown_and_counts() {
        let input = "CREATE TABLE #t (id int)\nGO\nINSERT INTO #t VALUES (1), (2)\nGO 2\nSELECT * FROM #t\nGO\nDROP TABLE #t\n";
        let out = split_batches(input);
        assert_eq!(out.len(), 4);
        assert_eq!(out[0].sql, "CREATE TABLE #t (id int)\n");
        assert_eq!(out[0].repeats, 1);
        assert_eq!(out[1].sql, "INSERT INTO #t VALUES (1), (2)\n");
        assert_eq!(out[1].repeats, 2);
        assert_eq!(out[2].sql, "SELECT * FROM #t\n");
        assert_eq!(out[3].sql, "DROP TABLE #t\n");
        assert!(out.iter().all(|b| !b.sql.trim().is_empty()));
    }

    #[test]
    fn semicolons_and_go_on_same_batch_do_not_confuse_the_splitter() {
        // Semicolons are just SQL; GO is the only separator.
        let out = split_batches("SELECT 1; SELECT 2;\nGO\nSELECT 3;");
        assert_eq!(out.len(), 2);
        assert_eq!(out[0].sql, "SELECT 1; SELECT 2;\n");
        assert_eq!(out[1].sql, "SELECT 3;");
    }
}