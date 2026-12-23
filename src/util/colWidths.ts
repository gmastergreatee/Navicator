/**
 * Per-grid column-width persistence (issue I-1). Dragging a header's resize
 * handle stores pixel widths for individual column indices in the webview's
 * localStorage — disposable UI state, so a corrupted entry must degrade to
 * "auto widths" rather than break the grid. Shared by the CRUD grid (scoped
 * per connection+table) and the result grid (scoped per column layout).
 */

const PREFIX = "nv.grid.colWidths.";
/** Bounds a resized column may take; values outside are dropped on load. */
export const MIN_COL_WIDTH = 40;
export const MAX_COL_WIDTH = 2000;
/** Defensive cap on stored entries per grid. */
const MAX_ENTRIES = 64;

export type ColWidths = Record<number, number>;

function sanitize(raw: string | null): ColWidths {
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const out: ColWidths = {};
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    const idx = Number(k);
    if (!Number.isInteger(idx) || idx < 0) continue;
    if (typeof v !== "number" || !Number.isFinite(v)) continue;
    const w = Math.round(v);
    if (w < MIN_COL_WIDTH || w > MAX_COL_WIDTH) continue;
    out[idx] = w;
    if (Object.keys(out).length >= MAX_ENTRIES) break;
  }
  return out;
}

/** Load persisted widths for one scope; anything invalid degrades to {}. */
export function loadColWidths(scope: string): ColWidths {
  try {
    return sanitize(localStorage.getItem(PREFIX + scope));
  } catch {
    return {};
  }
}

/** Persist widths for one scope; storage failures are swallowed. */
export function saveColWidths(scope: string, widths: ColWidths): void {
  try {
    localStorage.setItem(PREFIX + scope, JSON.stringify(widths));
  } catch {
    // Private-mode / quota failures are fine: widths just stay session-only.
  }
}

/** CSS grid-template-columns for one grid: fixed px for resized columns,
 *  the fluid 120px–1fr default for the rest. Pure; exported for tests. */
export function gridTemplate(columnCount: number, widths: ColWidths): string {
  const parts: string[] = [];
  for (let ci = 0; ci < Math.max(1, columnCount); ci += 1) {
    const w = widths[ci];
    parts.push(w === undefined ? "minmax(120px, 1fr)" : `${w}px`);
  }
  return parts.join(" ");
}
