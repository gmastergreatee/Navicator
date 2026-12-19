# Roadmap

Navicator is built in small milestones. Each milestone has its own file with
scope, implementation notes, and acceptance criteria.

| # | Milestone | Status | Shipped | Target |
|---|---|---|---|---|
| M0 | [Driver spike (tiberius)](roadmap/m0-driver-spike.md) | ✅ done — [results](spike-results.md) | 2026-12-17 | Dec 2026 |
| M1 | [App shell & connection manager](roadmap/m1-app-shell.md) | ✅ done | 2026-12-18 | Jan 2027 |
| M2 | [Schema browser](roadmap/m2-schema-browser.md) | ✅ done | 2026-12-18 | Jan 2027 |
| M3 | [SQL editor & results grid](roadmap/m3-sql-editor.md) | ✅ done | 2026-12-20 | Feb 2027 |
| M4 | [CRUD data grid](roadmap/m4-crud-grid.md) | 🚧 in progress | — | Dec 2026 |
| M5 | [ER diagrams](roadmap/m5-er-diagrams.md) | ⬜ planned | — | Dec 2026 |
| M6 | [Import & export](roadmap/m6-import-export.md) | ⬜ planned | — | Dec 2026 – Jan 2027 |
| M7 | [History & snippets](roadmap/m7-history-snippets.md) | ⬜ planned | — | Jan 2027 |
| M8 | [Packaging & v1.0 release](roadmap/m8-release.md) | ⬜ planned | — | Jan 2027 |

Legend: ✅ done · 🚧 in progress · ⬜ planned · 🔜 deferred to v1.x · ❌ not planned

> **Rebaseline (2026-12-20):** the original targets assumed roughly one milestone
> per month. Actual pace has been about one per day — M0–M3 all shipped Dec 17–20
> with every gate green — so finished milestones carried still-future targets,
> which is why the table read oddly. Future targets above are rebaselined on the
> observed velocity: best-effort, not commitments. M8 keeps the most slack because
> packaging and release depend on clean-machine verification that does not compress
> as well as feature work.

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