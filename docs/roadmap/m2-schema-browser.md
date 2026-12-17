# M2 — Schema browser

**Status:** ⬜ planned · **Depends on:** M1 · **Blocks:** M3–M5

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

- This milestone produces the metadata that M4 (CRUD grid) and M5 (ER
  diagrams) consume — design the `TreeNode`/metadata shapes with them in mind.