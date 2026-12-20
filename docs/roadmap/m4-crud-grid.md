# M4 — CRUD data grid

**Status:** 🚧 in progress · **Depends on:** M2, M3 (shared grid component) · **Blocks:** —

## Goal

Open any table and edit it like Navicat's grid — but with explicit diff
review and conflict-safe saves.

## Stage plan (A–F)

Backend-first, mirroring M3's stage discipline; every stage lands with full
tests + an adversarial pass, committed and pushed.

- **Stage A — backend grid read (`table_open`)** *(tasks 1, 6-backend)*
  Wire types `GridColumn`/`GridMeta`/`GridPage`/`GridOpen`; `Session::grid_open`
  default (Config error) + MSSQL override: edit metadata from
  `sys.columns` / `sys.indexes` / `sys.index_columns` /
  `sys.default_constraints` / `sys.computed_columns` (identity, nullability,
  defaults, computed flags, read-only reason for views and no-PK targets);
  paged `SELECT *` with PK `ORDER BY`, no-PK fallback ordering all columns +
  warning; `table_open` command in the `completion_context` pattern (storage
  lock → pool open → session method → timeout discards the connection).
- **Stage B — backend save (`table_save`)** *(task 4)*
  `Session::grid_save` default + MSSQL override: one transaction per save
  action; UPDATE with original-value WHERE (0 rows affected = conflict
  payload), INSERT with untouched columns defaulted + `SCOPE_IDENTITY()`,
  DELETE by PK; `table_save` command; conflict/retry semantics tested.
  Identity semantics (probed live on SQL Server 2025 Express): updating an
  identity value via UPDATE is rejected by the server (Msg 8102 "Cannot
  update identity column", even under `SET IDENTITY_INSERT ON`), so a changed
  identity cell surfaces that server error verbatim; INSERT with an explicit
  identity value requires `SET IDENTITY_INSERT [sch].[tbl] ON` … `OFF`
  (session-scoped, not rolled back — send OFF even when the insert errors;
  Msg 544 otherwise).
- **Stage C — frontend store + grid tab** *(tasks 1–2, frontend)*
  api.ts wrappers (`tableOpen`/`tableSave`); dedicated Zustand edit-buffer
  store (dirty cells keyed by (row token, column), per-cell undo); CRUD grid
  built on the shared ResultGrid windowing; Tree double-click on a table
  opens a grid tab in the workspace.
- **Stage D — editing UX** *(tasks 2, 5)*
  Type-aware cell editors (date picker, bit toggle, precision-preserving
  numeric, explicit null button, NVARCHAR(MAX) dialog); dirty indicators;
  insert/delete rows flagged and struck-through until saved; spreadsheet-like
  focus model.
  Identity columns (live-verified against Navicat Premium 18): the column
  header carries a distinct icon and cell values render normally; Navicat
  allows identity cells to be edited by default and surfaces the server's
  Msg 8102 verbatim on save. Navicator instead keeps identity cells read-only
  by default with a silent no-op on edit attempts (no custom wording), plus an
  "Allow identity editing" toggle (table-tab context menu, persisted per
  table) that enables editing; when enabled, changed identity values are sent
  in the UPDATE and server errors surface verbatim.
- **Stage E — diff review + save flow** *(tasks 3, 6 frontend)*
  Review dialog listing pending changes with per-change toggles, commit or
  discard; conflict surfacing (reload / retry / force); read-only banners for
  views, computed columns and no-PK targets.
- **Stage F — navigation + close-out** *(task 7)*
  Page controls, jump-to-row, filter/sort on the loaded page (server-side sort
  on demand); menu/palette/status integration; docs close-out; live visual
  verification against SQL Express with gallery screenshots.

Task → stage map: 1→A,C · 2→C,D · 3→E · 4→B,E · 5→D · 6→A,E · 7→F.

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
   - Identity: a changed identity value in UPDATE draws server Msg 8102
     verbatim (no IDENTITY_INSERT workaround exists for UPDATE); an explicit
     identity value in INSERT is wrapped in `SET IDENTITY_INSERT ON/OFF`.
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
- Insert + delete in the same save session works; identity columns handled
  (read-only by default, toggle enables editing, server errors verbatim).
- No-PK table opens with a warning and full-column WHERE safety.

## Notes

- This is the "beat Navicat" milestone: the diff-review step is something
  Navicat lacks and prevents silent data loss.
- The edit buffer is the hardest state in the app — keep it in a dedicated
  store (Zustand slice) with thorough unit tests (adversarial cases: empty
  edits, duplicate keys, rapid save/save races).