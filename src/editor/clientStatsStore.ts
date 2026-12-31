/**
 * Client-statistics request store (roadmap R1.6).
 *
 * Observable container in the planStore style: one slot per connection.
 * `requestClientStats` drives api.clientStatistics for the editor script;
 * the Messages tab renders whatever lands here (SSMS prints client
 * statistics in the Messages pane — no new panel). A second request
 * supersedes the first (generation guard — a stale completion never
 * overwrites a newer one), mirroring runScript's one-run-at-a-time
 * semantics without blocking.
 */

import { useSyncExternalStore } from "react";
import type { ClientStats } from "../api";
import { clientStatistics } from "../api";

export interface ClientStatsState {
  loading: boolean;
  /** The most recent completed request's parsed output (empty on error). */
  stats: ClientStats | null;
  error: string | null;
  /** Monotonic per connection; stale completions are ignored. */
  generation: number;
}

export interface ClientStatsAll {
  byConnection: Record<string, ClientStatsState>;
}

const initialState: ClientStatsAll = { byConnection: {} };

function blank(): ClientStatsState {
  return { loading: false, stats: null, error: null, generation: 0 };
}

type Listener = () => void;

class ClientStatsStore {
  private state: ClientStatsAll = initialState;
  private listeners = new Set<Listener>();

  getState = (): ClientStatsAll => this.state;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  set(patch: Partial<ClientStatsAll>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  /** Patch one connection's state immutably. */
  patch(connectionId: string, patch: Partial<ClientStatsState>): void {
    const current = this.state.byConnection[connectionId] ?? blank();
    this.set({
      byConnection: { ...this.state.byConnection, [connectionId]: { ...current, ...patch } },
    });
  }

  replaceAll(state: ClientStatsAll): void {
    this.state = state;
    for (const fn of this.listeners) fn();
  }
}

export const clientStatsStore = new ClientStatsStore();

/** React binding for the client-statistics store (same pattern as useRuns). */
export function useClientStats(): ClientStatsAll {
  return useSyncExternalStore(clientStatsStore.subscribe, clientStatsStore.getState);
}

/** State for a connection; a blank slot when it never requested stats. */
export function clientStatsFor(connectionId: string): ClientStatsState {
  return clientStatsStore.getState().byConnection[connectionId] ?? blank();
}

/**
 * Request SET STATISTICS IO/TIME output for `sql` on the connection.
 * Supersedes any in-flight request: the generation bump makes the stale
 * completion drop on the floor when it lands.
 */
export async function requestClientStats(
  connectionId: string,
  sql: string,
  database: string | null,
): Promise<void> {
  const generation = clientStatsFor(connectionId).generation + 1;
  clientStatsStore.patch(connectionId, { loading: true, error: null, generation });
  try {
    const stats = await clientStatistics(connectionId, sql, database);
    if (clientStatsFor(connectionId).generation !== generation) return; // superseded
    clientStatsStore.patch(connectionId, { loading: false, stats, error: null });
  } catch (e) {
    if (clientStatsFor(connectionId).generation !== generation) return;
    clientStatsStore.patch(connectionId, {
      loading: false,
      stats: null,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/** Drop one connection's stats (Clear Results wipes them like run output). */
export function clearClientStats(connectionId: string): void {
  const st = clientStatsFor(connectionId);
  if (st.stats === null && st.error === null) return;
  clientStatsStore.patch(connectionId, { stats: null, error: null });
}

/** Test seam: reset all state. */
export function resetClientStats(): void {
  clientStatsStore.replaceAll(structuredClone(initialState));
}