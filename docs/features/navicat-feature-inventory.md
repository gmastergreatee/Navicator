# Navicat Feature Inventory

Every feature Navicat (Premium 17 era) is known for, grouped by category, with
our disposition:

- ✅ **v1** — in the first release
- 🔜 **v1.x** — planned after v1.0
- ❌ **Out of scope** — not planned (with reason)

This document is the "contract" for scope: if a feature is listed here, we
have an explicit decision about it.

---

## 1. Connectivity & connection management

| Navicat feature | Disposition | Notes |
|---|---|---|
| Connect to SQL Server | ✅ v1 | Via `tiberius` (TDS). MVP target: SQL Server 2016+ |
| Connect to MySQL / MariaDB | 🔜 v1.x | Behind pluggable driver interface |
| Connect to PostgreSQL | 🔜 v1.x | Same interface |
| Connect to SQLite / SQLite file | 🔜 v1.x | `rusqlite` |
| Connect to Oracle | ❌ | Heavy driver story; low demand for a SQL-Server-first tool |
| Connect to MongoDB (document) | 🔜 v1.x+ | Non-relational; added incrementally via the driver capability interface (see architecture §"The driver interface") |
| Connect to Redis (key-value) | 🔜 v1.x+ | Same interface; KV browsing + value grid |
| Connect to Elasticsearch / other stores | ❌ (revisit) | Only if the generic node model proves sufficient |
| Connect to Snowflake | ❌ | Revisit if demand shows |
| SQL Server authentication (user/password) | ✅ v1 | |
| Windows integrated authentication | ✅ v1 | tiberius supports SSPI; verify in M0 spike |
| Azure AD / Entra token auth | 🔜 v1.x | Token refresh flow |
| SSL/TLS connections | ✅ v1 | rustls-based; trust-store options in M0 spike |
| SSH tunnel | 🔜 v1.x | `russh` crate |
| HTTP tunnel (Navicat Premium) | ❌ | Niche; SSH covers the remote case |
| Multiple simultaneous connections | ✅ v1 | Independent sessions per connection |
| Connection profiles (save host/db/user) | ✅ v1 | Password in OS keyring, config in local SQLite |
| Connection color-coding & notes | 🔜 v1.x | Cheap, nice UX win |
| Connection groups / folders | 🔜 v1.x | |
| Shared team connections (Navicat Cloud) | ❌ | Privacy-first: no account required |
| Navicat On-Prem Server (self-hosted sharing) | ❌ | Same reason |
| Connection import/export (share configs) | 🔜 v1.x | Export JSON without secrets |

## 2. Database browsing (object explorer)

| Navicat feature | Disposition | Notes |
|---|---|---|
| Server/database/table tree | ✅ v1 | Lazy-loaded from `sys.*` catalog views |
| Expand to columns, keys, indexes, constraints | ✅ v1 | |
| View table DDL (`SCRIPT TABLE` style) | ✅ v1 | Compose from catalog metadata |
| View stored procedures / views / functions | ✅ v1 | List + open definition in editor |
| Search objects across connection | 🔜 v1.x | Client-side filter over loaded metadata |
| Refresh / auto-refresh tree | ✅ v1 | Manual refresh button (auto later) |
| Object filtering (show system objects) | ✅ v1 | Toggle for `sys`/`information_schema` |

## 3. Query development

| Navicat feature | Disposition | Notes |
|---|---|---|
| SQL editor with syntax highlighting | ✅ v1 | Monaco editor |
| Autocomplete (keywords + schema objects) | ✅ v1 | Monaco completion providers |
| Multiple query tabs | ✅ v1 | |
| Run selected statement / whole script | ✅ v1 | Split on GO/batch separators |
| Results grid with pagination | ✅ v1 | |
| Multiple result sets | ✅ v1 | TDS supports it; tiberius exposes per-set rows |
| Execution plan visualization (graph) | 🔜 v1.x | `SET STATISTICS XML` → render plan |
| Code profiler (statement timing) | 🔜 v1.x | Client-side timing first |
| Query builder (visual drag-and-drop) | ❌ | High effort, low daily value for us |
| Code snippets | ✅ v1 | Local library, user-editable |
| Query history | ✅ v1 | Stored locally, searchable; plus a live query log of every statement Navicator sends, with capped result snapshots (beyond Navicat) |
| Formatting SQL | ✅ v1 | `sql-formatter` T-SQL dialect; Format selection / Format document |
| Auto-reconnect / session keepalive | ✅ v1 | Simple retry with user consent |

## 4. Data manipulation

| Navicat feature | Disposition | Notes |
|---|---|---|
| Grid view of table data | ✅ v1 | Page-based fetch (`OFFSET/FETCH`) |
| Inline cell editing + save | ✅ v1 | Diff-based `UPDATE`s in a transaction |
| Insert / delete rows in grid | ✅ v1 | |
| Form view (record form) | 🔜 v1.x | Nice for wide tables; grid-first |
| Filter & sort in grid | ✅ v1 | Client-side for loaded page, server-side on demand |
| Copy rows as SQL/TSV/CSV | ✅ v1 | Clipboard export |
| Data generation (test data) | ❌ | Separate concern; revisit later |
| Multi-line/blob editing | 🔜 v1.x | Blob preview/edit dialog |
| Undo in grid | ✅ v1 | Per-cell undo stack |

## 5. Import / export & transfer

| Navicat feature | Disposition | Notes |
|---|---|---|
| Export results to CSV | ✅ v1 | Streaming writer |
| Export to Excel / JSON / HTML / XML | 🔜 v1.x | CSV first; JSON/Excel easy follow-ups |
| Import CSV into table (wizard) | ✅ v1 | Type inference, mapping UI, chunked insert |
| Import from multiple file formats | 🔜 v1.x | JSON/Excel import |
| Data transfer (server → server) | 🔜 v1.x | Reuse export+import pipeline with two connections |
| Export wizard (formatting options) | 🔜 v1.x | Options dialog around CSV export |
| Structure export (DDL script) | 🔜 v1.x | Generate `CREATE` scripts from metadata |

## 6. Schema sync & comparison

| Navicat feature | Disposition | Notes |
|---|---|---|
| Structure synchronization | 🔜 v1.x | Diff metadata between two connections/schemas |
| Data synchronization | ❌ | Complex; depends on structure sync maturing |
| Structure/model comparison & merge | ❌ | |

## 7. Modeling (ER diagrams)

| Navicat feature | Disposition | Notes |
|---|---|---|
| Reverse-engineer ER diagram from database | ✅ v1 | From `sys.foreign_keys`, auto-layout |
| Forward-engineer diagram → SQL | 🔜 v1.x | Generate DDL from edited diagram |
| Multiple diagrams / per-schema diagrams | ✅ v1 | One diagram per database, saveable views |
| Diagram comparison | ❌ | |
| Print/export diagram (PDF/image) | 🔜 v1.x | PNG/SVG export via canvas |
| Edit model (add tables/columns visually) | ❌ v1 | Read-only in v1; editing is a v2 project |

## 8. Reporting

| Navicat feature | Disposition | Notes |
|---|---|---|
| Report builder (wizard-based reports) | ❌ | Large surface; not core to our niche |
| Report viewer (Navicat Report Viewer) | ❌ | Tied to report builder |

## 9. Backup & restore

| Navicat feature | Disposition | Notes |
|---|---|---|
| Native backup (Navicat Backup engine) | 🔜 v1.x | Shell out to `sqlcmd`/`sqlite3`-style helpers |
| Scheduled backups (cron) | 🔜 v1.x | OS scheduler integration |
| Backup compression/encryption | ❌ | Defer |
| Point-in-time restore | ❌ | Defer |

## 10. Automation

| Navicat feature | Disposition | Notes |
|---|---|---|
| Batch job scheduler | 🔜 v1.x | Run saved queries/scripts on schedule |
| Email alerts on job failure | ❌ | Needs SMTP config; low value |
| Automation web server | ❌ | |

## 11. Security & user management

| Navicat feature | Disposition | Notes |
|---|---|---|
| User manager (create/edit DB users) | 🔜 v1.x | SQL Server `CREATE USER` etc. via editor-friendly UI |
| Privilege editor (per object) | 🔜 v1.x | |
| Role management | ❌ | Defer |
| Server-level security review | ❌ | Defer |

## 12. Server administration & monitoring

| Navicat feature | Disposition | Notes |
|---|---|---|
| Server dashboard (info, variables) | 🔜 v1.x | Read-only `sys.dm_*` summary |
| Session/process manager (kill sessions) | 🔜 v1.x | `KILL` via `sys.dm_exec_sessions` |
| Log file viewer | ❌ | Defer |
| Configuration file editor | ❌ | SQL Server config lives in `sys.configurations` |
| Startup parameters editor | ❌ | |
| Code profiling server-side | ❌ | |

## 13. AI features

| Navicat feature | Disposition | Notes |
|---|---|---|
| AI SQL generation/chat (Navicat 17) | 🔜 v1.x | BYO API key or local model; opt-in, no telemetry |

## 14. UI / UX

| Navicat feature | Disposition | Notes |
|---|---|---|
| Dark mode | ✅ v1 | Plus light and system-auto; see UI design doc |
| Light mode | ✅ v1 | |
| Customizable accent color / theme | ✅ v1 | Beyond Navicat (it offers fixed themes only) |
| Customizable density (compact/comfortable) | ✅ v1 | |
| Rearrangeable layout (panel positions) | ✅ v1 | VS/Blender-style docking (M5): typed windows, edge-split duplicates, modes = fixed arrangements, last-layout restore |
| Tabbed interface | ✅ v1 | |
| Keyboard shortcuts | ✅ v1 | Sensible defaults; editable later |
| Multi-language UI | 🔜 v1.x | i18n-ready strings from day one |
| Plugins/extension API | ❌ v1 | Architecture leaves room for it |

## 15. Platform & misc

| Navicat feature | Disposition | Notes |
|---|---|---|
| Windows | ✅ v1 | Primary target |
| Linux | ✅ v1 (untested for now) | Tauri supports it; driver feature matrix differs (see M0 spike doc: `sspi-rs` or `integrated-auth-gssapi` for integrated auth, OpenSSL/schannel TLS notes) |
| macOS | 🔜 v1.x | Cheap post-hoc via Tauri; use `rustls` instead of `native-tls` there |
| Encrypted SQLite connections (ChaCha20/AES) | ❌ | tiberius/SQLite encryption deferred |
| Portable mode (no install) | 🔜 v1.x | Zip distribution |
| Auto-update | 🔜 v1.x | Tauri updater |
| Telemetry | ❌ | Privacy-first; none at all in v1 |

## 16. SSMS parity addendum

Beyond the Navicat-shaped scope above, we track a short list of SSMS muscle-memory
features. Dispositions below are decided; anything not listed here is out of scope.

| SSMS feature | Disposition | Notes |
|---|---|---|
| F5 = Execute (alias of Execute / Ctrl+Enter) | ✅ v1 | Binds Monaco key code 63 (unbound by default in 0.58) to smart-run: selection → statement → caret statement |
| Open .sql file (File > Open, Ctrl+O) | ✅ v1 | Native dialog → `read_text_file` → clean editor tab named after the file; path remembered for later saves |
| Save active tab to .sql (File > Save, Ctrl+Shift+S) | ✅ v1 | `write_text_file` to the remembered path, else Save-As dialog; failures surface as `saveError` on the tab |
| Execution plan visualization | 🔜 v1.x | Tracked in §3 (`SET STATISTICS XML` → render) |
| Rename object (F2-style from the tree) | 🔜 v1.x | `sp_rename`-based; catalog browsing/DDL already shipped, rename dialog is the gap |
| New Query / Editor with Current Connection pane | ❌ | Covered by the palette's "New query" + the connection manager |

---

**Non-relational readiness (v1 architectural commitment):** the driver
interface is capability-based and engine-agnostic from day one — shared types
speak in `RowSet`/`TreeNode`, never "table/column". Adding MongoDB, Redis, or
any future store is one new driver module + one registry line, with **zero
changes** to commands, storage, or frontend. See
[../architecture.md](../architecture.md).

**Summary:** v1 covers connectivity, browsing, querying, editing, diagramming,
CSV import/export, and history/snippets — the daily-driver core — with a
customizable UI Navicat doesn't offer. Everything else has an explicit
disposition rather than being silently dropped.
