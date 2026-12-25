/**
 * Pure drag-order derivation for the sidebar connection rows (GUI fix #40).
 * `moveId` returns the new id order with `draggedId` inserted immediately
 * before `targetId`; `null` (or an unknown target) appends to the end; a
 * drop onto the row itself is a no-op; an unknown dragged id leaves the
 * order untouched (stale drag source). Inputs are never mutated.
 */

export function moveId(ids: string[], draggedId: string, targetId: string | null): string[] {
  if (!ids.includes(draggedId)) return [...ids];
  if (targetId === draggedId) return [...ids];
  const rest = ids.filter((id) => id !== draggedId);
  if (targetId === null || !rest.includes(targetId)) return [...rest, draggedId];
  const idx = rest.indexOf(targetId);
  return [...rest.slice(0, idx), draggedId, ...rest.slice(idx)];
}