/**
 * M5 Stage A — the dock layout engine: a PURE reducer over the arrangement
 * state tree (docs/roadmap/m5-panel-docking.md). No DOM, no React, no store —
 * every operation returns a new DockLayout (structural sharing not required;
 * these trees are tiny). The renderer (Stage B) and the drag layer (Stage C)
 * are thin consumers of this module.
 *
 * Tree model:
 *   - `group`  — tabbed panels (one visible at a time); panels live ONLY in
 *     groups. `active` names the visible tab.
 *   - `split`  — directional split: `dir: "h"` = side-by-side (vertical
 *     divider, children ordered left→right), `dir: "v"` = stacked
 *     (horizontal divider, children ordered top→bottom). `sizes[i]` is the
 *     fraction of the split axis for child i (sums to 1; 0 = collapsed).
 *
 * Invariants enforced by every operation:
 *   - every panel id exists in `panels` exactly once across groups
 *     (plus the `floating` list),
 *   - `group.active` is always one of `group.panels`,
 *   - `split.sizes` has one entry per child, sums to 1, all ≥ 0,
 *   - a split never holds a bare leaf: children are groups or splits,
 *   - `root === null` iff there are no docked panels.
 */

/** Where a dragged panel may be dropped relative to the target panel.
 *  Corners map to their dominant edge for the actual split. */
export type DockZone =
  | "center"
  | "top"
  | "bottom"
  | "left"
  | "right"
  | "topLeft"
  | "topRight"
  | "bottomLeft"
  | "bottomRight";

export type SplitDir = "h" | "v";

export interface PanelState {
  /** Unique instance id (mirrors get generated ids). */
  id: string;
  /** Window type: base types ("connections", "tree", "queryEditor",
   *  "inspector") or a live composite type name ("Connections, Query
   *  Editor") — see `compositeTypesOf`. */
  type: string;
  /** Display title (tab label + panel chrome). */
  title: string;
}

export interface GroupNode {
  kind: "group";
  id: string;
  /** Panel ids, in tab order. */
  panels: string[];
  /** The visible tab. */
  active: string;
}

export interface SplitNode {
  kind: "split";
  id: string;
  dir: SplitDir;
  children: DockNode[];
  sizes: number[];
}

export type DockNode = GroupNode | SplitNode;

/** GUI fix #192.2 — a floating panel's window geometry, in px relative to the
 *  floating layer's top-left (the `.nv-dock-floating` container). Floating
 *  panels are freely movable windows, not a full-width stack. */
export interface FloatBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Default float-window size and the cascade step for newly floated panels. */
export const FLOAT_DEFAULT_W = 560;
export const FLOAT_DEFAULT_H = 420;
export const FLOAT_CASCADE_STEP = 32;
/** Smallest a floating window may be resized to (renderer clamps). */
export const FLOAT_MIN_W = 280;
export const FLOAT_MIN_H = 180;

export interface DockLayout {
  /** null ⇔ no docked panels. */
  root: DockNode | null;
  /** Panels floating inside the app window (rendered as overlays). */
  floating: string[];
  /** Per-floating-panel window geometry (GUI fix #192.2). Optional so old
   *  persisted sessions deserialize unchanged; missing entries fall back to
   *  the deterministic cascade default via `getFloatBox`. */
  floatBoxes?: Record<string, FloatBox>;
  /** The panel registry — every known instance. */
  panels: Record<string, PanelState>;
}

/** Raised by operations on ids the layout does not know (stale drag targets,
 *  duplicate registries). The UI guards before calling; tests assert throws. */
export class DockError extends Error {}

/** Base window types (docs/roadmap/m5-panel-docking.md task 3). Query log
 *  registers in M8; results panels register when they become windows.
 *  `history`/`snippets`/`queryLog` are M8 opt-in panels: they are NOT in
 *  defaultLayout — they appear via `ensurePanel` (menu / palette command). */
export const BASE_PANEL_TYPES = [
  "connections",
  "tree",
  "queryEditor",
  "inspector",
  "diagram",
  "history",
  "snippets",
  "queryLog",
  "templateExplorer",
  "planViewer",
  "queryStore",
  "indexes",
  "stats",
  "tuning",
  "sessions",
  "slowQueries",
] as const;

export function isBasePanelType(type: string): boolean {
  return (BASE_PANEL_TYPES as readonly string[]).includes(type);
}

// ---------------------------------------------------------------------------
// Construction
// ---------------------------------------------------------------------------

export function emptyLayout(): DockLayout {
  return { root: null, floating: [], panels: {} };
}

function group(id: string, panels: string[], active?: string): GroupNode {
  return { kind: "group", id, panels, active: active ?? panels[0] ?? "" };
}

function split(
  id: string,
  dir: SplitDir,
  children: DockNode[],
  sizes?: number[],
): SplitNode {
  return {
    kind: "split",
    id,
    dir,
    children,
    sizes: sizes ?? children.map(() => 1 / children.length),
  };
}

/** Deterministic panel instance ids for the built-in mode arrangements
 *  (also the ids persisted across restarts — mirrors get generated ids). */
export const PANEL_ID = {
  connections: "main:connections",
  tree: "main:tree",
  queryEditor: "main:queryEditor",
  inspector: "main:inspector",
  diagram: "main:diagram",
  history: "main:history",
  snippets: "main:snippets",
  queryLog: "main:querylog",
  templateExplorer: "main:templates",
  planViewer: "main:planviewer",
  queryStore: "main:querystore",
  indexes: "main:indexes",
  stats: "main:stats",
  tuning: "main:tuning",
  sessions: "main:sessions",
  slowQueries: "main:slowqueries",
} as const;

/**
 * The three built-in fixed arrangements (task 5: modes store placement AND
 * types). The connections+tree pair shares one tab group (the tree renders
 * under the selected connection today; tabbing them keeps that UX while both
 * stay individually dockable/retypable). Every mode starts with the
 * connections panel visible (there is no collapse — the panel is resized via
 * its split bar like any other). Panels follow the mode's layout flags: the
 * inspector only exists in Advanced.
 */
export function defaultLayout(mode: "minimal" | "normal" | "advanced"): DockLayout {
  const withInspector = mode === "advanced";
  const panels: Record<string, PanelState> = {
    [PANEL_ID.connections]: { id: PANEL_ID.connections, type: "connections", title: "Connections" },
    [PANEL_ID.tree]: { id: PANEL_ID.tree, type: "tree", title: "Schema Tree" },
    [PANEL_ID.queryEditor]: { id: PANEL_ID.queryEditor, type: "queryEditor", title: "Query Editor" },
  };
  if (withInspector) {
    panels[PANEL_ID.inspector] = {
      id: PANEL_ID.inspector,
      type: "inspector",
      title: "Node Inspector",
    };
  }
  const sidebar = group("g:sidebar", [PANEL_ID.connections, PANEL_ID.tree]);
  const editor = group("g:editor", [PANEL_ID.queryEditor]);
  const inspector = group("g:inspector", [PANEL_ID.inspector]);

  if (mode === "minimal") {
    return {
      root: split("s:root", "h", [sidebar, editor], [0.24, 0.76]),
      floating: [],
      panels,
    };
  }
  if (mode === "normal") {
    return {
      root: split("s:root", "h", [sidebar, editor], [0.24, 0.76]),
      floating: [],
      panels,
    };
  }
  return {
    root: split("s:root", "h", [sidebar, editor, inspector], [0.22, 0.56, 0.22]),
    floating: [],
    panels,
  };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function requirePanel(layout: DockLayout, id: string): PanelState {
  const p = layout.panels[id];
  if (!p) throw new DockError(`unknown panel id: ${id}`);
  return p;
}

/** Depth-first search for the group containing panelId. */
function findGroup(layout: DockLayout, panelId: string): GroupNode | null {
  const walk = (node: DockNode | null): GroupNode | null => {
    if (!node) return null;
    if (node.kind === "group") return node.panels.includes(panelId) ? node : null;
    for (const child of node.children) {
      const hit = walk(child);
      if (hit) return hit;
    }
    return null;
  };
  return walk(layout.root);
}

/** Parent split + index of a node, or null when the node is the root. */
function findParent(
  root: DockNode | null,
  nodeId: string,
): { parent: SplitNode; index: number } | null {
  const walk = (node: DockNode | null): { parent: SplitNode; index: number } | null => {
    if (!node || node.kind !== "split") return null;
    for (let i = 0; i < node.children.length; i++) {
      if (node.children[i].id === nodeId) return { parent: node, index: i };
      const hit = walk(node.children[i]);
      if (hit) return hit;
    }
    return null;
  };
  return walk(root);
}

/** Replace a node (by id) inside the tree; returns the new root. A `null`
 *  replacement removes the node (callers prune/normalize afterwards). */
function replaceNode(root: DockNode | null, nodeId: string, next: DockNode | null): DockNode | null {
  if (!root) return next;
  if (root.id === nodeId) return next;
  if (root.kind !== "split") return root;
  let changed = false;
  const children = root.children.map((child) => {
    if (changed) return child;
    if (child.id === nodeId) {
      changed = true;
      return next;
    }
    if (child.kind === "split") {
      const inner = replaceNode(child, nodeId, next);
      if (inner !== child) {
        changed = true;
        return inner;
      }
    }
    return child;
  });
  if (!changed) return root;
  return { ...root, children: children.filter((c) => c !== null) as DockNode[] };
}

/** Normalize sizes: non-negative, sum to 1. Throws on arity mismatch. */
function normSizes(sizes: number[], count: number): number[] {
  if (sizes.length !== count) throw new DockError("sizes/children arity mismatch");
  const clamped = sizes.map((s) => Math.max(0, s));
  const total = clamped.reduce((a, b) => a + b, 0);
  if (total <= 0) return clamped.map(() => 1 / count);
  return clamped.map((s) => s / total);
}

/** Enforce the resize invariant: explicit zeros stay collapsed; every open
 *  child gets at least MIN_SPLIT (shrinking all proportionally when there are
 *  too many open children to respect it). */
export const MIN_SPLIT = 0.06;

function enforceMin(node: DockNode | null): DockNode | null {
  if (!node || node.kind !== "split") return node;
  const children = node.children
    .map((c) => enforceMin(c))
    .filter((c): c is DockNode => c !== null);
  let sizes = normSizes(node.sizes, children.length);
  const openIdx = sizes.map((s, i) => (s > 0 ? i : -1)).filter((i) => i >= 0);
  if (openIdx.length * MIN_SPLIT <= 1) {
    let deficit = 0;
    for (const i of openIdx) {
      if (sizes[i] < MIN_SPLIT) {
        deficit += MIN_SPLIT - sizes[i];
        sizes[i] = MIN_SPLIT;
      }
    }
    if (deficit > 0) {
      let largest = openIdx[0];
      for (const i of openIdx) if (sizes[i] > sizes[largest]) largest = i;
      sizes[largest] = Math.max(0, sizes[largest] - deficit);
    }
  } else {
    // Too many open children: shrink each to an equal share.
    sizes = sizes.map((_, i) => (openIdx.includes(i) ? 1 / openIdx.length : 0));
  }
  return { ...node, children, sizes: normSizes(sizes, children.length) };
}

// ---------------------------------------------------------------------------
// Operations — each returns a NEW layout (the input is never mutated)
// ---------------------------------------------------------------------------

/** Bring a panel's tab to front (no-op when already active or floating). */
export function activate(layout: DockLayout, panelId: string): DockLayout {
  requirePanel(layout, panelId);
  const g = findGroup(layout, panelId);
  if (!g || g.active === panelId) return layout;
  return { ...layout, root: replaceNode(layout.root, g.id, { ...g, active: panelId }) };
}

/** Remove panelId from the tree, collapsing emptied groups/splits.
 *  Floating panels are removed from the float list instead. */
export function closePanel(layout: DockLayout, panelId: string): DockLayout {
  requirePanel(layout, panelId);
  const panels = { ...layout.panels };
  delete panels[panelId];
  const floatBoxes = { ...(layout.floatBoxes ?? {}) };
  delete floatBoxes[panelId];
  if (layout.floating.includes(panelId)) {
    return {
      root: layout.root,
      floating: layout.floating.filter((f) => f !== panelId),
      floatBoxes,
      panels,
    };
  }
  const g = findGroup(layout, panelId);
  if (!g) return { root: layout.root, floating: layout.floating, floatBoxes, panels };

  const rest = g.panels.filter((p) => p !== panelId);
  let root: DockNode | null;
  if (rest.length === 0) {
    // Drop the whole group, then prune splits down to a single child.
    root = pruneSplit(replaceNode(layout.root, g.id, null));
  } else {
    root = replaceNode(layout.root, g.id, {
      ...g,
      panels: rest,
      active: g.active === panelId ? rest[0] : g.active,
    });
  }
  return { root, floating: layout.floating, floatBoxes, panels };
}

/** Collapse removed children out of splits recursively; a split reduced to
 *  one child becomes that child; zero children vanishes entirely. */
function pruneSplit(root: DockNode | null): DockNode | null {
  if (!root) return null;
  if (root.kind !== "split") return root;
  const children: DockNode[] = [];
  const sizes: number[] = [];
  for (let i = 0; i < root.children.length; i++) {
    const pruned = pruneSplit(root.children[i]);
    if (pruned) {
      children.push(pruned);
      sizes.push(root.sizes[i]);
    }
  }
  if (children.length === 0) return null;
  if (children.length === 1) return children[0];
  return { ...root, children, sizes: normSizes(sizes, children.length) };
}

/** Append panelId to a group's tabs and activate it. */
export function moveToGroup(layout: DockLayout, panelId: string, groupId: string): DockLayout {
  requirePanel(layout, panelId);
  const target = findNodeById(layout.root, groupId);
  if (!target || target.kind !== "group") throw new DockError(`not a group: ${groupId}`);
  if (target.panels.includes(panelId)) return activate(layout, panelId);
  const src = findGroup(layout, panelId);
  if (src) {
    const rest = src.panels.filter((p) => p !== panelId);
    let root: DockNode | null;
    if (rest.length === 0) root = pruneSplit(replaceNode(layout.root, src.id, null));
    else root = replaceNode(layout.root, src.id, { ...src, panels: rest, active: rest[0] });
    // The target group node may have moved under the pruned tree — refind.
    const targetNow = findNodeById(root, groupId);
    if (!targetNow || targetNow.kind !== "group") throw new DockError("target group vanished");
    root = replaceNode(root, targetNow.id, { ...targetNow, panels: [...targetNow.panels, panelId], active: panelId });
    return { root, floating: layout.floating, floatBoxes: layout.floatBoxes, panels: layout.panels };
  }
  if (layout.floating.includes(panelId)) {
    // GUI fix #192.2: re-docking removes the panel's window box.
    const floatBoxes = { ...(layout.floatBoxes ?? {}) };
    delete floatBoxes[panelId];
    return {
      root: replaceNode(layout.root, target.id, {
        ...target,
        panels: [...target.panels, panelId],
        active: panelId,
      }),
      floating: layout.floating.filter((f) => f !== panelId),
      floatBoxes,
      panels: layout.panels,
    };
  }
  throw new DockError(`panel ${panelId} is neither docked nor floating`);
}

/** Move a tab next to another tab within the strip. `before` inserts
 *  immediately before the target tab; a target in a DIFFERENT group moves the
 *  panel into that group (append + activate — moveToGroup semantics). Identity
 *  for a self-drop or a floating panel (no strip). */
export function reorderPanel(
  layout: DockLayout,
  panelId: string,
  targetId: string,
  before: boolean,
): DockLayout {
  requirePanel(layout, panelId);
  requirePanel(layout, targetId);
  if (panelId === targetId) return layout;
  const src = findGroup(layout, panelId);
  const dst = findGroup(layout, targetId);
  if (!src || !dst) return layout; // floating panel — no tab strip
  if (src.id !== dst.id) return moveToGroup(layout, panelId, dst.id);
  const rest = src.panels.filter((p) => p !== panelId);
  const at = rest.indexOf(targetId) + (before ? 0 : 1);
  const panels = [...rest.slice(0, at), panelId, ...rest.slice(at)];
  return { ...layout, root: replaceNode(layout.root, src.id, { ...src, panels }) };
}

export function findNodeById(root: DockNode | null, id: string): DockNode | null {
  if (!root) return null;
  if (root.id === id) return root;
  if (root.kind !== "split") return null;
  for (const child of root.children) {
    const hit = findNodeById(child, id);
    if (hit) return hit;
  }
  return null;
}

/** The split slot (split id + child index) whose group holds panelId —
 *  the edge toggle uses it to collapse/expand the sidebar slot. */
export function findPanelSlot(
  layout: DockLayout,
  panelId: string,
): { splitId: string; index: number } | null {
  const walk = (node: DockNode | null): { splitId: string; index: number } | null => {
    if (!node || node.kind !== "split") return null;
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i];
      if (child.kind === "group" && child.panels.includes(panelId)) {
        return { splitId: node.id, index: i };
      }
      const hit = walk(child);
      if (hit) return hit;
    }
    return null;
  };
  return walk(layout.root);
}

/** The id of the FIRST panel whose rendered type — the first segment of the
 *  composite type string, exactly what the panel registry renders — equals
 *  `type`. Docked panels are searched in tree order, then the floating list.
 *  Returns null when no panel carries the type (F-11 helper). */
export function findPanelOfType(layout: DockLayout, type: string): string | null {
  const matches = (id: string): boolean =>
    (layout.panels[id]?.type.split(",")[0].trim() ?? "") === type;
  const walk = (node: DockNode | null): string | null => {
    if (!node) return null;
    if (node.kind === "group") {
      for (const id of node.panels) if (matches(id)) return id;
      return null;
    }
    for (const child of node.children) {
      const hit = walk(child);
      if (hit) return hit;
    }
    return null;
  };
  return walk(layout.root) ?? layout.floating.find(matches) ?? null;
}

/** Drop a dragged panel onto a target panel:
 *  - `center` — merge into the target's tab group (a composite),
 *  - edges  — directional split beside the target's container,
 *  - corners — the dominant-edge split (topLeft/topRight → top/bottom by the
 *    nearer axis; the Stage C overlay renders all four quadrant choices).
 *  Dropping a panel on itself is a no-op. */
export function dropOn(
  layout: DockLayout,
  draggedId: string,
  targetId: string,
  zone: DockZone,
): DockLayout {
  requirePanel(layout, draggedId);
  requirePanel(layout, targetId);
  if (draggedId === targetId) return layout;

  // Detach the dragged panel from wherever it is (tree or float list).
  const detached = detach(layout, draggedId);

  if (zone === "center") {
    const g = findGroup(detached, targetId);
    if (!g) throw new DockError(`target has no group: ${targetId}`);
    if (g.panels.includes(draggedId)) return detached; // already tabbed there
    // GUI fix #192.2: keep float geometry; drop the re-docked panel's box.
    const floatBoxes = { ...(detached.floatBoxes ?? {}) };
    delete floatBoxes[draggedId];
    return {
      root: replaceNode(detached.root, g.id, {
        ...g,
        panels: [...g.panels, draggedId],
        active: draggedId,
      }),
      floating: detached.floating,
      floatBoxes,
      panels: detached.panels,
    };
  }

  const edge = cornerEdge(zone);
  const containerId = findGroup(detached, targetId)
    ? groupOfId(detached, targetId)!.id
    : null;
  if (!containerId) throw new DockError(`target panel ${targetId} not found in tree`);
  const container = findNodeById(detached.root, containerId);
  if (!container) throw new DockError("container vanished");

  const dir: SplitDir = edge === "left" || edge === "right" ? "h" : "v";
  const before = edge === "left" || edge === "top";
  const groupNode = group(`g:${draggedId}`, [draggedId]);
  const children = before ? [groupNode, container] : [container, groupNode];
  const parent = findParent(detached.root, containerId);
  let newRoot: DockNode | null;
  if (parent) {
    // Replace the container's slot with a split holding the new panel beside
    // it — the parent's other children keep their slots and sizes.
    const total = parent.parent.sizes[parent.index];
    const newSplit = split(`s:${containerId}:${draggedId}`, dir, children, [
      total / 2,
      total / 2,
    ]);
    newRoot = replaceNode(detached.root, containerId, newSplit);
  } else {
    newRoot = split(`s:root:${draggedId}`, dir, children, [0.5, 0.5]);
  }
  // GUI fix #192.2: keep float geometry; drop the re-docked panel's box.
  const floatBoxes = { ...(detached.floatBoxes ?? {}) };
  delete floatBoxes[draggedId];
  return { root: enforceMin(newRoot), floating: detached.floating, floatBoxes, panels: detached.panels };
}

/** Corner → dominant edge (deterministic; the drag overlay offers all four
 *  and the reducer only ever sees the resolved edge). */
export function cornerEdge(zone: DockZone): "top" | "bottom" | "left" | "right" {
  switch (zone) {
    case "top":
    case "topLeft":
    case "topRight":
      return "top";
    case "bottom":
    case "bottomLeft":
    case "bottomRight":
      return "bottom";
    case "left":
      return "left";
    case "right":
      return "right";
    default:
      return "top"; // unreachable via dropOn (center handled earlier)
  }
}

function groupOfId(layout: DockLayout, panelId: string): GroupNode | null {
  return findGroup(layout, panelId);
}

/** Pull panelId out of the tree AND the float list (dropOn detaches first,
 *  then re-places it — the panel must end up in exactly one place). */
function detach(layout: DockLayout, panelId: string): DockLayout {
  const g = findGroup(layout, panelId);
  if (!g) {
    return { ...layout, floating: layout.floating.filter((f) => f !== panelId) };
  }
  const rest = g.panels.filter((p) => p !== panelId);
  const root =
    rest.length === 0
      ? pruneSplit(replaceNode(layout.root, g.id, null))
      : replaceNode(layout.root, g.id, { ...g, panels: rest, active: rest[0] });
  return { root, floating: layout.floating, floatBoxes: layout.floatBoxes, panels: layout.panels };
}

/** Split a panel out into a MIRROR of the same window (task 4): a new panel
 *  instance of the same type adjacent on `edge`. View state is independent
 *  (the renderer keys instances by id); document state stays shared. */
export function splitMirror(
  layout: DockLayout,
  panelId: string,
  edge: "top" | "bottom" | "left" | "right",
  newId: string,
): DockLayout {
  requirePanel(layout, panelId);
  if (layout.panels[newId]) throw new DockError(`duplicate panel id: ${newId}`);
  const g = findGroup(layout, panelId);
  if (!g) throw new DockError(`panel ${panelId} not docked`);

  const containerId = g.id;
  const container = findNodeById(layout.root, containerId)!;
  const src = layout.panels[panelId];
  const mirror: PanelState = { id: newId, type: src.type, title: src.title };
  const panels = { ...layout.panels, [newId]: mirror };
  const groupNode = group(`g:${newId}`, [newId]);
  const dir: SplitDir = edge === "left" || edge === "right" ? "h" : "v";
  const before = edge === "left" || edge === "top";
  const children = before ? [groupNode, container] : [container, groupNode];
  const parent = findParent(layout.root, containerId);
  let root: DockNode | null;
  if (parent) {
    // Replace the container's slot with a split holding the mirror beside it —
    // the parent's other children keep their slots and sizes.
    const total = parent.parent.sizes[parent.index];
    const newSplit = split(`s:${containerId}:${newId}`, dir, children, [total / 2, total / 2]);
    root = replaceNode(layout.root, containerId, newSplit);
  } else {
    root = split(`s:root:${newId}`, dir, children, [0.5, 0.5]);
  }
  return { root: enforceMin(root), floating: layout.floating, floatBoxes: layout.floatBoxes, panels };
}

/** The cascade default for a floating panel at slot `index` (deterministic —
 *  also the fallback for sessions persisted before floatBoxes existed). */
export function defaultFloatBox(index: number): FloatBox {
  return {
    x: 60 + FLOAT_CASCADE_STEP * index,
    y: 48 + FLOAT_CASCADE_STEP * index,
    w: FLOAT_DEFAULT_W,
    h: FLOAT_DEFAULT_H,
  };
}

/** The window geometry of a floating panel: the stored box when present,
 *  otherwise the cascade default for its position in the floating list. */
export function getFloatBox(layout: DockLayout, panelId: string): FloatBox {
  const stored = layout.floatBoxes?.[panelId];
  if (stored) return stored;
  return defaultFloatBox(Math.max(0, layout.floating.indexOf(panelId)));
}

/** Float a panel: undock it AND give it window geometry (stored default when
 *  it has none yet) so it renders as a freely movable window. */
export function floatPanel(layout: DockLayout, panelId: string): DockLayout {
  requirePanel(layout, panelId);
  if (layout.floating.includes(panelId)) return layout;
  const detached = detach(layout, panelId);
  const boxes = { ...(detached.floatBoxes ?? {}) };
  if (!boxes[panelId]) boxes[panelId] = defaultFloatBox(detached.floating.length);
  return { ...detached, floating: [...detached.floating, panelId], floatBoxes: boxes };
}

/** Move/resize a floating window to `box` (GUI fix #192.2). Throws DockError
 *  when the panel is unknown or not floating. Clamping is the caller's job
 *  (the renderer knows the viewport); the engine stores what it is given. */
export function moveFloatBox(layout: DockLayout, panelId: string, box: FloatBox): DockLayout {
  requirePanel(layout, panelId);
  if (!layout.floating.includes(panelId)) {
    throw new DockError(`panel ${panelId} is not floating`);
  }
  return {
    ...layout,
    floatBoxes: { ...(layout.floatBoxes ?? {}), [panelId]: { ...box } },
  };
}

/** Drag a floating panel back onto a docked target (same zones as dropOn). */
export function dockFloating(
  layout: DockLayout,
  panelId: string,
  targetId: string,
  zone: DockZone,
): DockLayout {
  requirePanel(layout, panelId);
  if (!layout.floating.includes(panelId)) {
    throw new DockError(`panel ${panelId} is not floating`);
  }
  return dropOn(layout, panelId, targetId, zone);
}

/** Re-dock a floating panel into an EMPTY dock tree: the panel becomes the
 *  new root group (dead-end fix — dockFloating needs a docked target, so with
 *  every panel closed there was no way to bring a floating panel back).
 *  Non-empty tree: no-op, same layout reference (the caller merges into the
 *  first group via dockFloating instead). Throws DockError when the panel is
 *  unknown or not floating. */
export function dockToEmptyRoot(layout: DockLayout, panelId: string): DockLayout {
  requirePanel(layout, panelId);
  if (!layout.floating.includes(panelId)) {
    throw new DockError(`panel ${panelId} is not floating`);
  }
  if (layout.root) return layout;
  // GUI fix #192.2: re-docking removes the panel's window box.
  const floatBoxes = { ...(layout.floatBoxes ?? {}) };
  delete floatBoxes[panelId];
  return {
    root: group(`g:${panelId}`, [panelId]),
    floating: layout.floating.filter((id) => id !== panelId),
    floatBoxes,
    panels: layout.panels,
  };
}

/** Convert a panel's window type in place (Blender converter, task 3).
 *  Title follows the type unless overridden. */
export function retypePanel(
  layout: DockLayout,
  panelId: string,
  type: string,
  title?: string,
): DockLayout {
  const p = requirePanel(layout, panelId);
  return {
    ...layout,
    panels: { ...layout.panels, [panelId]: { ...p, type, title: title ?? typeTitle(type) } },
  };
}

/** Opt-in panel insertion (M8 Stage B): register `panelId` and tab it into
 *  the group holding `anchorId` (default: the query editor), making it the
 *  active tab. Idempotent — if the panel is already docked or floating the
 *  layout comes back unchanged. When no anchor group exists (custom layout
 *  with the editor closed, or an empty layout) the panel splits in beside
 *  the root instead, so this never throws for a well-formed layout. */
export function ensurePanel(
  layout: DockLayout,
  panelId: string,
  type: string,
  title: string,
  anchorId: string = PANEL_ID.queryEditor,
): DockLayout {
  if (findGroup(layout, panelId) !== null || layout.floating.includes(panelId)) return layout;
  const panels = { ...layout.panels, [panelId]: { id: panelId, type, title } };

  const anchor = findGroup(layout, anchorId) ?? findGroup(layout, PANEL_ID.tree);
  if (anchor) {
    return {
      root: replaceNode(layout.root, anchor.id, {
        ...anchor,
        panels: [...anchor.panels, panelId],
        active: panelId,
      }),
      floating: layout.floating,
      floatBoxes: layout.floatBoxes,
      panels,
    };
  }
  // No anchor group: split beside whatever exists (or become the root).
  if (!layout.root)
    return { root: group(`g:${panelId}`, [panelId]), floating: layout.floating, floatBoxes: layout.floatBoxes, panels };
  return {
    root: enforceMin(split(`s:root:${panelId}`, "h", [layout.root, group(`g:${panelId}`, [panelId])])),
    floating: layout.floating,
    floatBoxes: layout.floatBoxes,
    panels,
  };
}

/** Display name for a window type (base types map to their human labels;
 *  composite names map per part). Used for titles AND dropdown labels. */
export function typeTitle(type: string): string {
  const known: Record<string, string> = {
    connections: "Connections",
    tree: "Schema Tree",
    queryEditor: "Query Editor",
    inspector: "Node Inspector",
    diagram: "ER Diagram",
    history: "Query History",
    snippets: "Snippets",
    queryLog: "Query Log",
    templateExplorer: "Template Explorer",
    planViewer: "Execution Plan",
    queryStore: "Query Store",
    indexes: "Indexes",
    stats: "Statistics",
    tuning: "Tuning Advisor",
    sessions: "Active Sessions",
    slowQueries: "Slow Queries",
  };
  return type
    .split(",")
    .map((s) => known[s.trim()] ?? s.trim())
    .join(", ");
}

/** Live composite types (task 3): one per tab group holding 2+ panels,
 *  named after its tabs. Derived — the lifecycle is automatic: when the last
 *  reference closes the composite disappears with the group. */
export function compositeTypesOf(layout: DockLayout): string[] {
  const out: string[] = [];
  const walk = (node: DockNode | null): void => {
    if (!node) return;
    if (node.kind === "group") {
      if (node.panels.length >= 2) {
        out.push(node.panels.map((id) => layout.panels[id]?.title ?? id).join(", "));
      }
      return;
    }
    node.children.forEach(walk);
  };
  walk(layout.root);
  return [...new Set(out)];
}

/** The full type dropdown collection: base types + live composites. */
export function panelTypeCollection(layout: DockLayout): string[] {
  return [...BASE_PANEL_TYPES, ...compositeTypesOf(layout)];
}

/** Resize child `index` of the split containing it to `size` (fraction of the
 *  split axis). Clamped to MIN_SPLIT (unless the whole split is being
 *  collapsed to one child) and re-normalized. */
export function resizeSplit(layout: DockLayout, splitId: string, index: number, size: number): DockLayout {
  const node = findNodeById(layout.root, splitId);
  if (!node || node.kind !== "split") throw new DockError(`not a split: ${splitId}`);
  if (index < 0 || index >= node.children.length) throw new DockError("index out of range");
  const sizes = [...node.sizes];
  if (size === 0 && node.children.length >= 2) {
    // Explicit collapse (the edge toggle): the slot goes to 0 and the rest
    // redistributes proportionally among the open children.
    sizes[index] = 0;
    const others = sizes.reduce((a, s, i) => (i === index ? a : a + s), 0);
    for (let i = 0; i < sizes.length; i++) {
      if (i !== index) sizes[i] = others > 0 ? sizes[i] / others : 1 / (sizes.length - 1);
    }
    return { ...layout, root: replaceNode(layout.root, splitId, { ...node, sizes }) };
  }
  if (node.children.length === 2) {
    sizes[index] = Math.min(1 - MIN_SPLIT, Math.max(MIN_SPLIT, size));
    sizes[1 - index] = 1 - sizes[index];
  } else {
    // Single-boundary semantics: the dragged slot takes the requested size and
    // ONLY its adjacent right slot (index+1 — the bar the drag happened on)
    // compensates; every other pane keeps its width. The old code spread the
    // remainder over ALL other slots, so in Advanced mode widening the Node
    // Inspector also shrank the Connections sidebar (user report). Overshoot
    // past MIN_SPLIT / the max is pulled back from the neighbour, preserving
    // the 1-sum invariant exactly.
    const max = 1 - MIN_SPLIT * (node.children.length - 1);
    const next = Math.min(max, Math.max(MIN_SPLIT, size));
    const nb = index + 1;
    if (nb >= node.children.length) {
      // Defensive: no right neighbour (caller passed the last slot) — spread
      // the remainder over the other slots instead.
      const others = sizes.reduce((a, s, i) => (i === index ? a : a + s), 0);
      sizes[index] = next;
      for (let i = 0; i < sizes.length; i++) {
        if (i !== index) sizes[i] = others > 0 ? (sizes[i] / others) * (1 - next) : (1 - next) / (sizes.length - 1);
      }
      return { ...layout, root: replaceNode(layout.root, splitId, { ...node, sizes }) };
    }
    const delta = next - sizes[index];
    sizes[index] = next;
    sizes[nb] -= delta;
    if (sizes[nb] < MIN_SPLIT) {
      sizes[index] += sizes[nb] - MIN_SPLIT;
      sizes[nb] = MIN_SPLIT;
    } else if (sizes[nb] > max) {
      sizes[index] += sizes[nb] - max;
      sizes[nb] = max;
    }
  }
  return { ...layout, root: replaceNode(layout.root, splitId, { ...node, sizes }) };
}

// ---------------------------------------------------------------------------
// Persistence (task 6): versioned JSON; malformed input falls back.
// ---------------------------------------------------------------------------

const LAYOUT_VERSION = 1;

interface SerializedLayout {
  v: number;
  root: DockNode | null;
  floating: string[];
  /** GUI fix #192.2: float-window geometry (absent in v1 payloads → defaults). */
  floatBoxes?: Record<string, FloatBox>;
  panels: Record<string, PanelState>;
}

export function serializeLayout(layout: DockLayout): string {
  const data: SerializedLayout = {
    v: LAYOUT_VERSION,
    root: layout.root,
    floating: layout.floating,
    panels: layout.panels,
  };
  if (layout.floatBoxes) data.floatBoxes = layout.floatBoxes;
  return JSON.stringify(data);
}

/** Parse + validate; ANY structural problem yields `fallback` (the caller
 *  decides the default arrangement). Throws nothing. */
export function deserializeLayout(json: string, fallback: DockLayout): DockLayout {
  let data: SerializedLayout;
  try {
    data = JSON.parse(json) as SerializedLayout;
  } catch {
    return fallback;
  }
  if (!data || data.v !== LAYOUT_VERSION) return fallback;
  const panels = data.panels;
  if (!panels || typeof panels !== "object") return fallback;
  const ids = new Set(Object.keys(panels));
  if (Object.keys(panels).some((id) => !panels[id] || panels[id].id !== id)) return fallback;

  const seen: string[] = [];
  const nodeIds = new Set<string>();
  const valid = (node: DockNode | null): boolean => {
    if (!node) return true;
    if (typeof node.id !== "string" || nodeIds.has(node.id)) return false;
    nodeIds.add(node.id);
    if (node.kind === "group") {
      if (!Array.isArray(node.panels) || node.panels.length === 0) return false;
      if (!node.panels.every((p) => ids.has(p))) return false;
      if (!node.panels.includes(node.active)) return false;
      seen.push(...node.panels);
      return true;
    }
    if (node.kind !== "split" || !Array.isArray(node.children)) return false;
    if (node.dir !== "h" && node.dir !== "v") return false;
    if (node.children.length < 2) return false;
    if (!Array.isArray(node.sizes) || node.sizes.length !== node.children.length) return false;
    if (node.sizes.some((s) => typeof s !== "number" || s < 0 || Number.isNaN(s))) return false;
    return node.children.every(valid);
  };
  if (!valid(data.root)) return fallback;
  if (new Set(seen).size !== seen.length) return fallback; // duplicate panel ids
  if (!Array.isArray(data.floating) || !data.floating.every((f) => ids.has(f))) return fallback;
  if (new Set(data.floating).size !== data.floating.length) return fallback;
  // GUI fix #192.2: float geometry is optional; keep only well-formed boxes
  // for panels that are actually floating (stale entries are dropped).
  let floatBoxes: Record<string, FloatBox> | undefined;
  if (data.floatBoxes && typeof data.floatBoxes === "object") {
    floatBoxes = {};
    for (const f of data.floating) {
      const b = data.floatBoxes[f];
      if (
        b &&
        typeof b === "object" &&
        [b.x, b.y, b.w, b.h].every((n) => typeof n === "number" && !Number.isNaN(n))
      ) {
        floatBoxes[f] = { x: b.x, y: b.y, w: b.w, h: b.h };
      }
    }
  }
  return { root: data.root, floating: [...data.floating], floatBoxes, panels: { ...panels } };
}
