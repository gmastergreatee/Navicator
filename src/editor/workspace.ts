/**
 * Editor tab workspace state (M3 Stage C4, docs/ui-design.md "Editor core"
 * persistence contract; M4 Stage C extends it with ephemeral grid tabs).
 *
 * Tabs are a discriminated union on `kind`: "editor" (SQL tabs, persisted
 * through api.editorTabSave/editorTabsList/editorTabDelete with debounced
 * autosave of text + cursor + selection + scroll) and "grid" (CRUD grid
 * tabs — ephemeral, never persisted; document state lives in gridStore.ts).
 * Narrow with isEditorTab/isGridTab before touching kind-specific fields.
 *
 * Observable container in the same style as src/state/store.ts: a private
 * state object, listener set, and exported action functions.
 *
 * Id reconciliation: a brand-new SQL tab carries a local id ("new-N") and
 * `persistedId: null`. The first autosave sends `id: null`, the backend
 * generates the uuid, and the response's id becomes `persistedId` — the
 * local id (the React key) never changes, so the editor instance survives.
 */

import { useSyncExternalStore } from "react";
import type { EditorCursor, EditorSelection } from "../api";
import { editorTabDelete, editorTabSave, editorTabsList } from "../api";
import { dockActivateType } from "../dock/dockStore";

/** Fields shared by every tab kind. `id` is stable for the UI; `persistedId`
 *  tracks the backend row (null until the first successful autosave — and
 *  always null for grid tabs, which never persist). */
interface BaseTabState {
  id: string;
  connectionId: string;
  name: string;
  /** True when local edits are not yet durably saved. */
  dirty: boolean;
  saving: boolean;
  saveError: string | null;
  persistedId: string | null;
}

/** SQL editor tab (M3 Stage C contract). `version` is bumped on every edit;
 *  saves only clear `dirty` if it didn't change while their request was in
 *  flight (edit-during-save race). */
export interface SqlTabState extends BaseTabState {
  kind: "editor";
  sqlText: string;
  /** Bumped on every edit; see the comment above. */
  version: number;
  cursor: EditorCursor | null;
  selection: EditorSelection | null;
  scrollTop: number | null;
  /** SSMS parity: disk path when this tab was opened from / last saved to a
   *  .sql file (null = database-only tab). File > Save file writes here. */
  filePath: string | null;
}

/** CRUD grid tab (M4 Stage C). Ephemeral — never persisted to the backend,
 *  matching Navicat. The document state lives in gridStore.ts keyed by
 *  connection + node, so closing the tab KEEPS unsaved edits and reopening
 *  restores them (avoids a data-loss surprise). */
export interface GridTabState extends BaseTabState {
  kind: "grid";
  /** Opaque tree node id of the table/view being edited. */
  nodeId: string;
}

export type EditorTabState = SqlTabState | GridTabState;

/** Flat patch shape accepted by WorkspaceStore.patchTab — a union of two
 *  intersections collapses to `never` (kind: "editor" & kind: "grid"), so the
 *  patch type lists every field explicitly instead. */
export interface TabPatch {
  name?: string;
  dirty?: boolean;
  saving?: boolean;
  saveError?: string | null;
  persistedId?: string | null;
  sqlText?: string;
  version?: number;
  cursor?: EditorCursor | null;
  selection?: EditorSelection | null;
  scrollTop?: number | null;
  nodeId?: string;
  filePath?: string | null;
}

/** Type guards for the tab union (use these to narrow before touching
 *  kind-specific fields). */
export function isEditorTab(tab: EditorTabState): tab is SqlTabState {
  return tab.kind === "editor";
}
export function isGridTab(tab: EditorTabState): tab is GridTabState {
  return tab.kind === "grid";
}

export interface WorkspaceState {
  tabs: Record<string, EditorTabState>;
  /** Active tab id per connection (null = none). */
  activeByConnection: Record<string, string | null>;
  /** Fix H: active tab id per DOCK PANEL (panelId -> tabId). Two editor
   *  panels on the same connection keep independent selections; a missing or
   *  dead entry falls back to activeByConnection. External activations
   *  (open/select/close fallback) clear the connection's entries so the
   *  externally-chosen tab is never hidden behind a stale per-panel pick. */
  activeByPanel: Record<string, string>;
  loading: Record<string, boolean>;
  loadError: Record<string, string | null>;
}

const initialState: WorkspaceState = {
  tabs: {},
  activeByConnection: {},
  activeByPanel: {},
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

  /** Patch one tab immutably (any subset of either variant's fields). */
  patchTab(id: string, patch: TabPatch): void {
    const tab = this.state.tabs[id];
    if (!tab) return;
    this.set({ tabs: { ...this.state.tabs, [id]: { ...tab, ...patch } as EditorTabState } });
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
let gridCounter = 0;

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

/** Fix H: per-panel overrides that still point at a tab of `connectionId` —
 *  dropped whenever an external action declares the connection's active tab
 *  (open/select/close fallback), so a stale per-panel pick can never hide it.
 *  Entries for OTHER connections' panels survive untouched. */
function overridesFor(connectionId: string): Record<string, string> {
  const st = workspace.getState();
  const out: Record<string, string> = {};
  for (const [panelId, tabId] of Object.entries(st.activeByPanel)) {
    const tab = st.tabs[tabId];
    if (tab === undefined || tab.connectionId !== connectionId) out[panelId] = tabId;
  }
  return out;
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
  if (!tab || !isEditorTab(tab)) return; // grid tabs never autosave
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
    if (!current || !isEditorTab(current)) return; // closed mid-save, or became a grid tab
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
        kind: "editor",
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
        filePath: null,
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
    workspace.set({ tabs, activeByConnection, activeByPanel: overridesFor(connectionId) });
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

/** Create an unsaved SQL editor tab and make it active. */
export function newTab(connectionId: string): SqlTabState {
  const id = `new-${++newCounter}`;
  const tab: SqlTabState = {
    kind: "editor",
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
    filePath: null,
  };
  workspace.set({
    tabs: { ...workspace.getState().tabs, [id]: tab },
    activeByConnection: {
      ...workspace.getState().activeByConnection,
      [connectionId]: id,
    },
    activeByPanel: overridesFor(connectionId),
  });
  return tab;
}

/** SSMS parity: open a .sql file's text in a new tab named after the file,
 *  remembering `filePath` so File > Save file writes back to the same path.
 *  The tab starts clean (its text came from disk); the regular autosave still
 *  persists it to the connection's tab store like any other tab. Also surfaces
 *  the workspace dock panel (fix #168 — same contract as openDdlTab: a file
 *  opened while another panel is active must never land in a workspace that
 *  renders it nowhere). */
export function openFileTab(connectionId: string, filePath: string, sqlText: string): SqlTabState {
  const id = `new-${++newCounter}`;
  const name = filePath.split(/[\\/]/).pop() || filePath;
  const tab: SqlTabState = {
    kind: "editor",
    id,
    connectionId,
    name,
    sqlText,
    dirty: false,
    saving: false,
    saveError: null,
    persistedId: null,
    version: 0,
    cursor: null,
    selection: null,
    scrollTop: null,
    filePath,
  };
  workspace.set({
    tabs: { ...workspace.getState().tabs, [id]: tab },
    activeByConnection: {
      ...workspace.getState().activeByConnection,
      [connectionId]: id,
    },
    activeByPanel: overridesFor(connectionId),
  });
  dockActivateType("queryEditor");
  return tab;
}

/** Audit #70: open a node's DDL in a new editor tab named after the node.
 *  The text comes from the backend, so the tab starts clean (same contract
 *  as openFileTab) — the first edit is what makes it dirty. Also surfaces
 *  the workspace dock panel. */
export function openDdlTab(connectionId: string, name: string, sqlText: string): SqlTabState {
  const id = `new-${++newCounter}`;
  const tab: SqlTabState = {
    kind: "editor",
    id,
    connectionId,
    name,
    sqlText,
    dirty: false,
    saving: false,
    saveError: null,
    persistedId: null,
    version: 0,
    cursor: null,
    selection: null,
    scrollTop: null,
    filePath: null,
  };
  workspace.set({
    tabs: { ...workspace.getState().tabs, [id]: tab },
    activeByConnection: {
      ...workspace.getState().activeByConnection,
      [connectionId]: id,
    },
    activeByPanel: overridesFor(connectionId),
  });
  dockActivateType("queryEditor");
  return tab;
}

export function selectTab(id: string): void {
  const tab = workspace.getState().tabs[id];
  if (!tab) return;
  workspace.set({
    activeByConnection: { ...workspace.getState().activeByConnection, [tab.connectionId]: id },
    activeByPanel: overridesFor(tab.connectionId),
  });
}

/** Fix H: a click on a tab INSIDE a specific dock panel. Records the
 *  per-panel selection (so a second editor panel on the same connection keeps
 *  its own tab) and mirrors it to activeByConnection, keeping every external
 *  consumer (Ctrl+W/S, palette, Ctrl+Tab cycle, close fallback) working off
 *  the same id. Unknown tab ids are a no-op, like selectTab. */
export function selectTabInPanel(panelId: string, id: string): void {
  const tab = workspace.getState().tabs[id];
  if (!tab) return;
  workspace.set({
    activeByPanel: { ...workspace.getState().activeByPanel, [panelId]: id },
    activeByConnection: { ...workspace.getState().activeByConnection, [tab.connectionId]: id },
  });
}

/** Open (or activate an existing) grid tab for a table/view node and make it
 *  active. One tab per connection + node pair — re-opening the same node
 *  never duplicates tabs; the document state in gridStore.ts survives tab
 *  close, so unsaved edits are preserved across close/reopen. */
export function openGridTab(connectionId: string, nodeId: string, name: string): GridTabState {
  const existing = Object.values(workspace.getState().tabs).find(
    (t) => isGridTab(t) && t.connectionId === connectionId && t.nodeId === nodeId,
  );
  if (existing !== undefined && isGridTab(existing)) {
    selectTab(existing.id);
    // F-11: the grid lives in the workspace panel — surface it even when the
    // dock currently shows another panel type.
    dockActivateType("queryEditor");
    return existing;
  }
  const id = `grid-${++gridCounter}`;
  const tab: GridTabState = {
    kind: "grid",
    id,
    connectionId,
    nodeId,
    name,
    dirty: false,
    saving: false,
    saveError: null,
    persistedId: null,
  };
  workspace.set({
    tabs: { ...workspace.getState().tabs, [id]: tab },
    activeByConnection: {
      ...workspace.getState().activeByConnection,
      [connectionId]: id,
    },
    activeByPanel: overridesFor(connectionId),
  });
  // F-11: same as above — a fresh grid tab must also surface the workspace.
  dockActivateType("queryEditor");
  return tab;
}

/** Audit #112: mirror a grid document's pending state (edits/inserts/deletes)
 *  into the tab's dirty flag — the unsaved dot and the dirty-close confirm
 *  then behave exactly as on code tabs. Grid saves run through gridStore's own
 *  pipeline (never the workspace autosave chain), so this one-way sync, driven
 *  by EditorWorkspace on every gridStore change, is the only bridge. No-op for
 *  editor tabs, unknown ids, and unchanged flags. */
export function setGridTabDirty(id: string, dirty: boolean): void {
  const tab = workspace.getState().tabs[id];
  if (!tab || !isGridTab(tab) || tab.dirty === dirty) return;
  workspace.patchTab(id, { dirty });
}

/** Close a tab: cancels its autosave and deletes the persisted row. Grid
 *  tabs are ephemeral — no backend delete; the edit buffer in gridStore.ts
 *  is KEPT so reopening the same node restores unsaved edits. */
export async function closeTab(id: string): Promise<void> {
  const tab = workspace.getState().tabs[id];
  if (!tab) return;
  cancelTimer(id);
  // Wait for any in-flight save so the delete lands after it — then re-read,
  // because that save may have assigned the first persistedId.
  await chains[id];
  const current = workspace.getState().tabs[id];
  if (!current) return; // closed concurrently
  const persistedId = isEditorTab(current) ? current.persistedId : null;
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
  // Fix H: drop any per-panel override pointing at the closed tab — the
  // panel falls back to activeByConnection (validation in EditorWorkspace).
  const activeByPanel = { ...workspace.getState().activeByPanel };
  for (const [panelId, tabId] of Object.entries(activeByPanel)) {
    if (tabId === id) delete activeByPanel[panelId];
  }
  workspace.set({ tabs, activeByConnection, activeByPanel });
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
  if (!tab || !isEditorTab(tab) || tab.sqlText === sqlText) return;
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
  const tab = workspace.getState().tabs[id];
  if (!tab || !isEditorTab(tab)) return; // grid tabs have no persisted view state
  const patch: TabPatch = {};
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
  if (!tab || !isEditorTab(tab) || tab.name === name) return;
  workspace.patchTab(id, { name, dirty: true, version: tab.version + 1 });
  scheduleAutosave(id);
}

/** Immediate save (Ctrl+S): cancels the debounce and saves now. */
export function saveNow(id: string): Promise<void> {
  const tab = workspace.getState().tabs[id];
  if (!tab || !isEditorTab(tab)) return Promise.resolve(); // grid tabs: no-op
  cancelTimer(id);
  return enqueueSave(id);
}

/** Flush every pending autosave — used on window close / unmount so tabs
 *  restore exactly (docs/ui-design.md persistence contract). Grid tabs are
 *  ephemeral and hold nothing to flush. */
export async function flushAll(): Promise<void> {
  const state = workspace.getState();
  for (const tab of Object.values(state.tabs)) {
    if (isEditorTab(tab) && tab.dirty) cancelTimer(tab.id);
  }
  await Promise.all(
    Object.values(state.tabs).map((t) =>
      isEditorTab(t) && t.dirty ? enqueueSave(t.id) : chains[t.id] ?? Promise.resolve(),
    ),
  );
}

/** Test seam: reset all state, timers and chains. */
export function resetWorkspace(): void {
  for (const id of Object.keys(timers)) cancelTimer(id);
  for (const key of Object.keys(chains)) delete chains[key];
  newCounter = 0;
  gridCounter = 0;
  workspace.replaceAll(structuredClone(initialState));
}
