/**
 * Execution-plan request store (roadmap R2.1).
 *
 * Observable container in the runs.ts style: one plan slot per connection.
 * `requestPlan` drives api.executionPlan for the editor script; the plan
 * viewer panel renders whatever lands here. A second request supersedes the
 * first (generation guard — a stale completion never overwrites a newer one),
 * mirroring runScript's one-run-at-a-time semantics without blocking.
 */

import { useSyncExternalStore } from "react";
import type { PlanNode } from "../api";
import { executionPlan } from "../api";

export interface PlanState {
  loading: boolean;
  /** Operators of the most recent completed request (empty on error). */
  nodes: PlanNode[];
  error: string | null;
  /** Monotonic per connection; stale completions are ignored. */
  generation: number;
}

export interface PlansState {
  byConnection: Record<string, PlanState>;
}

const initialState: PlansState = { byConnection: {} };

function blankPlan(): PlanState {
  return { loading: false, nodes: [], error: null, generation: 0 };
}

type Listener = () => void;

class PlansStore {
  private state: PlansState = initialState;
  private listeners = new Set<Listener>();

  getState = (): PlansState => this.state;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  set(patch: Partial<PlansState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  /** Patch one connection's plan state immutably. */
  patch(connectionId: string, patch: Partial<PlanState>): void {
    const current = this.state.byConnection[connectionId] ?? blankPlan();
    this.set({
      byConnection: { ...this.state.byConnection, [connectionId]: { ...current, ...patch } },
    });
  }

  replaceAll(state: PlansState): void {
    this.state = state;
    for (const fn of this.listeners) fn();
  }
}

export const plans = new PlansStore();

/** React binding for the plan store (same pattern as useRuns). */
export function usePlans(): PlansState {
  return useSyncExternalStore(plans.subscribe, plans.getState);
}

/** Plan state for a connection; a blank slot when it never requested one. */
export function planStateFor(connectionId: string): PlanState {
  return plans.getState().byConnection[connectionId] ?? blankPlan();
}

/**
 * Request the estimated plan for `sql` on the connection. Supersedes any
 * in-flight request: the generation bump makes the stale completion drop on
 * the floor when it lands.
 */
export async function requestPlan(
  connectionId: string,
  sql: string,
  database: string | null,
): Promise<void> {
  const generation = planStateFor(connectionId).generation + 1;
  plans.patch(connectionId, { loading: true, error: null, generation });
  try {
    const nodes = await executionPlan(connectionId, sql, database);
    if (planStateFor(connectionId).generation !== generation) return; // superseded
    plans.patch(connectionId, { loading: false, nodes, error: null });
  } catch (e) {
    if (planStateFor(connectionId).generation !== generation) return;
    plans.patch(connectionId, {
      loading: false,
      nodes: [],
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/** Test seam: reset all state. */
export function resetPlans(): void {
  plans.replaceAll(structuredClone(initialState));
}
