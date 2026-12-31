# Documentation

Start here. Everything is split into small, focused files.

## Planning

- [Roadmap](roadmap.md) — milestone overview and status
  - [M0 — Driver spike](roadmap/m0-driver-spike.md)
  - [M1 — App shell & connection manager](roadmap/m1-app-shell.md)
  - [M2 — Schema browser](roadmap/m2-schema-browser.md)
  - [M3 — SQL editor & results grid](roadmap/m3-sql-editor.md)
  - [M4 — CRUD data grid](roadmap/m4-crud-grid.md)
  - [M5 — Panel docking & modular UI](roadmap/m5-panel-docking.md)
  - [M6 — ER diagrams](roadmap/m6-er-diagrams.md)
  - [M7 — Import & export](roadmap/m7-import-export.md)
  - [M8 — History, snippets & query log](roadmap/m8-history-snippets.md)
  - [M9 — Packaging & release](roadmap/m9-release.md)
- [Post-v1 performance pass](post-v1/performance.md) — super-speed
  optimization backlog after v1.0 ships (noted 2026-12-20)
- [SSMS migration exercise](post-v1/ssms-migration.md) — parity findings
  (rows-affected, registry focus, split drag, resize clamp) and fixes
- [Feature inventory](features/navicat-feature-inventory.md) — every known
  Navicat feature, mapped to v1 / v1.x / out of scope
- [v1 scope](features/v1-scope.md) — implementation approach per v1 feature
- [Keybinding system](features/keybinding-system.md) — Helix-style chord idea
  (note only; revisit at M3)

## Design & architecture

- [Architecture](architecture.md) — stack, process model, commands, storage,
  security, extensibility
- [UI design](ui-design.md) — design language, theming, customization,
  accessibility, and how it differentiates from Navicat

## Audits & research

- [GUI audit](gui-audit.md) — visual verification log for the v1.0 release
  build (the consolidated issue list this pass is working through)
- [Visual audit](visual-audit.md) — CDP-driven screenshot pass over the
  v1.0.0 build (2026-12-23)
- [M0 spike results](spike-results.md) — tiberius 0.13 driver spike verdict
  (PASS, 12 checks)
- [OSS DB client research](research/oss-db-clients.md) — how real clients
  handle multi-statement scripts, result tabs, messages, shortcuts (grounds
  the M3 editor design)
- [Screenshot gallery](gallery.md) — every captured screenshot with captions
- [Internet retry log](internet-retry-log.md) — failed network operations and
  their resolution status

## User docs & releases

- [User guide](user-guide.md) — getting started, connections, editor, grid,
  import/export, history/snippets/query log, shortcuts, troubleshooting
- [Changelog](../CHANGELOG.md) — release history
- [Release signing](release-signing.md) — updater keys & Authenticode process
