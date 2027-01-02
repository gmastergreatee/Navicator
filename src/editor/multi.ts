/**
 * Multi-server query store (R3.4 #24, docs/ui-design.md "Multi-server query").
 *
 * SSMS-style MultiServer Query: run the current script on a chosen set of
 * connections at once. The fan-out needs no new backend command — `runScript`
 * already keeps one run slot per connection and filters progress by
 * connection id, so parallel `editorRun` calls on distinct connections each
 * get their own session and their own results. This store only tracks the
 * multi-run's identity (which servers, the script, whether it is still
 * running, which server's results the tab strip shows); per-server results
 * live in the runs store and render through the existing ResultsPane.
 */

import { useSyncExternalStore } from "react";
import { cancelRun, runScript } from "./runs";

export interface MultiRun {
  /** Distinct server ids the script runs on, in selection order. */
  connectionIds: string[];
  /** The script every server runs (the active editor tab's text). */
  sql: string;
  /** True until every server's run settles. */
  running: boolean;
  /** Server whose results the tab strip shows. */
  activeServerId: string | null;
  /** Monotonic identity of this run (#81): the fan-out completion only
   *  flips `running` when the still-active run is this one. */
  runSeq: number;
}

export interface MultiState {
  active: MultiRun | null;
}

const initialState: MultiState = { active: null };

type Listener = () => void;

class MultiStore {
  private state: MultiState = initialState;
  private listeners = new Set<Listener>();

  getState = (): MultiState => this.state;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  set(patch: Partial<MultiState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  replaceAll(state: MultiState): void {
    this.state = state;
    for (const fn of this.listeners) fn();
  }
}

export const multi = new MultiStore();

/** Monotonic run identity — never reset, so seq values stay unique. */
let nextRunSeq = 1;

/** React binding for the multi-server store (same pattern as useRuns). */
export function useMultiServer(): MultiState {
  return useSyncExternalStore(multi.subscribe, multi.getState);
}

/**
 * Run `sql` on every distinct id at once. A second multi-run while one is
 * still in flight is ignored. Per-server runs reuse `runScript`, so each
 * server's outcomes/progress land in its own runs slot — ResultsPane renders
 * them per server with no extra plumbing. `database` stays null: each server
 * runs against its own session's default database (SSMS behaviour).
 */
export async function runMultiServer(connectionIds: string[], sql: string): Promise<void> {
  const ids = [...new Set(connectionIds)];
  if (ids.length === 0) return;
  if (multi.getState().active?.running === true) return;
  const run: MultiRun = {
    connectionIds: ids,
    sql,
    running: true,
    activeServerId: ids[0] ?? null,
    runSeq: nextRunSeq++,
  };
  multi.set({ active: run });
  // runScript never rejects by contract (run-level failures land in the
  // per-connection slot as `error`); the catch is purely defensive so a
  // rejected fan-out can never wedge the store in `running`.
  await Promise.all(ids.map((id) => runScript(id, sql, null))).catch(() => {});
  // Issue #81: only flip THIS run's flag. The view may have been closed and
  // a newer run started while this fan-out was in flight; `selectMultiServer`
  // also replaces the object, so identity is tracked by `runSeq`, not by
  // object equality.
  const st = multi.getState().active;
  if (st !== null && st.runSeq === run.runSeq && st.running) {
    multi.set({ active: { ...st, running: false } });
  }
}

/** Signal every in-flight server run to cancel. cancelRun swallows the
 *  "already done" rejection, so this never throws. */
export function cancelMultiServer(): void {
  const st = multi.getState().active;
  if (st === null) return;
  for (const id of st.connectionIds) void cancelRun(id);
}

/** Point the results tab strip at one of the multi-run's servers. */
export function selectMultiServer(connectionId: string): void {
  const st = multi.getState().active;
  if (st === null || !st.connectionIds.includes(connectionId)) return;
  multi.set({ active: { ...st, activeServerId: connectionId } });
}

/** Dismiss the multi-run view. Results stay in the runs store (each server's
 *  own slot), so a server's editor still shows its last run afterwards. */
export function closeMultiServer(): void {
  multi.set({ active: null });
}

/** Test seam: reset all state. */
export function resetMulti(): void {
  multi.replaceAll(structuredClone(initialState));
}