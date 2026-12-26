# Batch 4 — GUI audit with real user input (issues #102+)

Rules: fix each issue with multiple edge-case tests + individual commit; delete this file when done;
run full gates (vitest ×6+, tsc, eslint 0 errors, cargo test, clippy); push to `Github` master.

**STANDING DIRECTIVE (user, 2026-12-26):** After fixes, systematically verify positioning of EVERY
dialog/widget/popup/overlay — measure live bounding rects (centering + overflow), at multiple window
sizes. Do not trust behavior-only probes. Known-broken overlays below (#102, #103) came from exactly
this gap: equal-specificity CSS source order decided `.nv-overlay` flex-end over the centering rules.

## Confirmed issues

| # | Area | Issue | Evidence |
|---|------|-------|----------|
| 102 | Import wizard | Import CSV dialog pinned to right edge, not centered (`.import-overlay` centering rule at App.css:1371 loses to `.nv-overlay` flex-end at 2141, same specificity) | rect x=284 w=980 vw=1264 → right margin 0; screenshot t8 |
| 103 | Export dialog | Same source-order bug: `.export-overlay` (App.css:1351) loses centering → pinned right | same root cause |
| 104 | Editor shortcuts | Ctrl+W "Close tab" silently no-ops on CRUD grid tabs — `closeActiveTab` reads Monaco registry, grid tabs never mount Monaco | live: 7 tabs, Ctrl+W → 7 |
| 105 | Editor shortcuts | Ctrl+W/Ctrl+S fire even when a modal overlay is open (App.tsx:123-137 runs behind dialogs) | live: Settings open, Ctrl+W closed a tab |
| 106 | Window scroll | `html, body, #root` height:100% but no `overflow:hidden` → whole-window scroll on wheel chaining | user screenshot; doc never overflows in tested sizes → preventive CSS fix + `overscroll-behavior:contain` |
| 107 | Tree a11y | Row action buttons reveal only on `:hover`/`.selected`; focused (`:focus-visible`) row keeps `display:none` → unreachable by Tab | CSS audit |
| 108 | Tree a11y | 0 tree rows expose `aria-expanded` on the caret button | live eval |
| 109 | Result grid a11y | ~~no role=grid~~ FALSE POSITIVE — role=grid/row/gridcell present; replace candidate | live eval |
| 110 | New-query feedback | "New query"/"Open in editor" with a tree node selected creates a tab with no visible feedback (NodeDetail covers tab bar) | live: 6→7 tabs, pane unchanged |
| 111 | Grid save | Phantom "Id 1→1" change listed in Review dialog on a pristine buffer; Save enabled with no edits | live review dialog |
| 112 | Grid dirty state | Adding a row (`.nv-grid-row.insert`) does not mark the grid tab dirty — no unsaved dot, unlike code tabs | live: tabDot=false with insert pending |
| 113 | Menu mnemonics | Alt+<letter> never opens the matching top menu (no altKey handler); native expectation is Alt+F opens File | live: Alt+F → menuOpen=false |
| 114 | Small window | Inspector column cut off at 460×330 window | live screenshot |
| 115 | Snippets | Delete button aria-label stays "Delete snippet" when armed (never becomes "Confirm delete") | SnippetsPanel.tsx:228 |
| 116 | ConnectionManager | `deleteConnection` promise without catch (line 541) — failure silently lost | code audit |
| 117 | MenuBar | confirm-open IIFE without catch (164–167) | code audit |
| 118 | SqlEditor | Monaco dynamic import: no catch, no loading state (85–142) | code audit |
| 119 | fileActions | `openSqlFile` swallows file read errors (38–40) | code audit |
| 120 | ResultGrid | copyAllRows gives no user feedback | code audit |
| 121 | ResultGrid | load error has no Retry (445) while CrudGrid (898) does | code audit |
| 122 | ResultsPane | Export buttons never disabled while an export is in flight (211) | code audit |
| 123 | ImportWizard | `pickFile` without try/catch (227) | code audit |
| 124 | ImportWizard | Run report hardcoded English (603) — i18n | code audit |
| 125 | DiagramPanel | `loadGraph` without generation guard (360) — stale responses can overwrite | code audit |
| 126 | DiagramPanel | layout reset without catch (546) | code audit |
| 127 | DiagramPanel | drag-position persist without catch (589) | code audit |
| 128 | Welcome | Palette button shows raw shortcut text only (30) — i18n | code audit |
| 129 | Welcome | Hardcoded hint string (41) — i18n | code audit |
| 130 | ConnectionManager | Hardcoded literals (215, 312, 566) — i18n | code audit |
| 131 | MenuBar | Hardcoded dock panel titles (206–215) — i18n | code audit |
| 132 | HistoryPanel | copyText result ignored (203); QueryLogPanel (257) same | code audit |
| 133 | Tree | copyText results ignored (147, 405, 418, 481, 494) | code audit |
| 134 | EditorWorkspace | closeAllTabs sequential awaits without catch (166–181) | code audit |
| 135 | Sidebar | runDelete swallows errors (102) | code audit |
| 136 | Grid keyboard | Enter/F2 commit leaves focus on BODY — arrows/typing dead until re-click (spreadsheet flow broken after commit) | live: ArrowDown no-op after Enter commit |
| 137 | Settings schemes | Enter in "Scheme name" input doesn't save (button-only); label ends "…" implying a dialog that never opens | live probe |
| 138 | Import wizard small-window | At 460×330 wizard body doesn't scroll: footer Cancel/Next overlaps Delimiter row; Encoding clipped; card still right-pinned | screenshot t10 |
| 139 | Window menu | "Close window" never closes: close→CloseRequested→prevent→flush→`w.destroy()` but `core:window:allow-destroy` missing from capabilities/default.json → ACL error swallowed | live: invoke destroy → "not allowed by ACL"; process alive |
| 140 | Sidebar a11y | Connection list has no arrow-key selection nav — only Tab between buttons; Alt+Arrow reorders only while focused | Sidebar.tsx:174-178 (moveBy=reorder) |
| 141 | Grid filter | Escape in "Filter loaded rows" input does not clear the filter (must reselect+delete text) | live: val stays "zzz", rows 0 |

## Open audit areas (to reach 60)
- Dock float/mirror/untab flow, dock panel resize persistence
- Query log export button, History clear-all flow
- Settings: export/import/reset controls, density + motion changes live
- Grid keyboard: arrows/type-to-edit (803), Ctrl+Z undo inside grid, paste into cell
- Monaco: Ctrl+Z/Y, Ctrl+X cut, find replace
- Connection list keyboard nav + Enter to connect
- Tooltip clipping at screen edges; ctx menu near right/bottom edge
- Import wizard full flow (native file dialog via UIA)
- Window menu Minimize/Close-window live behavior
- About dialog content/links