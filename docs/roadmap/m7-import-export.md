# M7 — Import & export

**Status:** ⬜ planned · **Depends on:** M3 (results grid), M4 (insert path) · **Blocks:** —

## Goal

CSV export from any result set; CSV → table import wizard with mapping and
progress.

## Tasks

### Export (from results grid)

1. Streaming CSV writer in Rust: reads result set in chunks, writes to the
   chosen path via Tauri save dialog.
2. Options dialog: delimiter (`,`/`;`/tab/custom), quote character, header
   on/off, encoding (UTF-8 default, Windows-1252 option), date format, NULL
   representation.
3. Per-result-set export button; "export all result sets" for multi-set
   queries.

### Import (CSV → table wizard)

1. **Step 1 — file:** Tauri open dialog; parse header; preview first 50 rows
   with detected types; detect delimiter/quote automatically (sniffing),
   user-overridable.
2. **Step 2 — mapping:** map CSV columns → table columns (auto-map by name,
   case-insensitive); per-column type override; skip-columns option;
   skip-N-header-rows option; preview of the first mapped insert.
3. **Step 3 — execute:** chunked parameterized inserts (default 5,000 rows
   per batch) in a transaction (rollback-on-error option); progress events
   (rows done / total, ETA); cancel button.
4. **Post-import:** report inserted/failed rows; open the table in the grid.

## Acceptance criteria

- 1M-row CSV export completes within minutes; streamed (bounded memory).
- Round-trip fidelity: export → import into a fresh table preserves values
  for int, decimal, nvarchar (with quotes/commas/newlines), datetime2, bit,
  NULL, uniqueidentifier.
- Import of 1M rows < 5 min (per architecture targets); cancel works
  mid-import.
- Malformed CSV (ragged rows, bad encoding, BOM) handled with clear errors,
  not crashes.

## Notes

- The M0 spike's bulk-insert finding determines the insert path; this
  milestone consumes it.
- CSV parsing/writing is where edge cases live — the adversarial test pass
  for this milestone is mandatory (empty file, header-only, CRLF vs LF,
  embedded quotes, mixed encodings, huge single line).
