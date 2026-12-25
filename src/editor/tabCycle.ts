/**
 * Ctrl+Tab editor cycling (GUI fix #39).
 *
 * Pure derivation over the connection's editor tabs: returns the id to
 * activate next, walking the tab-bar order (the same order the drag-reorder
 * module persists) with wrap-around; `backwards` walks the other way. Returns
 * null when there is nothing to cycle (fewer than two tabs), so the caller
 * leaves the key unhandled instead of silently swallowing it.
 */

import { applyTabOrder, loadTabOrder } from "./tabOrder";
import type { EditorTabState } from "./workspace";

export function cycleTabId(
  tabs: EditorTabState[],
  activeId: string | null,
  backwards: boolean,
): string | null {
  const ordered = applyTabOrder(tabs, loadTabOrder());
  if (ordered.length < 2) return null;
  const idx = ordered.findIndex((t) => t.id === activeId);
  if (idx < 0) return backwards ? ordered[ordered.length - 1].id : ordered[0].id;
  const next = (idx + (backwards ? ordered.length - 1 : 1)) % ordered.length;
  return ordered[next].id;
}
