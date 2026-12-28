# Changelog

All notable changes to Navicator are documented here. The project adheres to
semantic versioning.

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
