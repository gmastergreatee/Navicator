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
| `connections_list/save/delete` | Connection CRUD (SQLite) |
| `connection_test` | Connect + `SELECT @@VERSION`, report latency |
| `connection_open/close` | Manage live sessions |
| `browse(parent)` | Generic object tree fetch |
| `query_execute(session, sql, opts)` | Run batches, return `RowSet[]` |
| `query_page(session, rowset, offset)` | Paginate large results |
| `table_open(session, node, page)` | Grid data + edit metadata (PK, nullability, defaults) |
| `table_save(session, changes)` | Transactional diff-save with conflict check |
| `csv_export(rows, opts, path)` | Streaming CSV writer |
| `csv_import(session, node, path, mapping)` | Chunked insert with progress events |
| `diagram_graph(session, db)` | Tables + FK edges for the diagram |
| `history_save/list/search/delete` | Query history (SQLite) |
| `snippets_list/save/delete` | Snippet library (SQLite) |
| `modes_list/save/delete` | UI modes (Minimal/Advanced/custom) (SQLite) |
| `settings_get/save` | Theme, schemes, layout, fonts, prefs (SQLite) |
| `keyring_get/set/delete` | Password storage |

Long operations (import, large queries) emit Tauri **events** for progress;
commands themselves stay request/response.

## Storage layout

App data dir (`tauri-plugin-path`), e.g. `%APPDATA%/navicator/`:

- `navicator.db` (SQLite): `connections`, `history`, `snippets`,
  `ui_settings`, `ui_modes`
- Passwords: OS keyring, keyed by `navicator:<connection-id>`
- No plaintext passwords anywhere; export feature can emit connection JSON
  *without* secrets.

Schema (abridged):

```sql
connections(id TEXT PK, name TEXT, engine TEXT, host TEXT, port INT,
            database TEXT, user TEXT, auth_mode TEXT, tls INTEGER,
            color TEXT, note TEXT, created_at INT, updated_at INT)
history(id INTEGER PK, connection_id TEXT, sql TEXT, started_at INT,
        duration_ms INT, row_count INT, status TEXT)
snippets(id TEXT PK, title TEXT, sql TEXT, tags TEXT, created_at INT)
ui_settings(key TEXT PK, value TEXT)   -- global UI settings JSON (theme,
                                       -- schemes, fonts, density, mode id)
ui_modes(id TEXT PK, name TEXT, mode_json TEXT, version INT,
         created_at INT, updated_at INT)  -- saved UI modes (see ui-design.md)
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