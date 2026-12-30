/**
 * M5 Stage C — drag state for re-docking: which panel is being dragged,
 * which target panel it hovers, and which of the nine drop zones (4 edges,
 * 4 corners, center) is highlighted. Same observable pattern as dockStore;
 * the renderer consumes it to draw the live drop-zone overlay and calls the
 * engine's dropOn (via dockStore.dockDrop) on drop.
 *
 * `zoneAt` is the pure geometry behind the overlay: a 3x3 grid over the
 * target's rect — middle bands are edges/center, band pairs are corners.
 * A zero-size rect (unmeasured layout) resolves to "center" so a drop can
 * never throw on geometry.
 */

import { useSyncExternalStore } from "react";
import type { DockZone } from "./layout";

export interface DragState {
  /** Panel currently being dragged, null when idle. */
  dragging: string | null;
  /** Target panel the drag hovers (a docked panel host id). */
  targetId: string | null;
  /** Highlighted drop zone within the target, null outside any zone. */
  zone: DockZone | null;
}

type Listener = () => void;

let state: DragState = { dragging: null, targetId: null, zone: null };
const listeners = new Set<Listener>();

function emit(): void {
  for (const fn of listeners) fn();
}

export const dragStore = {
  getState: (): DragState => state,
  subscribe: (fn: Listener): (() => void) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};

/** React binding (same pattern as useDockStore/useApp). */
export function useDragStore(): DragState {
  return useSyncExternalStore(dragStore.subscribe, dragStore.getState);
}

export function startDrag(panelId: string): void {
  state = { dragging: panelId, targetId: null, zone: null };
  emit();
}

export function setDropTarget(targetId: string, zone: DockZone): void {
  state = { ...state, targetId, zone };
  emit();
}

/** Drop the highlighted host zone (keep the drag source) — used when the
 *  pointer moves onto a tab-strip reorder target, where the insertion bar is
 *  the affordance instead of the nine-cell overlay. */
export function clearDropTarget(): void {
  state = { ...state, targetId: null, zone: null };
  emit();
}

export function endDrag(): void {
  state = { dragging: null, targetId: null, zone: null };
  emit();
}

/** Map a pointer position over a target rect to one of the nine dock zones
 *  (3x3 grid: middle band pair = edge, center = center, band pairs = corners).
 *  Exposed for tests; the renderer feeds it real rects from drag events. */
export function zoneAt(rect: DOMRect, x: number, y: number): DockZone {
  if (rect.width <= 0 || rect.height <= 0) return "center";
  const fx = (x - rect.left) / rect.width;
  const fy = (y - rect.top) / rect.height;
  const col = fx < 1 / 3 ? "l" : fx > 2 / 3 ? "r" : "m";
  const row = fy < 1 / 3 ? "t" : fy > 2 / 3 ? "b" : "m";
  switch (col + row) {
    case "mt":
      return "top";
    case "mb":
      return "bottom";
    case "lm":
      return "left";
    case "rm":
      return "right";
    case "lt":
      return "topLeft";
    case "rt":
      return "topRight";
    case "lb":
      return "bottomLeft";
    case "rb":
      return "bottomRight";
    default:
      return "center";
  }
}
