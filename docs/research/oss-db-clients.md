# Research: open-source database clients — SQL editor & results handling

Date: 2026-12-19. Purpose: ground the M3 (SQL editor) UI design in how real
clients handle multi-statement scripts, result tabs, messages, and shortcuts.
Sources are linked inline; anything marked **[unverified]** is general knowledge
not re-checked against a live source on this date.

## Summary

| Client | Multi-statement results model | Messages / execution log | Tab persistence |
|---|---|---|---|
| Azure Data Studio | Result-set tabs inside the results area (switch by tab) | Output/messages pane | Notebooks persist; editor tabs session-scoped |
| DBeaver | Three modes: statement / script-in-one-tab / **one result tab per statement** | Per-tab execution status | SQL editor tabs persisted between sessions |
| Beekeeper Studio | Dropdown (bottom-left of results window) picks which query's output | Execution status in results area | "Saves tabs between sessions" (features page) |
| HeidiSQL | Subtabs inside the query tab, **default cap 10** (configurable) | Status bar + per-tab messages | Query tabs persisted |
| pgAdmin 4 | Results grid; multiple Query-tool copies in individual tabs | **Messages tab**: server messages + execution details on success | Query tool tabs session-scoped |

## Findings per client

### Azure Data Studio (MIT, VS Code-based)
- Multiple result sets are surfaced as switchable tabs within the results area;
  a known bug shows duplicate grids when switching away and back with streaming
  off ([microsoft/azuredatastudio#3601](https://github.com/microsoft/azuredatastudio/issues/3601)).
- "Editor Layout → Grid (2×2)" lets users view several editor panes at once
  ([Microsoft Q&A 1353385](https://learn.microsoft.com/en-us/answers/questions/1353385/multiple-results-tabs-in-ads)).
- Takeaway: result-set tabs are the accepted pattern; grid layouts are an
  advanced-user option, not the default.

### DBeaver (open source)
- Explicitly offers three execution modes ([DBeaver docs — SQL Execution](https://dbeaver.com/docs/team-edition/desktop/SQL-Execution)):
  - **Execute Statement** — one statement, one result tab.
  - **Execute SQL Script** (Alt+X) — whole script; results in ONE tab with a
    multiple-results view toggle ([SQL editor overview](https://dbeaver.com/docs/dbeaver/24.0/SQL-Editor)).
  - **Execute Statements In Separate Tabs** — every statement gets its own
    result tab.
- Known wart: each per-statement tab showed the same (last) SQL text
  ([dbeaver#36790](https://github.com/dbeaver/dbeaver/issues/36790)) — label tabs
  with the ACTUAL statement text, not a shared buffer reference.
- Takeaway: per-statement result tabs are a first-class, user-selectable mode in
  the most popular OSS client; Navicator's locked design (one tab per executed
  batch) matches it.

### Beekeeper Studio (open source)
- Multiple statements run as one execution → a dropdown at the bottom-left of
  the results window switches between each query's output
  ([Release 1.4 notes](https://beekeeperstudio.io/blog/release-1.4),
  [SQL editor docs](https://docs.beekeeperstudio.io/user_guide/using-the-sql-editor)).
- Community asked for per-run result tabs preserving history
  ([beekeeper#4069](https://github.com/beekeeper-studio/beekeeper-studio/issues/4069));
  a keyboard shortcut to switch between multiple query results was added
  ([issue #1669 / PR #1686](https://github.com/beekeeper-studio/beekeeper-studio/pull/1686)).
- Takeaway: the dropdown model is considered inferior for scripts (users asked
  for tabs); if a selector exists, it needs keyboard switching.

### HeidiSQL (open source)
- Multiple result sets from one batch open as SUBTABS inside the query tab, up
  to a configurable maximum, **default 10**
  ([forum t=5867](https://heidisql.com/forum.php?t=5867)).
- Tab labels: table name when determinable by parsing the query, otherwise
  "Result #1", "Result #2"… ([forum t=7852](https://heidisql.com/forum.php?t=7852));
  mislabeled tabs were a real bug source ([HeidiSQL#1984](https://github.com/HeidiSQL/HeidiSQL/issues/1984)).
- Alt+Left / Alt+Right cycles result tabs (edge case: empty results blocked
  switching — [forum t=39106](https://heidisql.com/forum.php?t=39106)).
- Takeaway: cap + label fallback ("Result #N") is proven UX; make the cap
  visible and configurable rather than silently evicting.

### pgAdmin 4 (open source, PostgreSQL-first)
- Query tool output panel has a **Messages tab**: server messages on error AND
  execution details on success ([pgAdmin docs — Query Tool](https://pgadmin.org/docs/pgadmin4/latest/query_tool.html)).
- Multiple copies of the Query tool open in individual tabs.
- Takeaway: validates Navicator's Messages-tab design (synthesized from
  per-batch outcomes + captured tiberius chatter) as the SSMS-parity norm.

### OmniDB
- **[unverified]** — no authoritative current source found in this pass;
  re-check before relying on it (project activity has slowed).

## Implications for Navicator M3 (Stage C/D design input)

1. **Locked design validated**: one result tab per executed batch + a Messages
   tab matches DBeaver's separate-tabs mode and pgAdmin/SSMS Messages parity.
2. **Tab labels**: statement text when short/determinable, else "Result #N"
   (HeidiSQL precedent; avoid the DBeaver shared-buffer wart).
3. **Selector fallback**: if result tabs overflow, a dropdown-style selector is
   acceptable ONLY with keyboard switching (Beekeeper lesson).
4. **Caps must be visible**: HeidiSQL's default-10 subtab cap vs Navicator's
   5-run store cap per connection — the UI should surface eviction ("older
   results dropped") rather than fail silently.
5. **Keyboard**: Alt+Left/Right (HeidiSQL) or Ctrl+PageUp/PageDown for result-tab
   switching; add to the M3 shortcut list and command palette.
6. **Persistence**: tab state surviving window close/reopen is an expected
   feature in Beekeeper/DBeaver — matches the M3 acceptance criterion.

## Sources
- https://github.com/microsoft/azuredatastudio/issues/3601
- https://learn.microsoft.com/en-us/answers/questions/1353385/multiple-results-tabs-in-ads
- https://dbeaver.com/docs/team-edition/desktop/SQL-Execution
- https://dbeaver.com/docs/dbeaver/24.0/SQL-Editor
- https://github.com/dbeaver/dbeaver/issues/36790
- https://beekeeperstudio.io/blog/release-1.4
- https://docs.beekeeperstudio.io/user_guide/using-the-sql-editor
- https://github.com/beekeeper-studio/beekeeper-studio/issues/4069
- https://github.com/beekeeper-studio/beekeeper-studio/pull/1686
- https://heidisql.com/forum.php?t=5867 · t=7852 · t=39106
- https://github.com/HeidiSQL/HeidiSQL/issues/1984
- https://pgadmin.org/docs/pgadmin4/latest/query_tool.html
