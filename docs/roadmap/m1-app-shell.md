# M1 — App shell & connection manager

**Status:** ✅ complete (accepted 2026-12-18) · **Depends on:** M0 · **Blocks:** M2–M9

## Close-out (2026-12-18)

- **Borderless titlebar — empirically accepted.** Automated verification
  (`verify-titlebar2.ps1`): minimize → `IsIconic` true; taskbar/ShowWindow-9
  restore; double-click on the drag region → maximized (workarea+8px rect
  check); second double-click → restored to the pre-maximize rect
  (`VERDICT minimize=True restore=True dblMax=True dblRestore=True`).
  Earlier real-mouse runs additionally proved drag (exact target rect),
  caption-button close, and brand-button → palette.
- **Window utils hardened at the source** (`src/util/window.ts`): every native
  call wrapped so window functions never reject outside Tauri or on native
  failure; `onWindowResized` unsubscribe is idempotent (null-first) and the
  subscribe promise swallows failures so cleanup stays inert.
- **ACL grants added and proven** (`src-tauri/capabilities/default.json`):
  `core:window:allow-close`, `allow-minimize`, `allow-maximize`,
  `allow-unmaximize`, `allow-start-dragging`. Without them the caption
  buttons and drag region fail silently (tauri 2.13.1 ACL semantics).
- **Menu UX contract fixed and re-verified:** mouse-open parks the cursor at
  -1, hover-switch and ←/→ while open behave per contract, keyboard-open
  lands on the first runnable item, ↓/↑ reach first/last runnable
  (`lastRunnable`); per-section `.nv-menu-section` wrappers anchor each
  dropdown; all six dropdowns re-captured live.
- **Wire-contract fix (serde vs frontend):** Rust serde renames produced
  `"sqlserver"`/`"namedpipe"` while the frontend sends/expects
  `"sql"`/`"named_pipe"` — SQL-auth and named-pipe saves would have failed at
  the command boundary. Fixed on the Rust side (`#[serde(rename = "sql")]`,
  `#[serde(rename = "named_pipe")]`) with a boundary test that
  deserializes the exact frontend JSON for both auth and transport variants
  and round-trips serialization asserting no legacy strings leak.
  No migration needed (DB had no connections yet).
- **Tests:** frontend **260/260 across 14 files** (added 8 adversarial
  titlebar tests: real buttons vs drag overlay, idempotent brand, palette
  vs manager independence, live resize flipping controls without remount,
  late-promise drop after unmount, independent subscriptions per shell,
  identical titlebar under motion off vs party, StrictMode single titlebar);
  backend **66/66** Rust tests, clippy clean, `--no-default-features`
  degradation path re-verified. `tsc --noEmit` and `vite build` green.
- **Docs screenshots captured live** and embedded in [README](../../README.md)
  and [ui-design.md](../ui-design.md): main window (Advanced), connection
  manager, command palette, settings, light variant, Minimal mode — seeded
  with two demo connections (named-pipe Windows-auth + TCP SQL-auth) so the
  shots show a populated sidebar.

## Progress (2026-12-18)

- **Motion system, menu bar, About dialog, and the full test suite landed:**
  - Global motion switch (Settings → Off / Normal / Extra Cool / Party time)
    wired through `html[data-motion]` + `--nv-motion-*` tokens; party mode is
    interaction-driven delight (mount-time gating prevents re-triggers);
    exit animations for overlays with a store-driven close handshake and a
    700 ms hard timeout fallback.
  - Menu bar (File / Edit / View / Tools / Window / Help) built from a pure
    data model (`src/menus/model.ts`); About dialog; connection list visible
    in ALL modes (Minimal starts collapsed via edge toggle); status bar always
    visible in EVERY mode.
  - Tests: **14 files / 240 tests green** (was 5/56 at last progress note),
    including an `App.css` contract test (21 tests) that pins the motion
    keyframes, duration variables, party swap map, exit-rule ordering, and
    the cross-file close-timeout contract; jsdom shims (scrollIntoView,
    AnimationEvent) wired via `test.setupFiles`; `test.css: { include:
    [/\?raw$/] }` so `?raw` CSS imports survive vitest's stubbing.
  - `tsc --noEmit` and `vite build` green; live UIA verification confirmed the
    six menu items, status bar, and theme/motion controls render after a
    config-triggered reload.

## Progress (2026-12-17)

- **Tasks 1–7 implemented** (see per-task notes below). Backend: 65/65 Rust
  tests pass, `cargo clippy --all-targets -D warnings` clean. Frontend:
  `tsc --noEmit` and `vite build` green; **vitest: 5 suites / 56 tests pass**;
  `npm run tauri dev` smoke-tested (Vite up, cargo dev build, window
  launches).
- **Network-restored items (all resolved, see [internet-retry-log.md](../internet-retry-log.md)):**
  `keyring` OS-secret backend is now a **default feature** (`os-keyring =
  ["dep:keyring"]`); the file backend remains as the `--no-default-features`
  degradation path. unix GSSAPI integrated-auth entry uncommented and
  fetched (unix-host build verification still pending — no unix host).
  ESLint/Prettier remain deferred (not blocking; `tsc` + vitest are the
  gates).
- **Deferred by scope (not blocked):** per-tab theme override plumbing and
  the workspace tab bar — M1 has no tabs; tab scope lands with M3. Session
  reconnect-with-backoff + live state in the status bar — M2 (session
  manager). Scheme export/import — M2.
- **Remaining for M1 close:** manual acceptance pass (user runs the app when
  free; agent does a designer-eye visual pass via window capture).

## Goal

A runnable desktop app with the customizable UI foundation and a working
connection manager. This milestone **is** the theme engine — every later
milestone builds on it.

## Tasks

1. **Scaffold:** Tauri v2 + React + TS + Vite (create-tauri-app, react-ts
   template). Add ESLint/Prettier, Vitest.
   → **done** (deviation: ESLint/Prettier deferred — not blocking; Vitest
   installed and executed; suite has since grown to 14 files / 240 tests;
   `tsc --noEmit` + `vite build` green).
2. **Design tokens & theme engine:** implement the CSS-variable token system
   from [ui-design.md](../ui-design.md) ("Theme tokens" section): all six base
   color themes in dark + light variants, system-follow mode, per-tab and
   per-window color/font overrides with the tab → window → mode → base
   resolution order, and saved named schemes. Settings persisted via
   `tauri-plugin-sql` (SQLite) and applied without reload.
   → **done** (deviation: persisted via `rusqlite` directly — same SQLite
   decision, retry log; per-tab override *plumbing* lands with M3 tabs).
3. **UI modes:** implement the built-in default modes (layout +
   density + feature visibility) and the custom-mode save/switch system from
   [ui-design.md](../ui-design.md) ("UI modes" section). Modes stored in
   SQLite (`ui_modes`), switchable instantly, never losing open tabs.
   → **done** (three built-ins shipped — Minimal, Normal, Advanced — supersedes
   the earlier two-mode plan; connection list visible in ALL modes, status bar
   always visible in EVERY mode; tab preservation is moot until M3 adds tabs).
4. **App shell:** titlebar (custom draggable region), sidebar (connections
   list + placeholder objects tree), workspace tab bar (tabs as documents),
   status bar, menu bar (File/Edit/View/Tools/Window/Help + About dialog), and
   the command palette (Ctrl/⌘+K) as the primary navigation surface. Layout
   presets with persisted panel sizes.
   → **partial**: sidebar (all modes; Minimal collapsed-by-default with edge
   toggle), status bar (every mode), menu bar + About, command palette done;
   custom titlebar DONE (borderless window — pulled forward from M2: the app
   is undecorated and the in-app titlebar carries the drag region, brand and
   caption buttons; M2's session manager still adds live connection state to
   it); workspace tab bar and persisted panel sizes deferred (M3 — no tabs
   exist yet).
5. **Storage layer:** SQLite schema (`connections`, `ui_settings`, `ui_modes`,
   later `history`, `snippets`); keyring integration for passwords; connection
   CRUD commands; scheme export/import.
   → **done except export/import (M2)**: schema + `history`/`snippets`
   created up front; connection CRUD commands; keyring backend implemented
   and enabled by default (`os-keyring` feature, retry log #5 resolved;
   file backend kept as the `--no-default-features` path).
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
- All three built-in modes (Minimal, Normal, Advanced) render correctly; the
  status bar and menu bar are present in every mode; a saved custom mode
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
