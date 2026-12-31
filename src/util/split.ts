/**
 * Results-split height persistence (issue I-3): the drag-resized height of
 * the query-editor results pane, kept in webview localStorage like the
 * palette recents (I-4) and grid column widths (I-1). `null` means "unset" —
 * the pane takes its natural flex size. Corrupted data degrades to unset.
 */

const KEY = "nv.editor.resultsH";

/** Smallest usable results pane (matches the pane's CSS min-height). */
export const MIN_SPLIT_H = 120;
/** Absolute upper bound (window-independent) for a dragged pane. */
export const MAX_SPLIT_H = 4000;
/** Workspace chrome around the pane: controls row (~30px) + split handle
 *  (8px) + a minimum visible sliver of editor (~50px). A pane must never
 *  consume all of it — otherwise the boundary and the editor vanish
 *  (visual audit: a 918px pane in a 695px workspace overflowed the window).
 *  Mirrored by `.nv-results-pane { max-height: calc(100% - 88px) }`. */
export const SPLIT_CHROME_PX = 88;

/** Upper bound for a pane inside a workspace of `wsH` px (never below MIN). */
export function workspaceMaxSplitH(wsH: number): number {
  return Math.max(MIN_SPLIT_H, wsH - SPLIT_CHROME_PX);
}

/** Clamp a candidate height into the usable range (non-finite → minimum).
 *  `maxH` (e.g. workspaceMaxSplitH) tightens the upper bound; the result is
 *  never below MIN_SPLIT_H even when maxH says so. */
export function clampSplitHeight(h: number, maxH?: number): number {
  if (!Number.isFinite(h)) return MIN_SPLIT_H;
  const hi =
    maxH !== undefined && Number.isFinite(maxH) ? Math.max(MIN_SPLIT_H, maxH) : MAX_SPLIT_H;
  return Math.min(hi, Math.max(MIN_SPLIT_H, Math.round(h)));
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
