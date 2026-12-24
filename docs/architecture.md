# Architecture

Navicator is a Tauri v2 desktop app: a Rust backend that owns all database
work, and a React/TypeScript frontend that renders UI. The backend exposes a
**capability-driven driver interface** so future engines — including
non-relational ones — can be added incrementally without touching the UI or
core logic.

```
┌─────────────────────────────── Tauri window ────────────────────────────────┐
│  Frontend (React + TS + Vite)                                               │
│  • connection manager UI      • schema tree (generic node model)            │
│  • Monaco SQL editor          • results/CRUD grids (generic row sets)       │
│  • ER diagram (React Flow)    • theme engine (CSS variables)                │
│            │  Tauri commands (typed RPC)                                    │
├────────────┼────────────────────────────────────────────────────────────────┤
│  Rust backend (src-tauri)                                                   │
│  • Command layer (thin, validates, serializes)                              │
│  • DriverRegistry ──► dyn Driver per engine                                 │
│  • Sessions (one live connection per active session)                        │
│  • Storage: SQLite (tauri-plugin-sql) — connections, history, snippets      │
│  • Keyring (OS credential store) — passwords                                │
└─────────────────────────────────────────────────────────────────────────────┘
```

## Stack

| Concern | Choice | Why |
|---|---|---|
| Desktop shell | Tauri v2 | Small binaries, Rust backend, future macOS/Linux free |
| Frontend | React + TS + Vite | Ecosystem, hiring, Monaco/React Flow integration |
| SQL Server driver | `tiberius` | Maintained Rust TDS driver (SSPI, TLS, bulk copy, named-pipe transport; sequential result sets — no MARS knob, M0-verified) |
| Future drivers | `sqlx` (Postgres), `mongodb`, `redis`, `rusqlite` | Each behind the same `Driver` trait |
| Editor | Monaco | VS Code-grade editing, completion API |
| Diagrams | `@xyflow/react` + `elkjs` | Standard graph rendering + auto-layout |
| App storage | SQLite via `tauri-plugin-sql` | Local, queryable, zero-config |
| Secrets | `keyring` crate | OS-level storage, nothing on disk in plaintext |
| Icons | Lucide | Permissive license, consistent style |

## The driver interface (extensibility core)

The single most important design decision: **the backend never assumes SQL.**
Every engine implements one trait; capabilities are declared, and the UI
adapts to what an engine can do.

```rust
pub struct Capabilities {
    pub sql_editor: bool,        // free-form query execution
    pub catalog_browser: bool,   // object tree (databases/tables/...)
    pub crud_grid: bool,         // editable data grid
    pub er_diagrams: bool,       // relation graphs
    pub transactions: bool,
    pub bulk_import: bool,
    pub batch_execution: bool,   // multi-statement scripts
}

#[async_trait]
pub trait Driver: Send + Sync {
    fn id(&self) -> &'static str;              // "mssql", "postgresql", "mongodb", ...
    fn display_name(&self) -> &'static str;
    fn capabilities(&self) -> Capabilities;

    async fn connect(&self, cfg: &ConnectionConfig) -> Result<Box<dyn Session>>;
}

#[async_trait]
pub trait Session: Send + Sync {
    /// Generic result: columns (name + type tag) + rows (JSON values).
    /// Relational engines map columns 1:1; document stores synthesize
    /// columns from documents; KV stores return key/value pairs.
    async fn query(&self, q: &QueryRequest) -> Result<Vec<RowSet>>;

    /// Generic object tree: nodes have { id, kind, label, children?, meta }.
    /// kind ∈ database | schema | collection | table | key-prefix | ...
    /// The frontend renders any tree the backend produces.
    async fn browse(&self, parent: NodeId) -> Result<Vec<TreeNode>>;

    /// Autocomplete metadata (M3): databases when `database` is None,
    /// otherwise that database's schemas + objects + columns. Engine-specific
    /// categories ride in `CompletionItem::kind` strings — same rule as
    /// `TreeNode::kind`.
    async fn completion_context(&self, database: Option<&str>) -> Result<Vec<CompletionItem>>;

    async fn close(&self) -> Result<()>;
}
```

Rules that keep this honest:

1. **No relational vocabulary in shared types.** The command layer speaks in
   `RowSet`, `TreeNode`, `Capabilities` — not "table" or "column".
2. **Capabilities drive UI.** If `sql_editor: false`, the editor tab hides;
   if `crud_grid: false`, tables open read-only JSON; if `er_diagrams: false`,
   the diagram button hides.
3. **Drivers self-register** in a `DriverRegistry`; adding an engine = one new
   module + one registry line. No changes to commands, storage, or frontend.
4. **Config is engine-tagged** (`engine: "mssql"`), versioned, and forward
   compatible — old configs keep working when new engines appear.

### Adding a non-relational engine later (example: MongoDB)

- New module `src-tauri/src/drivers/mongodb/` implementing `Driver`/`Session`
  with the official `mongodb` crate.
- `browse()` maps: databases → collections → documents (JSON tree).
- `query()` returns documents rendered as an auto-shaped grid (columns
  inferred from a sample of documents).
- Capabilities: `catalog_browser: true, crud_grid: true (JSON-aware),
  sql_editor: false, er_diagrams: false`.
- Zero frontend changes: the tree, grid, and tab system already render
  generic nodes and row sets.

Same pattern applies to Redis (key-prefix browsing, KV grid), Elasticsearch,
etc. This is why v1 ships SQL Server only — the interface is designed for
incremental addition from day one, not bolted on later.

## Command layer (frontend ↔ backend)

Typed Tauri commands; everything serializable, no leaked driver types:

| Command | Purpose |
|---|---|
| `connections_list/save/delete` | Connection CRUD (SQLite) — **done (M1)** |
| `connections_connect` | Connect + `SELECT @@VERSION`, report version + latency — **done (M1)** |
| `connections_test_config` | Test an unsaved connection-form config without persisting — **done (M1)** |
| `engines_list` | Registered engines + capabilities for the connection form — **done (M1)** |
| `connection_open/close` | Manage live sessions (M2); close also tears down the connection's editor session + stored results (M3) |
| `browse(parent)` | Generic object tree fetch (M2) |
| `editor_run(connection, sql, database?)` | Run a script as GO-separated batches on a DEDICATED editor session; emits `editor-progress` events; returns per-batch outcomes — **done (M3)** |
| `editor_cancel(run_id)` | Signal an in-flight run to cancel; unknown/finished id = error — **done (M3)** |
| `query_page(result_id, offset, limit)` | One page of a stored result set for the virtualized grid — **done (M3)** |
| `result_export_csv(result_id, path)` | RFC 4180 export of one stored result set; returns rows written — **done (M3)** |
| `completion_context(connection, database?)` | Autocomplete metadata: databases when no database is given, otherwise schemas + objects + table/view columns; runs on the pooled browse session (opened on demand), timeout discards it per M0 policy — **done (M3)** |
| `table_open(session, node, page)` | Grid data + edit metadata (PK, nullability, defaults) (M4) |
| `table_save(session, changes)` | Transactional diff-save with conflict check (M4) |
| `csv_export(rows, opts, path)` | Streaming CSV writer (M7) |
| `csv_import(session, node, path, mapping)` | Chunked insert with progress events (M7) |
| `diagram_graph(session, db)` | Tables + FK edges for the diagram (M6) |
| `history_save/list/search/delete` | Query history (SQLite) (M3) |
| `snippets_list/save/delete` | Snippet library (SQLite) (M4) |
| `query_log_list/clear` | In-memory ring buffer of EVERY statement the process sends — editor batches, grid CRUD, internal catalog/completion/connection queries — each with timestamp, connection, database, source category (`editor`/`grid`/`internal`), duration and outcome, plus a size-capped **result snapshot** (preview rows only; huge results never store full payloads) that renders in the grid UI. Streamed via `query-log` events (M8) |
| `modes_list/save/delete` | UI modes (Minimal/Advanced/custom) (SQLite) — **done (M1)** |
| `settings_get/set/delete/list` | Theme, schemes, layout, fonts, prefs (SQLite) — **done (M1)** |
| keyring | Password storage behind the `SecretStore` trait: `KeyringSecretStore` (OS credential store, probed at startup) with `FallbackSecretStore` over the file backend (M1; `os-keyring` feature marker until the crate is fetchable — retry log #5) |

Long operations (import, large queries) emit Tauri **events** for progress;
commands themselves stay request/response.

## Storage layout

App data dir (Tauri core `app.path().app_data_dir()`, no plugin needed),
e.g. `%APPDATA%/dev.navicator.app/`:

- `navicator.db` (SQLite, `rusqlite` bundled — `tauri-plugin-sql` deferred,
  see docs/internet-retry-log.md): `connections`, `history`, `snippets`,
  `ui_settings`, `ui_modes`. `history`/`snippets` tables are created at
  first run so later milestones need no migration.
- Passwords: OS keyring (`KeyringSecretStore`, service `navicator`, account
  = connection id) keyed by `navicator:<connection-id>`, probed with a real
  round-trip at startup. `FallbackSecretStore` keeps the keyring first and
  falls back to a tested `FileSecretStore` (JSON in the app data dir, atomic
  writes, 0600 on unix) on miss or backend error — so file-era secrets stay
  readable and the app survives a broken/headless credential store.
- No plaintext passwords in the database or config files: `connections`
  stores the full `ConnectionConfig` as `config_json` **with the password
  blanked**; the secret store re-injects it at connect time.
- Export feature can emit connection JSON *without* secrets.

Schema (as implemented):

```sql
connections(id TEXT PK, name TEXT, engine TEXT, host TEXT, port INT,
            database TEXT, user TEXT, auth_mode TEXT, tls INTEGER,
            color TEXT, note TEXT, config_json TEXT,   -- full ConnectionConfig,
            created_at INT, updated_at INT)            -- password blanked
history(id INTEGER PK, connection_id TEXT, sql TEXT, started_at INT,
        duration_ms INT, row_count INT, status TEXT)
snippets(id TEXT PK, title TEXT, sql TEXT, tags TEXT, created_at INT)
ui_settings(key TEXT PK, value TEXT)   -- global UI settings JSON (theme,
                                       -- schemes, fonts, density, mode id)
ui_modes(id TEXT PK, name TEXT, mode_json TEXT, version INT,
         created_at INT)  -- saved custom UI modes; the two built-in modes
                          -- (Minimal/Advanced) live in frontend code
```

## Security model

- Editor SQL runs as typed by the user (that's the feature) — but the backend
  never string-concatenates user input into *system* queries; introspection
  and CRUD use parameters + `QUOTENAME`.
- Secrets in keyring; TLS via rustls with configurable trust (cert store vs
  custom CA file) — spike-validated in M0.
- No telemetry, no network calls except to the databases themselves.
- **Platform targets: Windows and Linux (v1), macOS (v1.x).** Nothing
  platform-specific in core logic. Driver feature matrix differs per OS —
  see [roadmap/m0-driver-spike.md](roadmap/m0-driver-spike.md) §Platform
  matrix (integrated auth needs `sspi-rs`/GSSAPI on Linux; TLS library choice
  per platform). Keyring works on both out of the box.

## Testing strategy

- **Rust:** unit tests for config parsing, identifier quoting, CSV
  parsing/writing edge cases (empty files, quoted fields, BOM, CRLF, mixed
  encodings), diff-save conflict logic; integration tests gated behind an
  env var pointing at a real SQL Server (skipped otherwise).
- **Frontend:** Vitest for theme/token logic, diff engine, CSV mapping;
  Playwright (optional) for e2e later.
- **Adversarial pass per feature** (project convention): empty inputs,
  collisions, filter-before-limit, false-positive regexes, stale caches.

## Performance targets

| Operation | Target |
|---|---|
| Connect | < 2 s |
| Tree level expand | < 500 ms |
| 100k-row query → first page | < 3 s |
| Grid paging | < 300 ms/page |
| CSV import 1M rows | < 5 min |
