# M4 — CRUD data grid

**Status:** 🚧 in progress · **Depends on:** M2, M3 (shared grid component) · **Blocks:** —

## Goal

Open any table and edit it like Navicat's grid — but with explicit diff
review and conflict-safe saves.

## Tasks

1. **Data fetch:** paged `SELECT *` with deterministic `ORDER BY` (PK;
   fallback: all columns + warning when no PK). Include edit metadata: PK
   columns, nullability, defaults, computed flags, identity.
2. **Edit buffer:** dirty-cell tracking keyed by (row token, column);
   visual dirty indicators; per-cell undo; cell edit = double-click or
   typing (focus model like a spreadsheet).
3. **Diff preview:** before save, show a review dialog listing pending
   changes (table, row, column, old → new) with per-change toggle; commit or
   discard.
4. **Transactional save:**
   - `UPDATE [sch].[tbl] SET … WHERE <pk> AND <all original column values>`
     → 0 rows affected = conflict → surface the conflicting row, offer
     reload/retry/force.
   - Inserts: `INSERT` with untouched columns defaulted; identity via
     `SCOPE_IDENTITY()`; new rows flagged visually until saved.
   - Deletes: `DELETE WHERE <pk>`; deleted rows shown struck-through until
     saved.
   - All in one transaction per save action.
5. **Type-aware editors:** date picker for date/time types, boolean toggle
   for bit, numeric input for money/decimal (precision preserved), null via
   explicit null button (not empty string), NVARCHAR(MAX) editor dialog.
6. **Read-only auto-detection:** views, computed columns, no-PK tables →
   read-only or full-column-WHERE mode with a clear banner.
7. **Row navigation:** page controls, jump-to-row, filter/sort on loaded
   page (server-side sort on demand).

## Acceptance criteria

- Edit 50 rows across int/nvarchar/datetime2/bit/money/NULL/uniqueidentifier,
  save, and verify identical data in SSMS/azuredatastudio.
- Conflict detection: modify a row in another session → save reports the
  conflict instead of silently overwriting.
- Insert + delete in the same save session works; identity columns handled.
- No-PK table opens with a warning and full-column WHERE safety.

## Notes

- This is the "beat Navicat" milestone: the diff-review step is something
  Navicat lacks and prevents silent data loss.
- The edit buffer is the hardest state in the app — keep it in a dedicated
  store (Zustand slice) with thorough unit tests (adversarial cases: empty
  edits, duplicate keys, rapid save/save races).