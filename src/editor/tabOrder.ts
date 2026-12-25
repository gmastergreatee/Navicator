/**
 * Editor tab drag-reorder persistence (GUI fix #31): the user-chosen tab
 * order lives in webview localStorage, in the util/split.ts pattern — a
 * pure, testable module; corrupted data degrades to "no saved order".
 *
 * The order is a list of tab ids. Ids that no longer exist are ignored;
 * tabs that were never seen (new since the last reorder) keep their
 * relative order AFTER the known ones, so persistence can never lose a tab.
 */

const KEY = "nv.editor.tabOrder";

/** Saved order as a list of ids; [] when unset/corrupt (never throws). */
export function loadTabOrder(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string");
  } catch {
    return [];
  }
}

/** Persist the full order; storage failures are swallowed (order simply
 *  won't survive the session). */
export function saveTabOrder(ids: string[]): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(ids));
  } catch {
    // Storage blocked/full — ordering won't persist this session.
  }
}

/**
 * Pure reorder: ids present in `order` come first (in saved order, duplicates
 * ignored); every remaining tab keeps its original relative order after them.
 * Ids in `order` that are not in `tabs` are dropped.
 */
export function applyTabOrder<T extends { id: string }>(tabs: T[], order: string[]): T[] {
  if (order.length === 0) return tabs;
  const byId = new Map(tabs.map((t) => [t.id, t]));
  const head: T[] = [];
  const seen = new Set<string>();
  for (const id of order) {
    const t = byId.get(id);
    if (t !== undefined && !seen.has(id)) {
      head.push(t);
      seen.add(id);
    }
  }
  const rest = tabs.filter((t) => !seen.has(t.id));
  return [...head, ...rest];
}

/**
 * Pure drop: move `dragId` so it sits immediately BEFORE `targetId` in the
 * given id list (dropping a tab on itself is a no-op). Unknown ids are left
 * untouched. Returns the new full order.
 */
export function moveBefore(order: string[], dragId: string, targetId: string): string[] {
  if (dragId === targetId) return order;
  const rest = order.filter((id) => id !== dragId);
  const idx = rest.indexOf(targetId);
  if (idx === -1) return order;
  rest.splice(idx, 0, dragId);
  return rest;
}