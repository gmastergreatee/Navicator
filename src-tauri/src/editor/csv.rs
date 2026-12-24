//! CSV export engine (M3 Stage A writer, extended for M7 options).
//!
//! Hand-rolled — no new crate dependency (Cargo.toml stays lean). The writer
//! understands [`CsvOptions`]: field delimiter, quote character, header row
//! on/off, NULL representation, line terminator (CRLF/LF) and output encoding
//! (UTF-8 or Windows-1252). Values arrive as `serde_json::Value` — NULL, bool,
//! number, string or compact-JSON array/object — and are formatted per
//! [`value_to_field`] then escaped per the configured quote character.
//!
//! Windows-1252 encoding is a static table (the 0x80–0x9F band plus ASCII);
//! anything unmappable becomes `?` (documented; CSV consumers expect lossy
//! degradation, not a hard failure).

use std::io::{self, Write};

use serde::Deserialize;
use serde::Serialize;
use serde_json::Value;

use crate::driver::types::ColumnMeta;

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

/// Output encoding for the CSV writer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum CsvEncoding {
    /// UTF-8 without BOM (default).
    #[default]
    Utf8,
    /// Windows-1252 (legacy code page; unmappable chars become `?`).
    Win1252,
}

/// Line terminator style.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum LineEnding {
    /// `\r\n` (RFC 4180; default).
    #[default]
    Crlf,
    /// `\n` (unix).
   Lf,
}

/// Date re-shaping applied to date/datetime-looking string fields on export.
///
/// The driver renders temporal values as ISO-8601 strings already
/// (`format_datetime` & friends), so the only re-shaping a CSV consumer can
/// want is a different textual layout. [`DateFormat::Iso`] keeps them as-is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum DateFormat {
    /// Keep the ISO-8601 rendering (default).
    #[default]
    Iso,
    /// `dd/MM/yyyy HH:mm:ss` (trailing `.fff` kept when present).
    DmySlash,
    /// `dd-MM-yyyy HH:mm:ss` (trailing `.fff` kept when present).
    DmyDash,
}

/// Full export configuration. Every field has a sane default so callers may
/// send `{}` or omit the object entirely.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct CsvOptions {
    /// Single-character field delimiter. `,` by default.
    pub delimiter: String,
    /// Single-character quote character. `"` by default.
    pub quote: String,
    /// Write the header row from column metadata.
    pub header: bool,
    /// Text written for NULL cells (empty string by default).
    pub null_repr: String,
    /// Output encoding.
    pub encoding: CsvEncoding,
    /// Line terminator.
    pub line_ending: LineEnding,
    /// Date/datetime re-shaping for ISO-looking string fields.
    pub date_format: DateFormat,
}

impl Default for CsvOptions {
    fn default() -> Self {
        Self {
            delimiter: ",".to_owned(),
            quote: "\"".to_owned(),
            header: true,
            null_repr: String::new(),
            encoding: CsvEncoding::default(),
            line_ending: LineEnding::default(),
            date_format: DateFormat::default(),
        }
    }
}

impl CsvOptions {
    /// First character of `delimiter` (empty falls back to `,`). A multi-char
    /// value keeps its first char — CSV has single-char delimiters.
    fn delim(&self) -> char {
        self.delimiter.chars().next().unwrap_or(',')
    }

    /// First character of `quote` (empty falls back to `"`).
    fn quote_char(&self) -> char {
        self.quote.chars().next().unwrap_or('"')
    }

    fn eol(&self) -> &'static [u8] {
        match self.line_ending {
            LineEnding::Crlf => b"\r\n",
            LineEnding::Lf => b"\n",
        }
    }
}

// ---------------------------------------------------------------------------
// Value formatting
// ---------------------------------------------------------------------------

/// Format one JSON value as an unescaped CSV field string, applying the
/// NULL representation and date re-shaping from `opts`.
///
/// - `null` -> [`CsvOptions::null_repr`] (empty by default).
/// - bool -> `true` / `false`.
/// - number -> full-precision decimal (`to_string`, no scientific notation
///   surprises; serde_json preserves the original precision).
/// - string -> the string itself; ISO-looking date/datetime strings are
///   re-shaped when [`DateFormat`] asks for it.
/// - array / object -> compact JSON (CSV has no native nested type).
fn value_to_field(value: &Value, opts: &CsvOptions) -> String {
    match value {
        Value::Null => opts.null_repr.clone(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => match opts.date_format {
            DateFormat::Iso => s.clone(),
            other => reformat_iso_date(s, other),
        },
        Value::Array(_) | Value::Object(_) => value.to_string(),
    }
}

/// Re-shape an ISO-8601 date/datetime string (`yyyy-MM-dd` with optional
/// `T`/space + `HH:mm[:ss[.fff]]`) into `fmt`'s layout. Anything that does not
/// parse returns the input unchanged — the option is best-effort cosmetics,
/// never a parse failure surface.
fn reformat_iso_date(s: &str, fmt: DateFormat) -> String {
    let (date_part, time_part) = match s.find(['T', ' ']) {
        Some(idx) => (&s[..idx], &s[idx + 1..]),
        None => (s, ""),
    };
    // yyyy-MM-dd shape check (positions + separators).
    let b = date_part.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' || !b[..4].iter().all(u8::is_ascii_digit)
        || !b[5..6].iter().all(u8::is_ascii_digit)
        || !b[8..].iter().all(u8::is_ascii_digit)
    {
        return s.to_owned();
    }
    let (yy, mm, dd) = (&date_part[0..4], &date_part[5..7], &date_part[8..10]);
    // Time: keep as-is when present (trailing .fff included), else omit. The
    // option set covers separator cosmetics only; no zone math.
    let time = if time_part.is_empty() {
        String::new()
    } else {
        format!(" {time_part}")
    };
    let sep = match fmt {
        DateFormat::DmySlash => '/',
        _ => '-',
    };
    format!("{dd}{sep}{mm}{sep}{yy}{time}")
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/// Write one already-formatted field, quoting when it contains the delimiter,
/// the quote character, CR or LF. Quote characters inside the field are
/// doubled (RFC 4180). Encoding is applied byte-wise at [`write_encoded`].
fn write_field<W: Write>(w: &mut W, field: &str, opts: &CsvOptions) -> io::Result<()> {
    let quote = opts.quote_char();
    let delim = opts.delim();
    let needs_quote = field
        .chars()
        .any(|c| c == quote || c == delim || c == '"' || c == '\'' || c == '\r' || c == '\n');
    if !needs_quote {
        return match opts.encoding {
            CsvEncoding::Utf8 => w.write_all(field.as_bytes()),
            CsvEncoding::Win1252 => w.write_all(&encode_win1252(field)),
        };
    }
    let mut out: Vec<u8> = Vec::with_capacity(field.len() + 2);
    out.push(quote as u8);
    for c in field.chars() {
        if c == quote {
            out.push(quote as u8);
            out.push(quote as u8);
        } else {
            match opts.encoding {
                CsvEncoding::Utf8 => {
                    let mut buf = [0u8; 4];
                    out.extend_from_slice(c.encode_utf8(&mut buf).as_bytes());
                }
                CsvEncoding::Win1252 => out.extend_from_slice(&encode_win1252_char(c)),
            }
        }
    }
    out.push(quote as u8);
    w.write_all(&out)
}

/// Encode one field (delimiter/quote/eol included by the caller) under the
/// configured encoding. UTF-8 passes through; Windows-1252 maps the table.
fn write_encoded<W: Write>(w: &mut W, text: &str, opts: &CsvOptions) -> io::Result<()> {
    match opts.encoding {
        CsvEncoding::Utf8 => w.write_all(text.as_bytes()),
        CsvEncoding::Win1252 => w.write_all(&encode_win1252(text)),
    }
}

/// Write header + rows as CSV under `opts`. Columns supply the header (when
/// enabled); each row's values are formatted then escaped. Ragged rows are
/// written with whatever fields they carry (no padding).
pub fn write_csv<W: Write>(
    mut w: W,
    columns: &[ColumnMeta],
    rows: &[Vec<Value>],
    opts: &CsvOptions,
) -> io::Result<()> {
    if opts.header {
        for (i, col) in columns.iter().enumerate() {
            if i > 0 {
                write_encoded(&mut w, &opts.delim().to_string(), opts)?;
            }
            write_field(&mut w, &col.name, opts)?;
        }
        w.write_all(opts.eol())?;
    }

    for row in rows {
        for (i, value) in row.iter().enumerate() {
            if i > 0 {
                write_encoded(&mut w, &opts.delim().to_string(), opts)?;
            }
            let field = value_to_field(value, opts);
            write_field(&mut w, &field, opts)?;
        }
        w.write_all(opts.eol())?;
    }
    Ok(())
}

/// Convenience: render the CSV into a `String` under default options (used by
/// tests and small exports).
pub fn render_csv(columns: &[ColumnMeta], rows: &[Vec<Value>]) -> String {
    render_csv_with(columns, rows, &CsvOptions::default())
}

/// Convenience: render the CSV into a `String` under explicit options.
pub fn render_csv_with(
    columns: &[ColumnMeta],
    rows: &[Vec<Value>],
    opts: &CsvOptions,
) -> String {
    let mut buf = Vec::new();
    write_csv(&mut buf, columns, rows, opts).expect("Vec<u8> write is infallible");
    String::from_utf8(buf).expect("CSV output is valid UTF-8")
}

// ---------------------------------------------------------------------------
// Windows-1252 table
// ---------------------------------------------------------------------------

/// Windows-1252 0x80–0x9F band: (code point, byte). 0x81/0x8D/0x8F/0x90/0x9D
/// are undefined in the code page and map to nothing here (-> `?`).
const CP1252_SPECIALS: &[(char, u8)] = &[
    ('\u{20AC}', 0x80), // €
    ('\u{201A}', 0x82), // ‚
    ('\u{0192}', 0x83), // ƒ
    ('\u{201E}', 0x84), // „
    ('\u{2026}', 0x85), // …
    ('\u{2020}', 0x86), // †
    ('\u{2021}', 0x87), // ‡
    ('\u{02C6}', 0x88), // ˆ
    ('\u{2030}', 0x89), // ‰
    ('\u{0160}', 0x8A), // Š
    ('\u{2039}', 0x8B), // ‹
    ('\u{0152}', 0x8C), // Œ
    ('\u{017D}', 0x8E), // Ž
    ('\u{2018}', 0x91), // '
    ('\u{2019}', 0x92), // '
    ('\u{201C}', 0x93), // "
    ('\u{201D}', 0x94), // "
    ('\u{2022}', 0x95), // •
    ('\u{2013}', 0x96), // –
    ('\u{2014}', 0x97), // —
    ('\u{02DC}', 0x98), // ˜
    ('\u{2122}', 0x99), // ™
    ('\u{0161}', 0x9A), // š
    ('\u{203A}', 0x9B), // ›
    ('\u{0153}', 0x9C), // œ
    ('\u{017E}', 0x9E), // ž
    ('\u{0178}', 0x9F), // Ÿ
];

/// Encode one char under Windows-1252. ASCII and the Latin-1 supplement
/// (0x80–0xFF outside the five undefined band positions) pass through; the
/// 0x80–0x9F specials map via [`CP1252_SPECIALS`]; anything else -> `?`.
fn encode_win1252_char(c: char) -> [u8; 1] {
    let cp = c as u32;
    if cp < 0x80 {
        return [cp as u8];
    }
    for &(ch, byte) in CP1252_SPECIALS {
        if ch == c {
            return [byte];
        }
    }
    if cp < 0x100 {
        // 0xA0–0xFF: identical to ISO-8859-1 in Windows-1252 (the band's only
        // exceptions, 0x81/0x8D/0x8F/0x90/0x9D, are below 0xA0 and unreachable
        // here because no char maps to them in CP1252_SPECIALS).
        return [cp as u8];
    }
    *b"?"
}

/// Encode a whole string under Windows-1252 (unmappable chars -> `?`).
fn encode_win1252(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len());
    for c in s.chars() {
        out.extend_from_slice(&encode_win1252_char(c));
    }
    out
}

/// Decode Windows-1252 bytes to UTF-8 (inverse of [`encode_win1252`]; a byte
/// outside the table decodes to U+FFFD). Used by the M7 import preview when
/// the user picks the Windows-1252 encoding.
pub fn decode_win1252(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len());
    for &b in bytes {
        if b < 0x80 {
            out.push(b as char);
            continue;
        }
        let ch = CP1252_SPECIALS
            .iter()
            .find(|&&(_, byte)| byte == b)
            .map(|&(ch, _)| ch);
        match ch {
            Some(ch) => out.push(ch),
            // 0x81/0x8D/0x8F/0x90/0x9D are undefined in the code page.
            None if (0x80..=0x9F).contains(&b) => out.push('\u{FFFD}'),
            // 0xA0–0xFF: Latin-1 supplement, identical to Windows-1252.
            None => out.push(char::from(b)),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn col(name: &str) -> ColumnMeta {
        ColumnMeta {
            name: name.to_owned(),
            type_tag: "NVarchar".into(),
        }
    }

    fn opts_with(f: impl Fn(&mut CsvOptions)) -> CsvOptions {
        let mut o = CsvOptions::default();
        f(&mut o);
        o
    }

    // -- default behaviour (M3 contract, unchanged) -------------------------

    #[test]
    fn header_and_plain_rows_use_crlf() {
        let cols = vec![col("a"), col("b")];
        let rows = vec![vec![json!("x"), json!(1)], vec![json!("y"), json!(2)]];
        assert_eq!(render_csv(&cols, &rows), "a,b\r\nx,1\r\ny,2\r\n");
    }

    #[test]
    fn null_becomes_empty_field() {
        let cols = vec![col("v")];
        let rows = vec![vec![Value::Null], vec![json!(0)]];
        assert_eq!(render_csv(&cols, &rows), "v\r\n\r\n0\r\n");
    }

    #[test]
    fn quoting_when_field_has_comma_quote_or_newline() {
        let cols = vec![col("v")];
        let rows = vec![
            vec![json!("a,b")],           // comma -> quoted
            vec![json!("say \"hi\"")],    // quotes -> doubled + quoted
            vec![json!("line\nbreak")],   // LF -> quoted
            vec![json!("cr\rhere")],      // CR -> quoted
        ];
        assert_eq!(
            render_csv(&cols, &rows),
            "v\r\n\"a,b\"\r\n\"say \"\"hi\"\"\"\r\n\"line\nbreak\"\r\n\"cr\rhere\"\r\n"
        );
    }

    #[test]
    fn numbers_keep_full_precision() {
        let cols = vec![col("n")];
        let rows = vec![
            vec![json!(1.5)],
            vec![json!(12345678901234.0)],
            vec![json!(-0.0001)],
        ];
        let out = render_csv(&cols, &rows);
        assert!(out.contains("1.5"), "{out}");
        assert!(out.contains("12345678901234"), "{out}");
        assert!(out.contains("-0.0001"), "{out}");
    }

    #[test]
    fn booleans_render_lowercase() {
        let cols = vec![col("b")];
        let rows = vec![vec![json!(true)], vec![json!(false)]];
        assert_eq!(render_csv(&cols, &rows), "b\r\ntrue\r\nfalse\r\n");
    }

    #[test]
    fn nested_values_render_as_compact_json() {
        let cols = vec![col("j")];
        let rows = vec![vec![json!({"k": 1})], vec![json!([1, 2])]];
        assert_eq!(
            render_csv(&cols, &rows),
            "j\r\n\"{\"\"k\"\":1}\"\r\n\"[1,2]\"\r\n"
        );
    }

    #[test]
    fn column_names_are_escaped_too() {
        let cols = vec![col("we,ird\"name")];
        let rows = vec![vec![json!(1)]];
        assert_eq!(render_csv(&cols, &rows), "\"we,ird\"\"name\"\r\n1\r\n");
    }

    #[test]
    fn empty_columns_and_rows_produce_only_crlf() {
        assert_eq!(render_csv(&[], &[]), "\r\n");
        let cols = vec![col("a")];
        assert_eq!(render_csv(&cols, &[]), "a\r\n");
    }

    #[test]
    fn ragged_rows_are_written_as_they_come() {
        let cols = vec![col("a"), col("b"), col("c")];
        let rows = vec![vec![json!(1)], vec![json!(1), json!(2), json!(3)]];
        assert_eq!(render_csv(&cols, &rows), "a,b,c\r\n1\r\n1,2,3\r\n");
    }

    #[test]
    fn unicode_fields_pass_through_and_quote_on_specials() {
        let cols = vec![col("v")];
        let rows = vec![vec![json!("héllo, wörld")], vec![json!("日本語")]];
        assert_eq!(
            render_csv(&cols, &rows),
            "v\r\n\"héllo, wörld\"\r\n日本語\r\n"
        );
    }

    // -- M7 options ----------------------------------------------------------

    #[test]
    fn semicolon_delimiter_and_no_header() {
        let cols = vec![col("a"), col("b")];
        let rows = vec![vec![json!("x"), json!(1)]];
        let opts = opts_with(|o| {
            o.delimiter = ";".into();
            o.header = false;
        });
        assert_eq!(render_csv_with(&cols, &rows, &opts), "x;1\r\n");
    }

    #[test]
    fn custom_quote_char_doubles_inside_fields() {
        let cols = vec![col("v")];
        // Field contains the quote char (') and the delimiter (,) -> quoted,
        // and every ' inside is doubled.
        let rows = vec![vec![json!("it's \"x\", ok")]];
        let opts = opts_with(|o| o.quote = "'".into());
        assert_eq!(render_csv_with(&cols, &rows, &opts), "v\r\n'it''s \"x\", ok'\r\n");
    }

    #[test]
    fn null_representation_is_written() {
        let cols = vec![col("v")];
        let rows = vec![vec![Value::Null], vec![json!(1)]];
        let opts = opts_with(|o| o.null_repr = "NULL".into());
        assert_eq!(render_csv_with(&cols, &rows, &opts), "v\r\nNULL\r\n1\r\n");
    }

    #[test]
    fn lf_line_ending() {
        let cols = vec![col("a")];
        let rows = vec![vec![json!(1)], vec![json!(2)]];
        let opts = opts_with(|o| o.line_ending = LineEnding::Lf);
        assert_eq!(render_csv_with(&cols, &rows, &opts), "a\n1\n2\n");
    }

    #[test]
    fn delimiter_is_quoted_when_inside_a_field() {
        let cols = vec![col("v")];
        let rows = vec![vec![json!("a;b")]];
        let opts = opts_with(|o| o.delimiter = ";".into());
        assert_eq!(render_csv_with(&cols, &rows, &opts), "v\r\n\"a;b\"\r\n");
    }

    #[test]
    fn win1252_encoding_maps_specials_and_replaces_unknown() {
        let cols = vec![col("v")];
        let rows = vec![vec![json!("café € — \u{1F600}")]];
        let opts = opts_with(|o| o.encoding = CsvEncoding::Win1252);
        let mut buf = Vec::new();
        write_csv(&mut buf, &cols, &rows, &opts).expect("write");
        // café -> 63 61 66 65 E9 (Latin-1 band); € -> 0x80; — -> 0x97; emoji -> '?'
        assert_eq!(
            buf,
            b"v\r\ncaf\xe9 \x80 \x97 ?\r\n".to_vec()
        );
    }

    #[test]
    fn win1252_decode_round_trips_encodable_text() {
        let s = "café € ‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ";
        let encoded = encode_win1252(s);
        assert_eq!(decode_win1252(&encoded), s);
    }

    #[test]
    fn date_reformat_dmy_slash_and_dash() {
        assert_eq!(
            reformat_iso_date("2024-03-15", DateFormat::DmySlash),
            "15/03/2024"
        );
        assert_eq!(
            reformat_iso_date("2024-03-15T10:20:30.123", DateFormat::DmySlash),
            "15/03/2024 10:20:30.123"
        );
        assert_eq!(
            reformat_iso_date("2024-03-15 10:20:30", DateFormat::DmyDash),
            "15-03-2024 10:20:30"
        );
        // Non-date strings and malformed dates pass through unchanged.
        assert_eq!(reformat_iso_date("hello", DateFormat::DmySlash), "hello");
        assert_eq!(reformat_iso_date("2024/03/15", DateFormat::DmySlash), "2024/03/15");
        assert_eq!(reformat_iso_date("2024-3-15", DateFormat::DmySlash), "2024-3-15");
        assert_eq!(reformat_iso_date("2024-03-15extra", DateFormat::DmySlash), "2024-03-15extra");
    }

    #[test]
    fn date_format_applies_to_string_values_on_export() {
        let cols = vec![col("d")];
        let rows = vec![vec![json!("2024-03-15T10:20:30")]];
        let opts = opts_with(|o| o.date_format = DateFormat::DmySlash);
        assert_eq!(
            render_csv_with(&cols, &rows, &opts),
            "d\r\n15/03/2024 10:20:30\r\n"
        );
    }

    #[test]
    fn empty_option_strings_fall_back_to_defaults() {
        let cols = vec![col("a,b")];
        let rows = vec![vec![json!("x\"y")]];
        let opts = opts_with(|o| {
            o.delimiter = String::new(); // -> ','
            o.quote = String::new(); // -> '"'
        });
        assert_eq!(render_csv_with(&cols, &rows, &opts), "\"a,b\"\r\n\"x\"\"y\"\r\n");
    }

    #[test]
    fn multi_char_delimiter_keeps_first_char() {
        let cols = vec![col("v")];
        let rows = vec![vec![json!("a;b")]];
        let opts = opts_with(|o| o.delimiter = "::".into()); // -> ':'
        assert_eq!(render_csv_with(&cols, &rows, &opts), "v\r\na;b\r\n");
    }
}
