/**
 * Query bookmark store (roadmap R1.7).
 *
 * SSMS parity for Query > Bookmark Query: a named query (text + connection)
 * that can be restored later. Frontend-only persistence through the existing
 * settings/storage command pattern — the `query.bookmarks` key holds a JSON
 * array; a corrupt or foreign document loads as empty (never throws).
 */

import { useSyncExternalStore } from "react";
import { settingsGet, settingsSet } from "../api";

export interface Bookmark {
  id: string;
  name: string;
  sqlText: string;
  connectionId: string;
  createdAt: number;
}

const KEY = "query.bookmarks";

type Listener = () => void;

/**
 * Pure parse: only well-formed entries survive (garbage document → empty
 * list, mixed documents keep the valid entries in order).
 */
export function parseBookmarks(raw: unknown): Bookmark[] {
  if (!Array.isArray(raw)) return [];
  const out: Bookmark[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const b = item as Record<string, unknown>;
    if (
      typeof b.id !== "string" ||
      typeof b.name !== "string" ||
      typeof b.sqlText !== "string" ||
      typeof b.connectionId !== "string" ||
      typeof b.createdAt !== "number"
    ) {
      continue;
    }
    out.push({
      id: b.id,
      name: b.name,
      sqlText: b.sqlText,
      connectionId: b.connectionId,
      createdAt: b.createdAt,
    });
  }
  return out;
}

class BookmarkStore {
  private state: Bookmark[] = [];
  private listeners = new Set<Listener>();
  private loaded = false;
  private counter = 0;

  getState = (): Bookmark[] => this.state;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private set(next: Bookmark[]): void {
    this.state = next;
    for (const fn of this.listeners) fn();
  }

  private persist(): void {
    void settingsSet(KEY, this.state).catch(() => {});
  }

  /** Load once; a corrupt document loads as empty. Idempotent. */
  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      this.set(parseBookmarks(await settingsGet(KEY)));
    } catch {
      this.set([]);
    }
  }

  /** Name a query for later restore; trims the name, empty names are refused. */
  async save(name: string, sqlText: string, connectionId: string): Promise<Bookmark | null> {
    const trimmed = name.trim();
    if (trimmed === "") return null;
    this.counter += 1;
    const bookmark: Bookmark = {
      id: `bm-${Date.now()}-${this.counter}`,
      name: trimmed,
      sqlText,
      connectionId,
      createdAt: Date.now(),
    };
    this.set([...this.state, bookmark]);
    this.persist();
    return bookmark;
  }

  /** Drop one bookmark; unknown ids are a no-op. */
  remove(id: string): void {
    if (!this.state.some((b) => b.id === id)) return;
    this.set(this.state.filter((b) => b.id !== id));
    this.persist();
  }

  /** Test seam: replace the whole list (no persistence write). */
  replaceAll(list: Bookmark[]): void {
    this.state = list;
    this.loaded = true;
    for (const fn of this.listeners) fn();
  }

  /** Test seam: full reset (state, loaded flag, counter). */
  reset(): void {
    this.state = [];
    this.loaded = false;
    this.counter = 0;
    for (const fn of this.listeners) fn();
  }
}

export const bookmarkStore = new BookmarkStore();

/** React binding for the bookmark list (same pattern as useRuns). */
export function useBookmarks(): Bookmark[] {
  return useSyncExternalStore(bookmarkStore.subscribe, bookmarkStore.getState);
}

/** Synchronous read for non-React callers (palette model). */
export function bookmarks(): Bookmark[] {
  return bookmarkStore.getState();
}