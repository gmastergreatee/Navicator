// @vitest-environment jsdom
/**
 * Query Store panel (roadmap R2.4, issue #14).
 *
 * Three views over one database's Query Store catalog:
 * - Top Queries — the heaviest resource consumers (worst total duration).
 * - Regressions — queries whose LATEST interval average regressed against
 *   their baseline (the mean of all earlier intervals); detection happens in
 *   the backend so the rule stays unit-tested there.
 * - Plans — per-query plan rows with Force / Unforce actions
 *   (sp_query_store_force_plan / _unforce_plan).
 *
 * The database picker lives INSIDE the panel (same pattern as the ER diagram
 * panel) so the panel always shows which database it targets. Enable /
 * Disable flips `ALTER DATABASE ... SET QUERY_STORE = ON|OFF` — OFF discards
 * the collected data, so disabling is a two-step inline confirm.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api";
import type { QsPlan, QsQueryStat, QsRegression, QsStatus } from "../api";
import { en as t } from "../i18n/en";
import { decodeDbNodeId } from "./DiagramPanel";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Microseconds → human duration ("19.2 ms" / "1.23 s"). */
export function fmtUs(us: number): string {
  const ms = us / 1000;
  if (ms < 1000) return `${ms.toFixed(1)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

/** Truncate a query text for a table cell. */
export function trunc(s: string, max = 60): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Header status banner line for the panel. */
export function statusLine(st: QsStatus | null): string {
  if (st === null) return t.queryStore.statusUnknown;
  if (!st.enabled) return t.queryStore.statusOff;
  return t.queryStore.statusOn
    .replace("{state}", st.state)
    .replace("{capture}", st.capture_mode)
    .replace("{used}", st.storage_used_mb.toLocaleString("en-US"))
    .replace("{max}", st.storage_max_mb.toLocaleString("en-US"))
    .replace("{interval}", String(st.interval_minutes));
}

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

// ---------------------------------------------------------------------------

type Tab = "top" | "regs" | "plans";

export interface QueryStorePanelProps {
  /** Connection whose editor session serves the catalog reads. */
  connId: string;
  /** The connection's configured database — preferred picker default. */
  defaultDatabase?: string | null;
}

export default function QueryStorePanel({ connId, defaultDatabase }: QueryStorePanelProps) {
  const [dbs, setDbs] = useState<string[]>([]);
  const [db, setDb] = useState("");
  const [status, setStatus] = useState<QsStatus | null>(null);
  const [top, setTop] = useState<QsQueryStat[] | null>(null);
  const [regs, setRegs] = useState<QsRegression[] | null>(null);
  const [plans, setPlans] = useState<QsPlan[] | null>(null);
  const [tab, setTab] = useState<Tab>("top");
  const [forcedOnly, setForcedOnly] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  // Audit #125 discipline: a slow stale response (user switched DBs
  // mid-flight) must never overwrite a newer load.
  const genRef = useRef(0);

  const loadAll = useCallback(
    async (database: string) => {
      if (database === "") return;
      const gen = ++genRef.current;
      setLoading(true);
      setError(null);
      try {
        // Issue #62: serialize. Four concurrent qs_open calls raced the named
        // pipe pool on Express ("All pipe instances are busy", error 233) —
        // the first open must complete before the others reuse the session.
        // Status runs first so the banner resolves early; the rest follow.
        const st = await api.queryStoreStatus(connId, database);
        if (gen !== genRef.current) return;
        setStatus(st);
        const topRows = await api.queryStoreTopQueries(connId, database, 25);
        if (gen !== genRef.current) return;
        setTop(topRows);
        const regRows = await api.queryStoreRegressions(connId, database);
        if (gen !== genRef.current) return;
        setRegs(regRows);
        const planRows = await api.queryStorePlans(connId, database, null, forcedOnly);
        if (gen !== genRef.current) return;
        setPlans(planRows);
        setConfirmDisable(false);
      } catch (e) {
        if (gen !== genRef.current) return;
        setError(errText(e));
      } finally {
        if (gen === genRef.current && mounted.current) setLoading(false);
      }
    },
    [connId, forcedOnly],
  );

  // DB picker: catalog root -> db nodes. Default: the connection's database
  // when present in the list, else the first entry (DiagramPanel pattern).
  const loadDbs = useCallback(async () => {
    try {
      const roots = await api.browseCatalog(connId, "", false);
      const list = roots.map((r) => decodeDbNodeId(r.id));
      if (!mounted.current) return;
      setDbs(list);
      const preferred =
        defaultDatabase && list.includes(defaultDatabase) ? defaultDatabase : (list[0] ?? "");
      setDb(preferred);
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  }, [connId, defaultDatabase]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadDbs();
  }, [loadDbs]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadAll(db);
  }, [loadAll, db]);

  const toggleEnabled = async () => {
    if (db === "") return;
    const enabling = status === null || !status.enabled;
    try {
      const st = await api.queryStoreSetEnabled(connId, db, enabling);
      if (mounted.current) setStatus(st);
      await loadAll(db);
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  };

  const force = async (p: QsPlan, unforce: boolean) => {
    try {
      if (unforce) {
        await api.queryStoreUnforcePlan(connId, db, p.query_id, p.plan_id);
      } else {
        await api.queryStoreForcePlan(connId, db, p.query_id, p.plan_id);
      }
      await loadAll(db);
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  };

  const enabled = status !== null && status.enabled;

  return (
    <div className="nv-qs" data-testid="qs-panel">
      <div className="nv-qs-bar">
        <label className="nv-qs-db">
          <span>{t.queryStore.database}</span>
          <select
            aria-label={t.queryStore.database}
            value={db}
            onChange={(e) => setDb(e.target.value)}
          >
            {dbs.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="nv-qs-btn" onClick={() => void loadAll(db)}>
          {t.queryStore.refresh}
        </button>
        {enabled ? (
          confirmDisable ? (
            <button
              type="button"
              className="nv-qs-btn nv-qs-danger"
              onClick={() => void toggleEnabled()}
            >
              {t.queryStore.disableConfirm}
            </button>
          ) : (
            <button
              type="button"
              className="nv-qs-btn"
              onClick={() => setConfirmDisable(true)}
            >
              {t.queryStore.disable}
            </button>
          )
        ) : (
          <button type="button" className="nv-qs-btn" onClick={() => void toggleEnabled()}>
            {t.queryStore.enable}
          </button>
        )}
      </div>
      <div className="nv-qs-banner" data-testid="qs-status">
        {statusLine(status)}
      </div>
      {error !== null && <div className="nv-qs-error">{error}</div>}
      {loading && <div className="nv-qs-loading">{t.tree.loading}</div>}
      <div className="nv-qs-tabs" role="tablist">
        {(
          [
            ["top", t.queryStore.topQueries],
            ["regs", t.queryStore.regressions],
            ["plans", t.queryStore.plans],
          ] as [Tab, string][]
        ).map(([key, label]) => (
          <button
            key={key}
            type="button"
            role="tab"
            aria-selected={tab === key}
            className={`nv-qs-tab${tab === key ? " nv-qs-tab-on" : ""}`}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
        <label className="nv-qs-forcedonly">
          <input
            type="checkbox"
            checked={forcedOnly}
            onChange={(e) => setForcedOnly(e.target.checked)}
          />
          <span>{t.queryStore.forcedOnly}</span>
        </label>
      </div>
      {tab === "top" &&
        (top !== null && top.length > 0 ? (
          <table className="nv-qs-table">
            <thead>
              <tr>
                <th>{t.queryStore.queryId}</th>
                <th>{t.queryStore.executions}</th>
                <th>{t.queryStore.avgMs}</th>
                <th>{t.queryStore.totalMs}</th>
                <th>{t.queryStore.avgCpuMs}</th>
                <th>{t.queryStore.avgReads}</th>
                <th>{t.queryStore.lastExecution}</th>
                <th>{t.queryStore.text}</th>
              </tr>
            </thead>
            <tbody>
              {top.map((r) => (
                <tr key={r.query_id}>
                  <td>{r.query_id}</td>
                  <td>{r.executions.toLocaleString("en-US")}</td>
                  <td>{fmtUs(r.avg_duration_us)}</td>
                  <td>{fmtUs(r.total_duration_us)}</td>
                  <td>{fmtUs(r.avg_cpu_us)}</td>
                  <td>{r.avg_logical_reads.toFixed(1)}</td>
                  <td>{r.last_execution ?? ""}</td>
                  <td title={r.query_text}>{trunc(r.query_text)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="nv-qs-empty">{t.queryStore.noQueries}</div>
        ))}
      {tab === "regs" &&
        (regs !== null && regs.length > 0 ? (
          <table className="nv-qs-table">
            <thead>
              <tr>
                <th>{t.queryStore.queryId}</th>
                <th>{t.queryStore.ratio}</th>
                <th>{t.queryStore.baselineMs}</th>
                <th>{t.queryStore.latestMs}</th>
                <th>{t.queryStore.interval}</th>
                <th>{t.queryStore.text}</th>
              </tr>
            </thead>
            <tbody>
              {regs.map((r) => (
                <tr key={r.query_id}>
                  <td>{r.query_id}</td>
                  <td>{r.ratio.toFixed(2)}×</td>
                  <td>{fmtUs(r.baseline_avg_us)}</td>
                  <td>{fmtUs(r.latest_avg_us)}</td>
                  <td>{r.interval}</td>
                  <td title={r.query_text}>{trunc(r.query_text)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="nv-qs-empty">{t.queryStore.noRegressions}</div>
        ))}
      {tab === "plans" &&
        (plans !== null && plans.length > 0 ? (
          <table className="nv-qs-table">
            <thead>
              <tr>
                <th>{t.queryStore.planId}</th>
                <th>{t.queryStore.queryId}</th>
                <th>{t.queryStore.forced}</th>
                <th>{t.queryStore.forcingType}</th>
                <th>{t.queryStore.failures}</th>
                <th>{t.queryStore.executions}</th>
                <th>{t.queryStore.avgMs}</th>
                <th>{t.queryStore.text}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {plans.map((p) => (
                <tr key={`${p.query_id}:${p.plan_id}`}>
                  <td>{p.plan_id}</td>
                  <td>{p.query_id}</td>
                  <td>{p.forced ? "yes" : "no"}</td>
                  <td>{p.forcing_type}</td>
                  <td>{p.force_failure_count}</td>
                  <td>{p.executions.toLocaleString("en-US")}</td>
                  <td>{fmtUs(p.avg_duration_us)}</td>
                  <td title={p.query_text}>{trunc(p.query_text)}</td>
                  <td>
                    <button
                      type="button"
                      className="nv-qs-btn"
                      onClick={() => void force(p, p.forced)}
                    >
                      {p.forced ? t.queryStore.unforce : t.queryStore.force}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <div className="nv-qs-empty">{t.queryStore.noPlans}</div>
        ))}
    </div>
  );
}