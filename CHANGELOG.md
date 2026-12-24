# Changelog

All notable changes to Navicator are documented here. The project adheres to
semantic versioning.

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
