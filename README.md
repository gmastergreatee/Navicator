# Navicator

A free, open-source, customizable database administration tool — a Navicat
alternative focused first on **Microsoft SQL Server**, with a modern,
revamped UI you can theme and rearrange.

> **Status:** v1.0 — first stable release. See the [changelog](CHANGELOG.md)
> and the [roadmap](docs/roadmap.md).

## Screenshots

<img src="docs/screenshots/main-window.png" alt="Navicator main window" width="760">

**Main window** — Advanced mode: the connection list lives in the sidebar,
selecting a connection shows its details, and the status bar is always
visible. Borderless titlebar with window controls.

<img src="docs/screenshots/m2-schema-tree.png" alt="Schema browser tree" width="760">

**Schema browser** — lazy-loaded tree: databases, schemas, tables, views,
procedures, columns, keys and foreign keys, with per-node refresh and copy
actions. System objects are hidden by default (Settings → Schema).

<img src="docs/screenshots/m3-sql-editor.png" alt="SQL editor with results" width="760">

**SQL editor & results** — multi-batch T-SQL execution with per-statement
result tabs, a messages transcript, live progress and cancel, and CSV export.

The full set — node detail, generated DDL, connection manager, command
palette, settings, the light variant and Minimal mode — lives in the
[screenshot gallery](docs/gallery.md).

## Why Navicator?

- **Free & open source** — MIT licensed, no editions, no feature gating.
- **Customizable UI** — light/dark/auto themes, accent colors, density modes,
  rearrangeable layout. Designed from scratch to be distinct from Navicat.
- **SQL Server first** — built around `tiberius`, the modern Rust TDS driver.
  Other engines (PostgreSQL, MySQL, SQLite) are planned behind a pluggable
  driver interface.
- **Privacy** — your connections, queries and history never leave your machine
  (no cloud account required).

## v1 features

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
| [docs/user-guide.md](docs/user-guide.md) | Getting started & feature walkthrough |
| [CHANGELOG.md](CHANGELOG.md) | Release history |
| [docs/release-signing.md](docs/release-signing.md) | Signing & update keys |
| [docs/roadmap.md](docs/roadmap.md) | Milestone roadmap |
| [docs/features/navicat-feature-inventory.md](docs/features/navicat-feature-inventory.md) | Every known Navicat feature and our plan for it |
| [docs/features/v1-scope.md](docs/features/v1-scope.md) | v1 scope with implementation approach per feature |
| [docs/architecture.md](docs/architecture.md) | System design, commands, storage, security |
| [docs/ui-design.md](docs/ui-design.md) | Design language, theming & customization |
| [docs/gallery.md](docs/gallery.md) | Full screenshot gallery |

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
