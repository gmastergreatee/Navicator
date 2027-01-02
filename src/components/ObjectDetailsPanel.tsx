// @vitest-environment jsdom
/**
 * Object Explorer Details panel (roadmap R3.2, issue #22) — the SSMS F7 view.
 *
 * Tabular listing of the selected tree node's contents: with nothing selected
 * it lists the server-root databases; a database shows its schemas, a schema
 * its objects, a table its columns/indexes/FKs — whatever `catalog_browse`
 * returns for that parent. Columns are Name + Kind plus the UNION of the rows'
 * wire `meta` keys (the same metadata the inspector pane renders per node),
 * sortable by header click and narrowed by a client-side text filter.
 * Double-click a row to select that node in the tree (the inspector pane then
 * covers the workspace with its properties).
 *
 * Backend: the existing pooled `catalog_browse` command — no new Rust surface.
 * `catalog_browse` needs an open session, so the panel opens one when the tree
 * never did (the store's bootstrap does it for the tree; this panel may be the
 * first consumer). Stale-response discipline mirrors SlowQueriesPanel (#125):
 * a slow load for an older selection must never overwrite a newer one.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as api from "../api";
import type { TreeNode } from "../api";
import { en as t } from "../i18n/en";
import { selectNode, store, useApp } from "../state/store";
import { formatValue, kindLabel } from "./NodeDetail";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** The wire meta keys present on ANY row, in first-appearance order. The grid
 *  renders Name + Kind first, then one column per meta key. */
export function metaColumns(rows: TreeNode[]): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    for (const k of Object.keys(r.meta ?? {})) {
      if (!seen.has(k)) {
        seen.add(k);
        keys.push(k);
      }
    }
  }
  return keys;
}

/** Header label for a grid column: the fixed Name/Kind columns and the known
 *  wire meta keys use the dictionary; unknown keys humanize their raw name
 *  (snake_case -> Title Case) so a future engine's metadata still reads. */
export function columnLabel(key: string): string {
  if (key === "name") return t.objectDetails.name;
  if (key === "kind") return t.objectDetails.kind;
  const known: Record<string, string> = {
    qualified_name: t.node.qualifiedName,
    type: t.node.type,
    nullable: t.node.nullable,
    identity: t.node.identity,
    identity_seed: t.node.identitySeed,
    identity_incr: t.node.identityIncrement,
    computed: t.node.computed,
    computed_definition: t.node.computedDefinition,
    persisted: t.node.persisted,
    default: t.node.defaultValue,
    type_desc: t.node.typeDesc,
    is_unique: t.node.unique,
    is_primary_key: t.node.primaryKey,
    is_unique_constraint: t.node.uniqueConstraint,
    filter_definition: t.node.filterDefinition,
    is_enforced: t.node.enforced,
    key_columns: t.node.keyColumns,
    included_columns: t.node.includedColumns,
    ref_schema: t.node.refSchema,
    ref_table: t.node.refTable,
    parent_cols: t.node.parentColumns,
    ref_cols: t.node.refColumns,
    delete_action: t.node.deleteAction,
    update_action: t.node.updateAction,
  };
  if (key in known) return known[key];
  return key
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

/** The display text of one cell — the sort and filter unit. */
export function cellText(row: TreeNode, column: string): string {
  if (column === "name") return row.label;
  if (column === "kind") return kindLabel(row.kind);
  return formatValue(row.meta?.[column]);
}

/** Case-insensitive substring filter across the name, the kind label and
 *  every meta value of a row. Empty query keeps all rows. */
export function filterNodes(rows: TreeNode[], query: string): TreeNode[] {
  const q = query.trim().toLowerCase();
  if (q === "") return rows;
  return rows.filter((r) => {
    if (cellText(r, "name").toLowerCase().includes(q)) return true;
    if (cellText(r, "kind").toLowerCase().includes(q)) return true;
    return Object.keys(r.meta ?? {}).some((k) =>
      formatValue(r.meta[k]).toLowerCase().includes(q),
    );
  });
}

/** Sort by one column's display text (case-insensitive base comparison);
 *  dir -1 reverses. Backend order is preserved when no column is chosen. */
export function sortNodes(rows: TreeNode[], column: string, dir: 1 | -1): TreeNode[] {
  const sorted = [...rows].sort((a, b) =>
    cellText(a, column).localeCompare(cellText(b, column), undefined, {
      sensitivity: "base",
    }),
  );
  return dir === 1 ? sorted : sorted.reverse();
}

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

// ---------------------------------------------------------------------------

export interface ObjectDetailsPanelProps {
  /** Connection whose pooled session serves the catalog reads. */
  connId: string;
}

export default function ObjectDetailsPanel({ connId }: ObjectDetailsPanelProps) {
  const state = useApp();
  const selectedNode = state.selectedNode;
  const includeSystem = state.settings.showSystemObjects;
  const parentId = selectedNode?.id ?? "";

  const [rows, setRows] = useState<TreeNode[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [sortCol, setSortCol] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<1 | -1>(1);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  // Audit #125 discipline: a slow stale response (user clicked through nodes)
  // must never overwrite a newer load.
  const genRef = useRef(0);

  const load = useCallback(async () => {
    const gen = ++genRef.current;
    setLoading(true);
    setError(null);
    try {
      // catalog_browse needs an open pooled session; the tree opens it at
      // bootstrap, but this panel may be the first consumer — open one when
      // the store says none is open (connection_open reuses an open one).
      if (!store.getState().sessionsOpen[connId]) await api.openConnection(connId);
      const list = await api.browseCatalog(connId, parentId, includeSystem);
      if (gen !== genRef.current) return;
      setRows(list);
      setSelectedId(null);
    } catch (e) {
      if (gen !== genRef.current) return;
      setError(errText(e));
    } finally {
      if (gen === genRef.current && mounted.current) setLoading(false);
    }
  }, [connId, parentId, includeSystem]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  // Navigation (tree selection or row double-click) re-parents the grid: the
  // filter was typed for the OLD level's contents, so clear it — a stale
  // filter can otherwise hide every child row and render the empty state over
  // a populated level. Sort survives navigation.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setFilter("");
  }, [connId, parentId]);

  /** Header click: first press sorts ascending by that column, a later press
   *  on the SAME column flips direction; another column restarts ascending. */
  const toggleSort = (col: string): void => {
    if (sortCol === col) {
      setSortDir((d) => (d === 1 ? -1 : 1));
    } else {
      setSortCol(col);
      setSortDir(1);
    }
  };

  const metaKeys = useMemo(() => metaColumns(rows ?? []), [rows]);
  const columns = ["name", "kind", ...metaKeys];
  const display = useMemo(() => {
    const base = rows === null ? null : filterNodes(rows, filter);
    if (base === null) return null;
    return sortCol !== null ? sortNodes(base, sortCol, sortDir) : base;
  }, [rows, filter, sortCol, sortDir]);

  return (
    <div className="nv-st" data-testid="object-details-panel">
      <div className="nv-st-bar">
        <span className="nv-od-target">
          {selectedNode !== null
            ? `${t.objectDetails.contentsOf} ${selectedNode.label}`
            : t.objectDetails.rootHint}
        </span>
        <input
          type="search"
          aria-label={t.objectDetails.filter}
          placeholder={t.objectDetails.filterPlaceholder}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <button type="button" className="nv-st-btn" onClick={() => void load()}>
          {t.objectDetails.refresh}
        </button>
      </div>
      {error !== null && <div className="nv-st-error">{error}</div>}
      {loading && <div className="nv-st-loading">{t.tree.loading}</div>}

      {display !== null && display.length > 0 ? (
        <table className="nv-st-table">
          <thead>
            <tr>
              {columns.map((c) => (
                <th
                  key={c}
                  aria-sort={
                    sortCol === c ? (sortDir === 1 ? "ascending" : "descending") : "none"
                  }
                >
                  <button type="button" className="nv-od-sort" onClick={() => toggleSort(c)}>
                    {columnLabel(c)}
                    {sortCol === c ? (sortDir === 1 ? " ▲" : " ▼") : ""}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {display.map((r, i) => (
              // Child ids are unique per parent on the engine side; the index
              // keeps React keys stable even if a degenerate list ever repeats
              // one (same guard as the slow-queries table).
              <tr
                key={`${r.id}:${i}`}
                className={selectedId === r.id ? "nv-st-selected" : undefined}
                onClick={() => setSelectedId(r.id)}
                onDoubleClick={() => selectNode(r)}
              >
                <td>{r.label}</td>
                <td>{kindLabel(r.kind)}</td>
                {metaKeys.map((k) => (
                  <td key={k}>{formatValue(r.meta?.[k])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      ) : rows !== null && rows.length > 0 ? (
        // Rows exist but the filter matches none — distinct from an empty level.
        <div className="nv-st-empty">{t.objectDetails.emptyFilter}</div>
      ) : (
        <div className="nv-st-empty">{t.objectDetails.empty}</div>
      )}
    </div>
  );
}
