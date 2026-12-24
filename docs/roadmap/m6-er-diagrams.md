# M6 — ER diagrams

**Status:** ✅ done 2026-12-23 · **Depends on:** M2 (FK/column metadata) · **Blocks:** —

## Goal

Per-database ER diagram: tables as cards, FK relations as edges, auto-laid
out, navigable.

## Progress

- **Stage A — graph command** ✅ done 2026-12-22 (`81b6f6d`): `diagram_graph`
  returns tables (schema, name, columns with type + PK/FK/NULL flags) and FK
  edges with cascade flags, straight from `sys` catalog views.
- **Stage B — React Flow rendering** ✅ done 2026-12-22 (`0161d75`):
  `@xyflow/react` panel type; custom table-card nodes (PK/FK icons, column
  lists), FK edges labeled with the column pair, per-panel database picker.
- **Stage C — auto-layout + persistence** ✅ done 2026-12-22 (`5d711db`):
  elkjs layered layout with grid fallback; dragged positions persisted per
  (connection, database) in settings; Reset layout button.
- **Stage D — navigation** ✅ done 2026-12-23 (`2cbf28b`): search/filter dims
  non-matches; double-click opens the table in a grid tab; edge click
  highlights endpoint tables; N-hop focus mode (1/2/3) with clear.
- **Stage E — live verification + close-out** ✅ done 2026-12-23 (`7b17c37`):
  live TestDb run (188 tables · 11 relations) exposed two React Flow defects,
  both fixed with regression tests — missing edge `Handle`s (error #008
  dropped every FK edge) and mount-only `fitView` (auto-fit now re-runs after
  the async graph resolves); zero-size pane root-caused to split children not
  forming a flex column, so panel height collapsed inside tab groups.
- **Task 6 — PNG export** deferred to v1.x as planned (canvas-based snapshot).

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
