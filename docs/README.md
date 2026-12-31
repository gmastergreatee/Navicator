# Documentation

Start here. Everything is split into small, focused files.

## Planning

- [Roadmap](roadmap.md) — v1.1 roadmap: professional UI polish, SSMS parity,
  query-optimization tooling (exhaustive list, one GitHub issue per item)
- [Post-v1 performance pass](post-v1/performance.md) — completed 2026-12-31;
  directive, scope, test contract and implementation record
- [Roadmap batch 01 analysis](post-v1/batch-01-analysis.md) — best-practices
  analysis for R1.1–R1.4 + R2.1 (the first five roadmap items)
- [SSMS migration exercise](post-v1/ssms-migration.md) — parity findings
  (rows-affected, registry focus, split drag, resize clamp) and fixes
- [Feature inventory](features/navicat-feature-inventory.md) — every known
  Navicat feature, mapped to v1 / v1.x / out of scope
- [v1 scope](features/v1-scope.md) — implementation approach per v1 feature
- [Keybinding system](features/keybinding-system.md) — Helix-style chord idea
  (note only)

## Design & architecture

- [Architecture](architecture.md) — stack, process model, commands, storage,
  security, extensibility
- [UI design](ui-design.md) — design language, theming, customization,
  accessibility, and how it differentiates from Navicat

## Research & references

- [OSS DB client research](research/oss-db-clients.md) — how real clients
  handle multi-statement scripts, result tabs, messages, shortcuts (grounds
  the editor design)
- [Screenshot gallery](gallery.md) — every captured screenshot with captions

## User docs & releases

- [User guide](user-guide.md) — getting started, connections, editor, grid,
  import/export, history/snippets/query log, shortcuts, troubleshooting
- [Changelog](../CHANGELOG.md) — release history
- [Release signing](release-signing.md) — updater keys & Authenticode process
