/**
 * Palette recent-commands memory (issue I-4). A tiny MRU list of palette item
 * keys persisted in the webview's localStorage — deliberately NOT part of the
 * Rust-persisted settings document: recents are disposable UI state, and a
 * corrupted entry must degrade to "no recents" rather than break startup.
 */

const KEY = "nv.palette.recents";
const MAX = 5;

/** Load the MRU list; corrupted/unavailable storage degrades to []. */
export function loadRecents(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((x): x is string => typeof x === "string").slice(0, MAX);
  } catch {
    return [];
  }
}

/** Record a key as most-recently-used and return the new MRU list (max MAX). */
export function pushRecent(key: string): string[] {
  const next = [key, ...loadRecents().filter((k) => k !== key)].slice(0, MAX);
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    // Private-mode / quota failures are fine: recents just stay empty.
  }
  return next;
}
