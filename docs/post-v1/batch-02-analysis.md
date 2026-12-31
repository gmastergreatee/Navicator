# Roadmap batch 02 — best-practices analysis (R1.5–R1.8, R2.2)

Date: 2027-01-01. Batch rule: 5 roadmap items at a time — analysis first, then
implementation, one commit per fix, code + adversarial tests + real CDP/OS-input
GUI verification with screenshot inspection. Batch 01 closed at `4932ecd`/
`68c8324` (CI green). Batch 02 = R1.5, R1.6, R1.7, R1.8, R2.2. R1.5 is now
unblocked: the R2.1 plan viewer exists (`requestPlan` in `src/editor/planStore.ts`).

## R1.5 — Ctrl+M / Ctrl+L plan hotkeys (#6)

**SSMS behavior:** Ctrl+M toggles "Include Actual Execution Plan" (plan shows
after the next run); Ctrl+L shows the estimated plan immediately. Both open the
graphical plan tab.

**Current state:** `src/editor/shortcuts.ts` wires editor-scoped Monaco commands
(addCommand on the instance; CtrlCmd=2048). The R2.1 viewer renders estimated
plans via `requestPlan(connectionId, sql, database)`; the plan button is
`canRun`-gated. No Ctrl+M/Ctrl+L binding exists (Monaco 0.58 has no default for
either — verified against keybindings.js during the M3 audit).

**Design:**

- Add `KB_INCLUDE_PLAN = MOD_CTRL | KEY_M` (KeyM=44 → 2092) and
  `KB_ESTIMATE_PLAN = MOD_CTRL | KEY_L` (KeyL=40 → 2088) to `shortcuts.ts`,
  both delegating to one new `ShortcutHandlers.showPlan()` — same action as the
  toolbar button. Ctrl+M vs Ctrl+L distinction collapses until R2.2 actual
  plans land: BOTH request the estimated plan now (documented in the commit);
  when R2.2 adds actual-plan capture, Ctrl+M gains the actual mode and Ctrl+L
  keeps estimated. Handlers stay engine-agnostic.
- Wire `showPlan` in `EditorWorkspace.tsx` next to `wireShortcuts`: same path
  as the toolbar button (canRun gate → `requestPlan`).
- Reuse: R — the hotkey rides Monaco's keybinding service; the action is the
  existing planStore request.

**Tests:** unit (`shortcuts.test.ts`): both combos distinct, wireShortcuts
registers 8 commands, handlers delegate; GUI: focus editor, send Ctrl+M and
Ctrl+L via real CDP input, assert the plan panel renders the tree (no eval-only
proof); screenshot of the plan opened via hotkey.

## R1.6 — Ctrl+Alt+Z client statistics (#7)

**SSMS behavior:** Ctrl+Alt+Z toggles "Client Statistics"; each executed batch
prints IO/CPU time counters (messages pane).

**Current state:** the runner (`src-tauri/src/editor/runner.rs`) already times
each batch (`BatchOutcome.duration_ms`) and the command layer streams progress
events. No SET STATISTICS plumbing exists anywhere in the driver.

**Design:**

- Backend: a new command `client_statistics(session, sql)` that runs the script
  inside `SET STATISTICS IO ON; SET STATISTICS TIME ON; <sql>; SET STATISTICS
  IO OFF; SET STATISTICS TIME OFF` in ONE plain batch (same plain_batch lesson
  as R2.1 — SHOWPLAN/STATISTICS flags are per-batch), captures the info
  messages, and parses IO scan counts + times into a small struct. v1: parse
  only "Table 'x'. Scan count N, logical reads M, physical reads P" lines +
  "SQL Server execution time / parse and compile time" lines — regex-free
  line-prefix matching, resilient to wording variants (return raw lines when
  no match).
- Frontend: Ctrl+Alt+Z (KeyZ=52 → MOD_CTRL|MOD_ALT|KEY_Z) wired like R1.5 to a
  `clientStats` request; results render as messages appended to the Messages
  tab (SSMS prints there) — no new panel.
- Reuse: M for the SET STATISTICS capture; R for the messages rendering.

**Tests:** Rust: parser unit tests (full stats line, missing fields, mixed
wording, empty output); GUI: toggle, run, verify counters appear in Messages.

## R1.7 — Query bookmarks (#8)

**SSMS behavior:** Query > Bookmark Query: name a query (text + connection +
results context); Bookmarks window lists them; double-click restores.

**Current state:** history (`HistoryPanel`, backend history table) records runs
but is not named/restorable; snippets store is the closest persistence model.

**Design:**

- Frontend-only store persisted through the existing settings/storage command
  pattern: `query.bookmarks` key holding `{ id, name, sqlText, connectionId,
  createdAt }`[] (v1: text + connection + name; "results state" = the results
  tab is re-opened by re-running on restore — SSMS restores the grid contents
  only for the same query, which re-running reproduces).
- UI: "Save Query Bookmark…" in the editor tab context menu / command palette
  (name prompt), and a "Query Bookmarks" list in the same palette family or a
  small panel; selecting restores: switch/add tab with the saved text and the
  saved connection selected, then run (documented v1 behavior).
- Reuse: R — storage and tab plumbing are engine-neutral.

**Tests:** unit: store CRUD + persistence merge (corrupt doc → empty), palette
restore picks the right tab; GUI: save a bookmark with a real query, restore,
verify editor text + connection (screenshot).

## R1.8 — Tools > Options parity (#9)

**SSMS behavior:** one Options dialog covering editor, results-to-grid,
query results, advanced — with Reset.

**Current state:** `SettingsPanel.tsx` already covers theme/fonts/density/
startup/tabs/schema/history + reset. Missing SSMS-parity groups: editor
defaults (word wrap, auto list completion), grid defaults (identity editing
visibility), results defaults (output mode default grid/text/file, max rows
display).

**Design:**

- Extend `UiSettings` with `editor` group (`wordWrap`, `autoListCompletion`),
  `grid` group (`defaultIdentityEditing` global default), `results` group
  (`defaultOutputMode`) — mergeSettings defensive defaults; wire the editor to
  honor wordWrap/autoListCompletion (Monaco options) and the results toolbar to
  default to the configured output mode.
- SettingsPanel gains the three sections (SSMS grouping order: editor, grid,
  results), reusing existing control styles; Reset already exists (extends to
  the new keys via DEFAULT_SETTINGS).
- Reuse: R — all settings are UI-level.

**Tests:** unit: mergeSettings for the new groups (garbage → defaults, valid →
kept), Monaco receives wordWrap/autoListCompletion from settings; GUI: open
Settings, toggle word wrap, verify editor wraps (screenshot).

## R2.2 — Live query statistics (#12)

**SSMS behavior:** while a query runs, Live Query Statistics streams the actual
plan with rows-in-flight per operator.

**Current state:** the runner emits progress per BATCH start (RunProgress); no
per-row streaming, no plan-attached runtime stats. SQL Server:
`sys.dm_exec_query_profiles` gives rows per node while a query executes.

**Design (staged):**

- Backend: `live_stats(session, run_id)` polls `sys.dm_exec_query_profiles`
  joined to the running request for ~250ms intervals while the run is in
  flight; each poll returns per-node row counts keyed by the plan's node ids
  (the R2.1 PlanNode wire shape already carries node ids).
- Frontend: the plan panel gains a "live" mode: when a run is active AND the
  panel is open, poll and overlay rows-in-flight on the matching nodes; stop on
  completion. v1 scope: rows-in-flight overlay only (no graph view).
- Reuse: P — dm_exec_query_profiles is MSSQL; the overlay renderer is R.

**Tests:** Rust: poll loop against a seeded slow query (rows appear mid-run,
terminate on completion); frontend: overlay merges stats onto nodes by id
(missing id → no overlay, stale poll ignored); GUI: run a slow query with the
panel open, screenshot mid-run with live rows.

## Sequencing within the batch

1. R1.5 hotkeys — commit 1 (shortcuts.ts + EditorWorkspace + tests + GUI).
2. R1.6 client statistics — commit 2 (backend) + commit 3 (frontend hotkey +
   messages rendering) + GUI.
3. R1.7 query bookmarks — commit 4 (store) + commit 5 (UI) if split; GUI.
4. R1.8 options parity — commit 6 (settings groups + panel) + commit 7
   (editor/results honoring) + GUI.
5. R2.2 live statistics — commit 8 (backend poll) + commit 9 (overlay) + GUI.

Each commit: adversarial unit tests + suites green; batch close: CI green,
issues #6–#9 + #12 get closing comments with pushed hashes.