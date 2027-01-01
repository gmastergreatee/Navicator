// @vitest-environment jsdom
/**
 * Execution-plan viewer panel (roadmap R2.1).
 *
 * Renders the ESTIMATED plan for a connection (planStore → api.executionPlan)
 * as a vertical operator tree — pure CSS, no graph library (the batch-01
 * analysis keeps it square-style consistent with the rest of the dock). Each
 * operator row shows its name, its share of the batch cost and the optimizer's
 * row estimate; clicking a row opens the details strip (node id, logical
 * operation, parallelism, inputs). Estimates the engine did not report are
 * hidden, never guessed.
 */

import { useEffect, useState } from "react";
import type { LiveNodeStat, PlanNode } from "../api";
import { en as t } from "../i18n/en";
import { planStateFor, pollLive, plans, usePlans } from "../editor/planStore";
import {
  deleteBaseline,
  diffPlans,
  loadBaselines,
  saveBaseline,
  type PlanBaseline,
} from "../editor/planBaselines";
import { runStateFor, useRuns } from "../editor/runs";

/** One flattened operator row: pre-order position + the node itself. */
export interface PlanRow {
  node: PlanNode;
  depth: number;
  /** Share of the root's estimated cost, in percent; null when either cost
   *  is missing or the root costs nothing (division undefined). */
  costPct: number | null;
}

/** One plan row enriched with the live rows-in-flight count (R2.2). */
export interface LivePlanRow extends PlanRow {
  /** The live count for this operator at the last poll; null = no match,
   *  so the overlay hides for this row. */
  liveRows: number | null;
}

/** Pre-order flatten of the plan forest with per-root cost shares. Exported
 *  for tests — the tree render is a pure function of this list. */
export function flattenPlan(roots: PlanNode[]): PlanRow[] {
  const out: PlanRow[] = [];
  const walk = (node: PlanNode, depth: number, rootCost: number | null): void => {
    const costPct =
      node.cost !== null && rootCost !== null && rootCost > 0
        ? Math.round((node.cost / rootCost) * 100)
        : null;
    out.push({ node, depth, costPct });
    node.children.forEach((child) => walk(child, depth + 1, rootCost));
  };
  roots.forEach((root) => walk(root, 0, root.cost));
  return out;
}

/**
 * R2.2: merge live stats onto flattened plan rows by node id. The DMV's
 * node_id is numeric while the plan's is a string attribute — both sides are
 * stringified, so "0" matches 0 and vice versa. A row with no matching stat
 * gets null (no overlay); stats that match no node are ignored. Pure and
 * exported for tests.
 */
export function mergeLive(rows: PlanRow[], stats: LiveNodeStat[]): LivePlanRow[] {
  const byId = new Map<string, LiveNodeStat>();
  for (const s of stats) byId.set(String(s.node_id), s);
  return rows.map((row) => {
    const key = row.node.node_id !== null ? String(row.node.node_id) : null;
    const match = key !== null ? byId.get(key) : undefined;
    return { ...row, liveRows: match ? match.row_count : null };
  });
}

/** Locale number for a row estimate (996 → "996"; 1.5 stays "1.5"). */
function rowsLabel(rows: number): string {
  return rows.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/** Signed delta for a baseline comparison (+0.005 / -0.002 / 0). */
export function signedDelta(d: number): string {
  const s = d.toLocaleString("en-US", { maximumFractionDigits: 4 });
  return d > 0 ? `+${s}` : s;
}

export default function PlanViewerPanel({ connId }: { connId: string }) {
  usePlans(); // subscribe — re-render when the plan or live stats land
  useRuns(); // subscribe — re-render when a run starts/ends
  const st = planStateFor(connId);
  const running = runStateFor(connId).running;
  const [selected, setSelected] = useState<number | null>(null);
  // R2.3: plan baselines — saved plan snapshots per connection, compared
  // against the current plan with regression flags.
  const [baselineScope, setBaselineScope] = useState(connId);
  const [baselineList, setBaselineList] = useState<PlanBaseline[]>(() => loadBaselines(connId));
  const [baselineName, setBaselineName] = useState("");
  const [baselineId, setBaselineId] = useState<string | null>(null);
  const [baselineError, setBaselineError] = useState<string | null>(null);
  const [baselineSaved, setBaselineSaved] = useState(false);

  // Resync when the panel switches connection: render-time state reset (the
  // react-hooks rule only flags setState inside effects).
  if (baselineScope !== connId) {
    setBaselineScope(connId);
    setBaselineList(loadBaselines(connId));
    setBaselineName("");
    setBaselineId(null);
    setBaselineError(null);
    setBaselineSaved(false);
  }

  // R2.2: poll the live rows-in-flight while a run is in flight (the plan
  // panel is mounted, so "open" is implicit); clear the overlay when the run
  // ends. The clear only fires once polling has happened (livePoll > 0), so
  // a seeded/foreign state is never clobbered on mount; the livePoll bump
  // invalidates any poll still in flight — its stale completion drops on the
  // floor instead of re-arming the overlay.
  useEffect(() => {
    if (!running) {
      if (st.livePoll > 0) {
        plans.patch(connId, { liveStats: [], liveError: null, livePoll: st.livePoll + 1 });
      }
      return;
    }
    void pollLive(connId); // first sample immediately
    const timer = setInterval(() => {
      void pollLive(connId);
    }, 250);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connId, running]);

  const onSaveBaseline = (): void => {
    const name = baselineName.trim();
    if (name === "") {
      setBaselineError(t.plan.needBaselineName);
      return;
    }
    setBaselineList(saveBaseline(connId, name, st.nodes));
    setBaselineName("");
    setBaselineError(null);
    setBaselineSaved(true);
  };

  const onDeleteBaseline = (): void => {
    if (baselineId === null) return;
    setBaselineList(deleteBaseline(connId, baselineId));
    setBaselineId(null);
  };

  const baseline = baselineList.find((b) => b.id === baselineId) ?? null;
  const diff = baseline !== null ? diffPlans(baseline.nodes, st.nodes) : null;

  if (st.loading) {
    return (
      <div className="nv-plan">
        <p className="nv-muted" role="status">
          {t.plan.loading}
        </p>
      </div>
    );
  }
  if (st.error !== null) {
    return (
      <div className="nv-plan">
        <p className="nv-form-error" role="alert">
          {st.error}
        </p>
      </div>
    );
  }
  if (st.nodes.length === 0) {
    return (
      <div className="nv-plan">
        <p className="nv-muted">{t.plan.empty}</p>
      </div>
    );
  }

  const rows = mergeLive(flattenPlan(st.nodes), st.liveStats);
  const sel = selected !== null ? rows[selected] : undefined;
  const showLive = running && (st.liveStats.length > 0 || st.liveError !== null);

  return (
    <div className="nv-plan">
      <p className="nv-hint">{t.plan.estimatedNote}</p>
      {showLive && (
        <p className="nv-hint nv-plan-live-note" role="status">
          {st.liveError !== null ? t.plan.liveErrorNote(st.liveError) : t.plan.liveNote}
        </p>
      )}
      <div className="nv-plan-toolbar">
        <input
          className="nv-plan-baseline-name"
          type="text"
          placeholder={t.plan.baselineNamePlaceholder}
          aria-label={t.plan.baselineNamePlaceholder}
          value={baselineName}
          onChange={(e) => {
            setBaselineName(e.target.value);
            setBaselineSaved(false);
          }}
        />
        <button type="button" className="nv-btn sm" onClick={onSaveBaseline}>
          {t.plan.saveBaseline}
        </button>
        <select
          className="nv-plan-baseline-select"
          aria-label={t.plan.compareBaseline}
          value={baselineId ?? ""}
          onChange={(e) => {
            setBaselineId(e.target.value === "" ? null : e.target.value);
            setBaselineSaved(false);
          }}
        >
          <option value="">{t.plan.compareBaseline}</option>
          {baselineList.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
        {baseline !== null && (
          <button type="button" className="nv-btn sm" onClick={onDeleteBaseline}>
            {t.plan.deleteBaseline}
          </button>
        )}
        {baselineList.length === 0 && <span className="nv-muted">{t.plan.noBaselines}</span>}
        {baselineSaved && (
          <span className="nv-muted" role="status">
            {t.plan.baselineSaved}
          </span>
        )}
        {baselineError !== null && (
          <span className="nv-form-error" role="alert">
            {baselineError}
          </span>
        )}
      </div>
      <div className="nv-plan-split">
        <div className="nv-plan-tree" role="tree" aria-label={t.plan.title}>
          {rows.map((row, i) => (
            <button
              key={i}
              type="button"
              role="treeitem"
              aria-selected={selected === i}
              className={`nv-plan-node${selected === i ? " selected" : ""}`}
              style={{ marginLeft: `${row.depth * 18}px` }}
              data-plan-index={i}
              onClick={() => setSelected(selected === i ? null : i)}
            >
              <span className="nv-plan-op">{row.node.operator}</span>
              {row.costPct !== null && (
                <span className="nv-plan-metric">{t.plan.costOf(row.costPct)}</span>
              )}
              {row.node.rows !== null && (
                <span className="nv-plan-metric">{t.plan.rows(rowsLabel(row.node.rows))}</span>
              )}
              {row.liveRows !== null && (
                <span className="nv-plan-metric nv-plan-live">
                  {t.plan.liveRows(rowsLabel(row.liveRows))}
                </span>
              )}
            </button>
          ))}
        </div>
        {sel !== undefined && (
          <aside className="nv-plan-details" aria-label={t.plan.details}>
            <div className="nv-plan-details-head">
              <strong>{sel.node.operator}</strong>
              <button
                type="button"
                className="nv-icon-btn"
                title={t.plan.closeDetails}
                aria-label={t.plan.closeDetails}
                onClick={() => setSelected(null)}
              >
                ✕
              </button>
            </div>
            <dl className="nv-plan-props">
              <dt>{t.plan.nodeId}</dt>
              <dd>{sel.node.node_id ?? t.plan.notReported}</dd>
              <dt>{t.plan.logicalOp}</dt>
              <dd>{sel.node.logical_op ?? t.plan.notReported}</dd>
              <dt>{t.plan.cost}</dt>
              <dd>{sel.node.cost ?? t.plan.notReported}</dd>
              <dt>{t.plan.rowsLabel}</dt>
              <dd>
                {sel.node.rows !== null ? rowsLabel(sel.node.rows) : t.plan.notReported}
              </dd>
              {sel.liveRows !== null && (
                <>
                  <dt>{t.plan.liveRowsLabel}</dt>
                  <dd>{rowsLabel(sel.liveRows)}</dd>
                </>
              )}
              <dt>{t.plan.parallel}</dt>
              <dd>
                {sel.node.parallel === null
                  ? t.plan.notReported
                  : sel.node.parallel
                    ? t.plan.parallelYes
                    : t.plan.parallelNo}
              </dd>
              <dt>{t.plan.inputsLabel}</dt>
              <dd>{t.plan.inputs(sel.node.children.length)}</dd>
            </dl>
          </aside>
        )}
      </div>
      {diff !== null && baseline !== null && (
        <section className="nv-plan-diff" aria-label={t.plan.diffTitle(baseline.name)}>
          <header className="nv-plan-diff-head">
            <strong>{t.plan.diffTitle(baseline.name)}</strong>
            {diff.regressed && (
              <span className="nv-plan-diff-badge">{t.plan.regressedBadge}</span>
            )}
          </header>
          {diff.matched.map((m, i) => (
            <div key={i} className={`nv-plan-diff-row${m.regressed ? " regressed" : ""}`}>
              <span className="nv-plan-op">{m.operator}</span>
              {m.costDelta !== null && (
                <span className="nv-plan-metric">
                  {t.plan.costDelta(signedDelta(m.costDelta))}
                </span>
              )}
              {m.rowsDelta !== null && (
                <span className="nv-plan-metric">
                  {t.plan.rowsDelta(signedDelta(m.rowsDelta))}
                </span>
              )}
              {m.regressed && (
                <span className="nv-plan-metric nv-plan-diff-badge">{t.plan.regressedBadge}</span>
              )}
            </div>
          ))}
          {diff.matched.length === 0 && diff.added.length === 0 && diff.removed.length === 0 && (
            <p className="nv-muted">{t.plan.noDifferences}</p>
          )}
          {diff.removed.length > 0 && (
            <p className="nv-muted">{t.plan.removedLabel} {diff.removed.join(", ")}</p>
          )}
          {diff.added.length > 0 && (
            <p className="nv-muted">{t.plan.addedLabel} {diff.added.join(", ")}</p>
          )}
        </section>
      )}
    </div>
  );
}
