# Batch 4 â€” GUI audit with real user input (issues #102+)

Rules: fix each issue with multiple edge-case tests + individual commit; delete this file when done;
run full gates (vitest Ã—6+, tsc, eslint 0 errors, cargo test, clippy); push to `Github` master.

**STANDING DIRECTIVE (user, 2026-12-26):** After fixes, systematically verify positioning of EVERY
dialog/widget/popup/overlay â€” measure live bounding rects (centering + overflow), at multiple window
sizes. Do not trust behavior-only probes. Known-broken overlays below (#102, #103) came from exactly
this gap: equal-specificity CSS source order decided `.nv-overlay` flex-end over the centering rules.

## Confirmed issues

| # | Area | Issue | Evidence |
|---|------|-------|----------|
| 102 | Import wizard | Import CSV dialog pinned to right edge, not centered (`.import-overlay` centering rule at App.css:1371 loses to `.nv-overlay` flex-end at 2141, same specificity) | rect x=284 w=980 vw=1264 â†’ right margin 0; screenshot t8 **FIXED** |
| 103 | Export dialog | Same source-order bug: `.export-overlay` (App.css:1351) loses centering â†’ pinned right | same root cause **FIXED** |
| 104 | Editor shortcuts | Ctrl+W "Close tab" silently no-ops on CRUD grid tabs â€” `closeActiveTab` reads Monaco registry, grid tabs never mount Monaco | live: 7 tabs, Ctrl+W â†’ 7 **FIXED** |
| 105 | Editor shortcuts | Ctrl+W/Ctrl+S fire even when a modal overlay is open (App.tsx:123-137 runs behind dialogs) | live: Settings open, Ctrl+W closed a tab **FIXED** |
| 106 | Window scroll | `html, body, #root` height:100% but no `overflow:hidden` â†’ whole-window scroll on wheel chaining | user screenshot; doc never overflows in tested sizes â†’ preventive CSS fix + `overscroll-behavior:contain` **FIXED** |
| 107 | Tree a11y | Row action buttons reveal only on `:hover`/`.selected`; focused (`:focus-visible`) row keeps `display:none` â†’ unreachable by Tab | CSS audit **FIXED** |
| 108 | Tree a11y | 0 tree rows expose `aria-expanded` on the caret button | live eval **FIXED** |
| 109 | Result grid a11y | Header row cells are plain divs with no `role=columnheader` (grid/row/gridcell exist, headers don't) â€” SRs can't associate columns with cells; header also lacks `aria-sort` | live eval: header row children role=null **FIXED** |
| 110 | New-query feedback | "New query"/"Open in editor" with a tree node selected creates a tab with no visible feedback (NodeDetail covers tab bar) | live: 6â†’7 tabs, pane unchanged **FIXED** |
| 111 | Grid save | Phantom "Id 1â†’1" change listed in Review dialog on a pristine buffer; Save enabled with no edits | live review dialog **FIXED** |
| 112 | Grid dirty state | Adding a row (`.nv-grid-row.insert`) does not mark the grid tab dirty â€” no unsaved dot, unlike code tabs | live: tabDot=false with insert pending **FIXED** |
| 113 | Menu mnemonics | Alt+<letter> never opens the matching top menu (no altKey handler); native expectation is Alt+F opens File | live: Alt+F â†’ menuOpen=false **FIXED** |
| 114 | Small window | Inspector column cut off at 460Ã—330 window | live screenshot **FIXED** |
| 115 | Snippets | Delete button aria-label stays "Delete snippet" when armed (never becomes "Confirm delete") | SnippetsPanel.tsx:228 **FIXED** |
| 116 | ConnectionManager | `deleteConnection` promise without catch (line 541) â€” failure silently lost | code audit **FIXED** |
| 117 | MenuBar | confirm-open IIFE without catch (164â€“167) | code audit **FIXED** |
| 118 | SqlEditor | Monaco dynamic import: no catch, no loading state (85â€“142) | code audit **FIXED** |
| 119 | fileActions | `openSqlFile` swallows file read errors (38â€“40) | code audit **FIXED** |
| 120 | ResultGrid | copyAllRows gives no user feedback | code audit **FIXED** |
| 121 | ResultGrid | load error has no Retry (445) while CrudGrid (898) does | code audit **FIXED** |
| 122 | ResultsPane | Export buttons never disabled while an export is in flight (211) | code audit **FIXED** |
| 123 | ImportWizard | `pickFile` without try/catch (227) | code audit **FIXED** |
| 124 | ImportWizard | Run report hardcoded English (603) â€” i18n | code audit **FIXED** |
| 125 | DiagramPanel | `loadGraph` without generation guard (360) â€” stale responses can overwrite | code audit **FIXED** |
| 126 | DiagramPanel | layout reset without catch (546) | code audit **FIXED** |
| 127 | DiagramPanel | drag-position persist without catch (589) | code audit **FIXED** |
| 128 | Welcome | Palette button shows raw shortcut text only (30) â€” i18n | code audit **FIXED** |
| 129 | Welcome | Hardcoded hint string (41) â€” i18n | code audit **FIXED** |
| 130 | ConnectionManager | Hardcoded literals (215, 312, 566) â€” i18n | code audit **FIXED** |
| 131 | MenuBar | Hardcoded dock panel titles (206â€“215) â€” i18n | code audit **FIXED** |
| 132 | HistoryPanel | copyText result ignored (203); QueryLogPanel (257) same | code audit **FIXED** |
| 133 | Tree | copyText results ignored (147, 405, 418, 481, 494) | code audit **FIXED** |
| 134 | EditorWorkspace | closeAllTabs sequential awaits without catch (166â€“181) | code audit **FIXED** |
| 135 | Sidebar | runDelete swallows errors (102) | code audit **FIXED** |
| 136 | Grid keyboard | Enter/F2 commit leaves focus on BODY â€” arrows/typing dead until re-click (spreadsheet flow broken after commit) | live: ArrowDown no-op after Enter commit **FIXED** |
| 137 | Settings schemes | Enter in "Scheme name" input doesn't save (button-only); label ends "â€¦" implying a dialog that never opens | live probe **FIXED** |
| 138 | Import wizard small-window | At 460Ã—330 wizard body doesn't scroll: footer Cancel/Next overlaps Delimiter row; Encoding clipped; card still right-pinned | screenshot t10 **FIXED** |
| 139 | Window menu | "Close window" never closes: closeâ†’CloseRequestedâ†’preventâ†’flushâ†’`w.destroy()` but `core:window:allow-destroy` missing from capabilities/default.json â†’ ACL error swallowed | live: invoke destroy â†’ "not allowed by ACL"; process alive **FIXED** |
| 140 | Sidebar a11y | Connection list has no arrow-key selection nav â€” only Tab between buttons; Alt+Arrow reorders only while focused | Sidebar.tsx:174-178 (moveBy=reorder) **FIXED** |
| 141 | Grid filter | Escape in "Filter loaded rows" input does not clear the filter (must reselect+delete text) | live: val stays "zzz", rows 0 **FIXED** |
| 142 | View menu | Dock-panel items (Query History/Snippets/Query Log) never show the open-state "âœ“" checkmark, unlike "âœ“Connection list"; no way to see which panels are open from the menu | live: history panel open, menu check span empty while Connection list shows âœ“ **FIXED** |
| 143 | Grid undo | Ctrl+Z / Editâ†’Undo do nothing on grid tabs â€” `undoActive` wraps Monaco only (`withInstance`); committed cell edits can't be undone (grid has no undo stack) | live: typed "a"â†’Enter committed, Ctrl+Z â†’ cell stays "a" | **FIXED** |
| 144 | Dock resize | Custom dragged split size never survives restart: boot restores the session, then `syncEdge` (AppShell.tsx:166) forces the connections slot to the mode-default 0.24/0 and re-persists, clobbering the custom size (also on every mode switch) | live: dragged to 467px (0.3627 persisted in DB) â†’ restart â†’ 313px, DB back to 0.24 | **FIXED** |
| 145 | Grid paste | Ctrl+V / Editâ†’Paste do nothing on grid tabs: ResultGrid has no paste handler and `pasteActive` (editor/actions.ts:149) is Monaco-only; copying works (Ctrl+C line 414) but paste is silently dropped | live: cell selected â†’ Ctrl+V â†’ activeElement stays the grid div, no cell input opens; code grep: no onPaste in ResultGrid | **FIXED** |
| 146 | Import wizard position | `.import-overlay { justify-content: center }` (App.css:1371) is overridden by the later `.nv-overlay { justify-content: flex-end }` (App.css:2147) â€” same specificity, later source wins â€” so the wizard hugs the RIGHT edge instead of centering at every window width | live at 444Ã—321: card x=27 w=417 â†’ right edge exactly 444 (flex-end), off-center +13px; settings/manager/about/palette all center correctly **FIXED** |
| 147 | Export dialog position | Same cascade bug as #146 for `.export-overlay` (App.css:1351, "compact CENTERED card" per its own comment) â€” renders right-hugging | live at 1280Ã—800: card x=504 w=760 â†’ right edge 1264=vw, off-center +252px **FIXED** |
| 148 | Editor commands dead on grid tabs | The active-editor registry (activeEditor.ts) only holds Monaco instances, so on a grid-doc tab Ctrl+W (closeActiveTab, actions.ts:104), Editâ†’Undo/Cut/Copy/Paste/Select-all/Find and the whole Edit menu render disabled â€” grid tabs get none of the workspace commands even though the grid has its own Ctrl+C | live: active tab = grid doc â†’ Ctrl+W no-op (3 tabs unchanged); Edit menu all disabled except Preferences **FIXED** |
| 149 | Grid pagination enabled on single page | Â«/â€¹/â€º/Â» stay enabled whenever a doc exists; on a table that fits one page they are silent no-ops (gotoRow clamps, scrollTop already 0 â€” CrudGrid.tsx:647-661), giving no disabled state and no feedback | live at 1280Ã—800: 3-row table â†’ all four buttons disabled=false; .nv-result-grid scrollHeight==clientHeight (524) so â€º cannot move anything | **FIXED** |
| 150 | NodeDetail has no dismissal | Single-clicking a tree node sets selectedNode, and AppShell.tsx:210 replaces the ENTIRE Query Editor workspace (all editor/grid tabs) with NodeDetail; the detail has no close/âœ• button and Escape does nothing â€” the only ways back are double-clicking a table/view (selectConnection clears it, Tree.tsx:347) or switching connections | live: select node â†’ .nv-editor-workspace unmounted (tabs []); Escape â†’ still NodeDetail; dblclick AcademicSession â†’ tabs [AcademicSession, AcademicSession, Query 1, Query 2] return | **FIXED** |
| 151 | Add-row save reveals NOT NULL columns one at a time via raw error | On a table whose PK/audit columns are NOT NULL with no default (AcademicSession: Id, Start, End, CreatedBy, CreatedOn, UpdatedBy, UpdatedOn), "Add row (defaults)" + Save fails with the raw tiberius message â€” "mssql: Token error: 'Cannot insert the value NULL into column 'Id' â€¦ executing  on line 7 (code: 515, state: 2, class: 16)" (note double space in "executing  on line") â€” and each retry reveals only the NEXT missing column (Id â†’ Start â†’ CreatedOn); no hint lists the cells to fill, and the banner keeps the full server noise | live: 4 sequential failed saves before success; after filling all cells the insert persisted (Reload shows Id=999; Save disabled, banner null) | **FIXED** |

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
