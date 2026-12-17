# M1 — App shell & connection manager

**Status:** ⬜ planned · **Depends on:** M0 · **Blocks:** M2–M7

## Goal

A runnable desktop app with the customizable UI foundation and a working
connection manager. This milestone **is** the theme engine — every later
milestone builds on it.

## Tasks

1. **Scaffold:** Tauri v2 + React + TS + Vite (create-tauri-app, react-ts
   template). Add ESLint/Prettier, Vitest.
2. **Design tokens & theme engine:** implement the CSS-variable token system
   from [ui-design.md](../ui-design.md) ("Theme tokens" section): all six base
   color themes in dark + light variants, system-follow mode, per-tab and
   per-window color/font overrides with the tab → window → mode → base
   resolution order, and saved named schemes. Settings persisted via
   `tauri-plugin-sql` (SQLite) and applied without reload.
3. **UI modes:** implement the Minimal and Advanced default modes (layout +
   density + feature visibility) and the custom-mode save/switch system from
   [ui-design.md](../ui-design.md) ("UI modes" section). Modes stored in
   SQLite (`ui_modes`), switchable instantly, never losing open tabs.
4. **App shell:** titlebar (custom draggable region), sidebar (connections
   list + placeholder objects tree, hidden in Minimal), workspace tab bar
   (tabs as documents), status bar (Advanced; hover pill in Minimal), and the
   command palette (Ctrl/⌘+K) as the primary navigation surface. Layout
   presets with persisted panel sizes.
5. **Storage layer:** SQLite schema (`connections`, `ui_settings`, `ui_modes`,
   later `history`, `snippets`); keyring integration for passwords; connection
   CRUD commands; scheme export/import.
6. **Connection manager UI:** list with name/host badges; add/edit dialog
   (host, port, database, user, auth mode SQL/Windows, TLS toggle); test
   button (connect + `SELECT @@VERSION` + latency); delete with confirm;
   color tag.
7. **Driver interface:** define `Driver`/`Session`/`Capabilities` traits and
   `DriverRegistry`; implement `MssqlDriver` wrapping the M0-validated
   tiberius path. Keep it minimal but honest to the architecture doc.
8. **Session manager:** open/close sessions, reconnect with backoff, surface
   connection state in the status bar.

## Acceptance criteria

- App launches < 2 s; theme/mode/scheme changes apply instantly and persist
  across restarts.
- Both default modes (Minimal, Advanced) render correctly; a saved custom mode
  restores its full layout/density/theme on switch without losing open tabs.
- Per-tab and per-window color/font overrides apply and persist; inherited
  values are marked and clearable.
- Create → test → save → reconnect a SQL Server connection works; password
  lands in the OS keyring, never in the DB or config files.
- Command palette reaches connections, modes, themes, and settings without
  opening any dialog.
- Unit tests: config validation, keyring fallback, settings migration, theme
  token resolution order (tab → window → mode → base).

## Notes

- Custom design system (no heavyweight UI kit) keeps the theme fully ours and
  supports the legal-separation goal.
- i18n-ready: all user-facing strings in one locale file from the start.