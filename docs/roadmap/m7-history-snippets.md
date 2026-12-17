# M7 — History & snippets

**Status:** ⬜ planned · **Depends on:** M1 (storage), M3 (execution hook) · **Blocks:** —

## Goal

Query history that survives restarts and is searchable; a personal snippet
library.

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
   disable history entirely or per-connection.

## Acceptance criteria

- History survives app restart; search returns correct results; re-run
  reproduces the query in a fresh tab.
- Snippet CRUD + insert-at-cursor works; JSON export/import round-trips.
- Prune setting honored (verified with a forced overflow test).
- History-off setting records nothing.

## Notes

- Small milestone by design — it's mostly CRUD over SQLite plus UI polish.
- Keeps the "nothing leaves your machine" promise intact (no cloud history).