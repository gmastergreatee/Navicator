# Roadmap

Navicator is built in small milestones. Each milestone has its own file with
scope, implementation notes, and acceptance criteria.

| # | Milestone | Status | Shipped | Target |
|---|---|---|---|---|
| M0 | [Driver spike (tiberius)](roadmap/m0-driver-spike.md) | ✅ done — [results](spike-results.md) | 2026-12-17 | Dec 2026 |
| M1 | [App shell & connection manager](roadmap/m1-app-shell.md) | ✅ done | 2026-12-18 | Jan 2027 |
| M2 | [Schema browser](roadmap/m2-schema-browser.md) | ✅ done | 2026-12-18 | Jan 2027 |
| M3 | [SQL editor & results grid](roadmap/m3-sql-editor.md) | ✅ done | 2026-12-20 | Feb 2027 |
| M4 | [CRUD data grid](roadmap/m4-crud-grid.md) | ✅ done | 2026-12-22 | by Dec 22, 2026 |
| M5 | [Panel docking & modular UI](roadmap/m5-panel-docking.md) | ✅ done | 2026-12-22 | by Dec 24, 2026 |
| M6 | [ER diagrams](roadmap/m6-er-diagrams.md) | ✅ done | 2026-12-23 | by Dec 24, 2026 |
| M7 | [Import & export](roadmap/m7-import-export.md) | ✅ done | 2026-12-23 | by Dec 27, 2026 |
| M8 | [History, snippets & query log](roadmap/m8-history-snippets.md) | ✅ done | 2026-12-23 | by Dec 29, 2026 |
| M9 | [Packaging & v1.0 release](roadmap/m9-release.md) | 🚧 in progress | — | by Jan 4, 2027 |

Legend: ✅ done · 🚧 in progress · ⬜ planned · 🔜 deferred to v1.x · ❌ not planned

> **Rebaseline (2026-12-20):** the original targets assumed roughly one milestone
> per month; actual pace has been about one per day — M0–M3 all shipped Dec 17–20
> with every gate green, and even the largest milestone (M3, six stages) took two
> days. Targets above are day-level, set at observed velocity: two days for large
> milestones, one for smaller ones, plus slack for live-verification passes. M9
> keeps the most slack because release work depends on clean-machine performance
> re-verification and Linux artifacts built through CI (no unix host locally),
> which do not compress as well as feature work. Best-effort, not commitments.

## Sequencing rationale

1. **M0 first** because the TDS driver is the highest-risk dependency. If
   `tiberius` can't handle auth modes, TLS, and large result sets well, we
   pivot before building UI on top of it.
2. **M1–M3** deliver the core loop: connect → browse → query. This is 80% of
   daily value.
3. **M4–M6** are the "beat Navicat" stretch: painless grid editing (M4),
   Blender/VS-style docking (M5), and a fast ER viewer (M6).
4. **M7–M8** round out workflows (data movement, saved work).
5. **M9** ships it.

## v1.1+ (after v1.0)

- **Performance pass first**: super-optimize all existing functionality for
  super-speed — loading, smooth scrolling everywhere, lerp scroll on line
  jumps — with code + GUI tests. Backlog and test contract:
  [post-v1 performance pass](post-v1/performance.md) (noted 2026-12-20).
- PostgreSQL / MySQL / SQLite drivers behind the same driver interface
- SSH tunneling, connection color tags & groups
- Query execution plan visualization
- Schema & data comparison/synchronization
- Batch job scheduling
- AI-assisted SQL (optional, local or BYO API key)

See the full feature inventory for everything Navicat offers and how we treat
it: [features/navicat-feature-inventory.md](features/navicat-feature-inventory.md).
