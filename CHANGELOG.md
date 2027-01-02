# Changelog

All notable changes to Navicator are documented here. The project adheres to
semantic versioning.

## [1.1.1] — 2027-01-02

The v1.1 "professional grade" roadmap batches 01–04 (issues #2–#20): SSMS
editor/execution parity (R1.1–R1.8), the one-stop query-optimization suite
(R2.1–R2.10), the SSMS migration exercise (F1–F5 parity fixes) and the
super-speed performance pass (`docs/post-v1/performance.md`), plus two audit
fix rounds (#62–#67, #70–#72). No breaking changes; all 1.1.0 features
unchanged.

### Added

- **Schema-qualified IntelliSense (R1.1)** — completing `db.`, `db.schema.` or
  `db.schema.table.` narrows suggestions to that database/schema/table: the
  backend tags schemas and objects with their owner, the frontend resolves the
  dotted path (no extra round-trips).
- **Local lexical analysis (R1.2)** — the SQL editor underlines unterminated
  strings, brackets and block comments while typing (200 ms debounce), with
  squiggles on the offending ranges.
- **Template Explorer (R1.3)** — an SSMS-style, categorized template tree
  (View > Template Explorer, command palette "Open templates"): 15 built-in
  starter templates seed idempotently into the snippets store; user templates
  insert at the editor caret and are managed in the same panel.
- **Output modes (R1.4)** — an SSMS-style "Results to Grid/Text/File" toggle
  in the results tab strip, persisted per connection: Text renders aligned
  result rows (NULL ghosts, 10,000-row cap with a truncation notice) into the
  Messages log; File writes each result set straight to
  `<app data>/results/<timestamp>-set<N>.csv` (unique names on same-second
  collisions) and logs the paths. Switching modes replaces the previous
  output; Clear results wipes both buffers.
- **Plan hotkeys (R1.5)** — Ctrl+M (include actual execution plan) and Ctrl+L
  (include estimated plan) delegate to the execution-plan viewer.
- **Client statistics (R1.6)** — Ctrl+Alt+Z streams SET STATISTICS IO/TIME
  counters for the last batch into the Messages pane.
- **Query bookmarks (R1.7)** — named save/restore of query text + connection
  from the tab menu and command palette; restore reopens and runs the query.
- **Tools > Options defaults (R1.8)** — editor word wrap / auto list
  completion, grid identity column and results output mode, persisted per
  connection.
- **Execution plan viewer (R2.1)** — dock panel rendering SHOWPLAN_XML as a
  normalized operator tree with cost/row estimates; actual plans from runs.
- **Live execution statistics (R2.2)** — rows-in-flight overlay during
  execution in the plan viewer.
- **Plan baselines & comparison (R2.3)** — save a plan, diff two plans, flag
  regressions.
- **Query Store panel (R2.4)** — top resource queries, regressions, forced
  plans, enable/disable behind a confirm.
- **Index management (R2.5)** — per-table index list with usage stats;
  create/edit/rebuild/reorganize/drop with fillfactor.
- **Statistics management (R2.6)** — list/create/update/drop statistics per
  table column.
- **Database tuning advisor (R2.7)** — missing-index DMV suggestions with an
  apply-suggestion workflow.
- **Active session monitor (R2.8)** — sp_whoisactive-style list (session,
  blocking chain, wait type, status), client-side filters mirroring the
  backend helpers, blocked-only toggle, KILL behind a confirm.
- **SET STATISTICS IO/TIME capture (R2.9)** — per-connection toolbar toggle
  (persisted) captures statistics for executed batches; the Messages tab
  renders structured io/time lines per outcome.
- **Slow-query panel (R2.10)** — top-N plan-cache statements by total elapsed
  (server-scoped, top-N clamped 1–500), one row per distinct statement,
  drill-down into the statement's cached plan in the plan viewer.

### Fixed

- **DML row counts (F1)** — SSMS-style "(N rows affected)" totals for DML
  batches via a counted `sp_executesql` path; only `@stmt` is bound so
  batch-first DDL (CREATE PROC/VIEW/TRIGGER) keeps working, and batches
  mentioning `#temp` tables stay on the count-blind path (nested batches do
  not keep temp tables alive across calls).
- **Split panes** — results-pane split drag direction was inverted; the
  results pane is clamped to the workspace height and the splitter handle
  stays grabbable while the pane is maximized; splitter grab targets widened
  (4px→7px bars, 5px→8px handles).
- **Workspace** — the registry/favorites follow editor focus (F2/F3); the
  leftover "sidebar" concept is gone (connections list is a plain dock
  panel) and welcome hints say "Connections panel".
- **Query Store on Express (#62)** — the four catalog queries are serialized
  to avoid named-pipe exhaustion.
- **Tuning/Stats tables (#63)** — rows no longer stretch into empty bands.
- **Tuning advisor (#66)** — the Statement column is relabeled Object (it
  holds a qualified name, not SQL text); row keys include the INCLUDE list so
  distinct suggestions never collide.
- **Session monitor (#70)** — `sys.dm_exec_sessions` column is
  `is_user_process`, not `is_user_connection`.
- **Slow queries (#71)** — `query_hash` travels as a lowercase 16-char hex
  string end-to-end; the previous i64 wire lost high-bit hashes through JS
  float64.
- **Slow queries (#72)** — the list dedupes by `query_hash` (one row per
  statement — its heaviest cached plan — before the TOP (N) rank); frontend
  rows are keyed `hash:index` so duplicate hashes never collide as React
  keys.
- **Slow queries filter** — a copied `0x…`-prefixed hash matches the
  displayed format (leading `0x` stripped before comparing).

### Performance

- **Scroll & motion** — new frame scheduler and lerped scroll animator
  utilities (motion-gated); grid scroll handlers coalesced into one rAF
  window update (latest wins); grid jumps (PageUp/PageDown/Ctrl+Home,
  go-to-row) animate smoothly instead of snapping.
- **Rendering** — grid rows memoized (`ResultRow`/`CrudRow`) with stable
  handler bundles; render counters exposed for tests and benches.
- **Editor** — Monaco per-scroll-tick view-state writes coalesced into one
  frame (per-panel overlay restore stays synchronous and exact).
- **Rust** — binary-cell hex encoding uses a static lookup table instead of
  a per-byte `format!` allocation (dominates large BLOB columns); criterion
  microbench added (`cargo bench`).

### Tests & tooling

- 100k-row GUI scroll test with real CDP input (frame-budget assertions,
  screenshot evidence) — `scripts/perf-100k.mjs`.
- Vitest render benches for the grid (`src/editor/grid-render.bench.tsx`).

### Docs

- Post-v1 performance pass and SSMS migration exercise write-ups with
  verification evidence; squarish-style visual audit screenshots.
- Roadmap batch progress table (batches 01–04 done) and the verification
  screenshot gallery (`docs/gallery.md`) wired for R2.1–R2.10 and the
  audit fixes.

## [1.1.0] — 2026-12-28

Maintenance release: ~150 GUI/audit fixes from four audit rounds (#100–#191),
React Compiler effect cleanups, and restored CI/release workflows. No breaking
changes; all v1 features unchanged.

### Fixed

- **Keyboard & overlays** — Escape closes only the topmost overlay; Ctrl+W /
  Ctrl+S work on grid tabs and no longer fire behind modal overlays; Alt+letter
  opens the matching top menu from any focus position; focus returns to the
  grid after keyboard-driven editor closes; arrow-key focus navigation across
  connection rows (roving tabIndex).
- **Grid** — real disabled edge states on pager buttons; undo (Ctrl+Z) reverts
  committed cell edits; Edit>Paste works on grid tabs; filter match counts in
  the pager range; phantom-change and dirty-dot feedback; column widths persist
  under the correct table scope; PageUp/PageDown/Ctrl+Home navigation;
  'Copy all rows' includes the header row.
- **Dock & layout** — New query / panel re-creation after close (menu, palette
  and dockActivateType no longer dead-end); dockBack re-attaches floating
  panels; custom split sizes survive boot; StrictMode double-mount no longer
  clobbers the restored session; empty-dock hint + panel picker for custom
  layouts; VS-style auto-hide for the connections panel.
- **Tree** — expand-all walks expanded parents' cached subtrees; tree-row hover
  no longer changes row height; actions reveal on focus; caret aria-expanded.
- **Sessions & results** — dead pooled sessions are detected and re-bootstrapped
  on window re-focus; rerun from history/query-log surfaces the editor tab;
  export buttons disable while an export is in flight; load errors get Retry;
  NOT NULL save errors list every empty required cell at once.
- **Connection manager** — unsaved/engine-fallback warnings; delete failures
  surface under the row; Enter saves the scheme via a real form submit.
- **i18n** — dock panel titles, Welcome palette button label and hints,
  HistoryPanel/QueryLogPanel/Tree copied feedback, and import-wizard report
  lines all come from the i18n catalog.
- **A11y & polish** — NodeDetail is dismissible (close button + Escape);
  inspector detail survives narrow dock slots; grid columnheaders with
  aria-sort; armed snippet delete announces its confirm label; import wizard
  scrolls as one body region with pinned header/footer; fixed-viewport shell
  stops whole-window wheel chaining; Window>Close window actually destroys.

### Changed

- Restored CI (typecheck/lint/vitest + cargo test/clippy) and release workflows
  (Windows + Linux bundles via tauri-action v1, portable zip, SHA256SUMS) that
  were accidentally deleted during the newline audit; upgraded tauri-action to
  v1 so concurrent `latest.json` uploads merge instead of overwrite.
- React Compiler effect hygiene across the app (render-time resets, justified
  latest-value mirrors); full test suite now 1823 tests.

### Packaging

- Windows: NSIS `Navicator_1.1.0_x64-setup.exe` and MSI
  `Navicator_1.1.0_x64_en-US.msi` (built locally, signed updater artifacts).
- Linux: deb/appimage built by the release workflow on tag push.

## [1.0.0] — 2026-12-23

First stable release.

### Added

- **Connection manager** — SQL Server connections (SQL auth), save/test,
  passwords kept in the OS keyring (SecretStore), optional bundled SQLite.
- **Schema browser** — lazy-loaded tree of databases, schemas, tables, views,
  procedures, columns, keys and foreign keys; node inspector with generated
  DDL; per-node refresh and copy actions.
- **SQL editor** — Monaco-backed T-SQL editor with autocomplete, multi-batch
  execution, per-statement result tabs, live progress and cancel, CSV export.
- **Editable data grid** — CRUD editing with review-before-save, explicit NULL
  semantics, identity-column markers, fast paging.
- **ER diagram** — live schema diagram of the selected database; jump from any
  table to its data grid.
- **Import & export** — three-step CSV import wizard (delimiter/encoding/quote
  configuration, name-based column auto-mapping, transactional batched import);
  CSV export from any result set.
- **History, snippets & query log** — persistent query history with re-run,
  personal snippet library with JSON import/export, and an in-memory query log
  of every statement with categories, filters and captured result snapshots.
- **Command palette** — Ctrl+K / Ctrl+P for every action in the app.
- **Modular layout** — Blender-style docked panels, three built-in layout
  modes with per-mode arrangements, float/mirror/close controls.
- **Theming & motion** — base themes × dark/light, accent colors, density, and
  a global motion setting (Off / Normal / Extra Cool / Party time).
- **Packaging & updates** — Windows NSIS/MSI installers, portable zip, and
  auto-update from GitHub Releases (signed `latest.json` feed).
