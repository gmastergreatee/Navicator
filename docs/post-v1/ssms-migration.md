# SSMS migration exercise — findings & fixes (2026-12-31)

Method: an SSMS-parity exercise driven through real CDP input against the
release build connected to a live SQL Server (`DESKTOP-BDK882B\SQLEXPRESS`,
TestDb). `scripts/ssms-exercise.mjs` runs 14 steps / 22 assertions covering
multi-statement batches, run-at-caret, result tabs, error reporting, PRINT /
RAISERROR messages, temp tables across batches, cancel-while-running, and
SET NOCOUNT. `scripts/resize-probe.mjs` probes split-handle hit testing;
`scripts/visual-resize-test.mjs` drives real pointer drags and captures
screenshots.

## Findings

### F1 — No "(N rows affected)" counts for DML batches

SSMS reports `(N rows affected)` after INSERT/UPDATE/DELETE; Navicator
reported nothing, so scripted-migration feedback was invisible.

Root cause (evidence: `src-tauri/examples/probe9.rs`, probe9a–9m, plus
`rowcount-probe.rs`):

- tiberius surfaces `RowsAffected` info-items only on the direct/`simple_query`
  path; the counted `sp_executesql` path used for batch splitting lost them.
- Batch-first DDL through `sp_executesql` fails with error 156/111 regardless
  of `@params` (probe9a–f, m): `CREATE PROC` is rejected when any parameters
  are declared, and `USE [db]; CREATE PROC` in one batch fails 111 even with
  no params — app behavior therefore sends the bare batch (no USE prefix).
- A SELECT with `@params` declared returns rows AND the correct count
  (probe9l); views/updates without params report counts correctly (j–k).

Fix: commit `6fc47b1` — the runner appends `(N rows affected)` to the message
only when N > 0. Commit `500278c` — the counted path binds ONLY `@stmt` (no
declared params); batches containing `#` temp refs stay on `simple_query`;
`SET NOCOUNT ON` stays silent. Live regression test:
`live_rows_affected_round_trip` (CREATE PROC + EXEC + DROP teardown).

### F2/F3 — Smart-run targets the wrong editor after tab switches

Running a statement from the context menu / shortcut sometimes hit the last
focused mirror instead of the focused one (editor-instance registry went
stale).

Fix: commit `48f3b04` — the registry re-registers on
`onDidFocusEditorWidget`, so smart-run always targets the focused mirror.

### F4 — Inverted split-drag direction

Dragging the results boundary up grew the pane (SSMS grows it downward).

Fix: commit `fcd4649` — SplitHandle reports boundary movement (positive =
down); EditorWorkspace subtracts it from the pane height.

### F5 — Results pane unusable after maximize (resize-after-maximize)

After maximizing the pane (persisted 918px in a 695px workspace), every
further interaction missed: `elementFromPoint` at the handle center returned
Monaco's `.view-line`, not the handle (`scripts/resize-probe.mjs`), and a
real 120px drag changed nothing (`scripts/resize-test-out.txt`).

Two compounding bugs:

1. The pane overflowed the window: `MAX_SPLIT_H = 4000` is window-independent,
   so a persisted height could exceed the workspace and clip past the bottom
   edge, pushing the boundary up until the editor's overflowed `.view-lines`
   won hit testing over the 8px handle.
2. No viewport clamp existed in JS, and the handle had no stacking priority.

Fix: clamp `resultsH` against the live workspace height
(`workspaceMaxSplitH` = workspace − 88px chrome, floor 120px; applied on drag
and normalized on mount), CSS safety net
`.nv-results-pane { max-height: calc(100% - 88px) }`, and
`.nv-split-handle { position: relative; z-index: 20 }`. Verified by
`visual-resize-test.mjs` re-run (all five drag/reset steps mutate geometry:
collapse 616→120, resize-back 316, dblclick reset 220 + cleared persistence)
plus unit tests in `src/util/split.test.ts` and
`EditorWorkspace.test.tsx` ("I-3 follow-up"). Commit `2d7ca4b`.

### Exercise parity results

All 22 assertions PASS (`scripts/ssms-exercise-out.txt`): result tabs, NULL
ghosts, rows-affected messages, batch-at-caret, syntax/PK/RAISERROR text,
PRINT, temp-table visibility across batches, cancel while running, and
SSMS-parity DDL silence (pure DROP batches correctly report no rows-affected
— commit `35f0e0b` corrected the cleanup assertion to match).

## Verification

- Rust: 326 tests pass, clippy clean.
- Frontend: 76 files / 1923 tests pass; tsc + eslint clean.
- Visual: `docs/screenshots/audit/` captures inspected full-picture; the DB
  indicator in the status bar confirms the query tab targets LiveDb.