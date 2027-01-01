// @vitest-environment jsdom
/**
 * Index management panel (roadmap R2.5, issue #15).
 *
 * One database's indexes in a single table: metadata (type, unique, fill
 * factor, filter), definition (key / include columns) and usage stats
 * (seeks / scans / lookups / updates + last-used timestamp). Per-row actions
 * are Edit (prefill the form, drop+recreate), Rebuild, Reorganize and Drop
 * (two-step inline confirm). The create/edit form above the table builds the
 * DDL — the backend owns the SQL shapes (src-tauri/src/indexes.rs).
 *
 * The database picker lives INSIDE the panel (same pattern as the Query Store
 * panel) so the panel always shows which database it targets.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api";
import type { IxCreateReq, IxInfo } from "../api";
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

export interface IxForm {
  tableName: string;
  ixName: string;
  unique: boolean;
  keyCols: string;
  includeCols: string;
  filter: string;
  fillFactor: string;
}

/** Prefill the form from an existing row (Edit). A stored fill factor of 0 is
 *  the server default, so it shows as blank. */
export function formFromRow(row: IxInfo): IxForm {
  return {
    tableName: row.table,
    ixName: row.name,
    unique: row.unique,
    keyCols: row.key_columns,
    includeCols: row.include_columns,
    filter: row.has_filter ? row.filter_definition : "",
    fillFactor: row.fill_factor > 0 ? String(row.fill_factor) : "",
  };
}

/** Form -> create request: columns parsed, blank filter / fill factor nulled. */
export function reqFromForm(f: IxForm): IxCreateReq {
  const filter = f.filter.trim();
  const ff = f.fillFactor.trim();
  return {
    table: f.tableName.trim(),
    name: f.ixName.trim(),
    unique: f.unique,
    key_columns: parseColList(f.keyCols),
    include_columns: parseColList(f.includeCols),
    filter: filter === "" ? null : filter,
    fill_factor: ff === "" ? null : Number(ff),
  };
}

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

// ---------------------------------------------------------------------------

const EMPTY_FORM: IxForm = {
  tableName: "",
  ixName: "",
  unique: false,
  keyCols: "",
  includeCols: "",
  filter: "",
  fillFactor: "",
};

export interface IndexesPanelProps {
  /** Connection whose editor session serves the catalog reads. */
  connId: string;
  /** The connection's configured database — preferred picker default. */
  defaultDatabase?: string | null;
}

export default function IndexesPanel({ connId, defaultDatabase }: IndexesPanelProps) {
  const [dbs, setDbs] = useState<string[]>([]);
  const [db, setDb] = useState("");
  const [rows, setRows] = useState<IxInfo[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<IxForm>(EMPTY_FORM);
  // Non-null while editing an existing index (submit = drop+recreate).
  const [editing, setEditing] = useState<IxInfo | null>(null);
  // Two-step confirm for Drop (the armed row's identity).
  const [confirmDrop, setConfirmDrop] = useState<IxInfo | null>(null);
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
        const list = await api.indexesList(connId, database);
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

  const set = (patch: Partial<IxForm>) => setForm((f) => ({ ...f, ...patch }));

  const startEdit = (row: IxInfo) => {
    setForm(formFromRow(row));
    setEditing(row);
    setConfirmDrop(null);
  };

  const cancelEdit = () => {
    setForm(EMPTY_FORM);
    setEditing(null);
  };

  const submit = async () => {
    if (db === "") return;
    const req = reqFromForm(form);
    try {
      if (editing !== null) {
        await api.indexesEdit(connId, db, editing.name, req);
      } else {
        await api.indexesCreate(connId, db, req);
      }
      cancelEdit();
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
    <div className="nv-ix" data-testid="ix-panel">
      <div className="nv-ix-bar">
        <label className="nv-ix-db">
          <span>{t.indexes.database}</span>
          <select
            aria-label={t.indexes.database}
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
        <button type="button" className="nv-ix-btn" onClick={() => void load(db)}>
          {t.indexes.refresh}
        </button>
        <button type="button" className="nv-ix-btn" onClick={cancelEdit}>
          {t.indexes.newIndex}
        </button>
      </div>
      {error !== null && <div className="nv-ix-error">{error}</div>}
      {loading && <div className="nv-ix-loading">{t.tree.loading}</div>}

      <form
        className="nv-ix-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="nv-ix-form-title">
          {editing !== null ? `${t.indexes.update}: ${editing.name}` : t.indexes.create}
        </div>
        <div className="nv-ix-grid">
          <label>
            <span>{t.indexes.table}</span>
            <input
              value={form.tableName}
              onChange={(e) => set({ tableName: e.target.value })}
            />
          </label>
          <label>
            <span>{t.indexes.name}</span>
            <input value={form.ixName} onChange={(e) => set({ ixName: e.target.value })} />
          </label>
          <label className="nv-ix-unique">
            <input
              type="checkbox"
              checked={form.unique}
              onChange={(e) => set({ unique: e.target.checked })}
            />
            <span>{t.indexes.unique}</span>
          </label>
          <label>
            <span>{t.indexes.keyColumns}</span>
            <input
              value={form.keyCols}
              onChange={(e) => set({ keyCols: e.target.value })}
              placeholder="Name, Id DESC"
            />
          </label>
          <label>
            <span>{t.indexes.includeColumns}</span>
            <input value={form.includeCols} onChange={(e) => set({ includeCols: e.target.value })} />
          </label>
          <label>
            <span>{t.indexes.filter}</span>
            <input value={form.filter} onChange={(e) => set({ filter: e.target.value })} />
          </label>
          <label>
            <span>{t.indexes.fillFactor}</span>
            <input
              type="number"
              min={1}
              max={100}
              value={form.fillFactor}
              onChange={(e) => set({ fillFactor: e.target.value })}
            />
          </label>
        </div>
        <div className="nv-ix-hint">{t.indexes.colsHint}</div>
        <div className="nv-ix-form-actions">
          <button type="submit" className="nv-ix-btn">
            {editing !== null ? t.indexes.update : t.indexes.create}
          </button>
          {editing !== null && (
            <button type="button" className="nv-ix-btn" onClick={cancelEdit}>
              {t.indexes.cancelEdit}
            </button>
          )}
        </div>
      </form>

      {rows !== null && rows.length > 0 ? (
        <table className="nv-ix-table">
          <thead>
            <tr>
              <th>{t.indexes.table}</th>
              <th>{t.indexes.name}</th>
              <th>{t.indexes.type}</th>
              <th>{t.indexes.keys}</th>
              <th>{t.indexes.includes}</th>
              <th>{t.indexes.fill}</th>
              <th>{t.indexes.filterCol}</th>
              <th>{t.indexes.seeks}</th>
              <th>{t.indexes.scans}</th>
              <th>{t.indexes.lookups}</th>
              <th>{t.indexes.updates}</th>
              <th>{t.indexes.lastUsage}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.table}:${r.name}`}>
                <td>{r.table}</td>
                <td title={r.name}>{r.name}</td>
                <td>{r.type_desc}</td>
                <td title={r.key_columns}>{r.key_columns}</td>
                <td title={r.include_columns}>{r.include_columns}</td>
                <td>{r.fill_factor > 0 ? r.fill_factor : "—"}</td>
                <td title={r.filter_definition}>{r.has_filter ? "yes" : "no"}</td>
                <td>{r.seeks.toLocaleString("en-US")}</td>
                <td>{r.scans.toLocaleString("en-US")}</td>
                <td>{r.lookups.toLocaleString("en-US")}</td>
                <td>{r.updates.toLocaleString("en-US")}</td>
                <td>{r.last_usage ?? t.indexes.neverUsed}</td>
                <td className="nv-ix-actions">
                  <button type="button" className="nv-ix-btn" onClick={() => startEdit(r)}>
                    {t.indexes.edit}
                  </button>
                  <button
                    type="button"
                    className="nv-ix-btn"
                    onClick={() => void act(() => api.indexesRebuild(connId, db, r.table, r.name, null))}
                  >
                    {t.indexes.rebuild}
                  </button>
                  <button
                    type="button"
                    className="nv-ix-btn"
                    onClick={() => void act(() => api.indexesReorganize(connId, db, r.table, r.name))}
                  >
                    {t.indexes.reorganize}
                  </button>
                  {confirmDrop !== null && confirmDrop.table === r.table && confirmDrop.name === r.name ? (
                    <button
                      type="button"
                      className="nv-ix-btn nv-ix-danger"
                      onClick={() => void act(() => api.indexesDrop(connId, db, r.table, r.name))}
                    >
                      {t.indexes.confirmDrop}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="nv-ix-btn nv-ix-danger"
                      onClick={() => setConfirmDrop(r)}
                    >
                      {t.indexes.drop}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="nv-ix-empty">{t.indexes.noIndexes}</div>
      )}
    </div>
  );
}