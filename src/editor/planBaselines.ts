/**
 * Plan baselines & comparison (roadmap R2.3).
 *
 * A baseline is a saved snapshot of a plan (named, per connection) kept in the
 * webview's localStorage — disposable UI state, so a corrupted entry degrades
 * to "no baselines" rather than breaking startup (same contract as recents).
 * Comparing a baseline against the current plan is a pure function: operators
 * are matched by name + occurrence order (node ids churn between compilations,
 * names are stable), and any operator whose cost or row estimate grew is
 * flagged as a regression. Engine-agnostic — operates on the shared PlanNode
 * shape, no MSSQL-specific queries.
 */

import type { PlanNode } from "../api";

const KEY = "nv.plan.baselines";
const MAX_PER_CONNECTION = 20;

export interface PlanBaseline {
  id: string;
  name: string;
  /** ISO timestamp of the save — shown in the UI, not compared. */
  savedAt: string;
  nodes: PlanNode[];
}

type BaselineMap = Record<string, PlanBaseline[]>;

/** Load one connection's baselines; corrupted/unavailable storage → []. */
export function loadBaselines(connectionId: string): PlanBaseline[] {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return [];
    const list: unknown = (parsed as BaselineMap)[connectionId];
    if (!Array.isArray(list)) return [];
    return list.filter(
      (b): b is PlanBaseline =>
        typeof b === "object" &&
        b !== null &&
        typeof (b as PlanBaseline).name === "string" &&
        Array.isArray((b as PlanBaseline).nodes),
    );
  } catch {
    return [];
  }
}

function persist(map: BaselineMap): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(map));
  } catch {
    // Private-mode / quota failures are fine: the save just stays in memory
    // until the next successful write.
  }
}

/** Save a baseline; returns the stored list (newest first, capped). */
export function saveBaseline(
  connectionId: string,
  name: string,
  nodes: PlanNode[],
): PlanBaseline[] {
  const baseline: PlanBaseline = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    name: name.trim(),
    savedAt: new Date().toISOString(),
    nodes,
  };
  const all = loadBaselines(connectionId);
  const next = [baseline, ...all].slice(0, MAX_PER_CONNECTION);
  persist({ ...readAll(), [connectionId]: next });
  return next;
}

/** Delete one baseline; returns the remaining list. */
export function deleteBaseline(connectionId: string, id: string): PlanBaseline[] {
  const next = loadBaselines(connectionId).filter((b) => b.id !== id);
  persist({ ...readAll(), [connectionId]: next });
  return next;
}

function readAll(): BaselineMap {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as BaselineMap) : {};
  } catch {
    return {};
  }
}

/** Test seam: wipe all baselines. */
export function resetBaselines(): void {
  try {
    localStorage.removeItem(KEY);
  } catch {
    // nothing to wipe
  }
}

// ---------------------------------------------------------------------------
// Diff (pure — exported for tests; the UI renders whatever comes back).
// ---------------------------------------------------------------------------

export interface OperatorDelta {
  operator: string;
  /** current − baseline cost; null when either side is missing. */
  costDelta: number | null;
  /** current − baseline row estimate; null when either side is missing. */
  rowsDelta: number | null;
  /** True when the operator got strictly more expensive or wider. */
  regressed: boolean;
}

export interface PlanDiff {
  matched: OperatorDelta[];
  /** Operators the baseline had that the current plan lost. */
  removed: string[];
  /** Operators only the current plan has. */
  added: string[];
  /** Any matched operator regressed. */
  regressed: boolean;
}

interface FlatOp {
  operator: string;
  cost: number | null;
  rows: number | null;
}

function flatten(roots: PlanNode[]): FlatOp[] {
  const out: FlatOp[] = [];
  const walk = (node: PlanNode): void => {
    out.push({ operator: node.operator, cost: node.cost, rows: node.rows });
    node.children.forEach(walk);
  };
  roots.forEach(walk);
  return out;
}

/**
 * Compare `current` against a saved `baseline`. Operators are matched by name
 * plus occurrence order (two "Clustered Index Scan"s match positionally, not
 * arbitrarily). A matched operator is a regression when its cost or its row
 * estimate strictly grew; unreported metrics never regress. Extra operators on
 * either side are listed as added/removed (never silently dropped).
 */
export function diffPlans(baseline: PlanNode[], current: PlanNode[]): PlanDiff {
  const base = flatten(baseline);
  const cur = flatten(current);
  // Key each baseline operator by name + its occurrence index among that name.
  const seen = new Map<string, number>();
  const baseByKey = new Map<string, FlatOp>();
  for (const op of base) {
    const n = seen.get(op.operator) ?? 0;
    seen.set(op.operator, n + 1);
    baseByKey.set(`${op.operator}#${n}`, op);
  }
  const matched: OperatorDelta[] = [];
  const added: string[] = [];
  const removedSet = new Set(baseByKey.keys());
  const curSeen = new Map<string, number>();
  for (const op of cur) {
    // Positional match: the n-th current operator with this name pairs with
    // the n-th baseline operator with this name, when both exist.
    const n = curSeen.get(op.operator) ?? 0;
    curSeen.set(op.operator, n + 1);
    const key = `${op.operator}#${n}`;
    if (!removedSet.has(key)) {
      added.push(op.operator);
      continue;
    }
    removedSet.delete(key);
    const b = baseByKey.get(key)!;
    const costDelta = op.cost !== null && b.cost !== null ? op.cost - b.cost : null;
    const rowsDelta = op.rows !== null && b.rows !== null ? op.rows - b.rows : null;
    const regressed =
      (costDelta !== null && costDelta > 0) || (rowsDelta !== null && rowsDelta > 0);
    matched.push({ operator: op.operator, costDelta, rowsDelta, regressed });
  }
  const removed = [...removedSet].map((key) => key.slice(0, key.lastIndexOf("#")));
  return {
    matched,
    removed,
    added,
    regressed: matched.some((m) => m.regressed),
  };
}