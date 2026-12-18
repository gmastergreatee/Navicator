# Navicator

A free, open-source, customizable database administration tool — a Navicat
alternative focused first on **Microsoft SQL Server**, with a modern,
revamped UI you can theme and rearrange.

> **Status:** early development. See the [roadmap](docs/roadmap.md) for what
> exists and what is planned.

## Screenshots

<img src="docs/screenshots/main-window.png" alt="Navicator main window" width="760">

**Main window** — Advanced mode: the connection list lives in the sidebar,
selecting a connection shows its details, and the status bar is always
visible. Borderless titlebar with window controls.

<img src="docs/screenshots/m2-schema-tree.png" alt="Schema browser tree" width="760">

**Schema browser** — lazy-loaded tree: databases, schemas, tables, views,
procedures, columns, keys and foreign keys, with per-node refresh and copy
actions. System objects are hidden by default (Settings → Schema).

<img src="docs/screenshots/m2-node-detail.png" alt="Node detail pane" width="760">

**Node detail** — selecting a table shows its catalog metadata (qualified
name and columns with type, nullability, identity flags) and a lazy DDL
viewer.

<img src="docs/screenshots/m2-ddl.png" alt="Generated DDL" width="760">

**Generated DDL** — `CREATE TABLE` composed in the driver from live
introspection: exact types, defaults and PK/unique/FK constraints; copyable
with one click.

<img src="docs/screenshots/connection-manager.png" alt="Connection manager" width="760">

**Connection manager** — one form for every connection setting: engine,
host/instance/database, SQL or Windows authentication, encryption, transport
(TCP / named pipe), query timeout and application name.

<img src="docs/screenshots/command-palette.png" alt="Command palette" width="760">

**Command palette** (`Ctrl+K`) — connections, modes, themes and actions are
all searchable from one place.

<img src="docs/screenshots/settings.png" alt="Settings panel" width="760">

**Settings** — base themes, dark/light/system variant, density, motion level
(Off / Normal / Extra Cool / Party time), saved layouts and per-window color
overrides.

<img src="docs/screenshots/light-theme.png" alt="Light theme variant" width="760">

**Light variant** — the same layout rendered with the light theme variant.

<img src="docs/screenshots/minimal-mode.png" alt="Minimal mode" width="760">

**Minimal mode** — the sidebar collapses by default while the connection list
stays one click away and the status bar remains visible.

## Why Navicator?

- **Free & open source** — MIT licensed, no editions, no feature gating.
- **Customizable UI** — light/dark/auto themes, accent colors, density modes,
  rearrangeable layout. Designed from scratch to be distinct from Navicat.
- **SQL Server first** — built around `tiberius`, the modern Rust TDS driver.
  Other engines (PostgreSQL, MySQL, SQLite) are planned behind a pluggable
  driver interface.
- **Privacy** — your connections, queries and history never leave your machine
  (no cloud account required).

## Planned v1 features

| Area | v1 |
|---|---|
| Connection manager (SQL auth, save/test connections) | ✅ |
| Database & table browser | ✅ |
| SQL editor with autocomplete & results grid | ✅ |
| Editable data grid (CRUD) | ✅ |
| ER diagram / schema viewer | ✅ |
| CSV import / export | ✅ |
| Query history & snippets | ✅ |

Full feature-by-feature plan: [docs/features/navicat-feature-inventory.md](docs/features/navicat-feature-inventory.md)
and [docs/features/v1-scope.md](docs/features/v1-scope.md).

## Tech stack

- **Desktop shell:** [Tauri v2](https://tauri.app) (Rust backend)
- **Frontend:** React + TypeScript + Vite, custom design system
- **Database driver:** [`tiberius`](https://github.com/prisma/tiberius)
- **Local data:** SQLite (connections, history, snippets) + OS keyring (passwords)

See [docs/architecture.md](docs/architecture.md) and
[docs/ui-design.md](docs/ui-design.md).

## Documentation

| Document | Contents |
|---|---|
| [docs/roadmap.md](docs/roadmap.md) | Milestone roadmap |
| [docs/features/navicat-feature-inventory.md](docs/features/navicat-feature-inventory.md) | Every known Navicat feature and our plan for it |
| [docs/features/v1-scope.md](docs/features/v1-scope.md) | v1 scope with implementation approach per feature |
| [docs/architecture.md](docs/architecture.md) | System design, commands, storage, security |
| [docs/ui-design.md](docs/ui-design.md) | Design language, theming & customization |

## Development

```bash
npm install                 # install frontend deps
npm run tauri dev           # run the desktop app in dev mode
npm run tauri build         # produce an installer
```

Rust driver spike (no UI needed):

```bash
cargo run --manifest-path src-tauri/Cargo.toml --example spike -- \
  "mssql://user:pass@localhost"
```

## License

[MIT](LICENSE)