/**
 * Panel content registry (Fix E extraction from AppShell): the ONE place that
 * maps a dock panel id to its rendered content — shared by the main window's
 * dock renderer (AppShell passes it to DockRenderer) and by floated-panel OS
 * windows (PanelWindowHost renders the same content inside its own webview).
 *
 * Content follows the panel's CURRENT type (Stage D): the type dropdown
 * converts a panel in place, so the base type drives what renders. Composite
 * types render as their first base type. Built-in panels carry their base
 * type by default, so pre-dock semantics are preserved exactly: the
 * connections panel renders the Sidebar; the tree panel renders the schema
 * Tree for the selected connection; the queryEditor panel shows the SQL
 * editor for the selected connection (the startup Welcome moved to its own
 * dialog), except when a tree node is selected AND the layout has no
 * inspector panel (Minimal/Normal), where it covers with the node property
 * pane so node details stay reachable.
 */

import type { ReactNode } from "react";
import { en as t } from "../i18n/en";
import { store } from "../state/store";
import { dockStore } from "../dock/dockStore";
import Sidebar from "./Sidebar";
import Tree from "./Tree";
import EditorWorkspace from "../editor/EditorWorkspace";
import NodeDetail from "./NodeDetail";
import DiagramPanel from "./DiagramPanel";
import HistoryPanel from "./HistoryPanel";
import SnippetsPanel from "./SnippetsPanel";
import TemplateExplorer from "./TemplateExplorer";
import QueryLogPanel from "./QueryLogPanel";
import PlanViewerPanel from "./PlanViewerPanel";
import QueryStorePanel from "./QueryStorePanel";
import IndexesPanel from "./IndexesPanel";
import StatsPanel from "./StatsPanel";
import TuningPanel from "./TuningPanel";
import SessionMonitorPanel from "./SessionMonitorPanel";
import SlowQueriesPanel from "./SlowQueriesPanel";
import ObjectDetailsPanel from "./ObjectDetailsPanel";

/** Database segment of a tree node id (`db:<db>`, `schema:<db>:<s>`,
 *  `table:<db>:<s>:<t>`), percent-decoded the way the engine encodes it
 *  (`%3A` first, then `%25`); null when the node carries no database.
 *  Exported for tests — the diagram panel's default-db preference. */
export function dbOfNode(node: { id: string } | null): string | null {
  if (node === null) return null;
  const cut = node.id.indexOf(":");
  if (cut < 0) return null;
  const kind = node.id.slice(0, cut);
  if (kind !== "db" && kind !== "schema" && kind !== "table") return null;
  const seg = node.id.slice(cut + 1).split(":")[0] ?? "";
  const decoded = seg.replace("%3A", ":").replace("%25", "%");
  return decoded === "" ? null : decoded;
}

/** Render the content of dock panel `panelId` from the LIVE store state
 *  (read at call time — callers invoke this during render, after the store
 *  updates, so the snapshot is always the current one). */
export function renderPanelContent(panelId: string): ReactNode {
  const layout = dockStore.getState().layout;
  const state = store.getState();
  const selected =
    state.connections.find((c) => c.id === state.selectedConnectionId) ?? null;
  const type = layout.panels[panelId]?.type ?? panelId;
  switch (type.split(",")[0].trim()) {
    case "connections":
      return <Sidebar />;
    case "tree":
      return selected ? (
        <Tree connId={selected.id} />
      ) : (
        <div className="nv-dock-hint">{t.dock.empty}</div>
      );
    case "queryEditor": {
      // Node properties live in the dedicated inspector panel when the
      // layout has one (Advanced). Minimal/Normal have no inspector, so
      // there the editor pane keeps the pre-dock behaviour of covering
      // with the property pane instead of node details going unreachable.
      const hasInspector = Object.values(layout.panels).some(
        (p) => p.type.split(",")[0].trim() === "inspector",
      );
      return state.selectedNode !== null && selected && !hasInspector ? (
        <NodeDetail connection={selected} node={state.selectedNode} />
      ) : selected ? (
        <EditorWorkspace connection={selected} panelId={panelId} />
      ) : (
        <div className="nv-dock-hint">{t.dock.empty}</div>
      );
    }
    case "inspector":
      return state.selectedNode !== null && selected ? (
        <NodeDetail connection={selected} node={state.selectedNode} />
      ) : (
        <div className="nv-dock-hint">{t.dock.empty}</div>
      );
    case "diagram":
      // M6 Stage B: the ER diagram panel — DB picker inside the panel.
      // Default database: the selected tree node's database (the user's
      // current context), then the connection default; a default-less
      // connection used to open on the alphabetical first database
      // (often master: "No tables in this database").
      return selected ? (
        <DiagramPanel
          connId={selected.id}
          defaultDatabase={dbOfNode(state.selectedNode) ?? selected.database}
        />
      ) : (
        <div className="nv-dock-hint">{t.dock.empty}</div>
      );
    case "history":
      // M8 Stage B: opt-in panel (dockEnsure) — works with no connection.
      return <HistoryPanel />;
    case "snippets":
      return <SnippetsPanel />;
    case "queryLog":
      // M8 Stage C: in-memory query log — works with no connection.
      return <QueryLogPanel />;
    case "templateExplorer":
      // R1.3: SSMS-style template tree over the snippets store — works with
      // no connection (inserts into the active editor when one exists).
      return <TemplateExplorer />;
    case "planViewer":
      // R2.1: estimated execution plan for the connection's last plan
      // request (planStore); empty state until a request lands.
      return selected ? <PlanViewerPanel connId={selected.id} /> : <div className="nv-dock-hint">{t.dock.empty}</div>;
    case "queryStore":
      // R2.4: Query Store panel — DB picker inside the panel (same default
      // preference as the diagram: selected tree node's DB, then the
      // connection default).
      return selected ? (
        <QueryStorePanel
          connId={selected.id}
          defaultDatabase={dbOfNode(state.selectedNode) ?? selected.database}
        />
      ) : (
        <div className="nv-dock-hint">{t.dock.empty}</div>
      );
    case "indexes":
      // R2.5: index management panel — DB picker inside the panel (same
      // default preference as the diagram: selected tree node's DB, then the
      // connection default).
      return selected ? (
        <IndexesPanel
          connId={selected.id}
          defaultDatabase={dbOfNode(state.selectedNode) ?? selected.database}
        />
      ) : (
        <div className="nv-dock-hint">{t.dock.empty}</div>
      );
    case "stats":
      // R2.6: statistics management panel — DB + table pickers inside the
      // panel (same default preference as the diagram).
      return selected ? (
        <StatsPanel
          connId={selected.id}
          defaultDatabase={dbOfNode(state.selectedNode) ?? selected.database}
        />
      ) : (
        <div className="nv-dock-hint">{t.dock.empty}</div>
      );
    case "tuning":
      // R2.7: database tuning advisor — missing-index suggestions with an
      // apply workflow (DB picker inside the panel, same default preference).
      return selected ? (
        <TuningPanel
          connId={selected.id}
          defaultDatabase={dbOfNode(state.selectedNode) ?? selected.database}
        />
      ) : (
        <div className="nv-dock-hint">{t.dock.empty}</div>
      );
    case "sessions":
      // R2.8: active session monitor — server-wide sp_whoisactive-style list
      // (no database picker: the DMVs are server-scoped).
      return selected ? (
        <SessionMonitorPanel connId={selected.id} />
      ) : (
        <div className="nv-dock-hint">{t.dock.empty}</div>
      );
    case "slowQueries":
      // R2.10: slow queries from the plan cache — top-N by total elapsed with
      // a cached-plan drill-down into the plan viewer (no database picker:
      // the DMV carries no database attribution).
      return selected ? (
        <SlowQueriesPanel connId={selected.id} />
      ) : (
        <div className="nv-dock-hint">{t.dock.empty}</div>
      );
    case "objectDetails":
      // R3.2: Object Explorer Details (F7) — tabular view of the selected
      // tree node's contents (server root → databases, database → schemas,
      // …). No database picker: the selection drives the parent.
      return selected ? (
        <ObjectDetailsPanel connId={selected.id} />
      ) : (
        <div className="nv-dock-hint">{t.dock.empty}</div>
      );
    default:
      return <div className="nv-dock-hint">{t.dock.empty}</div>;
  }
}
