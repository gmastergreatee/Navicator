/**
 * M5 Stage B — dock store: the observable container around the pure dock
 * engine (src/dock/layout.ts), same pattern as gridStore/workspace/store:
 * private state, listener set, exported actions, useSyncExternalStore.
 *
 * Stage F ("modes = arrangements + session restore"):
 * - A mode's arrangement comes from settings.modeArrangements (the "save to
 *   mode" flow) when present; otherwise it derives from the built-in default
 *   via flags (existing ui_modes rows carry no arrangement — deriving IS the
 *   migration path).
 * - Every user mutation marks the layout dirty and schedules a debounced
 *   persist of the live layout as the startup session; startup restores that
 *   session EXACTLY (AppShell boot path via restoreDockSession).
 */

import { useSyncExternalStore } from "react";
import {
  type DockLayout,
  PANEL_ID,
  activate,
  closePanel,
  defaultLayout,
  deserializeLayout,
  dockFloating,
  dockToEmptyRoot,
  dropOn,
  ensurePanel,
  findNodeById,
  findPanelOfType,
  findPanelSlot,
  floatPanel,
  moveFloatBox,
  reorderPanel,
  retypePanel,
  resizeSplit,
  serializeLayout,
  splitMirror,
  type DockZone,
  type FloatBox,
  typeTitle,
} from "./layout";
import {
  persistDockSession,
  saveModeArrangement,
  selectSidebarCollapsed,
  store,
  toggleSidebarCollapsed,
} from "../state/store";
import { setPanelHost, syncPanelWindows } from "./panelWindows";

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

  /** Apply a new layout produced by the engine. Dirty changes schedule the
   * debounced session persist (Stage F safety net); clean builds do not. */
  setLayout(layout: DockLayout, dirty = true): void {
    this.state = { layout, dirty };
    this.emit();
    // Fix E (E4): reconcile the floated-panel OS windows (open/close only —
    // existing windows are never repositioned here; the OS owns them).
    void syncPanelWindows(layout);
    if (dirty) scheduleDockPersist();
  }
}

export const dockStore = new DockStore();

/** React binding (same pattern as useGridStore/useApp). */
export function useDockStore(): DockStoreState {
  return useSyncExternalStore(dockStore.subscribe, dockStore.getState);
}

// --- Stage F: session persistence -------------------------------------------

/** Debounce window for the automatic session persist (ms). */
const PERSIST_DEBOUNCE_MS = 800;
let persistTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleDockPersist(): void {
  if (persistTimer !== null) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistDockSession(serializeLayout(dockStore.getState().layout));
  }, PERSIST_DEBOUNCE_MS);
}

/** Persist the live arrangement immediately (window close / tests). Cancels
 * any pending debounce so the last mutation always wins. */
export function flushDockSession(): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  void persistDockSession(serializeLayout(dockStore.getState().layout));
}

/** Restore the startup session: the LAST-used arrangement, exactly as left —
 * mode-based or custom, saved or unsaved. Returns false when no session was
 * persisted (the caller then builds the mode default). Corrupt payloads fall
 * back through the engine's deserialize fallback rather than throwing. */
export function restoreDockSession(): boolean {
  const session = store.getState().settings.dockSession;
  if (!session) return false;
  const layout = deserializeLayout(session, dockStore.getState().layout);
  dockStore.setLayout(layout, false);
  return true;
}

/** "Save to mode": persist the live arrangement under the mode id and mark
 * the layout clean — it is now exactly what the mode will rebuild. */
export async function saveArrangementToMode(modeId: string): Promise<void> {
  await saveModeArrangement(modeId, serializeLayout(dockStore.getState().layout));
  dockStore.setLayout(dockStore.getState().layout, false);
}

/** Rebuild the arrangement for the active mode. A saved arrangement
 * (settings.modeArrangements, the save-to-mode flow) wins; otherwise the
 * built-in default derives from flags: custom modes take Advanced (inspector
 * flag) or Normal, and layout.sidebar false floats the connections panel. */
export function initDockLayout(modeId: string, flags: { sidebar: boolean; inspector: boolean }): void {
  const saved = store.getState().settings.modeArrangements[modeId];
  if (saved !== undefined) {
    dockStore.setLayout(deserializeLayout(saved, defaultLayout("normal")), false);
    return;
  }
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

/** Activate the first panel whose rendered type (base type name, composite
 *  type strings ignored past the first segment) equals `type`; returns false
 *  when no panel carries it. Used when a grid tab opens so the workspace
 *  panel is actually on screen even if another panel was active (F-11).
 *  Dead-end fix: when the BUILT-IN panel for that type was closed, it is
 *  re-created on screen (ensurePanel) before activating — grid/editor tabs
 *  must never open into a dock that renders them nowhere. Types without a
 *  built-in panel id (custom/retyped collisions) still return false. */
export function dockActivateType(type: string): boolean {
  let panelId = findPanelOfType(dockStore.getState().layout, type);
  if (panelId === null) {
    const builtinId = (PANEL_ID as Record<string, string>)[type];
    if (builtinId !== undefined) {
      dockStore.setLayout(ensurePanel(dockStore.getState().layout, builtinId, type, typeTitle(type)));
      panelId = findPanelOfType(dockStore.getState().layout, type);
    }
  }
  if (panelId === null) return false;
  dockActivate(panelId);
  return true;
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

/** Dock a floating panel back into the tree: the first docked group when one
 *  exists (dockFloating merges it as a tab), otherwise a fresh root group
 *  (dockToEmptyRoot) — a floating panel with an empty dock tree would
 *  otherwise dead-end with no way back on screen. */
export function dockBack(panelId: string): void {
  const layout = dockStore.getState().layout;
  const target = firstPanelId(layout.root);
  dockStore.setLayout(
    target ? dockFloating(layout, panelId, target, "center") : dockToEmptyRoot(layout, panelId),
  );
}

/** Post-v1 dock pass: drag a tab onto another tab to reorder it (before/after
 *  the target); a cross-group target moves the panel into that group. */
export function dockReorder(panelId: string, targetId: string, before: boolean): void {
  dockStore.setLayout(reorderPanel(dockStore.getState().layout, panelId, targetId, before));
}

export function dockRetype(panelId: string, type: string, title?: string): void {
  dockStore.setLayout(retypePanel(dockStore.getState().layout, panelId, type, title));
}

/** GUI fix #192.2: move/resize a floating window (px box, renderer-clamped). */
export function dockMoveFloat(panelId: string, box: FloatBox): void {
  dockStore.setLayout(moveFloatBox(dockStore.getState().layout, panelId, box));
}

/** M8 Stage B: bring an opt-in panel (history/snippets) on-screen. Idempotent
 *  — if it is already docked or floating, only activates it. */
export function dockEnsure(panelId: string, type: string, title: string): void {
  dockStore.setLayout(ensurePanel(dockStore.getState().layout, panelId, type, title));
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

/** Set the connections slot to collapsed (0), or expand it when collapsed.
 *  Audit #144: the expanded state is NOT forced to EDGE_OPEN_SIZE — a custom
 *  drag size survives restart/mode-sync; EDGE_OPEN_SIZE is only the toggle's
 *  restore target when the slot is currently collapsed (0). */
export function syncEdge(collapsed: boolean): void {
  const layout = dockStore.getState().layout;
  const slot = findPanelSlot(layout, PANEL_ID.connections);
  if (!slot) return;
  const node = findNodeById(layout.root, slot.splitId);
  if (!node || node.kind !== "split") return;
  const current = node.sizes[slot.index];
  if (collapsed === current <= 0) return; // state already agrees
  dockStore.setLayout(resizeSplit(layout, slot.splitId, slot.index, collapsed ? 0 : EDGE_OPEN_SIZE));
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

// Fix E (E4): wire dockStore into the floated-panel window manager. The import
// is one-way (dockStore -> panelWindows); panelWindows imports nothing from
// this module — these callbacks are its only handle back into the store.
setPanelHost({
  getLayout: () => dockStore.getState().layout,
  moveFloat: dockMoveFloat,
  dockBack,
  dockClose,
});
