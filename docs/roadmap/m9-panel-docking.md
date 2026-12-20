# M9 — Panel docking & modular windows

**Status:** ⬜ planned · **Depends on:** M1 (shell), M4–M7 panels exist to dock
· **Blocks:** —

> User directives (2026-12-20): every window-like surface in Navicator is a
> panel, Visual-Studio/Blender-style — draggable anywhere, dockable into zones,
> floatable, splittable. Only the menu bar and status bar are fixed chrome.
> Each window carries a Blender-style type dropdown at its top-left; dragging a
> window's edge/corner outward splits it (duplicate views). Placement and types
> are FIXED per mode (Minimal / Normal / Advanced); user edits create a custom
> layout they may or may not save. Startup restores the LAST-used arrangement —
> mode-based or custom, saved or unsaved.

## Goal

Replace the fixed-pane layout with a docking system: users arrange the app the
way they think, every mode is a persisted fixed arrangement, and any window can
be retyped, split, duplicated, moved, or floated at will.

## Tasks

1. **Docking engine:** panel registry (id, title, component), dock zones
   (left / right / bottom / center) with tab-grouping, drag-and-drop re-dock,
   undock → floating panel inside the app window, re-dock by dragging back.
   Layout state is a pure reducer over (panel id → zone / tab group / float +
   order), unit-tested without a DOM.
2. **Fixed chrome:** menu bar + status bar only (plus the borderless titlebar
   caption buttons, which are frame chrome, not a UI bar). Every toolbar/pane
   becomes a registered panel; nothing else is pinned.
3. **Window types + Blender-style dropdown:** every window header carries a
   type dropdown at its top-left; selecting a type converts that window in
   place. Initial types:
   - **Query Editor** — hosts ALL query tabs; vertical/horizontal splits and
     tab groups inside a Query Editor window hold query editors only.
   - **Connections** — the connection list plus name filtering (Navicat-style).
   - Schema tree, node inspector, query log, and future panels register as
     types too; Settings and the connection manager stay modal popups
     (dialogs, not windows — user directive).
4. **Edge/corner split → duplicate views:** dragging a window's edge or corner
   outward splits it into two adjacent windows (the Blender gesture); each half
   gets its own type dropdown and can be re-docked, merged, or floated. Opening
   a second view of the same data (e.g. two grids on different tables) is a
   first-class operation.
5. **Modes = fixed arrangements:** Minimal / Normal / Advanced store placement
   AND window types; selecting a mode builds exactly that arrangement. Any user
   change produces a custom layout — unsaved by default; the user decides
   whether to save it (into a mode or as a custom scheme) or not. Migration for
   existing `ui_modes` rows; switching modes rearranges instantly without losing
   tabs or unsaved edits.
6. **Session restore:** persist the live arrangement on exit (and periodically
   as a safety net); startup restores EXACTLY the last-used layout — whether it
   came from one of the three modes or a custom saved/unsaved arrangement.
7. **Query log panel** (built in M7) docks like any other window — bottom by
   default, collapsible/hidden/shown at the user's discretion.

## Acceptance criteria

- Drag the Connections window left → right → center → top and back; retype it
  via its dropdown; split a window from its corner into two duplicates; the
  arrangement survives restart exactly as left (mode-based OR custom, saved or
  unsaved).
- Only the menu bar + status bar stay fixed in every mode/arrangement.
- Selecting each mode rebuilds its fixed placement+type arrangement; editing it
  yields an unsaved custom layout that a "save to mode" flow can persist.
- A Query Editor window splits only into Query Editors; mixing types requires
  re-docking, not in-window splitting.
- Dock-reducer tests cover: drop-on-self, empty zones, duplicate ids, mode
  switch mid-drag, float→dock round trip, split-merge round trip (adversarial
  pass included).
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