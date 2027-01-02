# Roadmap — v1.1 "Professional grade"

Status: 🚧 planning 2026-12-31. Supersedes the v1 milestone table (M0–M9 all
shipped; their spec files were pruned as stale — the history lives in git and
the CHANGELOG).

**Directive (user, 2026-12-31):** the next subversion focuses *exclusively* on
professional-grade UI features/polish and inclusion of all major SSMS
features, with Navicator as a **one-stop solution for query optimization**.
Every feature is planned so that, when other DBMS engines arrive (PostgreSQL /
MySQL / SQLite), as much as possible is reusable; engine-exclusive features
are still included where they matter. Each item below is filed as a GitHub
issue (labels: `ssms-parity`, `query-optimization`, `ui-polish`,
`dbms-ready`, plus `tracking` for milestone parents), assigned to
gmastergreatee; work proceeds five items at a time with the established
discipline (code + adversarial tests + real CDP/OS-input GUI verification +
screenshot inspection + one commit per fix + CI green).

Reusability legend: **R** = engine-agnostic, builds on the shared driver
interface; **P** = partial — generic framework, engine-specific provider;
**M** = MSSQL-exclusive by nature (kept because it matters).

## R1 — Editor & execution parity (SSMS core workflow)

| # | Item | SSMS reference | Reuse |
|---|---|---|---|
| R1.1 | IntelliSense upgrade: schema-qualified completion (db.schema.table → columns), keyword context from live metadata | Editor IntelliSense | P |
| R1.2 | Local code analysis: in-editor syntax/type squiggles with quick-fixes before execute | Tools > Options / SQL Server code analysis | P |
| R1.3 | Template Explorer: browsable query templates, insert-on-demand, user templates folder | Template Explorer | R |
| R1.4 | Results to Text / Results to File output modes (besides grid + CSV) | Results to Grid/Text/File | R |
| R1.5 | Include/Estimate Actual Execution Plan hotkeys (Ctrl+M / Ctrl+L) wired to the plan viewer (R2.1) | Ctrl+M / Ctrl+L | M source, R viewer |
| R1.6 | Client statistics hotkey (Ctrl+Alt+Z): IO/time counters for the last batch | Ctrl+Alt+Z | M |
| R1.7 | Query bookmarks: named save/restore of query text + connection + results state | Query Bookmarks (SSMS 18+) | R |
| R1.8 | Tools > Options parity dialog: editor/grid/results defaults, reset-to-default | Tools > Options | R |
| R1.9 | MARS: concurrent batches per connection without blocking | Multiple Active Result Sets | M |

## R2 — One-stop query optimization

| # | Item | SSMS reference | Reuse |
|---|---|---|---|
| R2.1 | Graphical execution-plan viewer: actual + estimated plans from plan XML; tree and graph views with cost/row/offset metrics; operator tooltips | Execution Plans | P (renderer R) |
| R2.2 | Live query statistics: stream actual rows-in-flight during execution | Live Query Statistics | M |
| R2.3 | Plan baselines & comparison: save a plan, diff two plans, flag regressions | Plan comparison / baselines | R |
| R2.4 | Query Store UI: top resource queries, forced plans, regressed queries, plan forcing toggle | Query Store (SSMS 2016+) | M |
| R2.5 | Index management: per-table index list with usage stats; create/edit/drop; rebuild/reorganize with fillfactor; filtered indexes | Indexes node + Object Explorer Details | P |
| R2.6 | Statistics management: list/update/stats-info per table column | Statistics node | P |
| R2.7 | Database tuning advisor: missing-index DMV + index/DB recommendations, apply-suggestion workflow | Database Optimization / DTA wizard | P |
| R2.8 | Active session monitor: sp_whoisactive-style list (session, blocking, wait, CPU/IO), kill, filter | Activity Monitor / sp_whoisactive | P |
| R2.9 | SET STATISTICS IO/TIME capture and display for executed batches | SET STATISTICS | M |
| R2.10 | Slow-query history: top-N by duration from plan cache / Query Store with drill-down to plan | Recent Expensive Queries | M |

## R3 — Object Explorer & server management

| # | Item | SSMS reference | Reuse |
|---|---|---|---|
| R3.1 | Registered-server groups: organize connections into server groups, per-group credentials, batch connect | Registered Servers | R |
| R3.2 | Object Explorer Details (F7): tabular view of any tree node's contents with sort/filter | Object Explorer Details | R |
| R3.3 | Tree search & filter: filter nodes by name across expanded/collapsed subtrees; favorites | Find in Object Explorer | R |
| R3.4 | Multi-server queries: run one query against selected servers, per-server result tabs | MultiServer Query | R |
| R3.5 | Server properties dialog: connections, memory, security, authentication config | Server Properties | M |
| R3.6 | Dedicated Administrator Connection (DAC) bootstrap for hung servers | DAC | M |
| R3.7 | Object context menus parity: Select Top 1000 / Edit Top 200 / Script / Delete / Drop on tree nodes | Context menus | R |

## R4 — Data management & designers

| # | Item | SSMS reference | Reuse |
|---|---|---|---|
| R4.1 | Generate Scripts wizard: per-object CREATE/ALTER/DROP script generation with option set | Generate Scripts | P |
| R4.2 | Import/Export wizard parity: flat-file import wizard beyond CSV (delimited/fixed), export formats | Import/Export Flat File Wizard | P |
| R4.3 | Schema compare & synchronize: diff two schemas, generate sync script | Schema Compare | P |
| R4.4 | Data compare: row-level diff between two tables/queries with sync | Data Compare | P |
| R4.5 | Table designer: visual column/key/index editing, save → ALTER script review | Table Designer | P |
| R4.6 | Bulk row copy: copy/paste rows between grids and to external apps with type-aware formatting | Copy/paste rows | R |

## R5 — Administration & maintenance (MSSQL-first, gated)

| # | Item | SSMS reference | Reuse |
|---|---|---|---|
| R5.1 | Backup & restore UI: backup sets list, restore wizard with options, tail-log restore | Backup/Restore | M |
| R5.2 | DBCC & integrity checks: run CHECKDB/VERIFYDB with streamed output panel | DBCC commands | M |
| R5.3 | SQL Server Agent: job list/create/schedule/start, alerts, operators | Agent nodes | M |
| R5.4 | Maintenance plans: wizard-built maintenance job sets | Maintenance Plan Wizard | M |
| R5.5 | Database Mail: profile/account management + send test | Database Mail | M |
| R5.6 | Security management: logins/users UI, server roles, permission viewer | Security node | M |
| R5.7 | Extended Events: session list/create/view live events | Extended Events | M |
| R5.8 | Policy-Based Management: conditions, facets, policies, evaluate against targets | Policy Management | M (defer candidate) |

## R6 — Professional UI polish (beyond SSMS)

| # | Item | Reference | Reuse |
|---|---|---|---|
| R6.1 | Configurable keybindings editor: remap every command, chords, export/import | Tools > Options > Keyboard | R |
| R6.2 | Font & zoom: editor/grid font selection, UI zoom (Ctrl+wheel), per-panel zoom reset | Options / Zoom | R |
| R6.3 | Custom themes: user-authored theme files on top of the base theme system | Themes | R |
| R6.4 | Window management: multiple app windows, window list, reset-layout command | Window menu | R |
| R6.5 | Command palette upgrades: recents, fuzzy actions, pinned actions | Command palette | R |
| R6.6 | Notification center: toasts for long operations, failures, update availability | Notifications | R |
| R6.7 | Drag & drop: files onto import wizard, table onto query builder, snippet drag-out | DnD | R |
| R6.8 | Undo/redo extension: editor-tab-level undo stack beyond grid cell undo | Undo | R |
| R6.9 | Multi-cursor & column editing enabled in Monaco with discoverability hints | Column editing | R |
| R6.10 | High-DPI & square-style audit continuation: pixel audit pass on every new surface | Visual audits | R |
| R6.11 | Built-in workflow layouts (#73): deterministic pre-combined tab strips — Tuning, Data workbench, Schema docs; no width heuristics | SSMS/DBeaver manual docking | R |

## R7 — DBMS-ready architecture (future-proofing)

| # | Item | Reference | Reuse |
|---|---|---|---|
| R7.1 | Driver trait extraction: move engine-specific catalog/plan/IntelliSense queries behind the driver interface | Architecture | R |
| R7.2 | Per-engine plan adapters: plan XML (MSSQL) → normalized plan model consumed by R2.1/R2.3 | Plan model | R |
| R7.3 | Per-engine metadata providers: object lists, columns, keys for OE/details/IntelliSense | Metadata API | R |

## Sequencing

R1 → R2 first (the directive's core: SSMS workflow + query optimization),
then R6 polish interleaved, R3/R4 after, R5 last (largest MSSQL-only tail),
R7 woven through as each engine-specific feature lands (every P/M item above
records what becomes R once a second engine exists).

Issue tracking: one issue per R-item; milestone parent issues labelled
`tracking`. When offline, issues are logged in
`docs/issue-ledger.md` and filed (with closing-commit notes) once online.

## Batch progress

| Batch | Items | Status |
|---|---|---|
| 01 | R1.1–R1.4, R2.1 | ✅ done 2026-12-31 (4932ecd, 68c8324) |
| 02 | R1.5 (#6), R1.6 (#7), R1.7 (#8), R1.8 (#9), R2.2 (#12) | ✅ done 2027-01-01 (e44a8ee … d7356c1) |
| 03 | R2.3 (#13), R2.4 (#14), R2.5 (#15), R2.6 (#16), R2.7 (#17) | ✅ done 2027-01-02 (67dceb9 … 1f878d2) |
| 04 | R2.8 (#18), R2.9 (#19), R2.10 (#20) | ✅ done 2027-01-02 (3b610bc … 459f5a4) |
| 05 | R3.1 (#21), R3.2 (#22), R3.3 (#23), R3.4 (#24) | planned |

Batch 02 closed 2027-01-01: R2.2 live execution stats overlay in the plan
viewer (fb07b98 + CI fix d7356c1, issue #12 closed with evidence).

Batch 03 closed 2027-01-02: R2.3 plan baselines (#13, 67dceb9), R2.4 Query
Store (#14, 963744d + 53c6815), R2.5 index management (#15, 32bb840 + c511974),
R2.6 statistics management (#16, 8ec0b9a + 4fcfde2), R2.7 tuning advisor
(#17, 61f9197 + d9256cc gallery + 1f878d2 clippy). All issues closed with
pushed hashes; milestone GUI probes 26/26 (R2.6) and 17/17 (R2.7) ALL PASS.

Batch 04 closed 2027-01-02: R2.8 active session monitor (#18, 3b610bc + e6e8d47
column fix), R2.9 SET STATISTICS capture (#19, 3defd75), R2.10 slow-query panel
(#20, 6046a70) with milestone-audit fixes #71 (hex wire, 11e4f60), the 0x
filter (cc37a23) and #72 (hash dedupe, 459f5a4). GUI probes: R2.8 11/11,
R2.9 12/12, R2.10 14/14 + batch-04 hunt (sessions filter/kill confirm,
slow-queries drill-down ×3, capture on/off gating) ALL PASS on the release
build. Layouts proposal filed as #73 (R6.11).
