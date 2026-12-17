# M3 — SQL editor & results grid

**Status:** ⬜ planned · **Depends on:** M2 · **Blocks:** M4, M7

## Goal

The core loop: write T-SQL, run it, see results — tabs, autocomplete,
pagination, export.

## Tasks

1. **Editor pane:** Monaco wrapper with SQL highlighting; multi-tab workspace
   (each tab: editor + its own session state); tab restore on restart.
2. **Batch execution:** split script on `GO` lines; execute sequentially;
   collect all result sets; per-batch error reporting with message + batch
   index.
3. **Results grid:** virtualized table; column type badges; row numbers;
   copy cell/row/column; **export CSV** from any result set (streams through
   the Rust CSV writer).
4. **Pagination:** backend holds result sets; `query_page` fetches ranges;
   default cap 10,000 rows loaded with "load more"; large-result UX.
5. **Autocomplete:** Monaco completion provider over cached schema metadata
   (tables, columns, functions, T-SQL keywords); context-aware (after `FROM`
   suggest tables, after `JOIN`/`.` suggest columns of that alias/table where
   inferable).
6. **Timing & status:** per-statement duration in the status bar; row counts.
7. **Keyboard:** run (F5), run selection (Ctrl+E is Navicat's; pick our own
   documented default), save tab, close tab.

## Acceptance criteria

- Multi-result-set scripts render as separate grids.
- 100k-row query: first page < 3 s, paging < 300 ms, smooth scroll.
- Autocomplete completes schema objects accurately (tested against a real DB).
- Errors (syntax, permission, timeout) surface clearly without losing the
  typed SQL.

## Notes

- Keep execution state in Rust per session; the frontend never re-parses SQL
  for correctness, only for highlighting/completion.
- The results grid component is shared with M4's CRUD grid — build it well.