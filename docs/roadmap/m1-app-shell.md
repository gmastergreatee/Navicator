# M1 — App shell & connection manager

**Status:** ⬜ planned · **Depends on:** M0 · **Blocks:** M2–M7

## Goal

A runnable desktop app with the customizable UI foundation and a working
connection manager. This milestone **is** the theme engine — every later
milestone builds on it.

## Tasks

1. **Scaffold:** Tauri v2 + React + TS + Vite (create-tauri-app, react-ts
   template). Add ESLint/Prettier, Vitest.
2. **Design tokens:** implement the CSS-variable theme system from
   [ui-design.md](../ui-design.md): dark/light/system modes, accent palette +
   custom picker, density modes, font-size scaling. Settings persisted via
   `tauri-plugin-sql` (SQLite) and applied without reload.
3. **App shell:** titlebar (custom draggable region), sidebar (connections
   list + placeholder objects tree), workspace tab bar, status bar. Layout
   presets (sidebar left/right/hidden) with persisted panel sizes.
4. **Storage layer:** SQLite schema (`connections`, `settings`, later
   `history`, `snippets`); keyring integration for passwords; connection
   CRUD commands.
5. **Connection manager UI:** list with name/host badges; add/edit dialog
   (host, port, database, user, auth mode SQL/Windows, TLS toggle); test
   button (connect + `SELECT @@VERSION` + latency); delete with confirm;
   color tag.
6. **Driver interface:** define `Driver`/`Session`/`Capabilities` traits and
   `DriverRegistry`; implement `MssqlDriver` wrapping the M0-validated
   tiberius path. Keep it minimal but honest to the architecture doc.
7. **Session manager:** open/close sessions, reconnect with backoff, surface
   connection state in the status bar.

## Acceptance criteria

- App launches < 2 s; theme/accent/density changes apply instantly and
  persist across restarts.
- Create → test → save → reconnect a SQL Server connection works; password
  lands in the OS keyring, never in the DB or config files.
- Layout presets switch without restarting; panel sizes persist.
- Unit tests: config validation, keyring fallback, settings migration.

## Notes

- Custom design system (no heavyweight UI kit) keeps the theme fully ours and
  supports the legal-separation goal.
- i18n-ready: all user-facing strings in one locale file from the start.