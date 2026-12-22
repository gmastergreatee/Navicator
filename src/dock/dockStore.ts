/**
 * M5 Stage B — dock store: the observable container around the pure dock
 * engine (src/dock/layout.ts), same pattern as gridStore/workspace/store:
 * private state, listener set, exported actions, useSyncExternalStore.
 *
 * The layout is rebuilt from the built-in default whenever the active mode
 * changes (initDockLayout); custom modes derive from Advanced/Normal and may
 * float the connections panel when their layout hides the sidebar. User
 * mutations (dock/drop/float/resize/retype/mirror) mark the layout dirty —
 * Stage F persists arrangements and adds the save-to-mode flow.
 */

import { useSyncExternalStore } from "react";
import {
  type DockLayout,
  PANEL_ID,
  activate,
  closePanel,
  defaultLayout,
  dockFloating,
  dropOn,
  findNodeById,
  findPanelSlot,
  floatPanel,
  retypePanel,
  resizeSplit,
  splitMirror,
  type DockZone,
} from "./layout";
import { selectSidebarCollapsed, store, toggleSidebarCollapsed } from "../state/store";

export interface DockStoreState {
  layout: DockLayout;
  /** True once the user changed anything since the last mode-default build
   *  (Stage F: save-to-mode / reset affordances key off this). */
  dirty: boolean;
}

type Listener = () => void;

class DockStore {
  private state: DockStoreState = { layout: defaultLayout("normal"), dirty: false };
  private listeners = new Set<Listener>();

  getState = (): DockStoreState => this.state;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  /** Apply a new layout produced by the engine. */
  setLayout(layout: DockLayout, dirty = true): void {
    this.state = { layout, dirty };
    this.emit();
  }
}

export const dockStore = new DockStore();

/** React binding (same pattern as useGridStore/useApp). */
export function useDockStore(): DockStoreState {
  return useSyncExternalStore(dockStore.subscribe, dockStore.getState);
}

/** Rebuild the arrangement for the active mode. Built-in ids map 1:1; custom
 *  modes derive from Advanced (inspector flag) or Normal and float the
 *  connections panel when their layout hides the sidebar. */
export function initDockLayout(modeId: string, flags: { sidebar: boolean; inspector: boolean }): void {
  const builtin =
    modeId === "minimal" || modeId === "normal" || modeId === "advanced" ? modeId : null;
  let layout: DockLayout;
  if (builtin === "minimal") layout = defaultLayout("minimal");
  else if (builtin === "advanced" || flags.inspector) layout = defaultLayout("advanced");
  else layout = defaultLayout(builtin === "normal" ? "normal" : "normal");
  if (!flags.sidebar) layout = floatPanel(layout, PANEL_ID.connections);
  dockStore.setLayout(layout, false);
}

// --- actions (each delegates to the pure engine, then publishes) ----------

export function dockActivate(panelId: string): void {
  dockStore.setLayout(activate(dockStore.getState().layout, panelId));
}

export function dockClose(panelId: string): void {
  dockStore.setLayout(closePanel(dockStore.getState().layout, panelId));
}

export function dockDrop(draggedId: string, targetId: string, zone: DockZone): void {
  dockStore.setLayout(dropOn(dockStore.getState().layout, draggedId, targetId, zone));
}

export function dockFloat(panelId: string): void {
  dockStore.setLayout(floatPanel(dockStore.getState().layout, panelId));
}

export function dockDock(panelId: string, targetId: string, zone: DockZone): void {
  dockStore.setLayout(dockFloating(dockStore.getState().layout, panelId, targetId, zone));
}

/** Dock a floating panel back into the first group found in the tree —
 *  dropOn targets a PANEL, so the target is that group's first panel. */
export function dockBack(panelId: string): void {
  const layout = dockStore.getState().layout;
  const target = firstPanelId(layout.root);
  if (!target) return;
  dockStore.setLayout(dockFloating(layout, panelId, target, "center"));
}

export function dockRetype(panelId: string, type: string, title?: string): void {
  dockStore.setLayout(retypePanel(dockStore.getState().layout, panelId, type, title));
}

export function dockResize(splitId: string, index: number, size: number): void {
  dockStore.setLayout(resizeSplit(dockStore.getState().layout, splitId, index, size));
}

export function dockMirror(panelId: string, edge: "top" | "bottom" | "left" | "right", newId: string): void {
  dockStore.setLayout(splitMirror(dockStore.getState().layout, panelId, edge, newId));
}

/** Stage E: mirror via the Blender gesture (drag a panel's handle outward).
 *  Generates a unique mirror id and delegates to the engine — the mirror is
 *  the SAME live window (same type/title), a new instance with independent
 *  view state (the renderer keys instances by id). */
let mirrorSeq = 0;
export function dockMirrorFrom(panelId: string, edge: "top" | "bottom" | "left" | "right"): void {
  dockStore.setLayout(
    splitMirror(dockStore.getState().layout, panelId, edge, `mirror:${panelId}:${++mirrorSeq}`),
  );
}

/** The expanded edge size the edge toggle restores (fraction of the split). */
export const EDGE_OPEN_SIZE = 0.24;

/** Set the connections slot to collapsed (0) or expanded (EDGE_OPEN_SIZE). */
export function syncEdge(collapsed: boolean): void {
  const layout = dockStore.getState().layout;
  const slot = findPanelSlot(layout, PANEL_ID.connections);
  if (!slot) return;
  const node = findNodeById(layout.root, slot.splitId);
  if (!node || node.kind !== "split") return;
  const want = collapsed ? 0 : EDGE_OPEN_SIZE;
  if (Math.abs(node.sizes[slot.index] - want) < 1e-9) return;
  dockStore.setLayout(resizeSplit(layout, slot.splitId, slot.index, want));
}

/** Edge-toggle: flip the per-mode store override AND the dock slot together. */
export function toggleSidebarEdge(): void {
  const next = !selectSidebarCollapsed(store.getState());
  syncEdge(next);
  void toggleSidebarCollapsed();
}

function firstPanelId(root: DockLayout["root"]): string | null {
  if (!root) return null;
  if (root.kind === "group") return root.panels[0] ?? null;
  for (const child of root.children) {
    const hit = firstPanelId(child);
    if (hit) return hit;
  }
  return null;
}