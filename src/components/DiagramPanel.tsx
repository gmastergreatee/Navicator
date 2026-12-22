/**
 * M6 Stage B: ER diagram panel (docs/roadmap/m6-er-diagrams.md task 2).
 * Renders one database's whole graph — every user table as a card, every FK
 * as a labeled edge — on a React Flow canvas. Read-only in v1; node click-
 * through to the grid lands in Stage D, ELK layout in Stage C.
 *
 * Data flow: the database list comes from the pooled connection's catalog
 * root (`browseCatalog(id, "", false)`); the graph itself from the
 * `diagram_graph` command. The DB selector defaults to the connection's
 * configured database when set, else the first entry.
 *
 * The layout in this stage is a deterministic grid (`buildFlow`, pure and
 * unit-tested); Stage C replaces positions with ELK + persisted overrides
 * without touching the data path.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  Controls,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/style.css";
import * as api from "../api";
import { en as t } from "../i18n/en";
import { setDiagramPositions, store } from "../state/store";
import { Icon } from "./icons";
import { elkPositions, parsePositions, serializePositions } from "./diagramLayout";

/** One entry of the DB picker. `name` is decoded from the tree node id. */
interface DbEntry {
  name: string;
}

/** Decode the database name out of a `db:<encoded>` tree node id. Ids are
 *  percent-encoded by the engine (`:` -> `%3A`, `%` -> `%25`); decoding
 *  order mirrors the Rust side (`%3A` first, then `%25`). Exported for
 *  tests — the picker is the only consumer. */
export function decodeDbNodeId(nodeId: string): string {
  const seg = nodeId.slice(nodeId.indexOf(":") + 1);
  return seg.replace("%3A", ":").replace("%25", "%");
}

/** Edge label for one FK: the child→parent column pairs (constraint order),
 *  plus the referential actions when the engine reports them. Exported for
 *  tests — the exact text is the acceptance surface of "labeled FK edges". */
export function edgeLabel(edge: api.DiagramEdge): string {
  const pairs = edge.from_cols.map(
    (col, i) => `${col} → ${edge.to_cols[i] ?? "?"}`,
  );
  const base =
    pairs.length === 0 ? edge.name : pairs.join(", ") || edge.name;
  const actions: string[] = [];
  if (edge.delete_action) actions.push(`DELETE ${edge.delete_action}`);
  if (edge.update_action) actions.push(`UPDATE ${edge.update_action}`);
  return actions.length > 0 ? `${base} (${actions.join(", ")})` : base;
}

/** React Flow data payload of a table card node. */
export interface TableCardData extends Record<string, unknown> {
  table: api.DiagramTable;
}

/** The table card: schema-qualified name header + every column row with
 *  type, PK and nullable flags. `NodeProps.data` is the React Flow data
 *  payload typed through `TableCardData`. */
function TableCardNode({ data }: NodeProps) {
  const { table } = data as TableCardData;
  return (
    <div className="nv-diagram-card" data-table-id={table.id}>
      <div className="nv-diagram-card-head">
        <span className="nv-diagram-card-schema">{table.schema}</span>
        <span className="nv-diagram-card-name">{table.name}</span>
      </div>
      <ul className="nv-diagram-card-cols">
        {table.columns.map((col) => (
          <li
            key={col.name}
            className={col.is_pk ? "nv-diagram-col is-pk" : "nv-diagram-col"}
          >
            <span className="nv-diagram-col-name">{col.name}</span>
            <span className="nv-diagram-col-type">{col.type_tag}</span>
            <span className="nv-diagram-col-flags">
              {col.is_pk ? <b>{t.diagram.pk}</b> : null}
              {!col.nullable && !col.is_pk ? <b>{t.diagram.notNull}</b> : null}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Module-level registry (React Flow warns when nodeTypes is re-created
 *  every render — identity must be stable). */
const nodeTypes = { tableCard: TableCardNode };

/** Deterministic grid geometry (Stage B): column-major placement, fixed
 *  cell size. Column count adapts to the table count so 100 tables stay on
 *  screen-ish without overlap; Stage C replaces this with ELK. */
const CELL_X = 360;
const CELL_Y = 240;

function gridColumns(tableCount: number): number {
  return Math.max(1, Math.min(6, Math.ceil(Math.sqrt(tableCount))));
}

/** Pure graph → React Flow conversion: one node per table at a deterministic
 *  grid position, one edge per FK with the column-pair label. Exported for
 *  tests — the whole Stage B acceptance ("cards + labeled edges render") is
 *  asserted here without mounting React Flow. */
export function buildFlow(graph: api.DiagramGraph): { nodes: Node[]; edges: Edge[] } {
  const tables = [...graph.tables].sort(
    (a, b) => a.schema.localeCompare(b.schema) || a.name.localeCompare(b.name),
  );
  const cols = gridColumns(tables.length);
  const nodes: Node[] = tables.map((table, i) => ({
    id: table.id,
    type: "tableCard",
    position: { x: (i % cols) * CELL_X, y: Math.floor(i / cols) * CELL_Y },
    data: { table } satisfies TableCardData,
  }));
  const known = new Set(tables.map((tb) => tb.id));
  const edges: Edge[] = graph.edges
    .filter((e) => known.has(e.from) && known.has(e.to))
    .map((e) => ({
      id: e.id,
      source: e.from,
      target: e.to,
      type: "default",
      label: edgeLabel(e),
      labelStyle: { fontSize: 10 },
      labelShowBg: true,
    }));
  return { nodes, edges };
}

export interface DiagramPanelProps {
  /** Connection whose pooled session serves the graph. */
  connId: string;
  /** The connection's configured database — preferred picker default. */
  defaultDatabase?: string | null;
}

export default function DiagramPanel({ connId, defaultDatabase }: DiagramPanelProps) {
  const [dbs, setDbs] = useState<DbEntry[] | null>(null);
  const [db, setDb] = useState<string>("");
  const [graph, setGraph] = useState<api.DiagramGraph | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);

  // Mirror for drag-end persistence: onNodeDragStop must read the committed
  // positions, not a stale closure. The effect runs after React Flow's own
  // onNodesChange commit for the final drag frame.
  const nodesRef = useRef<Node[]>([]);
  useEffect(() => {
    nodesRef.current = nodes;
  }, [nodes]);

  // DB picker: catalog root -> db nodes. Default: the connection's database
  // when present in the list, else the first entry.
  const loadDbs = useCallback(async () => {
    try {
      const roots = await api.browseCatalog(connId, "", false);
      const list = roots.map((r) => ({ name: decodeDbNodeId(r.id) }));
      setDbs(list);
      const preferred =
        defaultDatabase && list.some((d) => d.name === defaultDatabase)
          ? defaultDatabase
          : (list[0]?.name ?? "");
      setDb(preferred);
    } catch (e) {
      setDbs([]);
      setError(String(e));
    }
  }, [connId, defaultDatabase]);

  const loadGraph = useCallback(
    async (database: string) => {
      if (database === "") return;
      setLoading(true);
      setError(null);
      try {
        const g = await api.diagramGraph(connId, database);
        setGraph(g);
        const flow = buildFlow(g);
        // M6 Stage C: ELK auto-layout, grid kept as fallback, then the
        // user's saved positions win for the tables they moved.
        let auto: Record<string, { x: number; y: number }> | null = null;
        try {
          auto = await elkPositions(g);
        } catch {
          // ELK failure keeps the deterministic Stage B grid.
        }
        const saved = parsePositions(
          store.getState().settings.diagramPositions[JSON.stringify([connId, database])],
        );
        setNodes(
          flow.nodes.map((n) => ({
            ...n,
            position: saved[n.id] ?? auto?.[n.id] ?? n.position,
          })),
        );
        setEdges(flow.edges);
      } catch (e) {
        setGraph(null);
        setNodes([]);
        setEdges([]);
        setError(String(e));
      } finally {
        setLoading(false);
      }
    },
    [connId, setNodes, setEdges],
  );

  useEffect(() => {
    void loadDbs();
  }, [loadDbs]);

  useEffect(() => {
    void loadGraph(db);
  }, [db, loadGraph]);

  const counts = useMemo(
    () =>
      graph === null
        ? null
        : t.diagram.counts
            .replace("{tables}", String(graph.tables.length))
            .replace("{relations}", String(graph.edges.length)),
    [graph],
  );

  return (
    <div className="nv-diagram" data-conn={connId}>
      <div className="nv-diagram-bar">
        <label className="nv-diagram-db-label">
          <Icon name="database" />
          <select
            className="nv-diagram-db"
            aria-label={t.diagram.database}
            value={db}
            disabled={dbs === null || dbs.length === 0}
            onChange={(e) => setDb(e.currentTarget.value)}
          >
            {(dbs ?? []).map((d) => (
              <option key={d.name} value={d.name}>
                {d.name}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          className="nv-icon-btn"
          title={t.diagram.refresh}
          aria-label={t.diagram.refresh}
          onClick={() => {
            void loadDbs();
            void loadGraph(db);
          }}
        >
          <Icon name="refresh" />
        </button>
        <button
          type="button"
          className="nv-icon-btn"
          title={t.diagram.resetLayout}
          aria-label={t.diagram.resetLayout}
          onClick={() => {
            void (async () => {
              // Drop the saved positions first so the reload re-runs ELK.
              await setDiagramPositions(connId, db, null);
              await loadGraph(db);
            })();
          }}
        >
          <Icon name="refresh" />
        </button>
        {counts !== null && !loading && error === null && (
          <span className="nv-muted nv-diagram-counts">{counts}</span>
        )}
        {loading && <span className="nv-muted">{t.diagram.loading}</span>}
      </div>
      {error !== null && (
        <div className="nv-diagram-error">
          <span>{error}</span>
          <button
            type="button"
            className="nv-btn"
            onClick={() => void loadGraph(db)}
          >
            {t.diagram.retry}
          </button>
        </div>
      )}
      <div className="nv-diagram-canvas">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeDragStop={() => {
            void setDiagramPositions(connId, db, serializePositions(nodesRef.current));
          }}
          nodeTypes={nodeTypes}
          fitView
          proOptions={{ hideAttribution: true }}
          nodesConnectable={false}
        >
          <Background />
          <Controls />
        </ReactFlow>
        {!loading && error === null && graph !== null && graph.tables.length === 0 && (
          <div className="nv-dock-hint nv-diagram-empty">{t.diagram.empty}</div>
        )}
      </div>
    </div>
  );
}