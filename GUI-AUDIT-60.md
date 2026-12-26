# GUI Audit Batch 3 — 60 issues (tracker)

Rule: find 60 GUI issues, fix each with edge-case tests + individual commit,
delete this file when all 60 are done.

| # | Area | Issue | Status |
|---|------|-------|--------|
| 42 | Menu bar | Global Alt/F10 does not focus the menu bar — `onBarKeyDown` only fires when focus is already inside the bar; outside (Monaco/tree/grid) Alt does nothing | fixed |
| 43 | File menu | No "New query" item — palette-only (`t.palette.newQuery`); SSMS parity gap | fixed |
| 44 | Editor tabs | F2 on a focused tab does not start rename — only double-click does | fixed |
| 45 | Tools menu | Tools ▸ Delete connection deletes with NO confirm; sidebar + manager use two-step inline confirm | fixed |
| 46 | CrudGrid | Sort tooltip maps direction → current-state label while ResultGrid maps to next action — inconsistent, CrudGrid wrong | fixed |
| 47 | Keyboard | Ctrl+W closes a tab only while Monaco has focus (Monaco-scoped binding); no global binding | fixed |
| 48 | CrudGrid | Root lacks `role="grid"` + aria-label (ResultGrid has both) | fixed |
| 49 | Editor tabs | Tab strip has role=tab/tablist but no ArrowLeft/Right keyboard navigation | fixed |
| 50 | Dock tabs | Dock tab strip has role=tab/tablist but no arrow-key navigation | fixed |
| 51 | Keyboard | Ctrl+S saves only while Monaco has focus; no global binding | fixed |
| 52 | Palette | No Home/End keys to jump to first/last result | fixed |
| 53 | A11y | No `aria-live` anywhere: status-bar copy flash, connection status changes, import progress are silent to screen readers | fixed |
| 54 | Tree | No Ctrl+C on a focused tree row — copy only via context menu | fixed |
| 55 | CrudGrid | No Ctrl+V paste support (Ctrl+C copy exists) | fixed |
| 56 | ResultGrid | No PageUp/PageDown/Ctrl+Home keyboard navigation for long result sets | fixed |
| 57 | ResultGrid | "Copy all rows" omits the header row while Export dialog offers include-headers — inconsistent | fixed |
| 58 | Sidebar | Connection list has no filter/search box (tree has type-ahead only) | fixed |
| 59 | Settings | History cap number input accepts 0/NaN on every keystroke (min=1/max=5000 declared, never enforced on change) | fixed |
| 60 | Settings | Scheme delete is a single click with no confirm — every other destructive action is two-step | fixed |
| 61 | Updates | Help ▸ Check for updates stacks native alerts — re-triggering while the "up to date" modal is open queues another dialog ("stuck") | fixed |
| 62 | Query log | ⟳ refresh button is a bare glyph — no aria-label/title (export/clear/search all labelled) | fixed |
| 63 | Query log | Category filter options are hardcoded lowercase English (`editor`/`grid`/`internal`) — i18n gap + inconsistent casing | fixed |
| 64 | Menu bar | Dropdown items highlight via `data-active` only — no focus/aria-activedescendant on the open list | fixed |
| 65 | i18n | ResultsPane export summaries and SnippetsPanel export/import status strings are hardcoded English | fixed |
| 66 | Settings | Segmented controls (theme variant/density/motion) are role=group with plain buttons — no aria-pressed | fixed |
| 67 | ResultGrid | Data column headers lack role="columnheader"/aria-sort (only the gutter cell has them) | fixed |
| 68 | CrudGrid | Context menu bypasses shared ContextMenu — raw left/top, no viewport edge clamp | fixed |
| 69 | Tree | No expand-all/collapse-all affordance anywhere | fixed |
| 70 | Node inspector | "Open in editor" still missing — comment says M3, M3 shipped | fixed |
| 71 | Import wizard | Live progress readout has no aria-live/role=status — silent to screen readers | fixed |
| 72 | Palette | Result list is plain buttons — no role=listbox/option + aria-activedescendant | fixed |
| 73 | Sidebar | Connection reorder is drag-only — no keyboard alternative | fixed |
| 74 | Dock | Split bar (DockRenderer ~252) is role=separator + aria-orientation but has NO tabIndex/aria-label/keyboard resize — unlike SplitHandle/ColResizeHandle which are fully keyboard-accessible | fixed |
| 75 | Dock | Floating panel re-dock unreachable: `dockBack` (dockStore 183) exported + tested but never used in UI; the floating panel's "Float panel" button is a no-op | fixed |
| 76 | A11y | Settings/ConnectionManager/CommandPalette/About dialogs have role="dialog" but NO aria-modal (ImportWizard/ExportDialog have it) | fixed |
| 77 | Results | ResultsPane tab strip (123–138) has role=tab/tablist but no ArrowLeft/Right keyboard navigation | fixed |
| 78 | Query log | Row meta hardcodes `${r.snapshot.total_rows} rows` (line 220) and renders raw `r.status` — i18n gap | fixed |
| 79 | Settings | Theme cards have a "selected" class but no aria-pressed (same gap as segmented #66) | fixed |
| 80 | File menu | No "Save" item — only Save As (file.saveAs); SSMS parity gap (Ctrl+S is Monaco-scoped, #51) | fixed |
| 81 | Settings | Settings dialog gets no initial focus on open — every other dialog autoFocuses (Manager name, Palette input, Export first field) | fixed |
| 82 | A11y | No dialog restores focus to its trigger element on close (no restoreFocus/previouslyFocused anywhere) | fixed |
| 83 | A11y | Focus trap missing in Settings/ConnectionManager/CommandPalette/About — Tab escapes to background; ExportDialog traps correctly (reference) | fixed |
| 84 | Import wizard | Step indicator is data-active/data-done only (ImportWizard 344–356) — no aria-current for screen readers | fixed |
| 85 | Manager | No "Duplicate connection" action — manager has new/edit/delete/test only (Navicat parity) | fixed |
| 86 | CrudGrid | No Ctrl+A select-all — Ctrl+C copy exists, no select chord | fixed |
| 87 | Menu bar | Dropdown type-ahead missing — typing a letter in an open menu does not jump to the matching item | fixed |
| 88 | Menu bar | No Home/End keys in an open dropdown to jump to first/last runnable item | fixed |
| 89 | History | Single-row delete is one click with no confirm — clear-all is two-step (inconsistent) | fixed |
| 90 | ER diagram | DiagramPanel nodes are mouse-only - no keyboard access, no ARIA roles anywhere in the panel | fixed |
| 91 | CrudGrid | No Ctrl+D row duplicate (Navicat parity) | fixed |
| 92 | ResultGrid | No row-count/truncation indicator - total_rows vs loaded count invisible; user cannot tell a truncated result is truncated | fixed |
| 93 | Editor tabs | No "Close all tabs" command anywhere - tab context menu offers only Rename/Close | fixed |
| 94 | Logs | Query log + history never show WHEN a statement ran — `at_ms`/`created_at` recorded in data but never rendered | fixed |
| 95 | History | HistoryPanel meta renders raw `r.status` + English-only pluralCount — i18n gap (same family as #78) | fixed |
| 96 | CrudGrid | "Reload" silently discards ALL unsaved edits (reloadDoc clears edits/deleted/inserts, no confirm when pending changes exist) | fixed |
| 97 | Palette | CommandPalette dialog (role=dialog, line 310) has no aria-label — unnamed dialog for screen readers | fixed (in #76) |
| 98 | Grids | ResultGrid/CrudGrid data rows lack role=row/gridcell + aria-rowcount/aria-rowindex - only header divs have role=row; virtualized rows are unstructured divs | fixed |
| 99 | Status bar | StatusBar shows static "Ready" while a run is in flight - no busy indicator (run summary is hidden during runs) | fixed |
| 100 | Grids | Grid filter inputs (ResultGrid + CrudGrid) give no match count / zero-match feedback - empty grid after filtering is indistinguishable from "no matches" | fixed |
| 101 | Keyboard | One Escape closes ALL open overlays at once (App.tsx 117–127 closes Manager+Palette+Settings+Import+About together) — should close only the topmost | fixed |

## Verified false positives (do not fix)
- Tabs dropping after wizard/settings/palette/manager Escape — probe timing artifact; tabs survive.
- Import wizard Next pre-file — correctly disabled; path shown once picked.
- Connection manager validation — works (`nv-conn-result err`).
- About dialog Close — works.
- Update check uses native alert (not DOM) — works.
- Snippets "Insert into editor" — disabled when no active tab (correct).
- ER Diagram / Node Inspector empty states — present (`t.diagram.empty`).
- Floating dock panels covering workspace — recoverable via header buttons, by design.
- Query log clear, snippets delete, settings reset — all two-step confirmed.
- Import wizard Back/Cancel — present.