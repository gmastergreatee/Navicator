# M5 — ER diagrams

**Status:** ⬜ planned · **Depends on:** M2 (FK/column metadata) · **Blocks:** —

## Goal

Per-database ER diagram: tables as cards, FK relations as edges, auto-laid
out, navigable.

## Tasks

1. **Graph command:** `diagram_graph(session, database)` returns tables
   (id, schema, name, columns with type + key flags) and FK edges
   (from/to columns, delete/update cascade flags).
2. **Rendering:** React Flow (`@xyflow/react`) with custom node component =
   table card (header, column list with PK/FK icons, collapsible); edges
   labeled with FK column pair.
3. **Auto-layout:** elkjs layered layout; direction setting (vertical/
   horizontal); re-layout button; manual node dragging persists per diagram
   (positions saved in settings).
4. **Navigation:** search/filter tables (dim non-matches); click node → open
   table in grid (M4) or DDL viewer; click edge → highlight both tables.
5. **Scope control:** for big databases, "focus mode" — select a table and
   show only its N-hop neighborhood (default 1 hop, configurable).
6. **Export:** PNG snapshot of the current view (v1.x candidate; canvas-based).

## Acceptance criteria

- A 100-table / 150-FK schema renders with a readable layout in < 2 s.
- FK edges match the database exactly (verified against `sys.foreign_keys`).
- Filtering + node click-through works; manual positions survive restart.
- Focus mode keeps large schemas usable.

## Notes

- Read-only in v1 (diagram editing/forward-engineering is v1.x).
- The node component is generic enough that a future non-relational engine
  with `er_diagrams: true` could reuse it.