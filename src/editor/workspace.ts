/**
 * Editor tab workspace state (M3 Stage C4, docs/ui-design.md "Editor core"
 * persistence contract).
 *
 * Observable container in the same style as src/state/store.ts: a private
 * state object, listener set, and exported action functions. Tabs persist
 * through api.editorTabSave/editorTabsList/editorTabDelete; every tab
 * auto-saves text + cursor + selection + scroll, debounced per tab.
 *
 * Id reconciliation: a brand-new tab carries a local id ("new-N") and
 * `persistedId: null`. The first autosave sends `id: null`, the backend
 * generates the uuid, and the response's id becomes `persistedId` — the
 * local id (the React key) never changes, so the editor instance survives.
 */

import { useSyncExternalStore } from "react";
import type { EditorCursor, EditorSelection } from "../api";
import { editorTabDelete, editorTabSave, editorTabsList } from "../api";

/** Local per-tab state. `id` is stable for the UI; `persistedId` tracks the
 *  backend row (null until the first successful autosave). */
export interface EditorTabState {
  id: string;
  connectionId: string;
  name: string;
  sqlText: string;
  /** True when local edits are not yet durably saved. */
  dirty: boolean;
  saving: boolean;
  saveError: string | null;
  persistedId: string | null;
  /** Bumped on every edit; saves only clear `dirty` if it didn't change
   *  while their request was in flight (edit-during-save race). */
  version: number;
  cursor: EditorCursor | null;
  selection: EditorSelection | null;
  scrollTop: number | null;
}

export interface WorkspaceState {
  tabs: Record<string, EditorTabState>;
  /** Active tab id per connection (null = none). */
  activeByConnection: Record<string, string | null>;
  loading: Record<string, boolean>;
  loadError: Record<string, string | null>;
}

const initialState: WorkspaceState = {
  tabs: {},
  activeByConnection: {},
  loading: {},
  loadError: {},
};

type Listener = () => void;

class WorkspaceStore {
  private state: WorkspaceState = initialState;
  private listeners = new Set<Listener>();

  getState = (): WorkspaceState => this.state;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  set(patch: Partial<WorkspaceState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  /** Patch one tab immutably. */
  patchTab(id: string, patch: Partial<EditorTabState>): void {
    const tab = this.state.tabs[id];
    if (!tab) return;
    this.set({ tabs: { ...this.state.tabs, [id]: { ...tab, ...patch } } });
  }

  replaceAll(state: WorkspaceState): void {
    this.state = state;
    for (const fn of this.listeners) fn();
  }
}

export const workspace = new WorkspaceStore();

/** React binding for the workspace store (same pattern as useApp). */
export function useEditorWorkspace(): WorkspaceState {
  return useSyncExternalStore(workspace.subscribe, workspace.getState);
}

/** Debounce window for autosaves (docs/ui-design.md: "auto-saves ... (debounced)"). */
export const AUTOSAVE_DEBOUNCE_MS = 600;

// --- internals ---------------------------------------------------------------

const timers: Record<string, ReturnType<typeof setTimeout>> = {};
/** Serialized save chains per tab id — saves never interleave for one tab. */
const chains: Record<string, Promise<void>> = {};
let newCounter = 0;

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function tabsFor(connectionId: string): EditorTabState[] {
  return Object.values(workspace.getState().tabs).filter(
    (t) => t.connectionId === connectionId,
  );
}

function nextQueryName(connectionId: string): string {
  const used = new Set(tabsFor(connectionId).map((t) => t.name));
  let n = 1;
  while (used.has(`Query ${n}`)) n += 1;
  return `Query ${n}`;
}

function scheduleAutosave(id: string): void {
  const existing = timers[id];
  if (existing !== undefined) clearTimeout(existing);
  timers[id] = setTimeout(() => {
    delete timers[id];
    enqueueSave(id);
  }, AUTOSAVE_DEBOUNCE_MS);
}

function cancelTimer(id: string): void {
  const existing = timers[id];
  if (existing !== undefined) {
    clearTimeout(existing);
    delete timers[id];
  }
}

/** Queue a save for `id`; serialized behind any in-flight save for it. */
function enqueueSave(id: string): Promise<void> {
  const prev = chains[id] ?? Promise.resolve();
  const next = prev.then(() => performSave(id)).catch(() => undefined);
  chains[id] = next;
  return next;
}

async function performSave(id: string): Promise<void> {
  const tab = workspace.getState().tabs[id];
  if (!tab) return;
  const versionAtStart = tab.version;
  workspace.patchTab(id, { saving: true, saveError: null });
  try {
    const saved = await editorTabSave({
      id: tab.persistedId,
      connection_id: tab.connectionId,
      name: tab.name,
      sql_text: tab.sqlText,
      cursor: tab.cursor,
      selection: tab.selection,
      scroll_top: tab.scrollTop,
    });
    const current = workspace.getState().tabs[id];
    if (!current) return; // closed mid-save
    const editedDuringSave = current.version !== versionAtStart;
    workspace.patchTab(id, {
      saving: false,
      saveError: null,
      persistedId: saved.id,
      dirty: editedDuringSave,
    });
  } catch (e) {
    if (workspace.getState().tabs[id]) {
      workspace.patchTab(id, { saving: false, saveError: errText(e) });
    }
  }
}

// --- actions -----------------------------------------------------------------

/** Load persisted tabs for a connection; activates the most recent one. */
export async function loadTabs(connectionId: string): Promise<void> {
  if (workspace.getState().loading[connectionId]) return;
  workspace.set({
    loading: { ...workspace.getState().loading, [connectionId]: true },
    loadError: { ...workspace.getState().loadError, [connectionId]: null },
  });
  try {
    const rows = await editorTabsList(connectionId);
    const tabs = { ...workspace.getState().tabs };
    let lastId: string | null = null;
    for (const row of rows) {
      // Drop stale copies of tabs already open locally (same persisted id).
      if (Object.values(tabs).some((t) => t.persistedId === row.id)) continue;
      tabs[row.id] = {
        id: row.id,
        connectionId: row.connection_id,
        name: row.name,
        sqlText: row.sql_text,
        dirty: false,
        saving: false,
        saveError: null,
        persistedId: row.id,
        version: 0,
        cursor: { line: row.cursor.line, col: row.cursor.col },
        selection: row.selection
          ? {
              start_line: row.selection.start_line,
              start_col: row.selection.start_col,
              end_line: row.selection.end_line,
              end_col: row.selection.end_col,
            }
          : null,
        scrollTop: row.scroll_top,
      };
      lastId = row.id; // list is created_at ASC -> last is most recent
    }
    const activeByConnection = { ...workspace.getState().activeByConnection };
    // Preserve an already-active tab for this connection (e.g. one created
    // while the load was in flight); otherwise activate the most recent row.
    const currentActive = activeByConnection[connectionId];
    const keepActive =
      typeof currentActive === "string" && tabs[currentActive] !== undefined;
    if (!keepActive) activeByConnection[connectionId] = lastId;
    workspace.set({ tabs, activeByConnection });
  } catch (e) {
    workspace.set({
      loadError: { ...workspace.getState().loadError, [connectionId]: errText(e) },
    });
  } finally {
    workspace.set({
      loading: { ...workspace.getState().loading, [connectionId]: false },
    });
  }
}

/** Create an unsaved tab and make it active. */
export function newTab(connectionId: string): EditorTabState {
  const id = `new-${++newCounter}`;
  const tab: EditorTabState = {
    id,
    connectionId,
    name: nextQueryName(connectionId),
    sqlText: "",
    dirty: false,
    saving: false,
    saveError: null,
    persistedId: null,
    version: 0,
    cursor: null,
    selection: null,
    scrollTop: null,
  };
  workspace.set({
    tabs: { ...workspace.getState().tabs, [id]: tab },
    activeByConnection: {
      ...workspace.getState().activeByConnection,
      [connectionId]: id,
    },
  });
  return tab;
}

export function selectTab(id: string): void {
  const tab = workspace.getState().tabs[id];
  if (!tab) return;
  workspace.set({
    activeByConnection: { ...workspace.getState().activeByConnection, [tab.connectionId]: id },
  });
}

/** Close a tab: cancels its autosave and deletes the persisted row. */
export async function closeTab(id: string): Promise<void> {
  const tab = workspace.getState().tabs[id];
  if (!tab) return;
  cancelTimer(id);
  // Wait for any in-flight save so the delete lands after it — then re-read,
  // because that save may have assigned the first persistedId.
  await chains[id];
  const current = workspace.getState().tabs[id];
  if (!current) return; // closed concurrently
  const persistedId = current.persistedId;
  const remaining = tabsFor(current.connectionId).filter((t) => t.id !== id);
  const wasActive = workspace.getState().activeByConnection[tab.connectionId] === id;
  const tabs = { ...workspace.getState().tabs };
  delete tabs[id];
  const activeByConnection = { ...workspace.getState().activeByConnection };
  if (wasActive) {
    // Activate the nearest remaining tab (most recent), else none.
    activeByConnection[tab.connectionId] =
      remaining.length > 0 ? remaining[remaining.length - 1].id : null;
  }
  workspace.set({ tabs, activeByConnection });
  if (persistedId !== null) {
    try {
      await editorTabDelete(persistedId);
    } catch {
      // Idempotent backend delete; a failure here only means the row may
      // reappear on next load — the local state is already correct.
    }
  }
}

/** Apply typed text: marks dirty and schedules the debounced autosave. */
export function setText(id: string, sqlText: string): void {
  const tab = workspace.getState().tabs[id];
  if (!tab || tab.sqlText === sqlText) return;
  workspace.patchTab(id, { sqlText, dirty: true, version: tab.version + 1 });
  scheduleAutosave(id);
}

/** Record cursor/selection/scroll and schedule an autosave so view state is
 *  persisted too (docs/ui-design.md: text, cursor, selection AND scroll are
 *  auto-saved, debounced). Pure view changes do not mark the tab dirty. */
export function setViewState(
  id: string,
  view: { cursor?: EditorCursor | null; selection?: EditorSelection | null; scrollTop?: number | null },
): void {
  const patch: Partial<EditorTabState> = {};
  if (view.cursor !== undefined) patch.cursor = view.cursor;
  if (view.selection !== undefined) patch.selection = view.selection;
  if (view.scrollTop !== undefined) patch.scrollTop = view.scrollTop;
  if (Object.keys(patch).length === 0) return;
  workspace.patchTab(id, patch);
  scheduleAutosave(id);
}

/** Rename a tab and persist the new name through the autosave path. */
export function renameTab(id: string, name: string): void {
  const tab = workspace.getState().tabs[id];
  if (!tab || tab.name === name) return;
  workspace.patchTab(id, { name, dirty: true, version: tab.version + 1 });
  scheduleAutosave(id);
}

/** Immediate save (Ctrl+S): cancels the debounce and saves now. */
export function saveNow(id: string): Promise<void> {
  cancelTimer(id);
  return enqueueSave(id);
}

/** Flush every pending autosave — used on window close / unmount so tabs
 *  restore exactly (docs/ui-design.md persistence contract). */
export async function flushAll(): Promise<void> {
  const state = workspace.getState();
  for (const tab of Object.values(state.tabs)) {
    if (tab.dirty) cancelTimer(tab.id);
  }
  await Promise.all(
    Object.values(state.tabs).map((t) =>
      t.dirty ? enqueueSave(t.id) : chains[t.id] ?? Promise.resolve(),
    ),
  );
}

/** Test seam: reset all state, timers and chains. */
export function resetWorkspace(): void {
  for (const id of Object.keys(timers)) cancelTimer(id);
  for (const key of Object.keys(chains)) delete chains[key];
  newCounter = 0;
  workspace.replaceAll(structuredClone(initialState));
}