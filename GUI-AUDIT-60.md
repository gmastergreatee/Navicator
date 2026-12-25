# GUI Audit Batch 3 — 60 issues (tracker)

Rule: find 60 GUI issues, fix each with edge-case tests + individual commit,
delete this file when all 60 are done.

| # | Area | Issue | Status |
|---|------|-------|--------|
| 42 | Menu bar | Global Alt/F10 does not focus the menu bar — `onBarKeyDown` only fires when focus is already inside the bar; outside (Monaco/tree/grid) Alt does nothing | open |
| 43 | File menu | No "New query" item — palette-only (`t.palette.newQuery`); SSMS parity gap | open |
| 44 | Editor tabs | F2 on a focused tab does not start rename — only double-click does | open |
| 45 | Tools menu | Tools ▸ Delete connection deletes with NO confirm; sidebar + manager use two-step inline confirm | open |
| 46 | CrudGrid | Sort tooltip maps direction → current-state label while ResultGrid maps to next action — inconsistent, CrudGrid wrong | open |
| 47 | Keyboard | Ctrl+W closes a tab only while Monaco has focus (Monaco-scoped binding); no global binding | open |
| 48 | CrudGrid | Root lacks `role="grid"` + aria-label (ResultGrid has both) | open |
| 49 | Editor tabs | Tab strip has role=tab/tablist but no ArrowLeft/Right keyboard navigation | open |
| 50 | Dock tabs | Dock tab strip has role=tab/tablist but no arrow-key navigation | open |
| 51 | Keyboard | Ctrl+S saves only while Monaco has focus; no global binding | open |
| 52 | Palette | No Home/End keys to jump to first/last result | open |
| 53 | A11y | No `aria-live` anywhere: status-bar copy flash, connection status changes, import progress are silent to screen readers | open |
| 54 | Tree | No Ctrl+C on a focused tree row — copy only via context menu | open |
| 55 | CrudGrid | No Ctrl+V paste support (Ctrl+C copy exists) | open |
| 56 | ResultGrid | No PageUp/PageDown/Ctrl+Home keyboard navigation for long result sets | open |
| 57 | ResultGrid | "Copy all rows" omits the header row while Export dialog offers include-headers — inconsistent | open |
| 58 | Sidebar | Connection list has no filter/search box (tree has type-ahead only) | open |
| 59 | Settings | History cap number input accepts 0/NaN on every keystroke (min=1/max=5000 declared, never enforced on change) | open |
| 60 | Settings | Scheme delete is a single click with no confirm — every other destructive action is two-step | open |
| 61 | Updates | Help ▸ Check for updates stacks native alerts — re-triggering while the "up to date" modal is open queues another dialog ("stuck") | fixed |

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