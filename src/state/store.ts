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
  SaveConnectionRequest,
  SaveModeRequest,
} from "../api";
import { DEFAULT_SETTINGS, SETTINGS_KEY, mergeSettings, type UiSettings } from "./settings";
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
  settings: UiSettings;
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
  /** Exit phase of the overlays: while true, `open` stays true so the
   * element stays mounted and plays its exit animation; `closeX()` finishes
   * it. `openX()` clears the flag, cancelling an in-flight exit. */
  managerClosing: boolean;
  paletteClosing: boolean;
  settingsClosing: boolean;
  /** Per-connection test feedback, keyed by connection id. */
  testResults: Record<string, ConnectTest | string>;
  busy: boolean;
}

export const WINDOW_SCOPE = "window:main";

const initialState: AppState = {
  loaded: false,
  loadError: null,
  connections: [],
  engines: [],
  customs: [],
  settings: structuredClone(DEFAULT_SETTINGS),
  prefersDark: true,
  managerOpen: false,
  editingId: null,
  selectedConnectionId: null,
  paletteOpen: false,
  settingsOpen: false,
  aboutOpen: false,
  managerClosing: false,
  paletteClosing: false,
  settingsClosing: false,
  testResults: {},
  busy: false,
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

/** Resolve + apply the active theme. Called on every settings/OS change. */
export function applyTheme(state: AppState): void {
  const base = getBuiltinTheme(state.settings.theme.base);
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
    const [connections, engines, customs, settingsJson] = await Promise.all([
      api.connectionsList(),
      api.enginesList(),
      api.modesList(),
      api.settingsGet(SETTINGS_KEY),
    ]);
    store.set({
      loaded: true,
      loadError: null,
      connections,
      engines,
      customs,
      settings: mergeSettings(settingsJson),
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
  store.set({
    connections: s.connections.filter((c) => c.id !== id),
    editingId: s.editingId === id ? null : s.editingId,
    selectedConnectionId: s.selectedConnectionId === id ? null : s.selectedConnectionId,
  });
}

export function selectConnection(id: string | null): void {
  store.set({ selectedConnectionId: id });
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
  store.set({ settingsOpen: false, settingsClosing: false });
}

export function openAbout(): void {
  store.set({ aboutOpen: true });
}

export function closeAbout(): void {
  store.set({ aboutOpen: false });
}

// --- Sidebar collapse ---------------------------------------------------------

/** Effective sidebar collapse state: per-mode user override wins over the
 * active mode's default. */
export function selectSidebarCollapsed(state: AppState): boolean {
  const mode = selectActiveMode(state);
  const override = state.settings.sidebarCollapsed[mode.id];
  return override ?? mode.layout.sidebarCollapsed;
}

/** Toggle the sidebar collapse state for the active mode and persist it as a
 * per-mode user override (the mode default itself is never mutated). */
export async function toggleSidebarCollapsed(): Promise<void> {
  const s = store.getState();
  const mode = selectActiveMode(s);
  const effective = selectSidebarCollapsed(s);
  await persistSettings({
    ...s.settings,
    sidebarCollapsed: { ...s.settings.sidebarCollapsed, [mode.id]: !effective },
  });
}

export async function setMode(id: string): Promise<void> {
  const settings = { ...store.getState().settings, mode: id, density: findMode(selectModes(store.getState()), id).density };
  await persistSettings(settings);
}

export async function setThemeBase(base: string): Promise<void> {
  const s = store.getState().settings;
  await persistSettings({ ...s, theme: { ...s.theme, base: base as UiSettings["theme"]["base"] } });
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

export type { ConnectTest, SaveConnectionRequest };