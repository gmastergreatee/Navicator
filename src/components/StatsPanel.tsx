// @vitest-environment jsdom
/**
 * Statistics management panel (roadmap R2.6, issue #16).
 *
 * One database's statistics in a single table: metadata (auto/user created,
 * no-recompute flag, filter), the statistic columns and the
 * `sys.dm_db_stats_properties` history (rows / sampled / steps /
 * modification counter / last updated). Per-row actions are Update (fullscan),
 * a No-recompute toggle and Drop (two-step inline confirm). The create form
 * above the table builds the DDL — the backend owns the SQL shapes
 * (src-tauri/src/stats.rs).
 *
 * The database picker AND a table picker live INSIDE the panel (SSMS's
 * Statistics node is per-table). The table picker narrows the list
 * client-side over the distinct tables present in the loaded rows; the
 * default is "All tables" so nothing is hidden on open.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "../api";
import type { StatsCreateReq, StatsInfo } from "../api";
import { en as t } from "../i18n/en";
import { decodeDbNodeId } from "./DiagramPanel";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Comma-separated column list -> trimmed, non-empty entries. */
export function parseColList(s: string): string[] {
  return s
    .split(",")
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
}

export interface StatsForm {
  tableName: string;
  statsName: string;
  columns: string;
  filter: string;
  fullscan: boolean;
  samplePercent: string;
}

/** Form -> create request. Columns parsed; blank filter nulled; sampling is
 *  fullscan XOR sample percent (the backend rejects both being set). A blank
 *  sample percent means "no sampling clause". */
export function reqFromForm(f: StatsForm): StatsCreateReq {
  const filter = f.filter.trim();
  const sample = f.samplePercent.trim();
  return {
    table: f.tableName.trim(),
    name: f.statsName.trim(),
    columns: parseColList(f.columns),
    filter: filter === "" ? null : filter,
    fullscan: f.fullscan,
    sample_percent: f.fullscan || sample === "" ? null : Number(sample),
  };
}

/** Distinct table names from the loaded rows, in first-seen order. */
export function tablesOf(rows: StatsInfo[]): string[] {
  const seen = new Set<string>();
  for (const r of rows) seen.add(r.table);
  return [...seen];
}

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

// ---------------------------------------------------------------------------

const EMPTY_FORM: StatsForm = {
  tableName: "",
  statsName: "",
  columns: "",
  filter: "",
  fullscan: true,
  samplePercent: "",
};

export interface StatsPanelProps {
  /** Connection whose editor session serves the catalog reads. */
  connId: string;
  /** The connection's configured database — preferred picker default. */
  defaultDatabase?: string | null;
}

export default function StatsPanel({ connId, defaultDatabase }: StatsPanelProps) {
  const [dbs, setDbs] = useState<string[]>([]);
  const [db, setDb] = useState("");
  const [rows, setRows] = useState<StatsInfo[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<StatsForm>(EMPTY_FORM);
  // "" = "All tables"; otherwise a table name narrowing the list client-side.
  const [tableFilter, setTableFilter] = useState("");
  // Two-step confirm for Drop (the armed row's identity).
  const [confirmDrop, setConfirmDrop] = useState<StatsInfo | null>(null);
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

  const load = useCallback(
    async (database: string) => {
      if (database === "") return;
      const gen = ++genRef.current;
      setLoading(true);
      setError(null);
      try {
        const list = await api.statsList(connId, database);
        if (gen !== genRef.current) return;
        setRows(list);
        setConfirmDrop(null);
      } catch (e) {
        if (gen !== genRef.current) return;
        setError(errText(e));
      } finally {
        if (gen === genRef.current && mounted.current) setLoading(false);
      }
    },
    [connId],
  );

  // DB picker: catalog root -> db nodes. Default: the connection's database
  // when present in the list, else the first entry (QueryStorePanel pattern).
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
    void load(db);
  }, [load, db]);

  // Reset the table narrowing whenever the database changes (the old choice
  // belongs to a different database's table set).
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTableFilter("");
  }, [db]);

  const tables = useMemo(() => (rows === null ? [] : tablesOf(rows)), [rows]);
  const visible = useMemo(
    () => (rows === null ? [] : tableFilter === "" ? rows : rows.filter((r) => r.table === tableFilter)),
    [rows, tableFilter],
  );

  const set = (patch: Partial<StatsForm>) => setForm((f) => ({ ...f, ...patch }));

  const submit = async () => {
    if (db === "") return;
    try {
      await api.statsCreate(connId, db, reqFromForm(form));
      setForm(EMPTY_FORM);
      await load(db);
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  };

  const act = async (fn: () => Promise<void>) => {
    try {
      await fn();
      await load(db);
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  };

  return (
    <div className="nv-st" data-testid="stats-panel">
      <div className="nv-st-bar">
        <label className="nv-st-db">
          <span>{t.stats.database}</span>
          <select
            aria-label={t.stats.database}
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
        <label className="nv-st-db">
          <span>{t.stats.tableFilter}</span>
          <select
            aria-label={t.stats.tableFilter}
            value={tableFilter}
            onChange={(e) => setTableFilter(e.target.value)}
          >
            <option value="">{t.stats.allTables}</option>
            {tables.map((tb) => (
              <option key={tb} value={tb}>
                {tb}
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="nv-st-btn" onClick={() => void load(db)}>
          {t.stats.refresh}
        </button>
        <button
          type="button"
          className="nv-st-btn"
          onClick={() => setForm({ ...EMPTY_FORM, tableName: tableFilter })}
        >
          {t.stats.newStats}
        </button>
      </div>
      {error !== null && <div className="nv-st-error">{error}</div>}
      {loading && <div className="nv-st-loading">{t.tree.loading}</div>}

      <form
        className="nv-st-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="nv-st-form-title">{t.stats.create}</div>
        <div className="nv-st-grid">
          <label>
            <span>{t.stats.table}</span>
            <input value={form.tableName} onChange={(e) => set({ tableName: e.target.value })} />
          </label>
          <label>
            <span>{t.stats.statsName}</span>
            <input value={form.statsName} onChange={(e) => set({ statsName: e.target.value })} />
          </label>
          <label>
            <span>{t.stats.columns}</span>
            <input
              value={form.columns}
              onChange={(e) => set({ columns: e.target.value })}
              placeholder="FirstName, LastName"
            />
          </label>
          <label>
            <span>{t.stats.filter}</span>
            <input value={form.filter} onChange={(e) => set({ filter: e.target.value })} />
          </label>
          <label className="nv-st-check">
            <input
              type="checkbox"
              checked={form.fullscan}
              onChange={(e) => set({ fullscan: e.target.checked })}
            />
            <span>{t.stats.fullscan}</span>
          </label>
          <label>
            <span>{t.stats.samplePercent}</span>
            <input
              type="number"
              min={1}
              max={100}
              value={form.samplePercent}
              onChange={(e) => set({ samplePercent: e.target.value })}
              disabled={form.fullscan}
            />
          </label>
        </div>
        <div className="nv-st-hint">{t.stats.colsHint}</div>
        <div className="nv-st-form-actions">
          <button type="submit" className="nv-st-btn">
            {t.stats.create}
          </button>
        </div>
      </form>

      {visible.length > 0 ? (
        <table className="nv-st-table">
          <thead>
            <tr>
              <th>{t.stats.table}</th>
              <th>{t.stats.name}</th>
              <th>{t.stats.columns}</th>
              <th>{t.stats.created}</th>
              <th>{t.stats.noRecomputeCol}</th>
              <th>{t.stats.filterCol}</th>
              <th>{t.stats.rows}</th>
              <th>{t.stats.rowsSampled}</th>
              <th>{t.stats.steps}</th>
              <th>{t.stats.modifications}</th>
              <th>{t.stats.lastUpdated}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {visible.map((r) => (
              <tr key={`${r.table}:${r.name}`}>
                <td>{r.table}</td>
                <td title={r.name}>{r.name}</td>
                <td title={r.columns}>{r.columns}</td>
                <td>{r.auto_created ? t.stats.auto : t.stats.user}</td>
                <td>{r.no_recompute ? "yes" : "no"}</td>
                <td title={r.filter_definition}>{r.has_filter ? "yes" : "no"}</td>
                <td>{r.rows.toLocaleString("en-US")}</td>
                <td>{r.rows_sampled.toLocaleString("en-US")}</td>
                <td>{r.steps.toLocaleString("en-US")}</td>
                <td>{r.modification_counter.toLocaleString("en-US")}</td>
                <td>{r.last_updated ?? t.stats.neverUpdated}</td>
                <td className="nv-st-actions">
                  <button
                    type="button"
                    className="nv-st-btn"
                    onClick={() =>
                      void act(() =>
                        api.statsUpdate(connId, db, r.table, r.name, {
                          fullscan: true,
                          sample_percent: null,
                          no_recompute: false,
                        }),
                      )
                    }
                  >
                    {t.stats.update}
                  </button>
                  <button
                    type="button"
                    className="nv-st-btn"
                    onClick={() =>
                      void act(() =>
                        api.statsUpdate(connId, db, r.table, r.name, {
                          fullscan: false,
                          sample_percent: null,
                          no_recompute: !r.no_recompute,
                        }),
                      )
                    }
                  >
                    {t.stats.noRecompute}
                  </button>
                  {confirmDrop !== null && confirmDrop.table === r.table && confirmDrop.name === r.name ? (
                    <button
                      type="button"
                      className="nv-st-btn nv-st-danger"
                      onClick={() => void act(() => api.statsDrop(connId, db, r.table, r.name))}
                    >
                      {t.stats.confirmDrop}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="nv-st-btn nv-st-danger"
                      onClick={() => setConfirmDrop(r)}
                    >
                      {t.stats.drop}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="nv-st-empty">{t.stats.noStats}</div>
      )}
    </div>
  );
}