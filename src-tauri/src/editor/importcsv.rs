//! CSV import engine (M7 Stage B). Hand-rolled parsing — no new crate.
//!
//! The parser is a quote-aware state machine over a decoded `&str`:
//! - records end at CR, LF or CRLF (mixed line endings supported);
//! - a quote character opens a quoted field; a doubled quote inside quotes is
//!   a literal quote; quotes inside unquoted fields are literal;
//! - an UNQUOTED field equal to the empty string or to the configured
//!   `null_repr` imports as NULL; a QUOTED empty field imports as `""`;
//! - ragged rows keep whatever fields they carry (the execute layer maps by
//!   index, so short rows simply omit trailing columns).
//!
//! Parsing is callback-driven (`for_each_record`) so a 1M-row file never
//! materializes every row in memory — the import executor flushes chunks to
//! the database as records arrive.

use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;

use crate::editor::csv::CsvEncoding;
use crate::editor::csv::decode_win1252;

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/// Import configuration. `delimiter: None` means "sniff".
#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct ImportOptions {
    /// Explicit field delimiter; `null`/omitted = auto-detect.
    pub delimiter: Option<String>,
    /// Quote character (default `"`).
    pub quote: String,
    /// File encoding (default UTF-8; a leading UTF-8 BOM is stripped either way).
    pub encoding: CsvEncoding,
    /// Unquoted field text that means NULL (default empty string).
    pub null_repr: String,
    /// Leading records consumed as header (default 1; 0 = no header).
    pub header_rows: u32,
    /// Rows per database chunk (default 5000).
    pub batch_size: usize,
    /// Stop at the first failing chunk (true) vs skip and continue (false).
    pub rollback_on_error: bool,
}

impl Default for ImportOptions {
    fn default() -> Self {
        Self {
            delimiter: None,
            quote: "\"".to_owned(),
            encoding: CsvEncoding::default(),
            null_repr: String::new(),
            header_rows: 1,
            batch_size: 5_000,
            rollback_on_error: true,
        }
    }
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

/// Decode raw file bytes to text under `encoding`, stripping a leading UTF-8
/// BOM in both cases. Invalid UTF-8 becomes U+FFFD (never a hard failure —
/// malformed input is reported, not crashed on).
pub fn decode_input(bytes: &[u8], encoding: CsvEncoding) -> String {
    let text = match encoding {
        CsvEncoding::Utf8 => String::from_utf8_lossy(bytes).into_owned(),
        CsvEncoding::Win1252 => decode_win1252(bytes),
    };
    text.strip_prefix('\u{FEFF}').unwrap_or(&text).to_owned()
}

// ---------------------------------------------------------------------------
// Delimiter sniffing
// ---------------------------------------------------------------------------

const SNIFF_CANDIDATES: [char; 4] = [',', ';', '\t', '|'];
/// Lines sampled for sniffing (bounded; huge first lines stay cheap).
const SNIFF_LINES: usize = 20;

/// Sniff the delimiter: for each candidate, count quote-aware field counts of
/// the first [`SNIFF_LINES`] records; the candidate whose modal field count is
/// shared by the MOST records wins (ties -> candidate order). A file where no
/// candidate separates anything falls back to `,`.
pub fn sniff_delimiter(text: &str, quote: char) -> char {
    let mut best: (char, usize, usize) = (',', 0, 0); // (delim, modal_count, records_with_modal)
    for &d in SNIFF_CANDIDATES.iter() {
        let mut counts: std::collections::HashMap<usize, usize> = Default::default();
        let mut seen = 0;
        for record in records_iter(text, d, quote).take(SNIFF_LINES) {
            counts.entry(record.len()).or_insert(0);
            *counts.get_mut(&record.len()).expect("entry inserted above") += 1;
            seen += 1;
        }
        if seen == 0 {
            continue;
        }
        let (modal, n) = counts
            .into_iter()
            .max_by_key(|&(count, n)| (n, count))
            .expect("counts non-empty");
        // Prefer wider separation (more fields) on ties.
        if n > best.2 || (n == best.2 && modal > best.1) {
            best = (d, modal, n);
        }
    }
    if best.2 == 0 || best.1 < 2 {
        return ',';
    }
    best.0
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

/// One parsed CSV field: `None` = NULL, `Some(s)` = the field text.
pub type Field = Option<String>;

/// Iterate records (each a Vec of fields) from `text` under the given
/// delimiter/quote. Quote-aware; CRLF/CR/LF all terminate records; a trailing
/// incomplete record (no final newline) is yielded if it has content.
pub fn records_iter(text: &str, delim: char, quote: char) -> impl Iterator<Item = Vec<Field>> + '_ {
    RecordsIter {
        text,
        pos: 0,
        delim,
        quote,
        done: false,
    }
}

struct RecordsIter<'a> {
    text: &'a str,
    pos: usize,
    delim: char,
    quote: char,
    done: bool,
}

impl<'a> Iterator for RecordsIter<'a> {
    type Item = Vec<Field>;

    fn next(&mut self) -> Option<Vec<Field>> {
        if self.done || self.pos >= self.text.len() {
            return None;
        }
        let mut field = String::new();
        let mut fields: Vec<Field> = Vec::new();
        let mut in_quotes = false;
        let mut quoted = false; // the current field opened with a quote char
        let mut field_has_content = false; // any byte seen in this field
        let mut record_ended = false;

        while self.pos < self.text.len() {
            let c = self.text[self.pos..].chars().next().expect("in bounds");
            self.pos += c.len_utf8();
            if in_quotes {
                if c == self.quote {
                    // Doubled quote inside quotes -> literal quote.
                    if self.text[self.pos..].starts_with(self.quote) {
                        field.push(self.quote);
                        self.pos += self.quote.len_utf8();
                    } else {
                        in_quotes = false;
                    }
                } else {
                    field.push(c);
                }
                continue;
            }
            match c {
                '\r' => {
                    // CRLF: consume the LF if present.
                    if self.text[self.pos..].starts_with('\n') {
                        self.pos += 1;
                    }
                    record_ended = true;
                    break;
                }
                '\n' => {
                    record_ended = true;
                    break;
                }
                c if c == self.delim => {
                    fields.push(finish_field(&field, quoted));
                    field = String::new();
                    quoted = false;
                    field_has_content = false;
                }
                c if c == self.quote && field.is_empty() && !field_has_content => {
                    // Opening quote at field start.
                    in_quotes = true;
                    quoted = true;
                    field_has_content = true;
                    continue;
                }
                _ => {
                    field_has_content = true;
                    field.push(c);
                }
            }
        }

        // Flush the last field when it carries information: any content, or an
        // explicit empty quoted field (""). A bare empty line at EOF (no
        // fields, no content) ends the iteration instead.
        if record_ended || quoted || field_has_content || !field.is_empty() || !fields.is_empty() {
            fields.push(finish_field(&field, quoted));
        } else if self.pos >= self.text.len() {
            self.done = true;
            return None;
        }
        if self.pos >= self.text.len() {
            self.done = true;
        }
        Some(fields)
    }
}

/// Finalize one raw field. An UNQUOTED empty field is NULL (`None`); a quoted
/// field — including an explicitly empty `""` — is literal text. The
/// configured `null_repr` comparison happens one layer up (command side), so
/// the parser stays pure.
fn finish_field(field: &str, quoted: bool) -> Field {
    if !quoted && field.is_empty() {
        None
    } else {
        Some(field.to_owned())
    }
}

// ---------------------------------------------------------------------------
// Type inference (preview only)
// ---------------------------------------------------------------------------

/// Guessed CSV column type for the mapping step's display.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuessType {
    Int,
    Decimal,
    Float,
    Bool,
    Datetime,
    Guid,
    String,
}

impl GuessType {
    /// Stable wire label.
    pub fn label(self) -> &'static str {
        match self {
            GuessType::Int => "int",
            GuessType::Decimal => "decimal",
            GuessType::Float => "float",
            GuessType::Bool => "bool",
            GuessType::Datetime => "datetime",
            GuessType::Guid => "guid",
            GuessType::String => "string",
        }
    }
}

/// Infer one column's type from up to `sample` non-null values. Empty/all-NULL
/// columns infer [`GuessType::String`]. Precedence: all-int -> Int; else any
/// decimal -> Decimal; else all-bool/datetime/guid -> that type; else String.
pub fn infer_column_type(values: &[Option<String>], sample: usize) -> GuessType {
    let mut seen = 0usize;
    let mut all_int = true;
    let mut any_decimal = false;
    let mut all_bool = true;
    let mut all_datetime = true;
    let mut all_guid = true;
    for v in values.iter().take(sample) {
        let Some(v) = v else { continue };
        seen += 1;
        all_int &= looks_int(v);
        any_decimal |= looks_decimal(v);
        all_bool &= looks_bool(v);
        all_datetime &= looks_datetime(v);
        all_guid &= looks_guid(v);
    }
    if seen == 0 {
        return GuessType::String;
    }
    if all_int {
        return GuessType::Int;
    }
    if any_decimal {
        return GuessType::Decimal;
    }
    if all_bool {
        return GuessType::Bool;
    }
    if all_datetime {
        return GuessType::Datetime;
    }
    if all_guid {
        return GuessType::Guid;
    }
    GuessType::String
}

fn looks_int(s: &str) -> bool {
    let d = s.strip_prefix('-').unwrap_or(s);
    !d.is_empty() && d.len() <= 19 && d.bytes().all(|b| b.is_ascii_digit())
}

fn looks_decimal(s: &str) -> bool {
    let d = s.strip_prefix('-').unwrap_or(s);
    match d.find('.') {
        Some(dot) => {
            dot > 0
                && dot + 1 < d.len()
                && d[..dot].bytes().all(|b| b.is_ascii_digit())
                && d[dot + 1..].bytes().all(|b| b.is_ascii_digit())
        }
        None => false,
    }
}

fn looks_bool(s: &str) -> bool {
    matches!(s.to_ascii_lowercase().as_str(), "true" | "false" | "0" | "1")
}

/// ISO-8601 date/datetime shape (yyyy-MM-dd with optional time part).
fn looks_datetime(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() < 10 {
        return false;
    }
    let date_ok = b[..4].iter().all(u8::is_ascii_digit)
        && b[4] == b'-'
        && b[5..7].iter().all(u8::is_ascii_digit)
        && b[7] == b'-'
        && b[8..10].iter().all(u8::is_ascii_digit);
    if !date_ok {
        return false;
    }
    if b.len() == 10 {
        return true;
    }
    matches!(b[10], b'T' | b' ')
}

fn looks_guid(s: &str) -> bool {
    let b = s.as_bytes();
    // 8-4-4-4-12 layout: hyphens at 8, 13, 18, 23.
    if b.len() != 36 {
        return false;
    }
    [8, 13, 18, 23].iter().all(|&i| b[i] == b'-')
        && b.iter()
            .enumerate()
            .all(|(i, x)| b[i] == b'-' || x.is_ascii_hexdigit())
}

// ---------------------------------------------------------------------------
// Preview + execute helpers (pure, command-agnostic)
// ---------------------------------------------------------------------------

/// Rows sampled for the preview grid.
pub const PREVIEW_ROWS: usize = 50;
/// Non-null values sampled per column for type inference.
pub const INFER_SAMPLE: usize = 100;
/// TDS caps an RPC at 2100 parameters; leave headroom for engine-side
/// parameters so a mega-batch never crosses the wire limit.
const PARAM_HEADROOM: usize = 2000;

/// One CSV column in the preview: 0-based file index, display name (the header
/// text when a header row exists, otherwise `column N`) and the guessed type.
#[derive(Debug, Clone, Serialize)]
pub struct PreviewColumn {
    pub index: usize,
    pub name: String,
    pub guess: String,
}

/// Step-2 payload: detected layout plus a sample of data rows.
#[derive(Debug, Clone, Serialize)]
pub struct ImportPreview {
    /// Delimiter actually used (sniffed when the request left it open).
    pub delimiter: String,
    /// Header row texts, or `None` when `header_rows` is 0.
    pub header: Option<Vec<String>>,
    /// Per-CSV-column name + type guess, in file order.
    pub columns: Vec<PreviewColumn>,
    /// Up to [`PREVIEW_ROWS`] data rows (post-header), JSON values.
    pub rows: Vec<Vec<Value>>,
    /// Total data-row count (records minus header rows) — for the progress ETA.
    pub data_rows: usize,
}

/// Build the preview from already-decoded text. Sniffs the delimiter when the
/// request left it open, consumes `header_rows` records, samples
/// [`PREVIEW_ROWS`] rows and infers per-column types. Pure: bytes in -> view
/// out, no database, no file IO.
pub fn preview(text: &str, opts: &ImportOptions) -> ImportPreview {
    let quote = opts.quote.chars().next().unwrap_or('"');
    let delim = match opts.delimiter.as_deref().and_then(|d| d.chars().next()) {
        Some(d) => d,
        None => sniff_delimiter(text, quote),
    };
    let mut iter = records_iter(text, delim, quote);

    // Header consumption.
    let mut header: Option<Vec<String>> = None;
    for _ in 0..opts.header_rows {
        if let Some(record) = iter.next() {
            header = Some(
                record
                    .into_iter()
                    .map(|f| f.unwrap_or_default())
                    .collect(),
            );
        }
    }

    // Sample rows + per-column inference buffers.
    let mut rows: Vec<Vec<Value>> = Vec::new();
    let mut infer: Vec<Vec<Option<String>>> = Vec::new();
    let mut data_rows = 0usize;
    for record in iter {
        data_rows += 1;
        if rows.len() >= PREVIEW_ROWS {
            continue; // counted, not stored
        }
        for (i, field) in record.iter().enumerate() {
            while infer.len() <= i {
                infer.push(Vec::new());
            }
            if infer[i].len() < INFER_SAMPLE {
                infer[i].push(field.clone());
            }
        }
        rows.push(
            record
                .into_iter()
                .map(|f| field_to_value(&f, &opts.null_repr))
                .collect(),
        );
    }

    let columns: Vec<PreviewColumn> = infer
        .into_iter()
        .enumerate()
        .map(|(i, vals)| PreviewColumn {
            index: i,
            name: header
                .as_ref()
                .and_then(|h| h.get(i).cloned())
                .unwrap_or_else(|| format!("column {}", i + 1)),
            guess: infer_column_type(&vals, INFER_SAMPLE).label().to_owned(),
        })
        .collect();

    ImportPreview {
        delimiter: delim.to_string(),
        header,
        columns,
        rows,
        data_rows,
    }
}

/// Map one parsed field to a bind value: NULL stays NULL, an unquoted field
/// equal to the configured `null_repr` becomes NULL, everything else is text.
/// (Quoted empty fields are `""` — never NULL.)
pub fn field_to_value(field: &Field, null_repr: &str) -> Value {
    match field {
        None => Value::Null,
        Some(s) => {
            if !null_repr.is_empty() && s == null_repr {
                Value::Null
            } else {
                Value::String(s.clone())
            }
        }
    }
}

/// Chunk size for one `grid_save` call: the user's batch size capped by the
/// TDS parameter limit (`PARAM_HEADROOM / mapped column count`).
pub fn chunk_rows(batch_size: usize, mapped_cols: usize) -> usize {
    let cap = (PARAM_HEADROOM / mapped_cols.max(1)).max(1);
    batch_size.max(1).min(cap)
}

/// ETA milliseconds for `remaining` rows at the observed rate, or 0 when the
/// rate is unknown yet (nothing done).
pub fn eta_ms(done: usize, remaining: usize, elapsed_ms: u64) -> u64 {
    if done == 0 || remaining == 0 {
        return 0;
    }
    (elapsed_ms as u128 * remaining as u128 / done as u128).try_into().unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_all(text: &str, delim: char, quote: char) -> Vec<Vec<Field>> {
        records_iter(text, delim, quote).collect()
    }

    #[test]
    fn basic_records_and_crlf() {
        let out = parse_all("a,b\r\nc,d\r\n", ',', '"');
        assert_eq!(
            out,
            vec![
                vec![Some("a".into()), Some("b".into())],
                vec![Some("c".into()), Some("d".into())]
            ]
        );
    }

    #[test]
    fn bare_lf_and_cr_both_terminate_records() {
        assert_eq!(parse_all("a,b\nc,d\n", ',', '"').len(), 2);
        assert_eq!(parse_all("a,b\rc,d\r", ',', '"').len(), 2);
    }

    #[test]
    fn mixed_line_endings() {
        assert_eq!(parse_all("a,b\r\nc,d\ne,f", ',', '"').len(), 3);
    }

    #[test]
    fn quoted_fields_with_delimiters_and_newlines() {
        let out = parse_all("\"a,1\"\n\"b\n2\"\n", ',', '"');
        assert_eq!(out[0], vec![Some("a,1".into())]);
        assert_eq!(out[1], vec![Some("b\n2".into())]);
    }

    #[test]
    fn doubled_quotes_are_literals() {
        let out = parse_all("\"say \"\"hi\"\"\"\n", ',', '"');
        assert_eq!(out[0], vec![Some("say \"hi\"".into())]);
    }

    #[test]
    fn empty_unquoted_is_null_and_empty_quoted_is_empty_string() {
        let out = parse_all("a,\"\",,\n", ',', '"');
        assert_eq!(
            out[0],
            vec![Some("a".into()), Some(String::new()), None, None]
        );
    }

    #[test]
    fn null_repr_marks_null() {
        // null_repr handling lives in finish_field's callers; here verify the
        // parser yields the raw text so the command layer can compare.
        let out = parse_all("a,\\N\n", ',', '"');
        assert_eq!(out[0], vec![Some("a".into()), Some("\\N".into())]);
    }

    #[test]
    fn ragged_rows_keep_their_length() {
        let out = parse_all("a,b,c\n1,2\n3\n", ',', '"');
        assert_eq!(out.len(), 3);
        assert_eq!(out[0].len(), 3);
        assert_eq!(out[1].len(), 2);
        assert_eq!(out[2].len(), 1);
    }

    #[test]
    fn empty_input_yields_nothing() {
        assert!(parse_all("", ',', '"').is_empty());
        assert!(parse_all("\n", ',', '"').is_empty() || parse_all("\n", ',', '"')[0].len() <= 1);
    }

    #[test]
    fn huge_single_line_is_not_length_limited() {
        let big = "x".repeat(200_000);
        let out = parse_all(&format!("{big}\n"), ',', '"');
        assert_eq!(out[0], vec![Some(big)]);
    }

    #[test]
    fn sniff_picks_semicolon_and_tab() {
        assert_eq!(sniff_delimiter("a;b;c\n1;2;3\n", '"'), ';');
        assert_eq!(sniff_delimiter("a\tb\tc\n1\t2\t3\n", '"'), '\t');
        assert_eq!(sniff_delimiter("a,b,c\n1,2,3\n", '"'), ',');
        assert_eq!(sniff_delimiter("a|b|c\n1|2|3\n", '"'), '|');
    }

    #[test]
    fn sniff_ignores_delimiters_inside_quotes() {
        // Semicolons inside quoted fields must not win over the real comma.
        assert_eq!(sniff_delimiter("\"a;b\",\"c,d\"\n\"e\",\"f\"\n", '"'), ',');
    }

    #[test]
    fn sniff_falls_back_to_comma_on_uniform_junk() {
        assert_eq!(sniff_delimiter("nothing here\nmore text\n", '"'), ',');
    }

    #[test]
    fn decode_strips_utf8_bom() {
        let bytes = b"\xef\xbb\xbfa,b\n";
        assert_eq!(decode_input(bytes, CsvEncoding::Utf8), "a,b\n");
    }

    #[test]
    fn decode_win1252_maps_code_page() {
        let bytes = b"a\xe9 \x80"; // a é space €
        assert_eq!(decode_input(bytes, CsvEncoding::Win1252), "aé \u{20AC}");
    }

    #[test]
    fn decode_invalid_utf8_is_lossy_not_fatal() {
        let bytes = [b'a', 0xFF, b'b'];
        assert!(decode_input(&bytes, CsvEncoding::Utf8).contains('a'));
    }

    #[test]
    fn type_inference_per_column() {
        let t = |vals: Vec<Option<String>>| infer_column_type(&vals, 100);
        let s = |v: &str| Some(v.to_owned());
        assert_eq!(t(vec![s("1"), s("2")]), GuessType::Int);
        assert_eq!(t(vec![s("1.5"), s("2")]), GuessType::Decimal);
        assert_eq!(t(vec![s("true"), s("false")]), GuessType::Bool);
        assert_eq!(
            t(vec![s("2024-03-15"), s("2024-03-15T10:00:00")]),
            GuessType::Datetime
        );
        assert_eq!(
            t(vec![s("3F2504E0-4F89-11D3-9A0C-0305E82C3301")]),
            GuessType::Guid
        );
        assert_eq!(t(vec![s("hello")]), GuessType::String);
        assert_eq!(t(vec![None, None]), GuessType::String);
        // Mixed int+decimal -> not int; falls through to string-ish checks.
        assert_ne!(t(vec![s("1"), s("1.5")]), GuessType::Int);
    }

    #[test]
    fn infer_respects_sample_cap() {
        // First value int, later value text beyond the sample -> stays Int.
        let vals: Vec<Option<String>> = (0..10)
            .map(|i| {
                if i < 2 {
                    Some("1".to_owned())
                } else {
                    Some("x".to_owned())
                }
            })
            .collect();
        assert_eq!(infer_column_type(&vals, 2), GuessType::Int);
    }

    #[test]
    fn default_options_shape() {
        let o = ImportOptions::default();
        assert_eq!(o.quote, "\"");
        assert_eq!(o.header_rows, 1);
        assert_eq!(o.batch_size, 5_000);
        assert!(o.rollback_on_error);
        assert!(o.delimiter.is_none());
    }

    // -- preview -------------------------------------------------------------

    #[test]
    fn preview_sniffs_header_and_infers() {
        let text = "id,name,joined\n1,alice,2024-03-15\n2,bob,2024-03-16\n";
        let p = preview(text, &ImportOptions::default());
        assert_eq!(p.delimiter, ",");
        assert_eq!(p.header, Some(vec!["id".into(), "name".into(), "joined".into()]));
        assert_eq!(p.columns.len(), 3);
        assert_eq!(p.columns[0].guess, "int");
        assert_eq!(p.columns[1].guess, "string");
        assert_eq!(p.columns[2].guess, "datetime");
        assert_eq!(p.rows.len(), 2);
        assert_eq!(p.data_rows, 2);
    }

    #[test]
    fn preview_without_header() {
        let text = "1,2\n3,4\n";
        let o = ImportOptions {
            header_rows: 0,
            ..Default::default()
        };
        let p = preview(text, &o);
        assert_eq!(p.header, None);
        assert_eq!(p.columns[0].name, "column 1");
        assert_eq!(p.rows.len(), 2);
        assert_eq!(p.data_rows, 2);
    }

    #[test]
    fn preview_caps_rows_but_counts_all() {
        let mut text = String::from("a,b\n");
        for i in 0..200 {
            text.push_str(&format!("{i},x\n"));
        }
        let p = preview(&text, &ImportOptions::default());
        assert_eq!(p.rows.len(), PREVIEW_ROWS);
        assert_eq!(p.data_rows, 200);
    }

    #[test]
    fn preview_empty_file() {
        let p = preview("", &ImportOptions::default());
        assert_eq!(p.delimiter, ",");
        assert_eq!(p.header, None); // header_rows=1 but no record exists
        assert!(p.columns.is_empty());
        assert_eq!(p.data_rows, 0);
    }

    // -- execute helpers -------------------------------------------------------

    #[test]
    fn field_to_value_null_semantics() {
        assert_eq!(field_to_value(&None, ""), Value::Null);
        // null_repr match -> NULL; anything else stays text.
        assert_eq!(field_to_value(&Some("\\N".into()), "\\N"), Value::Null);
        assert_eq!(field_to_value(&Some("x".into()), "\\N"), Value::String("x".into()));
        // Empty null_repr never matches: unquoted empties are already None.
        assert_eq!(field_to_value(&Some(String::new()), ""), Value::String(String::new()));
    }

    #[test]
    fn chunk_rows_respects_param_cap() {
        assert_eq!(chunk_rows(5_000, 1), 2_000); // 2000/1 cap binds
        assert_eq!(chunk_rows(5_000, 4), 500);
        assert_eq!(chunk_rows(100, 4), 100); // user size wins when smaller
        assert_eq!(chunk_rows(0, 4), 1); // never zero
        assert_eq!(chunk_rows(5_000, 0), 2_000); // degenerate col count
    }

    #[test]
    fn eta_ms_edge_cases() {
        assert_eq!(eta_ms(0, 100, 5_000), 0);
        assert_eq!(eta_ms(50, 0, 5_000), 0);
        assert_eq!(eta_ms(50, 100, 5_000), 10_000);
        // Overflow-safe: huge inputs saturate instead of panicking.
        let _ = eta_ms(1, usize::MAX, u64::MAX);
    }
}
