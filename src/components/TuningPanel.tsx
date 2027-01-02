// @vitest-environment jsdom
/**
 * Database tuning advisor panel (roadmap R2.7, issue #17).
 *
 * One database's missing-index suggestions in a single table: the table, the
 * DMV-observed key columns (equality leads, inequality follows), the included
 * (covering) columns and the usage stats that justify each suggestion
 * (avg_user_impact, seeks, scans) — ranked by expected impact, the SSMS
 * Database Optimization ordering. Per-row Apply creates the index the DMV
 * recommends (equality then inequality as the key, included as INCLUDE); the
 * backend owns the SQL shape (src-tauri/src/tuning.rs).
 *
 * The database picker lives INSIDE the panel. Selecting a row shows the
 * CREATE INDEX statement Apply would run, so the schema change is visible
 * before it happens.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api";
import type { TuningSuggestion } from "../api";
import { en as t } from "../i18n/en";
import { decodeDbNodeId } from "./DiagramPanel";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Key columns in apply order: equality first, then inequality. */
export function keyOf(s: TuningSuggestion): string[] {
  return [...s.equality, ...s.inequality];
}

/** Client-side mirror of the backend's CREATE INDEX for one suggestion —
 *  the preview shown when a row is selected (the backend builds the real one).
 *  Same shape as src-tauri tuning_apply_sql: every column bracket-quoted,
 *  key columns ", "-joined inside the key parentheses. */
export function ddlOf(s: TuningSuggestion): string {
  const key = keyOf(s);
  const name = `IX_${s.table}${key.map((c) => `_${c}`).join("")}`;
  let sql = `CREATE INDEX [${name}] ON [${s.table}] (${key.map((c) => `[${c}]`).join(", ")})`;
  if (s.included.length > 0) {
    sql += ` INCLUDE (${s.included.map((c) => `[${c}]`).join(", ")})`;
  }
  return sql;
}

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

// ---------------------------------------------------------------------------

export interface TuningPanelProps {
  /** Connection whose editor session serves the catalog reads. */
  connId: string;
  /** The connection's configured database — preferred picker default. */
  defaultDatabase?: string | null;
}

export default function TuningPanel({ connId, defaultDatabase }: TuningPanelProps) {
  const [dbs, setDbs] = useState<string[]>([]);
  const [db, setDb] = useState("");
  const [rows, setRows] = useState<TuningSuggestion[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Selected row index for the DDL preview (null = none).
  const [selected, setSelected] = useState<number | null>(null);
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
        const list = await api.tuningList(connId, database);
        if (gen !== genRef.current) return;
        setRows(list);
        setSelected(null);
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

  const apply = async (s: TuningSuggestion) => {
    try {
      await api.tuningApply(connId, db, {
        table: s.table,
        equality: s.equality,
        inequality: s.inequality,
        included: s.included,
      });
      await load(db);
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  };

  const sel = rows !== null && selected !== null ? (rows[selected] ?? null) : null;

  return (
    <div className="nv-st" data-testid="tuning-panel">
      <div className="nv-st-bar">
        <label className="nv-st-db">
          <span>{t.tuning.database}</span>
          <select
            aria-label={t.tuning.database}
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
        <button type="button" className="nv-st-btn" onClick={() => void load(db)}>
          {t.tuning.refresh}
        </button>
      </div>
      {error !== null && <div className="nv-st-error">{error}</div>}
      {loading && <div className="nv-st-loading">{t.tree.loading}</div>}

      {rows !== null && rows.length > 0 ? (
        <table className="nv-st-table">
          <thead>
            <tr>
              <th>{t.tuning.table}</th>
              <th>{t.tuning.key}</th>
              <th>{t.tuning.included}</th>
              <th>{t.tuning.impact}</th>
              <th>{t.tuning.seeks}</th>
              <th>{t.tuning.scans}</th>
              <th>{t.tuning.statement}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr
                key={`${r.table}:${r.equality.join(",")}:${r.inequality.join(",")}:${r.included.join(",")}`}
                className={selected === i ? "nv-st-selected" : undefined}
                onClick={() => setSelected(i)}
              >
                <td>{r.table}</td>
                <td title={keyOf(r).join(", ")}>{keyOf(r).join(", ")}</td>
                <td title={r.included.join(", ")}>{r.included.join(", ")}</td>
                <td>{r.impact.toFixed(1)}%</td>
                <td>{r.user_seeks.toLocaleString("en-US")}</td>
                <td>{r.user_scans.toLocaleString("en-US")}</td>
                <td className="nv-st-stmt" title={r.statement}>
                  {r.statement}
                </td>
                <td className="nv-st-actions">
                  <button
                    type="button"
                    className="nv-st-btn"
                    onClick={() => void apply(r)}
                  >
                    {t.tuning.apply}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="nv-st-empty">{t.tuning.noSuggestions}</div>
      )}

      {sel !== null && (
        <div className="nv-tuning-ddl">
          <div className="nv-st-form-title">{t.tuning.ddl}</div>
          <code>{ddlOf(sel)}</code>
        </div>
      )}
    </div>
  );
}