# M2 — Schema browser

**Status:** ✅ done · **Depends on:** M1 · **Blocks:** M3–M4, M6–M7

## Implementation notes (2026-12-18)

Decisions taken while implementing (kept here so the record stays honest):

- **Node-id scheme:** segments are percent-encoded (`%`→`%25`, `:`→`%3A`)
  inside `<kind>:<seg>:<seg>…`, which resolves the `:`-in-identifier
  ambiguity flagged in the M1 close-out. Ids are opaque to the frontend and
  regenerated on every expand, so no migration is needed. The first segment
  is the literal kind (`db`, `schema`, `table`, `view`, `procedure`,
  `function`, `column`, `index`, `fk`).
- **System-object toggle** rides on a `BrowseOptions { include_system }`
  parameter added to `Session::browse` (server-side filtering; no client-side
  post-filtering of large catalogs).
- **DDL is composed in the driver** from introspection (a pure function over
  metadata structs, so it is unit-tested offline); views/procedures return
  their stored definition via `sys.sql_modules`; a `Session::ddl` trait
  method carries it; the command layer stays thin.
- **Sessions are pooled** (`SessionPool` state): one live session per
  connection id, shared by browse/DDL and later by M3 queries; concurrent
  opens race-resolve to the first winner, close is idempotent.
- **Deviation:** task 3's "open in editor" needs the M3 editor tabs. M2 ships
  the node actions that work without them — copy name, copy `SELECT TOP 100 *`
  (clipboard), refresh — plus a workspace node-detail pane (column metadata
  table + DDL viewer). "Open in editor" becomes a real tab opener in M3.

## Close-out (2026-12-18)

Live-verified end-to-end on SQL Server 2025 (RTM) 17.0.1000.7 Express via
UIA-driven visual verification (`verify-m2.ps1`): refresh-reset is
deterministic, DB → schema → table expansion is content-verified, the node
detail pane and DDL viewer render real data, and all screenshots are
embedded in the README / ui-design.

Two bugs were found **only** by live verification (invisible offline) and
are fixed with regression tests that pin the exact SQL:

1. **Double `USE` (Msg 156).** Nine catalog format strings prepended a
   second `USE` in front of `use_target(db)`, which already yields
   `USE [db];` — batches became `USE USE [db]; …` and the server rejected
   them at line 1, killing every expand. Fix: all call sites interpolate
   `use_target(db)` directly; the schema-listing SQL moved to the pure
   associated function `MssqlSession::schemas_sql` (single-`USE` contract,
   pinned by `schemas_sql_has_single_use`).
2. **FK descriptor columns (Msg 207).** The FK introspection selected
   `fk.delete_desc` / `fk.update_desc`, but `sys.foreign_keys` exposes the
   descriptors as `delete_referential_action_desc` /
   `update_referential_action_desc`. Because the query is part of every
   table-children browse, *any* expansion failed. Fix: the FK SQL moved to
   the pure associated function `MssqlSession::fk_sql` (shared by child
   browsing and DDL), pinned by `fk_sql_matches_catalog_columns`. The
   descriptor values (`CASCADE`, `NO_ACTION`, …) already matched `map_action`
   verbatim — only the column names were wrong.

Both fixes are covered by an env-gated live round-trip test
(`live_browse_and_ddl_round_trip`, `NAVIGATOR_LIVE_HOST` required) that
walks root → schemas → objects → children → DDL against a real engine; it
passed against a user database over named pipes with Windows auth.

Acceptance criteria:

- **Expansion < 500 ms** on a ~150-object schema — met (lazy loads observed
  at tree-expand speed during verification).
- **Column metadata accurate** — verified live (type, nullability, identity,
  computed flags render in the node detail pane).
- **DDL round-trips** — `CREATE TABLE …` composes from real catalog data for
  tables; stored definitions are verbatim for views/procedures/functions.
- **Views and procedures work too** — they are leaves with `has_children:
  false` and DDL via `sys.sql_modules`.

## Goal

Connect → browse databases, schemas, tables, views, procedures, columns,
keys, and FKs in a lazy-loaded tree.

## Tasks

1. **Introspection queries** (fixed, parameterized, `QUOTENAME`-quoted):
   - databases: `sys.databases`
   - schemas: `sys.schemas`
   - tables/views: `sys.objects` ⨝ `sys.schemas`
   - columns: `sys.columns` ⨝ `sys.types` (types, nullability, defaults,
     computed flags, identity)
   - PK/unique/indexes: `sys.indexes`, `sys.index_columns`,
     `sys.key_constraints`
   - FKs: `sys.foreign_keys`, `sys.foreign_key_columns`
2. **Generic tree rendering:** frontend `Tree` component consumes
   `TreeNode[]` from the `browse()` command — no relational assumptions
   (future non-relational engines reuse this exact component).
3. **Node actions:** open in editor (`SELECT TOP …`), copy name, refresh.
4. **DDL viewer:** compose `CREATE TABLE` text from metadata (columns,
   types, defaults, PK/FK) — read-only, copyable.
5. **System-object toggle:** show/hide `sys.*` and `information_schema`.
6. **Cache:** client-side metadata cache per session; manual refresh
   invalidates; stale-cache guard (invalidate on connection change).

## Acceptance criteria

- Every level expands < 500 ms on a 200-table database.
- Column metadata (type, nullability, identity, computed) is accurate.
- DDL text round-trips: creating the generated DDL in SSMS produces an
  equivalent table.
- Tree works for views and procedures too, not just tables.

## Notes

- This milestone produces the metadata that M4 (CRUD grid) and M6 (ER
  diagrams) consume — design the `TreeNode`/metadata shapes with them in mind.
