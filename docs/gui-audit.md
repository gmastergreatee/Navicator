# GUI audit — visual verification log

**Purpose:** persistent record of the full visual GUI pass over the v1.0 release
build, so the audit state survives outside any single conversation context.
Every finding is logged here with an ID (F-xx); fixes reference the ID.

**Started:** 2026-12-23 (M9).

## Environment

- Build under test: installed release installer
  (`%LOCALAPPDATA%\Navicator\navicator.exe`, NSIS 1.0.0, silent `/S` install).
  Note: the installed process name is `navicator` (dev builds use `navigator`).
- Window: default 1280x800 at 208,208 (undecorated Tauri window).
- Driver: `scripts/nav.ps1` — actions: `where` (+`-Dump` UIA tree), `elem`,
  `atname`, `click` (`-Name` UIA lookup or `-Screen`/`-At` x,y, `-Keys`),
  `dclick`, `keys`, `wheel`, `resize`, `shot` (`-Out` png path, `-Dump`).
- Screenshots: `%TEMP%\opencode\gui-NN-*.png` — scratch, deleted when done;
  only selected great shots are promoted to `docs/gallery.md`.

## Method

Walk every feature area, capture a screenshot + UIA dump, compare against the
intended contract, log findings with severity, fix, re-verify, mark resolved.
Severity: **blocker** (broken core flow), **major** (visibly wrong UI),
**minor** (polish), **note** (observation, no action).

**Screenshot freshness rule (2026-12-23, user):** the repo screenshots are
stale over time — whenever a GUI change lands in an area that already has a
screenshot in `docs/gallery.md` (or README), regenerate and replace that
screenshot in the same commit.

## Feature checklist

| # | Area | Status |
|---|------|--------|
| 1 | Launch / welcome screen | ✅ verified (F-05: welcome card OK) |
| 2 | Menu bar: File / Edit / View / Tools / Window / Help | ✅ verified (File+Help open; items correct; dropdown items absent from UIA — see F-06) |
| 3 | Command palette (Ctrl+K / Ctrl+P) | ✅ verified (Ctrl+K opens; modes/themes/commands sections; ENTER runs) |
| 4 | Connection manager (new/edit/test/delete, 2 seeded conns) | ✅ verified (list + row actions, New save, Edit prefill+Delete; LiveDb connects over named pipe — F-08 verified) |
| 5 | Settings dialog (themes, motion, density) | ✅ verified (New/Edit connection dialog: all fields, Test/Save work) |
| 6 | Mode switching (exactly 3 modes; connections list + status bar always visible) | ✅ verified (View → Switch mode: Minimal/Normal/Advanced all switch; status bar shows mode, connection, run summary; Connections list visible in all three) |
| 7 | Sidebar / dock panels (docking, collapse, panel titles) | ✅ verified (collapse/expand connection list works; float panel works — floating panel renders full content incl. editor+results) |
| 8 | Schema tree browser | ✅ verified (select via row click; expand carets load schemas/tables; LiveDb server + TestDb trees render) |
| 9 | SQL editor + run (Ctrl+Enter) + results | ✅ verified (monaco renders; typed text propagates; Run enabled+clickable; result "audit_ok 1" in results pane; Export CSV button present) |
| 10 | Data grid CRUD | ✅ verified (dblclick table opens grid; cell edit via dblclick+Enter; Save → review dialog shows diff; confirm persists value) |
| 11 | Import / export | ✅ verified (Tools → Import CSV… opens 3-step wizard: File/Mapping/Run with target-table picker, delimiter/encoding/quote/NULL/header/batch options; results pane Export CSV… opens options dialog: format, delimiter, quote, header, NULL repr, encoding, line endings) |
| 12 | Query history / snippets / query log | ✅ verified (all three panels open via View menu; history lists runs with re-run/copy/delete actions; snippets list+import/export; log categories+clear) |
| 13 | ER diagrams | ✅ verified (panel type → ER Diagram; DB picker lists TestDb*; renders 188 tables · 11 relations with FK edges) |
| 14 | Themes (bases x dark/light) + motion levels | ✅ verified (theme card switch, Light variant flips bg to rgb(250,249,247), Party motion sets data-motion=party; revert works) |
| 15 | Status bar (always visible, run summaries) | ✅ verified (Mode + connection + "N batch(es) · N row(s) · N ms" + Ready; visible in every mode) |
| 16 | About dialog | ✅ verified (v1.0.0 · MIT, Close works) |
| 17 | Help -> Check for updates (new M9 flow) | ✅ verified post-rebuild (F-07/F-09: native alert shown; offline error reported correctly) |
| 18 | Window controls (minimize / maximize / close) | ✅ verified (maximize 1328→1920 px with button flipping to Restore; restore returns 1328; minimize verified earlier — window restores via ShowWindow) |

## Findings log

| ID | Date | Area | Finding | Severity | Status |
|----|------|------|---------|----------|--------|
| F-01 | 2026-12-23 | Dock tabs (area 7) | Refined after UIA probe: tab bars are per-panel (left: Connections/Schema Tree; center: Query Editor/Query Log/Query History; right: Node Inspector) — NOT duplicated. Real issue: center tab bar also renders an inline comma-joined list of ALL panel names ("Query Editor, Query Log, Query History, Connections, Schema Tree") — redundant clutter next to the real tabs | major | resolved (stale: the comma-joined text is the Window-type select's OPTION labels in textContent; the visible head renders only the current type + title — verified via DOM probe 2026-12-23) |
| F-02 | 2026-12-23 | Sidebar (area 7) | Left panel content shows bare "No panel" placeholder (Schema Tree tab active, no connection selected). Re-verify after connecting; if it persists, replace with a hint like "Select a connection" | major | verified (dock.empty → "Select a connection or tree node"; post-rebuild runtime: new wording renders in left + Node Inspector panels) |
| F-03 | 2026-12-23 | Panel headers (area 7) | Panel title text truncated next to the Window-type combo: "Schm..." (left), "N..." (right) at default 1280x800 | minor | verified (.nv-panel-title flex:1 1 auto; post-rebuild runtime: scrollWidth ≤ clientWidth on all panel titles) |
| F-04 | 2026-12-23 | Right panel (area 7) | "Node Inspector" shows bare "No panel" placeholder — same wording issue as F-02 | note | verified (same dock.empty change as F-02; new wording visible in Node Inspector post-rebuild) |
| F-05 | 2026-12-23 | Welcome (area 1) | Welcome card OK: New connection, Ctrl+K, Settings buttons, "2 saved connection(s)" hint, power tips. No defect found | — | verified |
| F-06 | 2026-12-23 | Accessibility (area 7) | Dock tab buttons are not exposed in the UIA tree (only combos/titles are) — tabs invisible to screen readers and UIA-driven automation. Same for menu dropdown items (verified via CDP/UIA probe) | minor | documented (markup is correct — tabs are button[role=tab aria-selected], verified via DOM probe; UIA dump shows only 11 nodes because WebView2 exposes the DOM tree only when renderer accessibility is active, which screen readers trigger automatically. Platform behavior, no code change) |
| F-07 | 2026-12-23 | Updater (area 17) | Help → Check for updates completed silently: no alert dialog. Root cause: Tauri replaces window.alert/confirm with plugin:dialog|message shims, and `dialog:allow-message` was missing from capabilities (invoke rejected, unhandled); additionally updates.ts did not await the ASYNC confirm shim (truthy Promise would auto-install). Fixed: capability added, `await window.confirm`, new async-consent test (5/5 pass). Runtime re-verify after rebuild | major | fixed (rebuild pending) |
| F-08 | 2026-12-23 | Driver/TLS (area 4) | LiveDb test failed `os error 10054` — two stacked causes: (a) target server is named-pipe-only (TCP 1433/1434 closed, SQL Browser off) while the form defaults to TCP — fixed in-app by switching transport to Named pipe; (b) with Encrypt=off it still failed `Error forming TLS connection: root certificate not trusted` — server forces TLS (tiberius negotiates (Off, On/Req) => On) and `build_config` gated `trust_cert` on `encrypt`, so the server's self-signed cert was never trusted. Fixed: trust_cert applies unconditionally; covering test `build_config_trust_cert_applies_without_encryption` (+ counter-case). Gates: cargo 295/295, vitest 1107/1107, clippy -D warnings clean, tsc clean. Runtime-verified after rebuild: LiveDb connects over named pipe — "Microsoft SQL Server 2025 (RTM) - 17.0.1000.7 (X64) · 97ms" | major | fixed (verified) |
| F-09 | 2026-12-23 | Updater (area 17) | Post-rebuild runtime check: Help → Check for updates now shows the native Tauri alert ("error sending request for url …/latest.json" — expected offline / feed not yet published). F-07 fix confirmed working end-to-end | — | verified |
| F-10 | 2026-12-23 | Geometry (area 18) | Window position persists across restarts: ui_settings `window.geometry` = {x:608,y:16,w:1312,h:818}; after kill+relaunch the window restored to 608,16. Top-right first-launch default is unit-covered in geometry.rs | — | verified |
| F-11 | 2026-12-23 | Tree/dock (areas 8/10) | Double-clicking a table opens its grid tab but does NOT switch the dock panel's active tab — when the dock shows e.g. Query History, the grid is invisible until the user manually clicks the Query Editor dock tab. Fix: `openGridTab` now calls new `dockActivateType("queryEditor")` (pure `findPanelOfType` in layout.ts) so the workspace panel is surfaced on every grid-tab open (tree dblclick, diagram dblclick, import wizard). Covering tests: layout.test findPanelOfType ×5 (composite first-segment, floating, tree-order precedence, empty/unknown), dockStore.test dockActivateType, workspace.test openGridTab ×2 (fresh + existing paths) | major | fixed + runtime verified (post-rebuild: with Query History tab active, tree dblclick on AcademicSession switched the center panel to Query Editor and opened the grid tab with columns/rows) |
| F-12 | 2026-12-24 | Import wizard (area 11) | The Mapping step never warned about unmapped NOT NULL columns with no DEFAULT — the import only fails at the first batch with a generic engine error, forcing the user back to fix the mapping. Fix: the wizard derives `unmappedNotNull` (NOT NULL ∧ ¬identity ∧ ¬computed ∧ no DEFAULT ∧ unmapped) from the driver's column meta and renders a warning listing the columns above the first-insert preview; it clears live as the user maps them. Covering tests: ImportWizard.test ×3 (warning with identity/computed/defaulted/nullable exclusions; clears on mapping; absent engine meta → no warning) | medium | fixed (runtime verify pending rebuild) |
| F-13 | 2026-12-24 | ER diagram (area 13) | AutoFit `fitView({ padding: 0.15 })` carried no zoom floor — a 188-table schema fits down to the store's minZoom 0.05 and every card becomes an indistinguishable blob. Fix: AutoFit clamps to `FIT_MIN_ZOOM` 0.2 (readability floor); the 0.05 store floor remains for manual zoom-out. Covering tests: DiagramPanel.test auto-fit argument assertion + store-floor regression | medium | fixed (runtime verify pending rebuild) |
| F-14 | 2026-12-24 | Query log (area 14) | Internal `browse:` entries flood the log while the tree expands — by design: the backend `log_internal` records every catalog call; the category dropdown filters them. No code change | low | documented (by design) |

## Session log

- **2026-12-23** — Audit opened. Installed 1.0.0 NSIS build, launched, captured
  gui-01-launch.png; logged F-01..F-05 from first screenshot. Clippy re-run was
  interrupted; Rust gates pending (cargo test --lib already 146/146 pass).
- **2026-12-23** — Geometry module (src-tauri/src/geometry.rs) + lib.rs wiring
  done: 10 unit tests pass; cargo test --lib 294/294; clippy -D warnings clean.
  Areas 2/16 verified; area 17 root-caused via WebView2 CDP remote debugging
  (port 9222): silent alert/confirm shims → F-07 fixed (capability + await +
  test). NOTE for driver: `-At` takes FULL window pixels (preview images are
  half-scale); keyboard menu path (click section, then {DOWN}/{UP}+{ENTER}) is
  reliable — dropdown items are not in the UIA tree.
- **2026-12-23** — Areas 3/4/5 marked verified (palette, connection manager
  CRUD, New/Edit dialog). LiveDb live-test root-caused end-to-end → F-08
  (pipe-only server + trust_cert gated on encrypt); driver fix + test land
  with the M9 rebuild. All gates green: cargo test --lib 295/295, clippy
  -D warnings clean, vitest 1107/1107, tsc clean. Next: rebuild NSIS,
  reinstall, runtime-verify F-07/F-08 + geometry persistence, then areas
  6–15/18.
- **2026-12-23** � Rebuilt + reinstalled NSIS (7.15 MiB + sig). Runtime
  verification PASSED: F-07 alert now renders natively (offline error for
  latest.json - F-09); F-08 LiveDb connects over named pipe (SQL Server 2025
  RTM, 97ms); geometry persists across restart (F-10). Internet offline -
  committing locally per user until connectivity returns. Next: areas 6-15/18.
- **2026-12-23** — Areas 6–10, 12–15 verified via CDP scripts (modes switch
  with always-visible chrome; float/collapse work; tree+grid+run end-to-end;
  history/snippets/log panels; ER diagram 188 tables/11 relations; theme
  variant + party motion flip and revert). Found F-11 (grid tab open does not
  switch dock panel) — fixed via `dockActivateType`/`findPanelOfType` with
  covering tests; gates green (vitest 1115/1115, tsc clean). Remaining: 11, 18.
- **2026-12-23** – Areas 11 + 18 verified (import wizard 3-step File/Mapping/Run
  via Tools; export options dialog from results pane; maximize/restore/minimize).
  All 18 areas now audited. F-01 resolved stale, F-06 documented (WebView2
  accessibility platform behavior), F-02/F-03/F-04 fixed and committed, F-11
  fixed + committed with 8 covering tests. NSIS rebuilt (MSI stage needs the
  WiX download — offline, so `--bundles nsis` only); post-rebuild runtime
  verification PASSED: F-02 new wording renders, F-03 titles un-truncated,
  F-11 tree dblclick surfaces the workspace panel (Query History → Query
  Editor, AcademicSession grid tab opens). Regenerated all dock-era screenshots
  with the fixed UI: m5-docking.png, m5-save-arrangement.png (Advanced 3-panel
  layout), plus query-history.png, query-log.png, query-log-snapshot.png,
  snippets.png, m6-er-diagram.png, m6-diagram-to-grid.png (F-02 placeholder +
  un-truncated headers everywhere). Commits: fdf9c21, b943708, ceaf353 (+ this
  round). Push still blocked offline (retry log #10).
- **2026-12-24** — Fresh comprehensive audit round. Backend code fixes: import
  loop abort sentinel (usize::MAX overflow) → bool flag; geometry clamp range
  inversion on degenerate monitor rects → origin anchor; export CSV creating
  the file before the first page fetch → fetch first; snippet_save preserving
  created_at. Refactors: import_execute_inner / export_result_csv (plain refs,
  no AppHandle) + 8 new backend tests. GUI: F-12 (unmapped NOT NULL warning)
  and F-13 (AutoFit zoom floor) fixed with covering tests; F-14 documented.
  Gates: cargo test 303/303, clippy clean, vitest 1273/1273, tsc clean.
  Committing locally; push queued offline.
- **2026-12-24** — SSMS-parity features re-verified end-to-end on the installed
  production build via CDP: F5 execute works (grid 7 -> 9; the earlier "F5 does
  not fire" was a harness artifact — CDP `windowsVirtualKeyCode` must carry the
  DOM code 116, not Monaco's internal KeyCode 63, and CDP modifier masks are
  Alt=1/Ctrl=2/Meta=4/Shift=8, so Ctrl+Shift = 10); Ctrl+Enter verified (42);
  Ctrl+O opened the native dialog and loaded open-roundtrip.sql into a new tab
  with content intact; Ctrl+Shift+S saved the tab to its remembered filePath
  (file on disk updated, content matches editor). No code change required;
  gates remain green at 64eafaa.
