/**
 * Fix E (E3) — cross-window state replication.
 *
 * Every window (main + each floated panel) is a SEPARATE JS context with its
 * own copy of the observable stores. This module keeps them in sync,
 * main-first:
 *
 * - Every window subscribes to the replicated stores and emits
 *   `nv:store:<name>` ({ from, state }) on each local change — the main
 *   window from null, panels with their own panel id.
 * - Remote events apply through `replaceAll` under an `applyingRemote` guard
 *   (the store's own subscribers fire synchronously, so the guard stops the
 *   applied state from echoing back onto the wire).
 * - gridStore holds Maps/Sets; the whole state round-trips through a tagged
 *   encoder (Map/Set wrappers) so any window can decode it verbatim.
 * - Boot handshake: the panel emits `nv:panel-boot`; the main window replies
 *   `nv:sync-all` targeted at that panel's label with all five states, so a
 *   freshly opened panel is instantly consistent without waiting for the next
 *   local change.
 *
 * One-way exception: dockStore replicates main → panels ONLY (the panel's
 * default layout must never clobber the main window's real arrangement).
 *
 * The wire payload never contains functions/undefined: encodeValue strips
 * undefined values and the encoder only emits JSON-safe scalars, Maps, Sets,
 * arrays and records (Tauri's serializer drops undefined on JSON anyway).
 */

import { emit, emitTo, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { store, type AppState } from "../state/store";
import { workspace, type WorkspaceState } from "../editor/workspace";
import { runs, type RunsState } from "../editor/runs";
import { gridStore, type GridStoreState } from "../editor/gridStore";
import { dockStore, type DockStoreState } from "./dockStore";
import { tauriAvailable } from "../util/window";
import { panelWindowLabel } from "./panelLabel";

type Listener = () => void;
type Unsub = () => void;

interface StoreDef {
  /** Wire name — the event is `nv:store:<name>`. */
  name: string;
  subscribe: (fn: Listener) => Unsub;
  getState: () => unknown;
  replaceAll: (state: unknown) => void;
}

/** All replicated stores. Order is stable so `nv:sync-all` payloads are
 *  deterministic. dockStore is replicated main → panels only (see below). */
const REPLICA: StoreDef[] = [
  {
    name: "store",
    subscribe: store.subscribe,
    getState: store.getState,
    // store.ts has no replaceAll — set() is a partial merge, and the wire
    // payload carries the full state, so a full patch is a full replace.
    replaceAll: (s) => store.set(s as Partial<AppState>),
  },
  {
    name: "workspace",
    subscribe: workspace.subscribe,
    getState: workspace.getState,
    replaceAll: (s) => workspace.replaceAll(s as WorkspaceState),
  },
  {
    name: "runs",
    subscribe: runs.subscribe,
    getState: runs.getState,
    replaceAll: (s) => runs.replaceAll(s as RunsState),
  },
  {
    name: "grid",
    subscribe: gridStore.subscribe,
    getState: gridStore.getState,
    replaceAll: (s) => gridStore.replaceAll(s as GridStoreState),
  },
  {
    name: "dock",
    subscribe: dockStore.subscribe,
    getState: dockStore.getState,
    // dockStore has no replaceAll — setLayout(layout, dirty) is the only
    // write path; re-persisting a remotely-applied layout is harmless
    // (debounced, and the layout genuinely changed).
    replaceAll: (s) => {
      const st = s as DockStoreState;
      dockStore.setLayout(st.layout, st.dirty);
    },
  },
];

// --- tagged JSON encoding -----------------------------------------------------

/** Tagged encoder: JSON-safe round trip for Maps/Sets (gridStore's docs hold
 *  both) and records; undefined values are dropped (Tauri's serializer would
 *  drop them anyway). Returns a plain, structuredClone-safe value. */
export function encodeValue(value: unknown): unknown {
  if (value instanceof Map) {
    return {
      __nv: "map",
      entries: [...value].map(([k, v]) => [encodeValue(k), encodeValue(v)]),
    };
  }
  if (value instanceof Set) {
    return { __nv: "set", values: [...value].map(encodeValue) };
  }
  if (Array.isArray(value)) return value.map(encodeValue);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) out[k] = encodeValue(v);
    }
    return out;
  }
  return value;
}

/** Inverse of encodeValue: rebuilds Map/Set wrappers, records and arrays. */
export function decodeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(decodeValue);
  const rec = value as Record<string, unknown>;
  if (rec.__nv === "map") {
    return new Map(
      (rec.entries as [unknown, unknown][]).map(([k, v]) => [decodeValue(k), decodeValue(v)]),
    );
  }
  if (rec.__nv === "set") return new Set((rec.values as unknown[]).map(decodeValue));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) out[k] = decodeValue(v);
  return out;
}

// --- subscription plumbing ------------------------------------------------------

/** listen() that never throws and hands back an idempotent unsubscribe
 *  (same shape as util/window.ts — a failing subscribe stays inert). */
function safeListen(
  name: string,
  handler: (payload: unknown) => void,
): Unsub {
  let unsubscribe: UnlistenFn | null = null;
  listen(name, (ev) => handler(ev.payload)).then((u) => {
    unsubscribe = u;
  }).catch(() => {
    // Subscribe failed — nothing to detach later.
  });
  return () => {
    const u = unsubscribe;
    unsubscribe = null;
    if (u) void u();
  };
}

/** True while a replaceAll is applying remote state — subscribers fire
 *  synchronously inside replaceAll, so this stops the echo. */
let applyingRemote = false;

function applyAll(states: Record<string, unknown>): void {
  for (const s of REPLICA) {
    const encoded = states[s.name];
    if (encoded === undefined) continue;
    applyingRemote = true;
    try {
      s.replaceAll(decodeValue(encoded));
    } finally {
      applyingRemote = false;
    }
  }
}

function allStates(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const s of REPLICA) out[s.name] = encodeValue(s.getState());
  return out;
}

/** The full state of every replicated store, encoded for the wire. */
export function encodeAllStates(): Record<string, unknown> {
  return allStates();
}

// --- main window side ------------------------------------------------------------

let hostCleanup: Unsub | null = null;

/**
 * Start replicating this (main) window's stores to every panel window.
 * Idempotent (StrictMode double-mount safe). Degrades to a no-op outside
 * Tauri (jsdom tests, plain-browser dev). Returns a cleanup function.
 */
export function startHostReplication(): Unsub {
  if (!tauriAvailable()) return () => {};
  if (hostCleanup !== null) return hostCleanup;
  const unsubs: Unsub[] = [];
  for (const s of REPLICA) {
    unsubs.push(
      s.subscribe(() => {
        if (applyingRemote) return;
        void emit(`nv:store:${s.name}`, { from: null, state: encodeValue(s.getState()) });
      }),
    );
    unsubs.push(
      safeListen(`nv:store:${s.name}`, (payload) => {
        const p = payload as { from: string | null; state: unknown };
        if (p.from === null || applyingRemote) return; // main's own echo
        applyAll({ [s.name]: p.state });
      }),
    );
  }
  // Boot handshake: a panel window announces itself; reply with every state,
  // targeted at its label only.
  unsubs.push(
    safeListen("nv:panel-boot", (payload) => {
      const { panelId } = payload as { panelId: string };
      void emitTo(panelWindowLabel(panelId), "nv:sync-all", { states: allStates() });
    }),
  );
  hostCleanup = () => {
    hostCleanup = null;
    for (const u of unsubs) u();
  };
  return hostCleanup;
}

// --- panel window side -------------------------------------------------------------

/**
 * Start replicating THIS panel window's stores: it receives every store from
 * the main window (including dockStore — its title/arrangement must match the
 * main window) and pushes its own edits back. dockStore is receive-only: the
 * panel's default layout must never clobber the main window's real
 * arrangement. Degrades to a no-op outside Tauri. Returns a cleanup function.
 */
export function startPanelReplication(panelId: string): Unsub {
  if (!tauriAvailable()) return () => {};
  const unsubs: Unsub[] = [];
  for (const s of REPLICA) {
    if (s.name !== "dock") {
      unsubs.push(
        s.subscribe(() => {
          if (applyingRemote) return;
          void emit(`nv:store:${s.name}`, { from: panelId, state: encodeValue(s.getState()) });
        }),
      );
    }
    unsubs.push(
      safeListen(`nv:store:${s.name}`, (payload) => {
        const p = payload as { from: string | null; state: unknown };
        if (p.from === panelId || applyingRemote) return; // own echo
        applyAll({ [s.name]: p.state });
      }),
    );
  }
  unsubs.push(
    safeListen("nv:sync-all", (payload) => {
      const p = payload as { states: Record<string, unknown> };
      applyAll(p.states);
    }),
  );
  // Announce boot; the main window answers with nv:sync-all.
  void emit("nv:panel-boot", { panelId });
  return () => {
    for (const u of unsubs) u();
  };
}
