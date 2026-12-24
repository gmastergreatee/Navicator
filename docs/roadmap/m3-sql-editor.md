# M3 — SQL editor & results grid

**Status:** ✅ complete — Stage A (backend: GO batch splitter, execution runner, result store, CSV export, tiberius tracing capture, Tauri commands) done 2026-12-19; Stage B (backend `completion_context` autocomplete metadata command + `Session::completion_context` trait method) done 2026-12-19; Stage C (frontend: api.ts M3 wrappers, Monaco integration — T-SQL monarch grammar, theme bridge, worker wiring, SqlEditor wrapper — and the tab workspace with SQLite-backed autosave/restore) done 2026-12-19; Stage D (frontend: run-state store, virtualized result grid, results pane with per-statement "Result N" tabs + Messages synthesis, CSV export via native save dialog, Run/Cancel controls with live progress) done 2026-12-19; Stage E (frontend: context-aware autocomplete provider over cached schema metadata — introducer/dot narrowing, alias resolution, keyword degradation on backend errors; signature help for ~50 built-ins; `sql-formatter` wrapper on the `transactsql` dialect) done 2026-12-20; Stage F (statement-at-caret: recorded batch line-spans + containment filter in the runner; editor-scoped shortcuts Ctrl+Enter/Ctrl+Alt+Enter/Ctrl+S/Ctrl+W/Ctrl+Shift+F; registry-gated actions shared by menu bar, palette and shortcuts; Edit-menu editing commands with clipboard EOL normalisation; palette editor entries; status-bar run summary) done 2026-12-20 · **Depends on:** M2 · **Blocks:** M4, M8

## Goal

The core loop — and the product's centerpiece: a premium T-SQL editing and
querying experience per [ui-design.md](../ui-design.md) ("The premium editor
experience"): write T-SQL with full IntelliSense, run it, see rich results —
tabs, formatting, execution plans, pagination, export.

## Tasks

1. **Editor pane:** Monaco wrapper (lazy-loaded) implementing the "Editor
   core" spec in [ui-design.md](../ui-design.md): T-SQL monarch highlighting,
   context-aware IntelliSense provider, signature help, multi-cursor, vim mode
   option. Multi-tab workspace (each tab: editor + its own session state);
   tab auto-save/restore of text, cursor, selection, and scroll via SQLite.
2. **Execution:** run all / run selection / statement-at-caret (Ctrl+Enter,
   Ctrl+Alt+Enter); split script on `GO` lines; execute sequentially; collect
   all result sets into per-statement result tabs; per-batch error reporting
   with message + batch index; mid-flight cancellation; progress pill with
   elapsed time; explain/execution-plan view (Advanced mode).
3. **Results grid:** virtualized table per the "Results grid" spec in
   [ui-design.md](../ui-design.md): column resize/reorder/sort/hide/pin,
   distinct null rendering, type-aware cell styling, copy as CSV/TSV/JSON/
   Markdown/SQL INSERT, paste-from-clipboard, aggregation bar, row-details
   side panel. **Export CSV** from any result set (streams through the Rust
   CSV writer).
4. **Pagination:** backend holds result sets; `query_page` fetches ranges;
   default cap 10,000 rows loaded with "load more"; large-result UX informed
   by the M0 fetch spike.
5. **Autocomplete:** Monaco completion provider over cached schema metadata
   (tables, columns, functions, T-SQL keywords); context-aware (after `FROM`
   suggest tables, after `JOIN`/`.` suggest columns of that alias/table where
   inferable).
6. **Formatting:** T-SQL formatter — `sql-formatter` baseline (dialect id is
   `transactsql`, not "mssql"); evaluate `prettier-plugin-sql-cst` for
   complex-T-SQL correctness later. Format selection / document / on-paste
   settings. *(Wrapper shipped in Stage E; selection/document scope shipped in
   Stage F — Format selection via menu/palette, Format document via
   Ctrl+Shift+F.)*
7. **Timing & status:** per-statement duration in the status bar; row counts.
8. **Keyboard:** smart run (Ctrl+Enter — selection wins, else statement-at-
   caret), run all (Ctrl+Alt+Enter), save tab (Ctrl+S), close tab (Ctrl+W),
   toggle comment (Ctrl+/, Monaco default), format document (Ctrl+Shift+F) —
   all documented in-app and reachable from the command palette. The global
   palette opens on Ctrl/⌘+K **and** Ctrl/⌘+P (no editor-scoped command claims
   either, so they fire regardless of focus).

## Acceptance criteria

- Multi-result-set scripts render as separate result tabs with messages.
- 100k-row query: first page < 3 s, paging < 300 ms, smooth scroll.
- Autocomplete completes schema objects accurately (tested against a real DB).
- Errors (syntax, permission, timeout) surface clearly without losing the
  typed SQL; cancellation works mid-query.
- Tab state (text/cursor/selection) survives window close and reopen.

## Notes

- Keep execution state in Rust per session; the frontend never re-parses SQL
  for correctness, only for highlighting/completion.
- **Execution model (M0-verified, see [spike-results.md](../spike-results.md)):**
  send ad-hoc editor SQL as **plain batches** (`simple_query` path), not as
  `sp_executesql`-style RPCs — local `#temp` tables created inside an RPC are
  dropped when the call returns, while plain-batch temp tables are
  session-scoped and survive (SSMS parity). Result sets from one batch arrive
  sequentially (no MARS knob); drain them in order, never assume concurrent
  open sets on one connection.
- **Query timeout policy:** make the per-connection command timeout
  configurable (default generous/off — `command_timeout(None)` is valid);
  on timeout the connection is out of sync mid-response, so **discard the
  pooled connection**, never reuse it. Keep a separate connect-phase bound.
- **Keyset pagination:** emit `OFFSET 0 ROWS FETCH NEXT @p ROWS ONLY` —
  a parameterized `FETCH` without an `OFFSET` clause fails (error 153).
- The results grid component is shared with M4's CRUD grid — build it well
  (staged edits + diff-review land in M4; M3 ships read-only + copy/export).
- **Visual acceptance pass:** stages A–F were gated programmatically only
  (Rust/vitest/tsc/build). Before M4 close-out the milestone gets a live-app
  visual pass against the local SQL Express instance: multi-batch run with
  result tabs + messages, autocomplete against real schema, tab state across
  window restart, cancel and error UX — plus a screenshot for the gallery.
- **Visual acceptance results (2026-12-20):** pass completed live. Multi-batch
  run-all produced per-statement result tabs and a messages transcript with
  per-batch row counts; execution continued past a failing batch (error 208);
  cancel flipped Run↔Cancel mid-run and marked the in-flight batch "Cancelled"
  in Messages; the status bar summarized batches/rows/duration; autocomplete
  completed against live schema metadata; CSV export wrote via the native save
  dialog. Editor tab and document content survived an app restart (persistence
  verified). Screenshot: [m3-sql-editor.png](../screenshots/m3-sql-editor.png),
  also the third README hero shot.
