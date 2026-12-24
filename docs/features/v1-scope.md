# v1 Scope — Implementation Approach

How each v1 feature will be built. See
[navicat-feature-inventory.md](navicat-feature-inventory.md) for the full
feature list and dispositions, and [../architecture.md](../architecture.md)
for the system design these rely on.

---

## 1. Connection manager

**Goal:** create, test, save, connect/disconnect SQL Server connections.

**Approach:**
- Config record: `{ id, name, host, port, database, user, auth: "sql" | "windows", tls, color? }`.
- Passwords **never** stored in the config DB — stored in the OS keyring
  (`keyring` crate: Windows Credential Manager on Windows). Fallback:
  obfuscated file in app-data dir if keyring unavailable (warn user).
- Connections stored in local SQLite via `tauri-plugin-sql` (see architecture).
- "Test connection" = full tiberius connect + `SELECT @@VERSION`, report
  server version and latency.
- Session pooling: one long-lived tiberius connection per active session,
  reconnect with backoff on drop; explicit disconnect closes it.

**Acceptance:** add/edit/delete/test connections; password persisted; no
plaintext password anywhere on disk outside the keyring.

## 2. Schema browser

**Goal:** tree of databases → schemas → tables/views/procs/columns.

**Approach:**
- Lazy loading; one catalog query per expansion:
  - databases: `SELECT name FROM sys.databases`
  - tables/views: `sys.objects` joined with `sys.schemas`
  - columns: `sys.columns` + types from `sys.types`
  - keys: `sys.indexes`/`sys.index_columns`/`sys.key_constraints`
  - FKs: `sys.foreign_keys` + `sys.foreign_key_columns` (feeds ER diagrams)
- All introspection SQL is fixed, parameterized, identifiers via `QUOTENAME`.
- Tree state cached client-side; manual refresh invalidates.
- System-object toggle filters `sys.*`, `information_schema`.

**Acceptance:** browse a real DB in < 2s per level; correct column types and
key display; DDL view composable from metadata.

## 3. SQL editor & results grid

**Goal:** write SQL, run it, see results.

**Approach:**
- Monaco editor with a SQL tokenizer (Monaco basic-languages SQL) +
  custom completion provider fed by cached schema metadata (keywords,
  tables, columns, functions).
- Execution: user script split into batches (split on `GO` lines, and
  respect `BEGIN/END` naively), sent sequentially over the session.
- tiberius returns rows per result set; each set rendered in a paginated
  grid component (virtualized rows). Large results streamed from Rust with
  row-count cap + "load more" (default cap 10,000 rows, configurable).
- Results grid: column type badges, copy cell/row/column, export CSV.
- Errors surface with SQL Server message + line info where available.
- Multiple tabs, each tab = independent editor + session state.

**Acceptance:** run T-SQL incl. multiple result sets; 100k-row query paginates
smoothly; autocomplete completes schema objects; syntax highlighting correct.

## 4. CRUD data grid

**Goal:** open a table, edit/insert/delete rows, save safely.

**Approach:**
- Fetch pages: `SELECT * FROM [sch].[tbl] OFFSET x ROWS FETCH NEXT n ROWS ONLY`
  with a deterministic `ORDER BY` on the PK (or all columns if no PK — warn).
- Client keeps an edit buffer: dirty cells keyed by (rowVersion token, column).
  Concurrency token = hash of original row values; on save, `UPDATE ... WHERE
  <pk> AND <all original cols>` → if 0 rows affected, report conflict.
- Save runs in a transaction; user sees a diff preview before committing
  (Navicat-like but with explicit review).
- Insert: build `INSERT` with defaults for untouched columns; identity
  handling via `SCOPE_IDENTITY()`.
- Delete: `DELETE WHERE <pk>`.
- Read-only mode auto-engages for views, computed columns, no-PK tables
  (warn but allow with full-column WHERE).

**Acceptance:** edit 50 rows across types (int, nvarchar, datetime, bit,
null, money), save, verify in another tool; conflict detection works when a
row changed underneath.

## 5. ER diagrams

**Goal:** visualize tables and FK relations per database.

**Approach:**
- Metadata from schema browser (tables, columns, PK/FK).
- Graph rendering: `@xyflow/react` (React Flow) with `elkjs` auto-layout
  (layered algorithm, direction configurable).
- Nodes: table card with columns (name, type, key icon); edges: FK with
  cardinality; search/filter to focus a subgraph; click node → open table in
  grid or DDL.
- Pan/zoom, minimap, PNG export (v1.x).

**Acceptance:** a 100-table schema renders and lays out readably; FK edges
match the database; interactive navigation works.

## 6. Import & export

**Goal:** CSV out of results, CSV into tables.

**Export (results grid):**
- Stream rows from Rust to frontend in chunks; frontend builds CSV and uses
  Tauri save dialog. Options: delimiter, quote char, header, encoding (UTF-8
  default, Windows-1252 option), date/number formatting per column type.

**Import (CSV → table wizard):**
- Step 1: pick file (Tauri open dialog), parse header, preview first N rows.
- Step 2: column mapping to target table columns (auto-mapped by name),
  type inference per column with override, skip-rows option.
- Step 3: insert in chunks (default 5,000 rows/batch) as parameterized
  batches; progress bar; rollback on error (single transaction, configurable).
- M0 spike verifies the fastest safe insert path (chunked parameters vs TVP;
  bulk-copy availability in tiberius checked there).

**Acceptance:** round-trip 1M-row CSV export/import within a few minutes;
mixed types and quoted fields survive.

## 7. Query history, snippets & query log

**Goal:** remember what I ran; save reusable queries; see everything the app
sends to the server.

**Approach:**
- History: every execution recorded `{ connection, db, sql, started, duration,
  rows, status }` in local SQLite. Searchable, re-runnable, clearable,
  cap + prune setting.
- Snippets: user library `{ title, sql, tags }`, CRUD UI, insert-at-cursor.
  Import/export snippets as JSON.
- Query log (user directive, 2026-12-20): an in-memory ring buffer of EVERY
  statement Navicator sends — user-run scripts AND app-internal queries —
  categorized by source (`editor`/`grid`/`internal`) with timestamp,
  connection, database, duration and outcome, plus a size-capped **result
  snapshot** (preview rows only; huge results never store full payloads)
  rendered through the results-grid component. Collapsible panel shown/hidden
  at the user's discretion; memory-only — it never touches disk.
- Nothing leaves the machine.

**Acceptance:** history survives restart, searchable, re-run works; snippet
CRUD works; both stored in the app SQLite DB. Query log lists user-run AND
internal statements under the right categories; each entry shows a capped
result snapshot; a forced huge-result query stores only the snapshot.

## 8. Customizable UI (cross-cutting)

**Goal:** revamped look, distinct from Navicat, user-customizable.

**Approach:** see [../ui-design.md](../ui-design.md). Summary: custom design
system with CSS-variable tokens; theme engine (light/dark/auto) with accent
color presets + custom; density modes; panel layout presets; all settings
persisted locally. Iconography: Lucide (permissive), custom app logo.

**Acceptance:** switch theme/accent/density instantly with no reload; settings
persist across restarts; no Navicat trade-dress elements (see UI doc).

---

## Explicitly NOT in v1 (with reason)

- **Other DB engines** — driver interface designed for it, but v1 ships SQL
  Server only. One vertical slice done well beats four done poorly.
- **Non-relational engines (MongoDB, Redis, …)** — same story: the capability
  interface ([../architecture.md](../architecture.md)) is built for
  incremental addition, so these slot in later without rewrites. v1's job is
  to prove the interface on SQL Server first.
- **Query builder (visual)** — high effort, low daily value.
- **Schema/data sync** — needs metadata diffing to mature first.
- **Backup scheduling** — shell-out approach planned for v1.x.
- **User/role management UI** — power users can use the SQL editor; UI later.
- **Cloud sync / team sharing** — privacy-first positioning.
- **Reports** — out of niche.
