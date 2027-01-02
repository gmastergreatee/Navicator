/**
 * Workspace pane for a selected tree node (M2). The property table is driven
 * ENTIRELY by the node's wire `meta` (snake_case keys attached by the backend
 * introspection queries) — no second round trip. DDL-capable kinds
 * (table/view/procedure/function) get a lazy "Get DDL" section with copy and
 * retry; other kinds have no DDL backend dispatch, so no section is shown.
 * DDL-capable kinds also get an "Open in editor" header action (audit #70)
 * that loads the DDL into a fresh editor tab.
 */

import { Fragment, useState } from "react";
import type { ConnectionSummary, TreeNode } from "../api";
import { en as t } from "../i18n/en";
import { loadNodeDdl, nodeDdlKey, selectConnection, selectNode, useApp } from "../state/store";
import { openDdlTab } from "../editor/workspace";
import { copyText } from "../util/clipboard";
import { Icon, kindIcon } from "./icons";

/** Kinds the backend `object_ddl` dispatch supports. */
const DDL_KINDS = new Set<string>(["table", "view", "procedure", "function"]);

export function kindLabel(kind: string): string {
  switch (kind) {
    case "database":
      return t.node.kindDatabase;
    case "schema":
      return t.node.kindSchema;
    case "table":
      return t.node.kindTable;
    case "view":
      return t.node.kindView;
    case "procedure":
      return t.node.kindProcedure;
    case "function":
      return t.node.kindFunction;
    case "column":
      return t.node.kindColumn;
    case "index":
      return t.node.kindIndex;
    case "fk":
      return t.node.kindForeignKey;
    default:
      // Unknown engine kinds degrade to their raw name.
      return kind;
  }
}

/** Render one meta value. null/undefined → em dash; booleans → yes/no;
 *  arrays → comma-joined strings; objects → JSON. */
export function formatValue(v: unknown): string {
  if (v === null || v === undefined) return t.node.unknown;
  if (typeof v === "boolean") return v ? t.node.yes : t.node.no;
  if (Array.isArray(v)) {
    return v.length === 0 ? t.node.unknown : v.map((x) => String(x)).join(", ");
  }
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** Per-kind property rows. Empty array = render no table (kinds with no
 *  wire meta, e.g. procedures/functions, show only the header + DDL). */
function propertyRows(node: TreeNode): Array<[string, string]> {
  const m = node.meta;
  switch (node.kind) {
    case "database":
    case "schema":
    case "table":
    case "view": {
      const qn = typeof m.qualified_name === "string" ? m.qualified_name : null;
      return qn !== null ? [[t.node.qualifiedName, qn]] : [];
    }
    case "procedure":
    case "function":
      return [];
    case "column": {
      const rows: Array<[string, string]> = [
        [t.node.type, formatValue(m.type)],
        [t.node.nullable, formatValue(m.nullable)],
        [t.node.identity, formatValue(m.identity)],
      ];
      if (m.identity === true) {
        rows.push([t.node.identitySeed, formatValue(m.identity_seed)]);
        rows.push([t.node.identityIncrement, formatValue(m.identity_incr)]);
      }
      rows.push([t.node.computed, formatValue(m.computed)]);
      rows.push([t.node.computedDefinition, formatValue(m.computed_definition)]);
      rows.push([t.node.persisted, formatValue(m.persisted)]);
      rows.push([t.node.defaultValue, formatValue(m.default)]);
      return rows;
    }
    case "index":
      return [
        [t.node.typeDesc, formatValue(m.type_desc)],
        [t.node.unique, formatValue(m.is_unique)],
        [t.node.primaryKey, formatValue(m.is_primary_key)],
        [t.node.uniqueConstraint, formatValue(m.is_unique_constraint)],
        [t.node.filterDefinition, formatValue(m.filter_definition)],
        [t.node.enforced, formatValue(m.is_enforced)],
        [t.node.keyColumns, formatValue(m.key_columns)],
        [t.node.includedColumns, formatValue(m.included_columns)],
      ];
    case "fk": {
      // parent_cols and ref_cols are parallel vectors in declared order.
      const parent = Array.isArray(m.parent_cols) ? m.parent_cols.map(String) : [];
      const ref = Array.isArray(m.ref_cols) ? m.ref_cols.map(String) : [];
      const pairs = parent.map((p, i) => `${p} → ${ref[i] ?? "?"}`);
      const del = typeof m.delete_action === "string" ? m.delete_action : "";
      const upd = typeof m.update_action === "string" ? m.update_action : "";
      return [
        [t.node.refSchema, formatValue(m.ref_schema)],
        [t.node.refTable, formatValue(m.ref_table)],
        [
          `${t.node.parentColumns} → ${t.node.refColumns}`,
          pairs.length === 0 ? t.node.unknown : pairs.join(", "),
        ],
        // Empty string = NO_ACTION; the pane renders it as absent.
        [t.node.deleteAction, del === "" ? t.node.unknown : del],
        [t.node.updateAction, upd === "" ? t.node.unknown : upd],
      ];
    }
    default:
      return [];
  }
}

export default function NodeDetail({
  connection,
  node,
}: {
  connection: ConnectionSummary;
  node: TreeNode;
}) {
  const state = useApp();
  const key = nodeDdlKey(connection.id, node.id);
  const ddl = state.nodeDdl[key];
  const loading = state.nodeDdlLoading[key] === true;
  const error = state.nodeDdlError[key];
  const supportsDdl = DDL_KINDS.has(node.kind);
  const rows = propertyRows(node);
  const [opening, setOpening] = useState(false);

  /** Audit #70: open this node's DDL in a fresh editor tab. Uses the cached
   *  DDL when present, otherwise fetches it first (the section's own loading
   *  state covers the wait); a failed fetch opens nothing — the error surface
   *  below offers retry. Audit #110: switch to the workspace afterwards so the
   *  new tab is actually visible — this pane covers the tab strip. */
  const onOpenInEditor = (): void => {
    setOpening(true);
    void (async () => {
      try {
        const text = ddl ?? (await loadNodeDdl(connection.id, node));
        if (text !== null) {
          openDdlTab(connection.id, node.label, text);
          selectConnection(connection.id);
        }
      } finally {
        setOpening(false);
      }
    })();
  };

  return (
    <div className="nv-detail nv-node-detail">
      <div className="nv-detail-head">
        <span className="nv-node-kind-icon">
          <Icon name={kindIcon(node.kind)} />
        </span>
        <div className="nv-node-title">
          <h2>{node.label}</h2>
          <span className="nv-muted">
            {kindLabel(node.kind)} · {connection.name}
          </span>
        </div>
        {supportsDdl && (
          <button
            type="button"
            className="nv-btn sm"
            onClick={onOpenInEditor}
            disabled={opening}
            title={t.node.openInEditor}
            aria-label={t.node.openInEditor}
          >
            <Icon name="code" size={12} /> {t.node.openInEditor}
          </button>
        )}
        {/* Audit #150: dismissal — the pane covers the whole workspace, so it
            needs its own way back (Escape in App.tsx is the keyboard path). */}
        <button
          type="button"
          className="nv-icon-btn"
          onClick={() => selectNode(null)}
          title={t.node.closeDetail}
          aria-label={t.node.closeDetail}
        >
          <Icon name="x" />
        </button>
      </div>

      {rows.length > 0 && (
        <dl className="nv-detail-grid">
          {rows.map(([label, value]) => (
            <Fragment key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </Fragment>
          ))}
        </dl>
      )}

      {supportsDdl && (
        <section className="nv-ddl-section">
          <h3>{t.node.ddl}</h3>
          {ddl !== undefined ? (
            <>
              <pre className="nv-ddl-view">{ddl}</pre>
              <button
                className="nv-btn sm"
                onClick={() => void copyText(ddl)}
                title={t.node.copyDdl}
                aria-label={t.node.copyDdl}
              >
                <Icon name="copy" size={12} /> {t.node.copyDdl}
              </button>
            </>
          ) : loading ? (
            <p className="nv-muted">{t.node.loadingDdl}</p>
          ) : typeof error === "string" && error !== "" ? (
            <div className="nv-conn-result err">
              <Icon name="alert" size={12} /> {error}
              <button
                className="nv-btn sm"
                onClick={() => void loadNodeDdl(connection.id, node)}
              >
                {t.tree.retry}
              </button>
            </div>
          ) : (
            <button
              className="nv-btn"
              onClick={() => void loadNodeDdl(connection.id, node)}
            >
              <Icon name="code" size={12} /> {t.node.getDdl}
            </button>
          )}
        </section>
      )}
    </div>
  );
}
