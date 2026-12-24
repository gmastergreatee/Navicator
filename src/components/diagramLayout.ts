/**
 * M6 Stage C: ELK auto-layout for ER diagrams (docs/roadmap/m6-er-diagrams.md
 * task 3). Pure async function: graph -> tableId -> {x, y}. Uses the
 * elk.bundled build (no worker; runs in-thread) so it also works under
 * vitest/jsdom. The caller keeps the Stage B grid as a fallback when this
 * throws, and applies saved user positions on top.
 */

import ELK from "elkjs/lib/elk.bundled.js";
import type { Node } from "@xyflow/react";
import type { DiagramGraph } from "../api";

/** Card width — must match `.nv-diagram-card` in App.css. */
export const CARD_WIDTH = 300;

/** Estimated card height matching TableCardNode's CSS: header (~29px) +
 * one row per column (~21px) + vertical padding. ELK needs a size up front;
 * an estimate is enough — the layout only reads relative geometry. */
export function cardHeight(table: DiagramGraph["tables"][number]): number {
  return 37 + table.columns.length * 21;
}

/** Run the layered layout and return rounded positions per table id.
 *  Edges with an endpoint outside the graph are dropped (ELK would throw). */
export async function elkPositions(
  graph: DiagramGraph,
): Promise<Record<string, { x: number; y: number }>> {
  const known = new Set(graph.tables.map((t) => t.id));
  const elk = new ELK();
  const result = await elk.layout({
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.padding": "[top=24,left=24,bottom=24,right=24]",
      "elk.spacing.nodeNode": "40",
    },
    children: graph.tables.map((t) => ({
      id: t.id,
      width: CARD_WIDTH,
      height: cardHeight(t),
    })),
    edges: graph.edges
      .filter((e) => known.has(e.from) && known.has(e.to))
      .map((e) => ({ id: e.id, sources: [e.from], targets: [e.to] })),
  });
  const out: Record<string, { x: number; y: number }> = {};
  for (const c of result.children ?? []) {
    out[c.id] = { x: Math.round(c.x ?? 0), y: Math.round(c.y ?? 0) };
  }
  return out;
}

/** Snapshot the current node positions (drag persistence payload). */
export function serializePositions(
  nodes: Node[],
): Record<string, { x: number; y: number }> {
  const out: Record<string, { x: number; y: number }> = {};
  for (const n of nodes) out[n.id] = { x: n.position.x, y: n.position.y };
  return out;
}

/** Parse a stored positions blob. Corrupt entries (non-object, non-finite
 *  coordinates) are dropped, so a hand-edited settings row degrades to
 * "ignore that position" instead of producing NaN nodes. Exported for tests. */
export function parsePositions(
  raw: string | undefined,
): Record<string, { x: number; y: number }> {
  if (!raw) return {};
  let rec: unknown;
  try {
    rec = JSON.parse(raw);
  } catch {
    return {};
  }
  if (typeof rec !== "object" || rec === null) return {};
  const out: Record<string, { x: number; y: number }> = {};
  for (const [id, value] of Object.entries(rec as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null) continue;
    const { x, y } = value as { x?: unknown; y?: unknown };
    if (
      typeof x === "number" &&
      Number.isFinite(x) &&
      typeof y === "number" &&
      Number.isFinite(y)
    ) {
      out[id] = { x, y };
    }
  }
  return out;
}
