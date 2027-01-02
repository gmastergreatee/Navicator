/**
 * The single app store: tiny observable container + action functions.
 * React components subscribe via `useApp()` (useSyncExternalStore). Actions
 * talk to the command layer (`src/api.ts`) and never touch the DOM.
 */

import { useSyncExternalStore } from "react";

import * as api from "../api";
import type {
  ConnectionSummary,
  ConnectTest,
  EngineInfo,
  FavoriteEntry,
  SaveConnectionRequest,
  SaveGroupRequest,
  SaveModeRequest,
  TreeNode,
} from "../api";
import { DEFAULT_SETTINGS, SETTINGS_KEY, mergeSettings, type UiSettings } from "./settings";
import type { OutputMode } from "../editor/outputMode";
import { DEFAULT_MODE_ID, allModes, findMode, type UiModeDef } from "../theme/modes";
import type { TokenKey, TokenOverrides } from "../theme/tokens";
import { getBuiltinTheme } from "../theme/builtin";
import { resolveTheme, type VariantPref } from "../theme/resolve";
import {
  applyDensity,
  applyFonts,
  applyMotion,
  applyTokens,
  currentVariant,
  systemPrefersDark,
  watchSystemDark,
} from "../theme/engine";

export interface AppState {
  loaded: boolean;
  loadError: string | null;
  connections: ConnectionSummary[];
  engines: EngineInfo[];
  /** Custom modes from the backend. */
  customs: api.UiMode[];
  /** Registered server groups (R3.1 #21). */
  groups: api.GroupSummary[];
  /** Per-connection favorite pins (R3.3 #23), keyed by connection id. Loaded
   *  when the connection's tree bootstraps; dropped when the connection is
   *  deleted (the backend cascades too). */
  favorites: Record<string, FavoriteEntry[]>;
  settings: UiSettings;
  /** I-8: hover-previewed base theme id (null = none). Previewed tokens are
   *  applied to the DOM but never persisted; click commits via setThemeBase. */
  themePreview: string | null;
  /** Last `system`-preference reading (updated by the OS watcher). */
  prefersDark: boolean;
  managerOpen: boolean;
  /** Connection id being edited; null = closed, "new" sentinel via openNew. */
  editingId: string | null;
  /** Connection selected in the workspace (null = welcome screen). */
  selectedConnectionId: string | null;
  paletteOpen: boolean;
  settingsOpen: boolean;
  /** About dialog (Help menu). No exit phase in M1 — closes immediately. */
  aboutOpen: boolean;
  /** Welcome dialog. Transient (not persisted): set once from
   * `settings.welcomeEnabled` on every startup/reload, then closed for the
   * rest of the session. The dialog's checkbox + the Settings panel share
   * the persisted `settings.welcomeEnabled` key. Two-phase close like the
   * other overlays: `welcomeClosing` keeps it mounted while the exit
   * animation plays (motion Off = instant, which is the only level where a
   * pop-out is acceptable). */
  welcomeOpen: boolean;
  welcomeClosing: boolean;
  /** Panel picker (Window > Open panel…): re-adds a closed built-in panel so
   *  an empty workspace can be rebuilt from scratch. No exit phase. */
  panelPickerOpen: boolean;
  /** M7 Stage D: CSV import wizard (Tools menu / palette). Two-phase close
   *  like the manager/palette/settings overlays. */
  importOpen: boolean;
  /** Exit phase of the overlays: while true, `open` stays true so the
   * element stays mounted and plays its exit animation; `closeX()` finishes
   * it. `openX()` clears the flag, cancelling an in-flight exit. */
  managerClosing: boolean;
  paletteClosing: boolean;
  settingsClosing: boolean;
  importClosing: boolean;
  /** Per-connection test feedback, keyed by connection id. */
  testResults: Record<string, ConnectTest | string>;
  busy: boolean;
  // --- M2: schema browser -------------------------------------------------
  /** Per-connection schema tree state, keyed by connection id. Absent key =
   * no tree loaded (session closed or never opened). */
  trees: Record<string, TreeState>;
  /** Sessions currently open in the backend pool, keyed by connection id. */
  sessionsOpen: Record<string, boolean>;
  /** The tree node selected in the workspace (null = none). Its detail pane
   * replaces the connection detail. Cleared on connection switch/delete. */
  selectedNode: TreeNode | null;
  /** Cached DDL text, keyed by `connId\u0000nodeId` (the NUL separator can
   * never appear inside connection ids or node ids). */
  nodeDdl: Record<string, string>;
  nodeDdlLoading: Record<string, boolean>;
  nodeDdlError: Record<string, string | null>;
}

/** One connection's tree data. `nodes` maps a parent node id to its cached
 * children; the key `""` is the tree root (online databases). Every map is
 * keyed by node id or parent id and only ever gains entries through the
 * lazy-load actions below. */
export interface TreeState {
  nodes: Record<string, TreeNode[]>;
  expanded: Record<string, boolean>;
  /** Parent id -> an in-flight child fetch is running. */
  loading: Record<string, boolean>;
  /** Parent id -> last error text (null/absent = clean). */
  errors: Record<string, string | null>;
  /** R3.3 #23: active catalog search (null = none). `query` is the trimmed
   *  pattern that produced `results` — flat hits across every tree level,
   *  each carrying `meta.ancestors` for reveal-and-select. */
  search: TreeSearch | null;
  /** An in-flight catalog search is running. */
  searchLoading: boolean;
  /** Last search error (null/absent = clean). */
  searchError: string | null;
}

/** One completed catalog search: the pattern that produced the hits + the
 *  hits themselves (backend order: database, schema, object, column per db). */
export interface TreeSearch {
  query: string;
  results: TreeNode[];
}

export const WINDOW_SCOPE = "window:main";

const initialState: AppState = {
  loaded: false,
  loadError: null,
  connections: [],
  engines: [],
  customs: [],
  groups: [],
  favorites: {},
  settings: structuredClone(DEFAULT_SETTINGS),
  themePreview: null,
  prefersDark: true,
  managerOpen: false,
  editingId: null,
  selectedConnectionId: null,
  paletteOpen: false,
  settingsOpen: false,
  aboutOpen: false,
  welcomeOpen: false,
  welcomeClosing: false,
  panelPickerOpen: false,
  importOpen: false,
  managerClosing: false,
  paletteClosing: false,
  settingsClosing: false,
  importClosing: false,
  testResults: {},
  busy: false,
  trees: {},
  sessionsOpen: {},
  selectedNode: null,
  nodeDdl: {},
  nodeDdlLoading: {},
  nodeDdlError: {},
};

type Listener = () => void;

class Store {
  private state: AppState = initialState;
  private listeners = new Set<Listener>();

  getState = (): AppState => this.state;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  set(patch: Partial<AppState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }
}

export const store = new Store();

export function useApp(): AppState {
  return useSyncExternalStore(store.subscribe, store.getState);
}

// ---------------------------------------------------------------------------
// Derived selectors (pure helpers over AppState)
// ---------------------------------------------------------------------------

export function selectModes(state: AppState): UiModeDef[] {
  return allModes(state.customs);
}

export function selectActiveMode(state: AppState): UiModeDef {
  return findMode(selectModes(state), state.settings.mode || DEFAULT_MODE_ID);
}

/** Resolve + apply the active theme. Called on every settings/OS change.
 *  I-8: a hovered theme preview (`themePreview`) overrides the committed
 *  base without touching persisted settings. */
export function applyTheme(state: AppState): void {
  const base = getBuiltinTheme(state.themePreview ?? state.settings.theme.base);
  const variant = currentVariant(state.settings.theme.variant);
  const layers = {
    window: state.settings.theme.overrides[WINDOW_SCOPE],
  };
  const resolved = resolveTheme(base, variant, layers);
  applyTokens(resolved.tokens, resolved.variant);
  applyDensity(state.settings.density);
  applyFonts(state.settings.fonts);
  applyMotion(state.settings.motion);
}

/** Start the OS color-scheme listener (once at app start). */
export function startSystemWatch(): void {
  store.set({ prefersDark: systemPrefersDark() });
  watchSystemDark((prefersDark) => {
    store.set({ prefersDark });
    const s = store.getState();
    if (s.settings.theme.variant === "system") applyTheme(s);
  });
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

export async function loadAll(): Promise<void> {
  try {
    const [connections, engines, customs, groups, settingsJson] = await Promise.all([
      api.connectionsList(),
      api.enginesList(),
      api.modesList(),
      api.groupsList(),
      api.settingsGet(SETTINGS_KEY),
    ]);
    const settings = mergeSettings(settingsJson);
    store.set({
      loaded: true,
      loadError: null,
      connections,
      engines,
      customs,
      groups,
      settings,
      // Startup-only dialog: open once per launch when the user hasn't
      // opted out (Settings panel / the dialog's own checkbox).
      welcomeOpen: settings.welcomeEnabled,
    });
    applyTheme(store.getState());
  } catch (e) {
    store.set({ loaded: true, loadError: errText(e) });
  }
}

async function persistSettings(settings: UiSettings): Promise<void> {
  store.set({ settings });
  applyTheme(store.getState());
  try {
    await api.settingsSet(SETTINGS_KEY, settings);
  } catch {
    // Local state already updated; the next save retries persistence.
  }
}

/** Fix #35: wipe the settings document back to factory defaults (theme,
 *  variant, density, motion, schemes, per-window overrides, fonts, per-mode
 *  prefs, session snapshots). Connections and custom modes live in their own
 *  tables and stay untouched; the history mirror keys re-sync to defaults. */
export async function resetSettings(): Promise<void> {
  const next = structuredClone(DEFAULT_SETTINGS);
  await persistSettings(next);
  try {
    await api.settingsSet("history.enabled", next.historyEnabled);
    await api.settingsSet("history.cap", next.historyCap);
  } catch {
    // Best-effort mirror, same posture as persistSettings.
  }
}

export async function saveConnection(req: SaveConnectionRequest): Promise<ConnectionSummary> {
  store.set({ busy: true });
  try {
    const summary = await api.connectionsSave(req);
    const connections = await api.connectionsList();
    // Instant hard close on save success (no exit animation — the dialog's
    // job is done; a closing phase here would replay the scrim fade needlessly).
    store.set({ connections, busy: false, editingId: null, managerOpen: false, managerClosing: false });
    return summary;
  } catch (e) {
    store.set({ busy: false, testResults: { ...store.getState().testResults, [req.id ?? "new"]: errText(e) } });
    throw e;
  }
}

export async function deleteConnection(id: string): Promise<void> {
  await api.connectionsDelete(id);
  const s = store.getState();
  const wasSelected = s.selectedConnectionId === id;
  // M2: tear down the session + tree state for the deleted connection. Any
  // in-flight loads die via the generation counters (killSeqs).
  const wasOpen = s.sessionsOpen[id] === true;
  killSeqs(id);
  store.set({
    connections: s.connections.filter((c) => c.id !== id),
    editingId: s.editingId === id ? null : s.editingId,
    selectedConnectionId: wasSelected ? null : s.selectedConnectionId,
    selectedNode: wasSelected ? null : s.selectedNode,
    sessionsOpen: omit(id, s.sessionsOpen),
    trees: omit(id, s.trees),
    favorites: omit(id, s.favorites),
    nodeDdl: pruneDdl(id, s.nodeDdl),
    nodeDdlLoading: pruneDdl(id, s.nodeDdlLoading),
    nodeDdlError: pruneDdl(id, s.nodeDdlError),
  });
  if (wasOpen) {
    try {
      await api.closeConnection(id);
    } catch {
      // Best effort — a leaked pool entry is harmless (pool.open is keyed).
    }
  }
}

export function selectConnection(id: string | null): void {
  store.set({ selectedConnectionId: id, selectedNode: null });
  // Auto-open the pooled session + load the tree root, once per connection.
  // Fire-and-forget: bootstrapConnection never rejects (errors land in the
  // root slot of the tree state).
  if (id !== null) void bootstrapConnection(id);
}

/** GUI fix #40: persist the sidebar drag order. Optimistic: the list reorders
 *  immediately (unknown ids dropped client-side too) and reverts on failure. */
export async function reorderConnections(ids: string[]): Promise<void> {
  const s = store.getState();
  const byId = new Map(s.connections.map((c) => [c.id, c]));
  const optimistic = ids
    .map((id) => byId.get(id))
    .filter((c): c is ConnectionSummary => c !== undefined);
  store.set({ connections: optimistic });
  try {
    const connections = await api.connectionsReorder(ids);
    store.set({ connections });
  } catch (e) {
    store.set({ connections: s.connections });
    throw e;
  }
}

/** Test a saved connection (reconnect path, M1 acceptance). */
export async function testConnection(id: string): Promise<ConnectTest> {
  store.set({ busy: true });
  try {
    const result = await api.connectionsConnect(id);
    const testResults = { ...store.getState().testResults, [id]: result };
    store.set({ testResults, busy: false });
    return result;
  } catch (e) {
    const text = errText(e);
    store.set({ testResults: { ...store.getState().testResults, [id]: text }, busy: false });
    throw e;
  }
}

// --- R3.1 (#21): registered server groups ------------------------------------

export async function saveGroup(req: SaveGroupRequest): Promise<api.GroupSummary> {
  const group = await api.groupsSave(req);
  const groups = await api.groupsList();
  store.set({ groups });
  return group;
}

/** Delete a group; its members become ungrouped (never deleted). Reloads
 *  both lists so member counts and `group_id` stay consistent. */
export async function deleteGroup(id: string): Promise<void> {
  await api.groupsDelete(id);
  const [connections, groups] = await Promise.all([api.connectionsList(), api.groupsList()]);
  store.set({ connections, groups });
}

/** Move a connection into (id) or out of (null) a group. Optimistic: the
 *  sidebar moves it immediately and reverts on failure. */
export async function assignConnection(
  connectionId: string,
  groupId: string | null,
): Promise<void> {
  const s = store.getState();
  // No-op when the connection already sits in the target group (a header
  // drop on its own group, or a redundant context-menu pick).
  const current = s.connections.find((c) => c.id === connectionId)?.group_id ?? null;
  if (current === groupId) return;
  const optimistic = s.connections.map((c) => (c.id === connectionId ? { ...c, group_id: groupId } : c));
  store.set({ connections: optimistic });
  try {
    await api.groupsAssign(connectionId, groupId);
    const [connections, groups] = await Promise.all([api.connectionsList(), api.groupsList()]);
    store.set({ connections, groups });
  } catch (e) {
    store.set({ connections: s.connections });
    throw e;
  }
}

/** Batch connect (SSMS group Connect): test every member sequentially.
 *  Outcomes fold into `testResults` keyed by connection id (ok = ConnectTest,
 *  failure = error text) so the existing test-feedback UI shows them. One
 *  member's failure never aborts the batch (the backend guarantees that). */
export async function batchConnectGroup(groupId: string): Promise<void> {
  store.set({ busy: true });
  try {
    const outcomes = await api.groupsConnect(groupId);
    const testResults: Record<string, ConnectTest | string> = { ...store.getState().testResults };
    for (const o of outcomes) {
      testResults[o.connection_id] = o.ok
        ? { server_version: o.server_version ?? "", latency_ms: o.latency_ms ?? 0 }
        : (o.error ?? "connect failed");
    }
    store.set({ testResults, busy: false });
  } catch (e) {
    store.set({ busy: false });
    throw e;
  }
}

/** Test an unsaved/edited form config without persisting it. */
export async function testConfig(req: SaveConnectionRequest): Promise<ConnectTest> {
  store.set({ busy: true });
  try {
    const result = await api.connectionsTestConfig(req);
    store.set({ busy: false });
    return result;
  } catch (e) {
    store.set({ busy: false });
    throw e;
  }
}

export function openManager(editingId: string | null = null): void {
  // Opening clears any in-flight exit: the overlay keeps its element mounted
  // and re-enters (no replay glitch — the entrance animation is mounted-state,
  // not re-triggered by this flag flip).
  store.set({ managerOpen: true, managerClosing: false, editingId });
}

export function requestCloseManager(): void {
  const s = store.getState();
  if (!s.managerOpen || s.managerClosing) return;
  store.set({ managerClosing: true });
}

export function closeManager(): void {
  store.set({ managerOpen: false, managerClosing: false, editingId: null });
}

export function openPalette(): void {
  store.set({ paletteOpen: true, paletteClosing: false });
}

export function requestClosePalette(): void {
  const s = store.getState();
  if (!s.paletteOpen || s.paletteClosing) return;
  store.set({ paletteClosing: true });
}

export function closePalette(): void {
  store.set({ paletteOpen: false, paletteClosing: false });
}

export function openSettings(): void {
  store.set({ settingsOpen: true, settingsClosing: false });
}

export function requestCloseSettings(): void {
  const s = store.getState();
  if (!s.settingsOpen || s.settingsClosing) return;
  store.set({ settingsClosing: true });
}

export function closeSettings(): void {
  // I-8: a hover preview never cleared by mouseleave (e.g. Escape while
  // hovering) must not leak past the dialog — restore the committed theme.
  store.set({ settingsOpen: false, settingsClosing: false, themePreview: null });
  applyTheme(store.getState());
}

export function openPanelPicker(): void {
  store.set({ panelPickerOpen: true });
}

export function closePanelPicker(): void {
  store.set({ panelPickerOpen: false });
}

export function openAbout(): void {
  store.set({ aboutOpen: true });
}

export function closeAbout(): void {
  store.set({ aboutOpen: false });
}

// --- M7 Stage D: CSV import wizard overlay -----------------------------------

export function openImport(): void {
  store.set({ importOpen: true, importClosing: false });
}

export function requestCloseImport(): void {
  const s = store.getState();
  if (!s.importOpen || s.importClosing) return;
  store.set({ importClosing: true });
}

export function closeImport(): void {
  store.set({ importOpen: false, importClosing: false });
}

export async function setMode(id: string): Promise<void> {
  const settings = { ...store.getState().settings, mode: id, density: findMode(selectModes(store.getState()), id).density };
  await persistSettings(settings);
}

export async function setThemeBase(base: string): Promise<void> {
  const s = store.getState().settings;
  await persistSettings({ ...s, theme: { ...s.theme, base: base as UiSettings["theme"]["base"] } });
}

/** I-8: preview a base theme on hover/focus without persisting; null clears
 *  the preview and restores the committed theme. */
export function previewThemeBase(base: string | null): void {
  store.set({ themePreview: base });
  applyTheme(store.getState());
}

export async function setThemeVariant(variant: VariantPref): Promise<void> {
  const s = store.getState().settings;
  await persistSettings({ ...s, theme: { ...s.theme, variant } });
}

export async function setDensity(density: UiSettings["density"]): Promise<void> {
  const s = store.getState().settings;
  await persistSettings({ ...s, density });
}

export async function setMotion(motion: UiSettings["motion"]): Promise<void> {
  const s = store.getState().settings;
  await persistSettings({ ...s, motion });
}

export async function setFonts(fonts: UiSettings["fonts"]): Promise<void> {
  const s = store.getState().settings;
  await persistSettings({ ...s, fonts });
}

// --- Window overrides (per-scope layering demo; tabs arrive with M3) ------

export async function setWindowOverride(token: TokenKey, color: string | null): Promise<void> {
  const s = store.getState().settings;
  const current = { ...(s.theme.overrides[WINDOW_SCOPE] ?? {}) };
  if (color === null) delete current[token];
  else current[token] = color;
  const overrides = { ...s.theme.overrides, [WINDOW_SCOPE]: current };
  await persistSettings({ ...s, theme: { ...s.theme, overrides } });
}

export async function clearWindowOverrides(): Promise<void> {
  const s = store.getState().settings;
  await persistSettings({ ...s, theme: { ...s.theme, overrides: {} } });
}

// --- Saved schemes ---------------------------------------------------------

export async function saveScheme(name: string): Promise<void> {
  const s = store.getState().settings;
  const base = getBuiltinTheme(s.theme.base);
  const variant = currentVariant(s.theme.variant);
  // Snapshot the *resolved* tokens minus the base values, so applying the
  // scheme under another base theme reproduces the look as overrides.
  const resolved = resolveTheme(base, variant, { window: s.theme.overrides[WINDOW_SCOPE] });
  const tokens: TokenOverrides = {};
  for (const key of Object.keys(resolved.tokens) as TokenKey[]) {
    tokens[key] = resolved.tokens[key];
  }
  const scheme = {
    id: crypto.randomUUID(),
    name,
    tokens,
    fonts: { ...s.fonts },
    density: s.density,
  };
  await persistSettings({
    ...s,
    theme: { ...s.theme, schemes: [...s.theme.schemes, scheme] },
  });
}

export async function applyScheme(id: string): Promise<void> {
  const s = store.getState().settings;
  const scheme = s.theme.schemes.find((sc) => sc.id === id);
  if (!scheme) return;
  await persistSettings({
    ...s,
    theme: { ...s.theme, overrides: { [WINDOW_SCOPE]: scheme.tokens } },
    fonts: scheme.fonts ?? s.fonts,
    density: scheme.density ?? s.density,
  });
}

export async function deleteScheme(id: string): Promise<void> {
  const s = store.getState().settings;
  await persistSettings({
    ...s,
    theme: { ...s.theme, schemes: s.theme.schemes.filter((sc) => sc.id !== id) },
  });
}

// --- M5 Stage F: dock arrangement persistence -------------------------------

/** Persist the live dock arrangement as the startup session snapshot
 * (restored exactly on the next launch, whatever its origin). */
export async function persistDockSession(layoutJson: string): Promise<void> {
  const s = store.getState().settings;
  if (s.dockSession === layoutJson) return; // unchanged — skip the write
  await persistSettings({ ...s, dockSession: layoutJson });
}

/** "Save to mode": persist the serialized arrangement under the mode id so
 * selecting that mode rebuilds exactly this arrangement (overrides the code
 * default). Custom mode rows keep deriving from flags when this is absent —
 * that IS the migration path for existing ui_modes rows. */
export async function saveModeArrangement(modeId: string, layoutJson: string): Promise<void> {
  const s = store.getState().settings;
  await persistSettings({
    ...s,
    modeArrangements: { ...s.modeArrangements, [modeId]: layoutJson },
  });
}

// --- Custom modes ----------------------------------------------------------

export async function saveCustomMode(name: string, def: UiModeDef): Promise<void> {
  const request: SaveModeRequest = {
    id: null,
    name,
    mode: { layout: def.layout, density: def.density },
    version: 1,
  };
  const saved = await api.modesSave(request);
  store.set({ customs: [...store.getState().customs, saved] });
  await setMode(saved.id);
}

export async function deleteCustomMode(id: string): Promise<void> {
  await api.modesDelete(id);
  store.set({ customs: store.getState().customs.filter((m) => m.id !== id) });
}

// --- Test-config helper used by the connection form ------------------------

/** Build a SaveConnectionRequest-shaped test request from form values. */
export function formTestRequest(
  id: string | null,
  name: string,
  config: api.ConnectionConfig,
  password: string | null,
  color: string | null,
  note: string | null,
): SaveConnectionRequest {
  return { id, name, config, password, color, note };
}

// ---------------------------------------------------------------------------
// M2: schema browser — sessions, lazy trees, node selection, DDL cache
// ---------------------------------------------------------------------------

export function emptyTreeState(): TreeState {
  return {
    nodes: {},
    expanded: {},
    loading: {},
    errors: {},
    search: null,
    searchLoading: false,
    searchError: null,
  };
}

/** Drop a key from a record (returns the same reference when absent). */
function omit<T>(key: string, record: Record<string, T>): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/** Connection-id prefix separator for DDL cache keys. NUL can never appear
 * inside a connection id or a node id, so prefix pruning is unambiguous. */
const DDL_SEP = "\u0000";

function ddlKey(connId: string, nodeId: string): string {
  return connId + DDL_SEP + nodeId;
}

/** Public form of the DDL cache key (components read the cache via the
 * store; the key shape must stay in sync with `nodeDdl`/`nodeDdlError`). */
export function nodeDdlKey(connId: string, nodeId: string): string {
  return ddlKey(connId, nodeId);
}

function pruneDdl<T>(connId: string, record: Record<string, T>): Record<string, T> {
  const prefix = connId + DDL_SEP;
  const next: Record<string, T> = {};
  for (const [k, v] of Object.entries(record)) {
    if (!k.startsWith(prefix)) next[k] = v;
  }
  return next;
}

// Per-(connection, parent) load generations. A load captures the generation
// before awaiting and discards its result when the generation moved on —
// a newer load/refresh for the same parent, or a delete/close that killed
// the whole row. Granularity matters: concurrent loads of DIFFERENT parents
// on one connection must both apply, so the counter is per parent id.
const treeSeq: Record<string, Record<string, number>> = {};

function bumpSeq(connId: string, parentId: string): number {
  const row = (treeSeq[connId] ??= {});
  row[parentId] = (row[parentId] ?? 0) + 1;
  return row[parentId];
}

function isStale(connId: string, parentId: string, seq: number): boolean {
  return treeSeq[connId]?.[parentId] !== seq;
}

/** Kill every in-flight load for a connection (delete/close path). */
function killSeqs(connId: string): void {
  delete treeSeq[connId];
}

/** Open the pooled session once. Idempotent: an already-open session short
 * circuits without a round trip. Sets `sessionsOpen` on success. */
async function ensureSession(connId: string): Promise<void> {
  if (store.getState().sessionsOpen[connId]) return;
  await api.openConnection(connId);
  store.set({ sessionsOpen: { ...store.getState().sessionsOpen, [connId]: true } });
}

/** Fetch children of `parentId` on `connId`, honouring the system-objects
 * preference, with the stale-generation guard described above. */
async function loadChildren(connId: string, parentId: string): Promise<void> {
  const seq = bumpSeq(connId, parentId);
  const s = store.getState();
  const tree = s.trees[connId] ?? emptyTreeState();
  store.set({
    trees: {
      ...s.trees,
      [connId]: {
        ...tree,
        loading: { ...tree.loading, [parentId]: true },
        errors: { ...tree.errors, [parentId]: null },
      },
    },
  });
  try {
    const includeSystem = store.getState().settings.showSystemObjects;
    const children = await api.browseCatalog(connId, parentId, includeSystem);
    if (isStale(connId, parentId, seq)) return;
    const cur = store.getState();
    const now = cur.trees[connId] ?? emptyTreeState();
    store.set({
      trees: {
        ...cur.trees,
        [connId]: {
          ...now,
          nodes: { ...now.nodes, [parentId]: children },
          loading: { ...now.loading, [parentId]: false },
        },
      },
    });
  } catch (e) {
    if (isStale(connId, parentId, seq)) return;
    const cur = store.getState();
    const now = cur.trees[connId] ?? emptyTreeState();
    store.set({
      trees: {
        ...cur.trees,
        [connId]: {
          ...now,
          loading: { ...now.loading, [parentId]: false },
          errors: { ...now.errors, [parentId]: errText(e) },
        },
      },
    });
  }
}

/** Open the session (once) and load the tree root (once). Never rejects:
 * failures land in the root slot's error so the UI can offer a retry. */
export async function bootstrapConnection(connId: string): Promise<void> {
  // R3.3 #23: favorites are storage-only (no session needed) — load them
  // fire-and-forget so the favorites section renders even when the session
  // fails to open.
  void loadFavorites(connId);
  try {
    await ensureSession(connId);
  } catch (e) {
    const s = store.getState();
    const tree = s.trees[connId] ?? emptyTreeState();
    store.set({
      trees: {
        ...s.trees,
        [connId]: { ...tree, errors: { ...tree.errors, "": errText(e) } },
      },
    });
    return;
  }
  const tree = store.getState().trees[connId];
  if (tree && tree.nodes[""] !== undefined) return; // root already loaded
  await loadChildren(connId, "");
}

/** Full refresh: reset the tree (collapse everything), re-ensure the
 * session, reload the root. Node ids are stable across refreshes, so the
 * expansion map could survive — but a full reset matches the user's mental
 * model ("refresh = start over") and avoids resurrecting deleted objects. */
export async function refreshConnection(connId: string): Promise<void> {
  killSeqs(connId);
  const s = store.getState();
  store.set({ trees: { ...s.trees, [connId]: emptyTreeState() } });
  try {
    await ensureSession(connId);
  } catch (e) {
    const cur = store.getState();
    const tree = cur.trees[connId] ?? emptyTreeState();
    store.set({
      trees: {
        ...cur.trees,
        [connId]: { ...tree, errors: { ...tree.errors, "": errText(e) } },
      },
    });
    return;
  }
  await loadChildren(connId, "");
}

/** #169: window regained visibility — probe every session the frontend
 * believes is open. Dead ones are flagged closed, their cached tree wiped,
 * and re-bootstrapped so the UI recovers without manual intervention.
 * Concurrent calls for one connection coalesce into a single probe.
 * Never rejects. */
const reconnectInFlight: Record<string, Promise<void>> = {};

export async function reconnectIfLost(): Promise<void> {
  const s = store.getState();
  const openIds = Object.keys(s.sessionsOpen).filter((id) => s.sessionsOpen[id]);
  await Promise.all(
    openIds.map(async (id) => {
      const running = reconnectInFlight[id];
      if (running) return running;
      const job = (async () => {
        try {
          await api.pingConnection(id);
        } catch {
          // The user may have closed the connection while the probe ran —
          // closeSession already cleared its state; do not resurrect it.
          const cur = store.getState();
          if (cur.sessionsOpen[id] !== true) return;
          store.set({
            sessionsOpen: { ...cur.sessionsOpen, [id]: false },
            trees: { ...cur.trees, [id]: emptyTreeState() },
          });
          killSeqs(id);
          await bootstrapConnection(id);
        }
      })();
      reconnectInFlight[id] = job;
      try {
        await job;
      } finally {
        delete reconnectInFlight[id];
      }
    }),
  );
}

/** Expand/collapse a node. Expanding lazily fetches children the first time
 * (cached subtrees are reused — refresh is explicit). Selecting is a
 * separate action (`selectNode`); the tree wires both to the same gesture. */
export function toggleNode(connId: string, node: TreeNode): void {
  const s = store.getState();
  const tree = s.trees[connId];
  if (!tree || !node.has_children) return;
  if (tree.expanded[node.id]) {
    store.set({
      trees: {
        ...s.trees,
        [connId]: { ...tree, expanded: { ...tree.expanded, [node.id]: false } },
      },
    });
    return;
  }
  store.set({
    trees: {
      ...s.trees,
      [connId]: { ...tree, expanded: { ...tree.expanded, [node.id]: true } },
    },
  });
  if (tree.nodes[node.id] === undefined) void loadChildren(connId, node.id);
}

/** Audit #69: collapse every expanded node of a connection's tree (caches
 *  stay — expansion state alone is cleared). No-op without a tree. */
export function collapseAll(connId: string): void {
  const s = store.getState();
  const tree = s.trees[connId];
  if (!tree) return;
  store.set({
    trees: { ...s.trees, [connId]: { ...tree, expanded: {} } },
  });
}

/** Audit #69: expand the whole loaded subtree of a connection's tree.
 *  Every cached expandable node is marked expanded; expandable nodes whose
 *  children are not cached yet are fetched (they land collapsed — pressing
 *  expand-all again walks one level deeper, the lazy-loading-friendly
 *  behaviour). No-op without a tree.
 *
 *  Audit #187: an expanded parent's cached subtree is walked too. The old
 *  code skipped expanded parents entirely, so the FIRST press expanded one
 *  level and every later press was a no-op — the "one level deeper per
 *  press" contract above was only reachable when the whole subtree happened
 *  to be cached at press time (the live tree's schema level is fetched by
 *  the first press, so the table level was unreachable forever). */
export function expandAll(connId: string): void {
  const s = store.getState();
  const tree = s.trees[connId];
  if (!tree) return;
  const expanded: Record<string, boolean> = { ...tree.expanded };
  const toLoad: string[] = [];
  const walk = (nodes: TreeNode[]): void => {
    for (const n of nodes) {
      if (!n.has_children) continue;
      const kids = tree.nodes[n.id];
      if (expanded[n.id]) {
        // Audit #187: descend into the cached subtree of an already-expanded
        // node — its deeper (unexpanded) children become this press's targets.
        if (kids !== undefined) walk(kids);
      } else {
        expanded[n.id] = true;
        if (kids !== undefined) walk(kids);
        else toLoad.push(n.id);
      }
    }
  };
  walk(tree.nodes[""] ?? []);
  store.set({
    trees: { ...s.trees, [connId]: { ...tree, expanded } },
  });
  for (const id of toLoad) void loadChildren(connId, id);
}

/** Select (or clear) the workspace node-detail pane target. */
export function selectNode(node: TreeNode | null): void {
  store.set({ selectedNode: node });
}

/** Refetch one parent's children (row refresh action). Expansion state and
 * sibling caches are untouched; a failed refresh keeps the old children and
 * surfaces the error in the parent slot. `parentId === ""` refreshes the
 * root (see also `refreshConnection`, which also re-ensures the session). */
export async function refreshNode(connId: string, parentId: string): Promise<void> {
  const tree = store.getState().trees[connId];
  if (!tree) return;
  await loadChildren(connId, parentId);
}

// --- R3.3 #23: catalog search, favorites, reveal-and-select -----------------

/** An entry of a search hit's ancestor chain (backend `meta.ancestors`):
 *  expandable containers from the root down to (excluding) the hit itself. */
export interface TreeAncestor {
  id: string;
  kind: string;
  label: string;
  has_children: boolean;
}

/** Load a connection's favorites. Never rejects — a failed load just leaves
 *  the favorites section empty (pins are an optional convenience; session
 *  errors surface through the tree itself). Idempotent per connection: a key
 *  already present in the map (even an empty list) means it was loaded once —
 *  re-bootstrapping a session must not refetch. */
async function loadFavorites(connId: string): Promise<void> {
  if (connId in store.getState().favorites) return;
  try {
    const favorites = await api.favoritesList(connId);
    const s = store.getState();
    store.set({ favorites: { ...s.favorites, [connId]: favorites } });
  } catch {
    // Silent by design (see doc comment).
  }
}

/** Pin/unpin a tree node (SSMS "Favorite"). Toggles by node id: an existing
 *  pin for (connId, node.id) is removed, otherwise the node is saved with the
 *  given ancestor chain so a later reveal can expand the path. Rejects on
 *  storage failure (the caller decides how to surface it). */
export async function toggleFavorite(
  connId: string,
  node: TreeNode,
  ancestors: TreeAncestor[] = [],
): Promise<void> {
  const s = store.getState();
  const existing = (s.favorites[connId] ?? []).find((f) => f.node_id === node.id);
  if (existing) {
    await api.favoritesDelete(existing.id);
    const cur = store.getState();
    store.set({
      favorites: {
        ...cur.favorites,
        [connId]: (cur.favorites[connId] ?? []).filter((f) => f.id !== existing.id),
      },
    });
    return;
  }
  const meta: Record<string, unknown> | null = ancestors.length > 0 ? { ancestors } : null;
  const saved = await api.favoritesSave({
    id: null,
    connection_id: connId,
    node_id: node.id,
    label: node.label,
    kind: node.kind,
    meta,
  });
  const cur = store.getState();
  const list = cur.favorites[connId] ?? [];
  // Upsert safety net: the backend keys on (connection, node), so a
  // concurrent toggle could already have produced an entry for this node.
  const next = list.some((f) => f.node_id === saved.node_id)
    ? list.map((f) => (f.node_id === saved.node_id ? saved : f))
    : [...list, saved];
  store.set({ favorites: { ...cur.favorites, [connId]: next } });
}

/** Sentinel parent key for the search generation guard — never collides with
 *  a real node id (those start with a kind literal followed by ":"). */
const SEARCH_SEQ_KEY = "search";

/** Run a catalog search on connId; a trimmed-empty pattern clears the
 *  search. Stale results are discarded by the per-connection generation
 *  guard (same machinery as child loads, under the sentinel parent key). */
export async function runSearch(connId: string, pattern: string): Promise<void> {
  const q = pattern.trim();
  if (q === "") {
    clearSearch(connId);
    return;
  }
  const seq = bumpSeq(connId, SEARCH_SEQ_KEY);
  const s = store.getState();
  const tree = s.trees[connId] ?? emptyTreeState();
  store.set({
    trees: {
      ...s.trees,
      [connId]: {
        ...tree,
        searchLoading: true,
        searchError: null,
        search: { query: q, results: [] },
      },
    },
  });
  try {
    const includeSystem = store.getState().settings.showSystemObjects;
    const results = await api.catalogSearch(connId, q, includeSystem);
    if (isStale(connId, SEARCH_SEQ_KEY, seq)) return;
    const cur = store.getState();
    const now = cur.trees[connId] ?? emptyTreeState();
    store.set({
      trees: {
        ...cur.trees,
        [connId]: { ...now, search: { query: q, results }, searchLoading: false },
      },
    });
  } catch (e) {
    if (isStale(connId, SEARCH_SEQ_KEY, seq)) return;
    const cur = store.getState();
    const now = cur.trees[connId] ?? emptyTreeState();
    store.set({
      trees: {
        ...cur.trees,
        [connId]: { ...now, searchLoading: false, searchError: errText(e) },
      },
    });
  }
}

/** Drop the active search: the input clears and the tree returns to browse
 *  mode (cached children and expansion survive). Bumps the search generation
 *  (#82) so an in-flight search's results are marked stale and cannot
 *  repopulate a search the user already cleared. */
export function clearSearch(connId: string): void {
  bumpSeq(connId, SEARCH_SEQ_KEY);
  const s = store.getState();
  const tree = s.trees[connId];
  if (!tree) return;
  store.set({
    trees: {
      ...s.trees,
      [connId]: { ...tree, search: null, searchLoading: false, searchError: null },
    },
  });
}

/** Reveal a node in the tree: load its ancestors' children (only the
 *  uncached ones), expand every ancestor, and select the node. Used by both
 *  search hits and favorites — both carry `meta.ancestors`. Ancestors are
 *  expanded directly (not via `toggleNode`, which would collapse an
 *  already-expanded one). */
export async function revealNode(connId: string, node: TreeNode): Promise<void> {
  const s = store.getState();
  const tree = s.trees[connId];
  if (!tree) return;
  const raw = node.meta?.ancestors;
  const ancestors: TreeAncestor[] = Array.isArray(raw)
    ? (raw as TreeAncestor[]).filter((a) => a && typeof a.id === "string")
    : [];
  // Database-level ancestors live under the root slot — make sure it exists.
  if (tree.nodes[""] === undefined && ancestors.length > 0) {
    await loadChildren(connId, "");
  }
  for (const a of ancestors) {
    const now = store.getState().trees[connId];
    if (!now) return;
    if (now.nodes[a.id] === undefined) await loadChildren(connId, a.id);
    const after = store.getState().trees[connId];
    if (!after || after.expanded[a.id]) continue;
    store.set({
      trees: {
        ...store.getState().trees,
        [connId]: { ...after, expanded: { ...after.expanded, [a.id]: true } },
      },
    });
  }
  selectNode(node);
}

/** Close the pooled session for a connection and drop all its local state.
 * Idempotent. Local state clears first; the backend call is best effort. */
export async function closeSession(connId: string): Promise<void> {
  const s = store.getState();
  const wasOpen = s.sessionsOpen[connId] === true;
  killSeqs(connId);
  store.set({
    sessionsOpen: omit(connId, s.sessionsOpen),
    trees: omit(connId, s.trees),
    nodeDdl: pruneDdl(connId, s.nodeDdl),
    nodeDdlLoading: pruneDdl(connId, s.nodeDdlLoading),
    nodeDdlError: pruneDdl(connId, s.nodeDdlError),
    selectedNode: s.selectedConnectionId === connId ? null : s.selectedNode,
  });
  if (!wasOpen) return;
  try {
    await api.closeConnection(connId);
  } catch {
    // Best effort — local state is already cleared.
  }
}

/** Fetch DDL for a node (cached per connection+node). Returns the cached or
 * fresh text; null when the fetch is already in flight (the first caller
 * resolves it) or it failed (error in `nodeDdlError`). Never throws. */
export async function loadNodeDdl(connId: string, node: TreeNode): Promise<string | null> {
  const key = ddlKey(connId, node.id);
  const s = store.getState();
  if (s.nodeDdl[key] !== undefined) return s.nodeDdl[key];
  if (s.nodeDdlLoading[key]) return null;
  store.set({
    nodeDdlLoading: { ...s.nodeDdlLoading, [key]: true },
    nodeDdlError: { ...s.nodeDdlError, [key]: null },
  });
  try {
    const ddl = await api.objectDdl(connId, node.id);
    // Guard: if the connection was deleted mid-flight, drop the result.
    if (!store.getState().connections.some((c) => c.id === connId)) return ddl;
    const cur = store.getState();
    store.set({
      nodeDdl: { ...cur.nodeDdl, [key]: ddl },
      nodeDdlLoading: omit(key, cur.nodeDdlLoading),
    });
    return ddl;
  } catch (e) {
    if (!store.getState().connections.some((c) => c.id === connId)) return null;
    const cur = store.getState();
    store.set({
      nodeDdlLoading: omit(key, cur.nodeDdlLoading),
      nodeDdlError: { ...cur.nodeDdlError, [key]: errText(e) },
    });
    return null;
  }
}

/** Persist the system-objects visibility preference (Settings panel). */
export async function setShowSystemObjects(show: boolean): Promise<void> {
  const s = store.getState();
  await persistSettings({ ...s.settings, showSystemObjects: show });
}

/** Close the welcome dialog for this session (it never reopens until the
 * next startup/reload). Finishes the exit phase — the only caller is the
 * overlay's animation-end hook. */
export function closeWelcome(): void {
  store.set({ welcomeOpen: false, welcomeClosing: false });
}

/** Start the welcome dialog's exit phase; `closeWelcome` finishes it once
 * the exit animation ends. */
export function requestCloseWelcome(): void {
  const s = store.getState();
  if (!s.welcomeOpen || s.welcomeClosing) return;
  store.set({ welcomeClosing: true });
}

/** Persist the welcome-dialog opt-out. Shared by the dialog's checkbox and
 * the Settings panel; takes effect on the NEXT startup. */
export async function setWelcomeEnabled(enabled: boolean): Promise<void> {
  const s = store.getState();
  await persistSettings({ ...s.settings, welcomeEnabled: enabled });
}

/** Persist the wheel-scroll toggles (Settings panel). Take effect
 * immediately — the strips re-read the settings on every re-render. */
export async function setWheelScrollTabs(enabled: boolean): Promise<void> {
  const s = store.getState();
  await persistSettings({ ...s.settings, wheelScrollTabs: enabled });
}

export async function setWheelScrollInvert(invert: boolean): Promise<void> {
  const s = store.getState();
  await persistSettings({ ...s.settings, wheelScrollInvert: invert });
}

/** M8: persist the history privacy toggle. Mirrored into the flat
 *  `history.enabled` key the backend's recorder reads (Stage A policy). */
export async function setHistoryEnabled(enabled: boolean): Promise<void> {
  const s = store.getState();
  await persistSettings({ ...s.settings, historyEnabled: enabled });
  try {
    await api.settingsSet("history.enabled", enabled);
  } catch {
    // Local state already updated; best-effort mirror.
  }
}

/** M8: persist the history keep-count. Mirrored into the flat `history.cap`
 *  key the backend prunes to (Stage A policy). Fix #59: NaN (e.g. from a
 *  cleared number input) keeps the current value instead of persisting NaN. */
export async function setHistoryCap(cap: number): Promise<void> {
  const current = store.getState().settings.historyCap;
  const clamped = Number.isFinite(cap) ? Math.min(5000, Math.max(1, Math.round(cap))) : current;
  const s = store.getState();
  await persistSettings({ ...s.settings, historyCap: clamped });
  try {
    await api.settingsSet("history.cap", clamped);
  } catch {
    // Local state already updated; best-effort mirror.
  }
}

/** Toggle identity-cell editing for one table (M4 Stage D). Stores an
 *  explicit boolean per node id; R1.8: an absent key means "follow the
 *  app-level default" (settings.grid.defaultIdentityEditing), so the toggle
 *  always writes true/false explicitly to win over that default. */
export async function setGridIdentityEditing(nodeId: string, allow: boolean): Promise<void> {
  const s = store.getState();
  const next = { ...s.settings.gridIdentityEditing };
  next[nodeId] = allow;
  await persistSettings({ ...s.settings, gridIdentityEditing: next });
}

/** R1.8: persist one editor default (Settings panel). SqlEditor re-applies
 *  the options live — no restart needed. */
export async function setWordWrap(enabled: boolean): Promise<void> {
  const s = store.getState();
  await persistSettings({ ...s.settings, editor: { ...s.settings.editor, wordWrap: enabled } });
}

export async function setAutoListCompletion(enabled: boolean): Promise<void> {
  const s = store.getState();
  await persistSettings({
    ...s.settings,
    editor: { ...s.settings.editor, autoListCompletion: enabled },
  });
}

/** R1.8: persist the global identity-editing default (Settings panel).
 *  Tables without a per-table opt-in follow it (M4 Stage D record untouched). */
export async function setGridDefaultIdentityEditing(enabled: boolean): Promise<void> {
  const s = store.getState();
  await persistSettings({
    ...s.settings,
    grid: { ...s.settings.grid, defaultIdentityEditing: enabled },
  });
}

/** R1.8: persist the default output target for connections that never chose
 *  one (R1.4 per-connection overrides in localStorage stay authoritative). */
export async function setResultsDefaultOutputMode(mode: OutputMode): Promise<void> {
  const s = store.getState();
  await persistSettings({ ...s.settings, results: { ...s.settings.results, defaultOutputMode: mode } });
}

/** M6 Stage C: persist the user-dragged node positions of one diagram
 *  (key = JSON [connId, database]). `null` removes the entry — the next
 *  load then falls back to the ELK auto-layout. */
export async function setDiagramPositions(
  connId: string,
  database: string,
  positions: Record<string, { x: number; y: number }> | null,
): Promise<void> {
  const s = store.getState();
  const next = { ...s.settings.diagramPositions };
  const key = JSON.stringify([connId, database]);
  if (positions !== null) next[key] = JSON.stringify(positions);
  else delete next[key];
  await persistSettings({ ...s.settings, diagramPositions: next });
}

export type { ConnectTest, SaveConnectionRequest };
