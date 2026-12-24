# M4 — CRUD data grid

**Status:** ✅ done 2026-12-22 · **Depends on:** M2, M3 (shared grid component) · **Blocks:** —

## Goal

Open any table and edit it like Navicat's grid — but with explicit diff
review and conflict-safe saves.

## Progress

- **Stage A — backend grid read** ✅ done 2026-12-20 (`77274d3`): wire types,
  `Session::grid_open` + MSSQL override (catalog metadata, paged PK-ordered
  SELECT, no-PK fallback + warning), `table_open` command. Live test passes.
- **Stage B — backend save** ✅ done 2026-12-20 (`84fb954`): `Session::grid_save`
  + MSSQL override (one mega-batch per save: conflicts/ids table vars, DML with
  `IF @@ROWCOUNT = 0` conflict capture, `SCOPE_IDENTITY()`, CATCH rollback +
  defensive `IDENTITY_INSERT OFF`); `table_save` command. 215/215 Rust tests +
  live round-trip S1–S9 pass.
- **Stage C — frontend store + grid tab** ✅ done 2026-12-20/21
  (`8a068b2`→`3cd2887`): api.ts `tableOpen`/`tableSave`; discriminated-union
  workspace hosting grid tabs with per-kind icons; custom observable
  edit-buffer store (dirty cells keyed by row token + column, per-cell undo
  stack); CRUD grid on the shared ResultGrid windowing; Tree double-click opens
  grid tabs; results-pane gating. 801 frontend tests pass.
- **Stage D — editing UX** ✅ done 2026-12-21/22:
  - **D1 identity toggle** ✅ done 2026-12-21 (`7d68ba5`): per-table
    "Allow identity editing" context-menu toggle persisted in settings;
    identity cells read-only by default with silent no-op; distinct hash
    header icon.
  - **D2 type-aware editors** ✅ done 2026-12-22 (`124473c`): bit checkbox
    (immediate boolean commit), native date picker (ISO lossless, complete-value
    commit), long-value modal dialog (NVARCHAR/TEXT/XML/JSON + every `(max)`),
    explicit NULL button on nullable columns, precision-preserving numeric
    (verbatim strings, no float round-trip). 823 frontend tests pass.
  - **D3 spreadsheet focus model** ✅ done 2026-12-22: printable key starts an
    edit seeded with that character (replaces content; gated columns a silent
    no-op), Tab/Shift+Tab move the selection cell by cell in row-major order
    across existing + insert rows (clamped at both ends), insert rows get a
    distinct accent-bar flag. 843 frontend tests pass.
- **Stage E — diff review + save flow** ✅ done 2026-12-22 (`2e2756d`): Save
  opens a review dialog listing every pending change (row key + old → new)
  with per-change toggles; commit saves the checked subset and removes only
  those changes from the buffer (unchecked edits survive for the next save);
  conflict banner carries Retry (re-send as-is) and Force (key-only WHERE,
  overwrites conflicting rows). Read-only banners for views / no-PK targets
  and computed/identity gating already in place since C/D. 852 frontend tests
  pass.
- **Stage F — navigation + close-out** ✅ done 2026-12-22: server-side sort
  (header cycle none→asc→desc, `GridSort` wire type, case-insensitive catalog
  resolution, verbatim errors + Retry), page controls (first/prev/next/last +
  range + jump-to-row via `ensurePage`), client-side filter over loaded rows,
  focusable grid container (`tabIndex={0}`, focus on cell select), View-menu +
  palette entries gated on a live grid doc. 874 frontend tests + 216 Rust
  tests pass; tsc clean; vite build ✓.

**v1 framing:** M4 shipped 2026-12-22 with all stages A–F live-verified.
Remaining known risks: Linux artifact verification needs CI (no unix host);
M5 docking split/composite semantics still open.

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
- **Stage F — navigation + close-out** *(task 7)* ✅ DONE
  - Server-side sort: header buttons cycle none → asc → desc; `GridSort
    {column, direction}` wire type; backend `resolve_grid_sort` matches
    case-insensitively against the catalog, denies unsortable types, errors
    surface verbatim via the load-error banner (Retry re-runs the same
    request). Keyed tables keep their edit buffer across sorts; heaps clear
    edits/deletes/inserts (position tokens shift).
  - Page controls: first/prev/next/last + "X–Y of Z" range from `totalRows`,
    jump-to-row (1-based, clamped) fetching the target page via `ensurePage`.
  - Client-side filter over the LOADED rows (case-insensitive contains, any
    column; insert rows included; compacts the virtualized render list).
  - Keyboard: grid container is `tabIndex={0}`; cell select moves focus to it.
  - Menu (View → Go to Row / Filter Grid) and palette entries, both gated on
    a live grid document; they dispatch window events the mounted grid listens
    for.
  - Live visual verification against SQL Express + gallery screenshots:
    DONE 2026-12-22 — full end-to-end pass on FeeHeadGroupItem (SQL Express):
    filter "99" narrowed rows, sort cycle none→asc→desc verified with server
    reorder (NULLs first ascending), pager range, jump-to-row, Tab row-major
    focus. Found and fixed two live bugs (commit `2cef76b`): the MenuBar
    sections memo didn't depend on the grid store (View → Go to Row/Filter
    Grid stuck disabled after mount) and `runCommand` stole focus from the
    grid input focused by nv-grid-* events. Regression tests added; live
    re-verified after the fix. Gallery: `docs/screenshots/m4-grid-sort.png`.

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
