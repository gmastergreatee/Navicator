# M1 — App shell & connection manager

**Status:** 🟨 in progress (core complete; keyring/os-integration items
deferred to network restore) · **Depends on:** M0 · **Blocks:** M2–M7

## Progress (2026-12-17)

- **Tasks 1–7 implemented** (see per-task notes below). Backend: 52/52 Rust
  tests pass, `cargo clippy --all-targets -D warnings` clean. Frontend:
  `tsc --noEmit` and `vite build` green; `npm run tauri dev` smoke-tested
  (Vite up, cargo dev build 7.25 s, window launches).
- **Deferred (network down, see [internet-retry-log.md](../internet-retry-log.md)):**
  `keyring` OS-secret backend — **code implemented and unit-tested**
  (`KeyringSecretStore` + `FallbackSecretStore`, offline build green with the
  `os-keyring` feature marker off) but blocked on `cargo fetch`; the
  file-based `SecretStore` remains the working path until then. ESLint/
  Prettier/Vitest/jsdom toolchain (frontend tests written, not yet executed).
  unix GSSAPI integrated auth (entry prepared, re-commented until `cargo
  fetch` can pull `libgssapi`).
- **Deferred by scope (not blocked):** per-tab theme override plumbing and
  the workspace tab bar — M1 has no tabs; tab scope lands with M3. Session
  reconnect-with-backoff + live state in the status bar — M2 (session
  manager). Scheme export/import — M2.

## Goal

A runnable desktop app with the customizable UI foundation and a working
connection manager. This milestone **is** the theme engine — every later
milestone builds on it.

## Tasks

1. **Scaffold:** Tauri v2 + React + TS + Vite (create-tauri-app, react-ts
   template). Add ESLint/Prettier, Vitest.
   → **done** (deviation: ESLint/Prettier/Vitest deferred — registry down;
   `tsc --noEmit` + `vite build` are the offline gates; vitest install in
   flight, tests written).
2. **Design tokens & theme engine:** implement the CSS-variable token system
   from [ui-design.md](../ui-design.md) ("Theme tokens" section): all six base
   color themes in dark + light variants, system-follow mode, per-tab and
   per-window color/font overrides with the tab → window → mode → base
   resolution order, and saved named schemes. Settings persisted via
   `tauri-plugin-sql` (SQLite) and applied without reload.
   → **done** (deviation: persisted via `rusqlite` directly — same SQLite
   decision, retry log; per-tab override *plumbing* lands with M3 tabs).
3. **UI modes:** implement the Minimal and Advanced default modes (layout +
   density + feature visibility) and the custom-mode save/switch system from
   [ui-design.md](../ui-design.md) ("UI modes" section). Modes stored in
   SQLite (`ui_modes`), switchable instantly, never losing open tabs.
   → **done** (tab preservation is moot until M3 adds tabs).
4. **App shell:** titlebar (custom draggable region), sidebar (connections
   list + placeholder objects tree, hidden in Minimal), workspace tab bar
   (tabs as documents), status bar (Advanced; hover pill in Minimal), and the
   command palette (Ctrl/⌘+K) as the primary navigation surface. Layout
   presets with persisted panel sizes.
   → **partial**: sidebar, status bar (Advanced), command palette done;
   custom titlebar, workspace tab bar and persisted panel sizes deferred
   (M2/M3 — no tabs exist yet).
5. **Storage layer:** SQLite schema (`connections`, `ui_settings`, `ui_modes`,
   later `history`, `snippets`); keyring integration for passwords; connection
   CRUD commands; scheme export/import.
   → **done except export/import (M2)**: schema + `history`/`snippets`
   created up front; connection CRUD commands; keyring backend implemented
   (`KeyringSecretStore` + `FallbackSecretStore`) — blocked on `cargo fetch`.
6. **Connection manager UI:** list with name/host badges; add/edit dialog
   (host, port, database, user, auth mode SQL/Windows, TLS toggle incl. a
   per-connection "trust server certificate" option wired to tiberius
   `trust_cert`/`trust_cert_ca`/`trust_cert_ca_bundle` — M0 gotcha #9); test
   button (connect + `SELECT @@VERSION` + latency); delete with confirm;
   color tag.
   → **done** (slide-over editor instead of a modal; test-unsaved-form
   command included: `connections_test_config`).
7. **Driver interface:** define `Driver`/`Session`/`Capabilities` traits and
   `DriverRegistry`; implement `MssqlDriver` wrapping the M0-validated
   tiberius path. Keep it minimal but honest to the architecture doc.
   → **done** (commit `cae79f5`).
8. **Session manager:** open/close sessions, reconnect with backoff, surface
   connection state in the status bar.
   → **partial (M2)**: sessions wrap the driver client with clean errors on
   closed sessions; reconnect-with-backoff + live state deferred.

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
- **Timeout policy (M0-verified, see [spike-results.md](../spike-results.md)
  gotcha #7):** keep a bounded connect phase (~15–20s); make the query
  command timeout per-connection configurable with a generous/off default;
  on query timeout the connection is mid-response — discard it from the pool
  instead of reusing it.
- **Named-pipe transport (M0 gotcha #11):** the driver's stream type must
  accept a custom `AsyncRead + AsyncWrite` transport so pipes work when TCP
  is disabled; nothing platform-specific may live in core logic.
- M0 is complete and PASS — reuse its validated tiberius wiring
  (`Config::from_ado_string`, auth variants, `trust_cert`) as the baseline
  for `MssqlDriver`.