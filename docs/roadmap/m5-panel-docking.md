# M5 — Panel docking & modular windows

**Status:** ⬜ planned · **Depends on:** M1 (shell), M2–M4 panels (tree, editor, results, grid) exist to dock
· **Blocks:** —

> User directives (2026-12-20, clarified same day): every window-like surface is
> a panel; each type (Connections, Query Editors, Results, …) is a distinct kind
> of window. Only the menu bar and status bar are fixed chrome. Placement AND
> types are FIXED per mode (Minimal / Normal / Advanced); user edits create
> custom layouts they may or may not save. Startup restores the LAST-used
> arrangement — mode-based or custom, saved or unsaved. Goal: the best of both
> worlds — Blender-style splits plus Visual-Studio-style tabbed panels.

## Goal

Replace the fixed-pane layout with a docking system: users arrange the app the
way they think, every mode is a persisted fixed arrangement, and any panel can
be retyped, split (mirrored), merged into composites, moved, or floated at will.

## Tasks

1. **Docking engine:** panel registry (id, title, component), dock zones
   (top / bottom / left / right / center — all four edges plus the central
   well) with tab-grouping, drag-and-drop re-dock,
   undock → floating panel inside the app window, re-dock by dragging back.
   Drop targets (user directive 2026-12-20): a CENTER drop merges both panels
   into one tabbed composite — tabs named after the window types ("Connections",
   "Query Editor"), each tab keeping its content intact (a Query Editor tab
   still holds its query tabs inside). An EDGE drop (not center) performs a
   directional split instead, VS-style: dropping "Query Editor" on the lower
   edge of "Connections" yields Connections top / Query Editor bottom. CORNER
   drops split like Blender. Layout state is a pure reducer over (panel id →
   zone / tab group / float + order), unit-tested without a DOM.
2. **Fixed chrome:** menu bar + status bar only (plus the borderless titlebar
   caption buttons, which are frame chrome, not a UI bar). Every toolbar/pane
   becomes a registered panel; nothing else is pinned.
3. **Window types + panel dropdown (Blender converter):** every panel carries a
   type dropdown at its top-left listing ALL window types — a fixed collection
   of Navicator's window kinds; selecting a type converts that panel in place.
   Initial types:
    - **Query Editor** — hosts query tabs; splits/tab groups inside hold query
      editors only.
    - **Connections** — connection list plus name filtering (Navicat-style).
    - Results, schema tree, node inspector, query log, and future panels
      register as types too; Settings and the connection manager stay modal
      popups (dialogs, not windows — user directive).
   Composite custom types: a panel hosting multiple windows tabbed together is
   a composite; it registers a temporary custom type named after its tabs (e.g.
   "Connections, Query Editor") into the global collection, so another panel can
   convert to it and create a mirror of the composite. Lifecycle (user directive
   2026-12-20): while any panel references the composite type it stays in the
   collection; when the last reference is closed/removed, the composite type is
   simply dropped from the collection.
4. **Split → mirror of the same live window:** dragging a panel's edge or corner
   outward splits it (the Blender gesture); the new adjacent panel is a MIRROR
   of the same live window, but view state is independent per viewport —
   mirrored Results panels scroll and select different cells independently; a
   mirrored Query Editor with the same query tab open behaves like VSCode's
   split (editing the document reflects in both places). Each half keeps its own
   type dropdown and can be re-docked, merged, or floated.

5. **Modes = fixed arrangements:** Minimal / Normal / Advanced store placement
   AND window types; selecting a mode builds exactly that arrangement. Any user
   change produces a custom layout — unsaved by default; the user decides
   whether to save it (into a mode or as a custom scheme) or not. Migration for
   existing `ui_modes` rows; switching modes rearranges instantly without losing
   tabs or unsaved edits.
6. **Session restore:** persist the live arrangement on exit (and periodically
   as a safety net); startup restores EXACTLY the last-used layout — whether it
   came from one of the three modes or a custom saved/unsaved arrangement.
7. **Query log panel** (built in M8) docks like any other window — bottom by
   default, collapsible/hidden/shown at the user's discretion.

## Acceptance criteria

- Drag the Connections panel to every edge zone (top / bottom / left / right)
  and the center, then back; retype it via its dropdown; split a panel from its
  corner into a mirror with independent view state; merge two panels by
  center-drop into a composite whose temporary type appears in every panel's
  dropdown and disappears when its last reference closes; the arrangement
  survives restart exactly as left (mode-based OR custom, saved or unsaved).
- Only the menu bar + status bar stay fixed in every mode/arrangement.
- Selecting each mode rebuilds its fixed placement+type arrangement; editing it
  yields an unsaved custom layout that a "save to mode" flow can persist.
- A Query Editor window splits only into mirrors of itself (same live window);
  mixing types requires drag-and-drop, not in-window splitting.
- Center-drop merges into a tabbed composite; edge-drop performs a directional
  split; the two gestures are visually distinct during the drag.
- Dock-reducer tests cover: drop-on-self, empty zones, duplicate ids, mode
  switch mid-drag, float→dock round trip, split-mirror round trip, composite
  type lifecycle (registered on merge, dropped when last reference closes) —
  adversarial pass included.
- OS-level detached windows are NOT required for v1 (in-app floating panels);
  revisit for v1.x.

## Notes

- Tauri multi-window (a real OS window per panel) is the heavy alternative —
  every webview duplicates app state and sync becomes event spaghetti; in-app
  docking keeps one state tree and satisfies the "two fixed bars" directive
  with far less machinery. Blender's split/dropdown model is replicated inside
  one window, not across OS windows.
- Trade dress: VS/Blender-style docking is a workflow idea, not Navicat's
  layout — no visual-overlap concern. Tab styling itself follows the
  Navicat-style square-header directive (ui-design.md).
