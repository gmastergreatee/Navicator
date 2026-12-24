# M8 — History, snippets & query log

**Status:** ✅ done — Stage A ✅ (`50fd23d`) · Stage B ✅ (`0debf4b`) ·
Stage C ✅ (query log) · **Depends on:** M1 (storage), M3 (execution
hook), M4 (grid save hooks) · **Blocks:** —

**Stage A:** schema v3 (history + snippets tables), `editor_run` recording
hook with cap/prune, six backend commands, live env tests.
**Stage B:** History panel (search-on-Enter, connection filter, re-run → new
tab, copy, delete, two-step clear, privacy hint), snippets library (CRUD,
insert-at-cursor, JSON import/export via backend path commands), settings
toggles (history off / cap 1..5000, mirrored to flat backend keys), View menu
+ command palette entries, `ensurePanel` dock op. 269 Rust + 1091 frontend
tests, clippy + tsc clean.
**Stage C:** in-memory query-log ring buffer (`querylog.rs`, cap 500,
memory-only, single-guard concurrency) fed by a `LoggingSession` decorator
applied inside `SessionPool::open` — both pools log through one chokepoint.
Categories per the roadmap: `Session::query` → `editor` (with first-result-set
snapshot), grid open/save → `grid`, catalog/DDL/completion/diagram →
`internal` (operation descriptors, not raw SQL). Snapshots are size-capped
(first 10 rows / 64KB, whichever bites first; `total_rows` preserved). Backend
commands `query_log_list`/`query_log_clear`; Query Log panel (opt-in
`main:querylog`, category/search filters, client-side connection filter,
snapshot disclosure, two-step clear) + View menu and palette entries.
284 Rust + 1102 frontend tests, clippy + tsc clean.

## Goal

Query history that survives restarts and is searchable; a personal snippet
library; and — user directive, 2026-12-20 — a **query log** showing EVERY
statement Navicator sends: user-run scripts *and* app-internal queries, in a
collapsible, categorized panel. Each logged statement also keeps a small
**result snapshot** (size-capped preview; huge results keep only the snapshot)
rendered in the UI's results-grid style.

## Tasks

1. **History recording:** hook into `query_execute` — record
   `{ connection_id, database, sql, started_at, duration_ms, row_count,
   status }` in SQLite. Cap + prune setting (default keep 500, configurable;
   prune oldest on overflow).
2. **History UI:** panel listing recent queries (connection badge, DB,
   duration, status icon); search (text + filter by connection/date);
   actions: re-run (loads SQL into a new tab), copy, delete; clear all with
   confirm.
3. **Snippet library:** CRUD for `{ title, sql, tags }`; insert-at-cursor
   into the active editor; tag filtering; search.
4. **Snippet import/export:** JSON file (no secrets involved).
5. **Privacy:** everything local; no history leaves the machine; settings to
   disable history entirely or per-connection. The query log is memory-only —
   it never touches disk and clears on exit.
6. **Query log recording:** an in-memory ring buffer capturing EVERY statement
   the process sends — editor batches, grid CRUD saves, internal catalog /
   completion / connection queries — each with timestamp, connection, database,
   source category (`editor` / `grid` / `internal`), duration and outcome.
7. **Result snapshots:** every log entry keeps a size-capped preview of its
   result (first N rows within M bytes; cap configurable). Huge results store
   only the snapshot, never the full payload. Snapshots render through the
   existing results-grid component so a logged query is inspectable at a glance.
8. **Query log UI:** collapsible panel — shown or hidden at the user's
   discretion — grouped by source category, searchable, with a per-entry detail
   view (SQL + result snapshot).

## Acceptance criteria

- History survives app restart; search returns correct results; re-run
  reproduces the query in a fresh tab.
- Snippet CRUD + insert-at-cursor works; JSON export/import round-trips.
- Prune setting honored (verified with a forced overflow test).
- History-off setting records nothing.
- Query log lists user-run AND internal statements under the right categories;
  each entry's result snapshot renders in the grid UI; a forced huge-result
  query stores only the capped snapshot (adversarial size test included).
- Log panel hides/shows on demand and clears correctly.

## Notes

- Small milestone by design — it's mostly CRUD over SQLite plus UI polish.
- Keeps the "nothing leaves your machine" promise intact (no cloud history).
