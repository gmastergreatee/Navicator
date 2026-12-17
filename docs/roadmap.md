# Roadmap

Navicator is built in small milestones. Each milestone has its own file with
scope, implementation notes, and acceptance criteria.

| # | Milestone | Status | Target |
|---|---|---|---|
| M0 | [Driver spike (tiberius)](roadmap/m0-driver-spike.md) | ✅ done — [results](spike-results.md) | Dec 2026 |
| M1 | [App shell & connection manager](roadmap/m1-app-shell.md) | 🚧 in progress | Jan 2027 |
| M2 | [Schema browser](roadmap/m2-schema-browser.md) | ⬜ planned | Jan 2027 |
| M3 | [SQL editor & results grid](roadmap/m3-sql-editor.md) | ⬜ planned | Feb 2027 |
| M4 | [CRUD data grid](roadmap/m4-crud-grid.md) | ⬜ planned | Feb–Mar 2027 |
| M5 | [ER diagrams](roadmap/m5-er-diagrams.md) | ⬜ planned | Mar 2027 |
| M6 | [Import & export](roadmap/m6-import-export.md) | ⬜ planned | Mar–Apr 2027 |
| M7 | [History & snippets](roadmap/m7-history-snippets.md) | ⬜ planned | Apr 2027 |
| M8 | [Packaging & v1.0 release](roadmap/m8-release.md) | ⬜ planned | Apr–May 2027 |

Legend: ✅ done · 🚧 in progress · ⬜ planned · 🔜 deferred to v1.x · ❌ not planned

## Sequencing rationale

1. **M0 first** because the TDS driver is the highest-risk dependency. If
   `tiberius` can't handle auth modes, TLS, and large result sets well, we
   pivot before building UI on top of it.
2. **M1–M3** deliver the core loop: connect → browse → query. This is 80% of
   daily value.
3. **M4–M5** are the "beat Navicat" features: painless grid editing and a fast
   ER viewer.
4. **M6–M7** round out workflows (data movement, saved work).
5. **M8** ships it.

## v1.1+ (after v1.0)

- PostgreSQL / MySQL / SQLite drivers behind the same driver interface
- SSH tunneling, connection color tags & groups
- Query execution plan visualization
- Schema & data comparison/synchronization
- Batch job scheduling
- AI-assisted SQL (optional, local or BYO API key)

See the full feature inventory for everything Navicat offers and how we treat
it: [features/navicat-feature-inventory.md](features/navicat-feature-inventory.md).