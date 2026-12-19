//! RFC 4180 CSV writer for result export (M3 Stage A). Hand-rolled — no new
//! crate dependency (Cargo.toml stays lean). NULL values become empty fields;
//! numbers are written at full precision; strings/arrays/objects are escaped
//! per RFC 4180 (quote + double-quote when the field contains `"`, `,`, CR or
//! LF). Line terminator is CRLF as the RFC specifies.

use std::io::{self, Write};

use serde_json::Value;

use crate::driver::types::ColumnMeta;

/// Format one JSON value as an unescaped CSV field string.
///
/// - `null` -> empty string (a NULL cell is indistinguishable from empty).
/// - bool -> `true` / `false`.
/// - number -> full-precision decimal (`to_string`, no scientific notation
///   surprises; serde_json preserves the original precision).
/// - string -> the string itself.
/// - array / object -> compact JSON (CSV has no native nested type).
fn value_to_field(value: &Value) -> String {
    match value {
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        Value::Array(_) | Value::Object(_) => value.to_string(),
    }
}

/// Write one already-formatted field, applying RFC 4180 quoting when needed.
fn write_field<W: Write>(w: &mut W, field: &str) -> io::Result<()> {
    let needs_quote = field
        .chars()
        .any(|c| c == '"' || c == ',' || c == '\r' || c == '\n');
    if !needs_quote {
        return w.write_all(field.as_bytes());
    }
    w.write_all(b"\"")?;
    for c in field.chars() {
        if c == '"' {
            w.write_all(b"\"\"")?;
        } else {
            w.write_all(c.encode_utf8(&mut [0; 4]).as_bytes())?;
        }
    }
    w.write_all(b"\"")
}

/// Write a header row + data rows as RFC 4180 CSV. Columns supply the header;
/// each row's values are formatted then escaped. Ragged rows are written with
/// whatever fields they carry (no padding). CRLF terminates every line.
pub fn write_csv<W: Write>(
    mut w: W,
    columns: &[ColumnMeta],
    rows: &[Vec<Value>],
) -> io::Result<()> {
    for (i, col) in columns.iter().enumerate() {
        if i > 0 {
            w.write_all(b",")?;
        }
        write_field(&mut w, &col.name)?;
    }
    w.write_all(b"\r\n")?;

    for row in rows {
        for (i, value) in row.iter().enumerate() {
            if i > 0 {
                w.write_all(b",")?;
            }
            let field = value_to_field(value);
            write_field(&mut w, &field)?;
        }
        w.write_all(b"\r\n")?;
    }
    Ok(())
}

/// Convenience: render the CSV into a `String` (used by tests and small exports).
/// Route through `Vec<u8>` (a universally-implemented `io::Write`) and convert
/// at the end — every byte we write is UTF-8 (column names are `String`, values
/// render from `serde_json`, so `from_utf8` cannot fail).
pub fn render_csv(columns: &[ColumnMeta], rows: &[Vec<Value>]) -> String {
    let mut buf = Vec::new();
    write_csv(&mut buf, columns, rows).expect("Vec<u8> write is infallible");
    String::from_utf8(buf).expect("CSV output is valid UTF-8")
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
            vec![json!("a,b")],         // comma -> quoted
            vec![json!("say \"hi\"")],  // quotes -> doubled + quoted
            vec![json!("line\nbreak")], // LF -> quoted
            vec![json!("cr\rhere")],    // CR -> quoted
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
        // serde_json preserves the literal precision of Number values.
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
        // Compact JSON, then RFC-escaped: {"k":1} contains quotes -> "{""k"":1}";
        // [1,2] contains a comma -> "[1,2]".
        assert_eq!(
            render_csv(&cols, &rows),
            "j\r\n\"{\"\"k\"\":1}\"\r\n\"[1,2]\"\r\n"
        );
    }

    #[test]
    fn column_names_are_escaped_too() {
        let cols = vec![col("we,ird\"name")];
        let rows = vec![vec![json!(1)]];
        // Input `we,ird"name` has a comma and a quote -> quoted, quote doubled.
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
}
