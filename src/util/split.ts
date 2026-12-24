/**
 * Results-split height persistence (issue I-3): the drag-resized height of
 * the query-editor results pane, kept in webview localStorage like the
 * palette recents (I-4) and grid column widths (I-1). `null` means "unset" —
 * the pane takes its natural flex size. Corrupted data degrades to unset.
 */

const KEY = "nv.editor.resultsH";

/** Smallest usable results pane (matches the pane's CSS min-height). */
export const MIN_SPLIT_H = 120;
/** Upper bound so a dragged-below-viewport pane can never swallow the editor. */
export const MAX_SPLIT_H = 4000;

/** Clamp a candidate height into the usable range (non-finite → minimum). */
export function clampSplitHeight(h: number): number {
  if (!Number.isFinite(h)) return MIN_SPLIT_H;
  return Math.min(MAX_SPLIT_H, Math.max(MIN_SPLIT_H, Math.round(h)));
}

/** Persisted height, or null when unset/corrupt (never throws). */
export function loadResultsH(): number | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return null;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return null;
    return clampSplitHeight(n);
  } catch {
    return null;
  }
}

/** Persist a height (clamped); null removes the entry (back to flex sizing). */
export function saveResultsH(h: number | null): void {
  try {
    if (h === null) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, String(clampSplitHeight(h)));
  } catch {
    // Storage blocked/full — sizing simply won't persist this session.
  }
}
