// @vitest-environment jsdom
/**
 * Slow-query panel (roadmap R2.10, issue #20).
 *
 * The top-N statements of the plan cache (`sys.dm_exec_query_stats` ranked by
 * total elapsed time, SQL text via CROSS APPLY dm_exec_sql_text) — the SSMS
 * "Query Store → Top Queries" / sp_whoisactive-style slow-query view without
 * Query Store. Per-row Plan fetches the cached plan XML
 * (dm_exec_query_plan), patches it into the plan store and opens the
 * execution-plan viewer (the R2.1 drill-down target). Backend owns the SQL
 * shape (src-tauri/src/slow_queries.rs).
 *
 * No database picker: the DMV carries no database attribution (server-scoped,
 * like the session monitor). The filter input narrows the loaded rows
 * client-side (SQL text + hash, case-insensitive).
 */

import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api";
import type { SlowQueryRow } from "../api";
import { en as t } from "../i18n/en";
import { plans, planStateFor } from "../editor/planStore";
import { dockActivate, dockEnsure } from "../dock/dockStore";
import { PANEL_ID } from "../dock/layout";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Case-insensitive substring filter across the statement text and the hash
 *  (hex string). A leading `0x` in the query is ignored — the table displays
 *  hashes as `0x…`, so pasting a copied hash must match too. Empty query keeps
 *  all rows. */
export function filterRows(rows: SlowQueryRow[], query: string): SlowQueryRow[] {
  const q = query.trim().toLowerCase().replace(/^0x/, "");
  if (q === "") return rows;
  return rows.filter(
    (r) => r.sql_text.toLowerCase().includes(q) || r.query_hash.toLowerCase().includes(q),
  );
}

/** One-line, length-capped statement preview for the table cell (the full
 *  text rides along as the cell's title tooltip). */
export function shortStatement(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 80 ? `${flat.slice(0, 80)}…` : flat;
}

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

function fmt(n: number): string {
  return n.toLocaleString("en-US");
}

// ---------------------------------------------------------------------------

export interface SlowQueriesPanelProps {
  /** Connection whose session serves the DMV reads. */
  connId: string;
}

export default function SlowQueriesPanel({ connId }: SlowQueriesPanelProps) {
  const [rows, setRows] = useState<SlowQueryRow[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  // Audit #125 discipline: a slow stale response (user hit refresh twice)
  // must never overwrite a newer load.
  const genRef = useRef(0);

  const load = useCallback(async () => {
    const gen = ++genRef.current;
    setLoading(true);
    setError(null);
    try {
      const list = await api.slowQueriesList(connId, 100);
      if (gen !== genRef.current) return;
      setRows(list);
    } catch (e) {
      if (gen !== genRef.current) return;
      setError(errText(e));
    } finally {
      if (gen === genRef.current && mounted.current) setLoading(false);
    }
  }, [connId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  /** Drill-down: fetch the cached plan for the row's hash, patch it into the
   *  plan store (generation bumped so a stale in-flight editor plan request
   *  cannot overwrite it) and surface the plan viewer. */
  const openPlan = async (r: SlowQueryRow) => {
    try {
      const nodes = await api.slowQueriesPlan(connId, r.query_hash);
      if (!mounted.current) return;
      const generation = planStateFor(connId).generation + 1;
      plans.patch(connId, { loading: false, error: null, nodes, generation });
      dockEnsure(PANEL_ID.planViewer, "planViewer", t.menu.executionPlan);
      dockActivate(PANEL_ID.planViewer);
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  };

  const visible = rows === null ? null : filterRows(rows, filter);

  return (
    <div className="nv-st" data-testid="slow-queries-panel">
      <div className="nv-st-bar">
        <input
          type="search"
          aria-label={t.slowQueries.filter}
          placeholder={t.slowQueries.filterPlaceholder}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <button type="button" className="nv-st-btn" onClick={() => void load()}>
          {t.slowQueries.refresh}
        </button>
      </div>
      {error !== null && <div className="nv-st-error">{error}</div>}
      {loading && <div className="nv-st-loading">{t.tree.loading}</div>}

      {visible !== null && visible.length > 0 ? (
        <table className="nv-st-table">
          <thead>
            <tr>
              <th>{t.slowQueries.hash}</th>
              <th>{t.slowQueries.executions}</th>
              <th>{t.slowQueries.totalMs}</th>
              <th>{t.slowQueries.minMs}</th>
              <th>{t.slowQueries.maxMs}</th>
              <th>{t.slowQueries.cpuMs}</th>
              <th>{t.slowQueries.reads}</th>
              <th>{t.slowQueries.rows}</th>
              <th>{t.slowQueries.statement}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {visible.map((r, i) => (
              // The backend dedupes by hash (issue #72), but the parser
              // degrades malformed hashes to the zero hash — the index keeps
              // keys unique even if two such rows ever land in one list.
              <tr key={`${r.query_hash}:${i}`}>
                <td>{`0x${r.query_hash}`}</td>
                <td>{fmt(r.execution_count)}</td>
                <td>{fmt(r.total_elapsed_ms)}</td>
                <td>{fmt(r.min_elapsed_ms)}</td>
                <td>{fmt(r.max_elapsed_ms)}</td>
                <td>{fmt(r.total_cpu_ms)}</td>
                <td>{fmt(r.logical_reads)}</td>
                <td>{fmt(r.rows)}</td>
                <td title={r.sql_text}>{shortStatement(r.sql_text)}</td>
                <td className="nv-st-actions">
                  <button type="button" className="nv-st-btn" onClick={() => void openPlan(r)}>
                    {t.slowQueries.plan}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="nv-st-empty">{t.slowQueries.noQueries}</div>
      )}
    </div>
  );
}
