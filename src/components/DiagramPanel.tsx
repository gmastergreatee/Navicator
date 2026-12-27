/**
 * M6 Stages B–D: ER diagram panel (docs/roadmap/m6-er-diagrams.md tasks
 * 2–5). Renders one database's whole graph — every user table as a card,
 * every FK as a labeled edge — on a React Flow canvas, with ELK auto-layout
 * (Stage C, grid fallback + persisted drag positions) and navigation
 * (Stage D): search/filter dims non-matches, double-click opens the table
 * in the grid, edge click highlights both tables, and focus mode shows only
 * a table's N-hop neighborhood. Read-only in v1.
 *
 * Data flow: the database list comes from the pooled connection's catalog
 * root (`browseCatalog(id, "", false)`); the graph itself from the
 * `diagram_graph` command. The DB selector defaults to the connection's
 * configured database when set, else the first entry.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  Controls,
  Handle,
  Position,
  ReactFlow,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/style.css";
import * as api from "../api";
import { openGridTab } from "../editor/workspace";
import { en as t } from "../i18n/en";
import { selectConnection, setDiagramPositions, store } from "../state/store";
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

/** Percent-encode one tree-id segment (Rust `encode_segment` mirror:
 *  `%` first, then `:`). Exported for tests. */
export function encodeSeg(seg: string): string {
  return seg.replace(/%/g, "%25").replace(/:/g, "%3A");
}

/** The `table:<db>:<schema>:<name>` tree node id of a diagram table — the
 *  click-through key for the grid tab (Stage D task 4). Exported for tests. */
export function tableNodeId(database: string, table: api.DiagramTable): string {
  return ["table", encodeSeg(database), encodeSeg(table.schema), encodeSeg(table.name)].join(
    ":",
  );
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

/** Search predicate (Stage D task 4): an empty query matches everything;
 *  otherwise case-insensitive substring against `schema.name` or any column
 *  name. Exported for tests. */
export function matchesQuery(table: api.DiagramTable, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") return true;
  if (`${table.schema}.${table.name}`.toLowerCase().includes(needle)) return true;
  return table.columns.some((c) => c.name.toLowerCase().includes(needle));
}

/** N-hop neighborhood of `centerId` over the FK graph, treated as
 *  undirected (Stage D task 5). Unknown center -> empty subgraph (defensive:
 *  a stale focus id after a refresh shows nothing rather than everything).
 *  Exported for tests. */
export function focusSubgraph(
  graph: api.DiagramGraph,
  centerId: string,
  hops: number,
): { tables: api.DiagramTable[]; edges: api.DiagramEdge[] } {
  const tables = new Map(graph.tables.map((tb) => [tb.id, tb]));
  if (!tables.has(centerId) || hops < 1) {
    return { tables: [], edges: [] };
  }
  const adj = new Map<string, string[]>();
  for (const e of graph.edges) {
    if (!tables.has(e.from) || !tables.has(e.to)) continue;
    (adj.get(e.from) ?? adj.set(e.from, []).get(e.from)!).push(e.to);
    (adj.get(e.to) ?? adj.set(e.to, []).get(e.to)!).push(e.from);
  }
  const seen = new Set<string>([centerId]);
  let frontier = [centerId];
  for (let d = 0; d < hops && frontier.length > 0; d += 1) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const nb of adj.get(id) ?? []) {
        if (!seen.has(nb)) {
          seen.add(nb);
          next.push(nb);
        }
      }
    }
    frontier = next;
  }
  const edges = graph.edges.filter((e) => seen.has(e.from) && seen.has(e.to));
  return {
    tables: [...seen].map((id) => tables.get(id) as api.DiagramTable),
    edges,
  };
}

/** Endpoint table ids of the highlighted edges (Stage D task 4 edge
 *  highlight). Exported for tests. */
export function highlightEndpoints(edges: Edge[], highlighted: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const e of edges) {
    if (highlighted.has(e.id)) {
      out.add(e.source);
      out.add(e.target);
    }
  }
  return out;
}

/** I-7: ids of the edges touching one table card — the card-hover highlight
 *  surface. Pure so tests can assert it without jsdom edge rendering. */
export function touchingEdges(edges: Edge[], nodeId: string): Set<string> {
  const out = new Set<string>();
  for (const e of edges) {
    if (e.source === nodeId || e.target === nodeId) out.add(e.id);
  }
  return out;
}

/** React Flow data payload of a table card node. */
export interface TableCardData extends Record<string, unknown> {
  table: api.DiagramTable;
  /** Set on the visible (non-focus) flow: enters focus mode for this table. */
  onFocus?: (id: string) => void;
  /** Search dim + edge-highlight flags applied by the panel render. */
  dimmed?: boolean;
  highlighted?: boolean;
}

/** The table card: schema-qualified name header (with a focus button) +
 *  every column row with type, PK and nullable flags. `NodeProps.data` is
 *  the React Flow data payload typed through `TableCardData`. */
function TableCardNode({ data }: NodeProps) {
  const { table, onFocus, dimmed, highlighted } = data as TableCardData;
  const cls =
    "nv-diagram-card" +
    (dimmed ? " is-dim" : "") +
    (highlighted ? " is-highlighted" : "");
  return (
    <div className={cls} data-table-id={table.id}>
      {/* Edge endpoints: FK edges carry no handle ids, so React Flow needs
          default source/target handles on every card (error #008 without). */}
      <Handle type="target" position={Position.Left} className="nv-diagram-handle" />
      <Handle type="source" position={Position.Right} className="nv-diagram-handle" />
      <div className="nv-diagram-card-head">
        <span className="nv-diagram-card-schema">{table.schema}</span>
        <span className="nv-diagram-card-name">{table.name}</span>
        {onFocus !== undefined && (
          <button
            type="button"
            className="nv-diagram-focus-btn"
            title={t.diagram.focusOn}
            aria-label={t.diagram.focusOn}
            onClick={(e) => {
              e.stopPropagation();
              onFocus(table.id);
            }}
          >
            <Icon name="compass" />
          </button>
        )}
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

/** Zoom floor for auto-fits. React Flow's fitView clamps the computed zoom
 *  into [minZoom, maxZoom]; without an explicit floor a 188-table schema fits
 *  down to the store's 0.05 and every card becomes an indistinguishable blob.
 *  Clipping huge schemas at a readable floor beats an illegible full view —
 *  the user can still zoom out manually to 0.05. Exported for the contract
 *  test. */
export const FIT_MIN_ZOOM = 0.2;

/** Fits the viewport whenever the node set changes. The `fitView` prop only
 *  runs once at mount — before the async graph command resolves — and ELK
 *  coordinates sit far from the origin, so without this the canvas shows an
 *  empty pane. Keyed on the id list, so drags and search dimming (which keep
 *  ids stable) never re-fit. */
function AutoFit({ token }: { token: string }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    void fitView({ padding: 0.15, minZoom: FIT_MIN_ZOOM });
  }, [token, fitView]);
  return null;
}

/** Deterministic grid geometry (Stage B fallback): column-major placement,
 *  fixed cell size. Column count adapts to the table count so 100 tables
 *  stay on screen-ish without overlap. */
const CELL_X = 360;
const CELL_Y = 240;

function gridColumns(tableCount: number): number {
  return Math.max(1, Math.min(6, Math.ceil(Math.sqrt(tableCount))));
}

/** Pure graph → React Flow conversion: one node per table at a deterministic
 *  grid position, one edge per FK with the column-pair label. Exported for
 *  tests — the Stage B acceptance ("cards + labeled edges render") is
 *  asserted here without mounting React Flow. */
export function buildFlow(
  graph: api.DiagramGraph,
  onFocus?: (id: string) => void,
): { nodes: Node[]; edges: Edge[] } {
  const tables = [...graph.tables].sort(
    (a, b) => a.schema.localeCompare(b.schema) || a.name.localeCompare(b.name),
  );
  const cols = gridColumns(tables.length);
  const nodes: Node[] = tables.map((table, i) => ({
    id: table.id,
    type: "tableCard",
    position: { x: (i % cols) * CELL_X, y: Math.floor(i / cols) * CELL_Y },
    data: { table, onFocus } satisfies TableCardData,
    // Audit #90: React Flow renders nodes with role/aria-label from this;
    // without it every card announces only its (empty) custom-card text.
    ariaLabel: t.diagram.nodeAria(table.schema + "." + table.name, table.columns.length),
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
  const [query, setQuery] = useState("");
  // Stage D task 5: focus mode — only the center table's N-hop neighborhood.
  const [focus, setFocus] = useState<{ id: string; hops: number } | null>(null);
  const [hops, setHops] = useState(1);
  // Stage D task 4: clicked edges highlight their endpoint tables.
  const [hlEdges, setHlEdges] = useState<ReadonlySet<string>>(new Set());
  // I-7: hovering a card accent-highlights the edges touching it.
  const [hoverNodeId, setHoverNodeId] = useState<string | null>(null);
  // I-7: the Fit button bumps this; it joins the AutoFit token to force a
  // re-fit without touching the id-list keying (drags/search never re-fit).
  const [fitNonce, setFitNonce] = useState(0);
  const [nodes, setNodes, onNodesChange] = useNodesState<Node>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);

  // Mirror for drag-end persistence: onNodeDragStop must read the committed
  // positions, not a stale closure. The effect runs after React Flow's own
  // onNodesChange commit for the final drag frame.
  const nodesRef = useRef<Node[]>([]);
  useEffect(() => {
    nodesRef.current = nodes;
  }, [nodes]);

  // Authoritative position map: ELK + saved overrides at load time, kept in
  // sync with drags. Focus/search re-renders read positions from here, so a
  // narrowed view never loses a manual layout.
  const posRef = useRef<Record<string, { x: number; y: number }>>({});

  // Apply a (possibly narrowed) graph to React Flow, keeping posRef positions.
  const applyGraph = useCallback(
    (g: api.DiagramGraph) => {
      const flow = buildFlow(g, (id) => setFocus({ id, hops }));
      setNodes(
        flow.nodes.map((n) => ({
          ...n,
          position: posRef.current[n.id] ?? n.position,
        })),
      );
      setEdges(flow.edges);
    },
    [setNodes, setEdges, hops],
  );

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

  // Audit #125: monotonic load generation — a slow stale response (e.g. the
  // user switched databases mid-flight) can never overwrite a newer load.
  const loadGenRef = useRef(0);

  const loadGraph = useCallback(
    async (database: string) => {
      if (database === "") return;
      const gen = ++loadGenRef.current;
      setLoading(true);
      setError(null);
      try {
        const g = await api.diagramGraph(connId, database);
        if (gen !== loadGenRef.current) return; // stale — a newer load is running
        // M6 Stage C: ELK auto-layout, grid kept as fallback, then the
        // user's saved positions win for the tables they moved.
        const flow = buildFlow(g);
        let auto: Record<string, { x: number; y: number }> | null = null;
        try {
          auto = await elkPositions(g);
        } catch {
          // ELK failure keeps the deterministic Stage B grid.
        }
        const saved = parsePositions(
          store.getState().settings.diagramPositions[JSON.stringify([connId, database])],
        );
        const pos: Record<string, { x: number; y: number }> = {};
        for (const n of flow.nodes) {
          pos[n.id] = saved[n.id] ?? auto?.[n.id] ?? n.position;
        }
        posRef.current = pos;
        setGraph(g);
      } catch (e) {
        if (gen !== loadGenRef.current) return; // stale failure
        setGraph(null);
        posRef.current = {};
        setNodes([]);
        setEdges([]);
        setError(String(e));
      } finally {
        if (gen === loadGenRef.current) setLoading(false);
      }
    },
    [connId, setNodes, setEdges],
  );

  // Audit #160: both effects synchronize with the external IPC layer — the
  // rule's own text blesses "subscribe for updates from some external system,
  // calling setState in a callback function when external state changes";
  // every setState in loadDbs/loadGraph runs in an async continuation (the
  // loading flag is set synchronously by design: this effect is the only
  // trigger for db changes that originate programmatically from loadDbs).
  // The rule flags the async call site conservatively.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadDbs();
  }, [loadDbs]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadGraph(db);
  }, [db, loadGraph]);

  // Re-apply on graph/focus changes: focus mode narrows to the N-hop
  // neighborhood; clearing restores the full graph. Positions survive.
  // Audit #160: moved from an effect to the render-time "adjust state while
  // rendering" pattern (previous-value compare on graph+focus, #159 style) —
  // the highlight/hover reset and the graph application happen in the same
  // render that observes the change, with no cascading render. graph === null
  // keeps the current highlight state (error path), like the old effect's
  // early return.
  const [applied, setApplied] = useState<{
    g: api.DiagramGraph | null;
    f: { id: string; hops: number } | null;
  }>({ g: null, f: null });
  if (graph !== null && (applied.g !== graph || applied.f !== focus)) {
    setApplied({ g: graph, f: focus });
    setHlEdges(new Set());
    setHoverNodeId(null);
    // posRef is the authoritative position map — applyGraph reads it during
    // render by design; the compiler cannot express a previous-props compare.
    // eslint-disable-next-line react-hooks/refs
    applyGraph(focus === null ? graph : focusSubgraph(graph, focus.id, focus.hops));
  }

  // Search dim + edge highlight are render-time data flags — never stored.
  const displayNodes = useMemo(() => {
    const hl = highlightEndpoints(edges, hlEdges);
    return nodes.map((n) => {
      const d = n.data as TableCardData;
      return {
        ...n,
        data: {
          ...d,
          dimmed: !matchesQuery(d.table, query),
          highlighted: hl.has(n.id),
        },
      };
    });
  }, [nodes, query, edges, hlEdges]);

  // I-7: card hover highlights the edges touching that card.
  const hoverEdgeIds = useMemo(
    () => (hoverNodeId === null ? new Set<string>() : touchingEdges(edges, hoverNodeId)),
    [edges, hoverNodeId],
  );

  const displayEdges = useMemo(
    () =>
      edges.map((e) =>
        hlEdges.has(e.id) || hoverEdgeIds.has(e.id)
          ? { ...e, style: { stroke: "var(--nv-accent)", strokeWidth: 2.5 } }
          : e,
      ),
    [edges, hlEdges, hoverEdgeIds],
  );

  const counts = useMemo(
    () =>
      graph === null
        ? null
        : t.diagram.counts
            .replace("{tables}", String(graph.tables.length))
            .replace("{relations}", String(graph.edges.length)),
    [graph],
  );

  // Audit #90: double-click and Enter share one "open this table" path.
  const openTable = (node: Node): void => {
    const d = node.data as TableCardData;
    selectConnection(connId);
    openGridTab(connId, tableNodeId(db, d.table), `${d.table.schema}.${d.table.name}`);
  };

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
        <label className="nv-diagram-search-label">
          <Icon name="search" />
          <input
            className="nv-diagram-search"
            type="search"
            placeholder={t.diagram.search}
            aria-label={t.diagram.search}
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
          />
        </label>
        {focus !== null && (
          <span className="nv-diagram-focus-bar">
            <span className="nv-muted">{t.diagram.focusLabel}</span>
            <b>{focus.id}</b>
            <label className="nv-muted">
              {t.diagram.focusHops}
              <select
                className="nv-diagram-db"
                aria-label={t.diagram.focusHops}
                value={hops}
                onChange={(e) => {
                  const h = Number(e.currentTarget.value);
                  setHops(h);
                  setFocus({ id: focus.id, hops: h });
                }}
              >
                {[1, 2, 3].map((h) => (
                  <option key={h} value={h}>
                    {h}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="nv-icon-btn"
              title={t.diagram.focusClear}
              aria-label={t.diagram.focusClear}
              onClick={() => setFocus(null)}
            >
              <Icon name="x" />
            </button>
          </span>
        )}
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
              // Audit #126: the persist can reject — catch it and surface
              // the failure instead of an unhandled rejection.
              try {
                // Drop the saved positions first so the reload re-runs ELK.
                await setDiagramPositions(connId, db, null);
              } catch (e) {
                setError(String(e));
                return;
              }
              await loadGraph(db);
            })();
          }}
        >
          <Icon name="refresh" />
        </button>
        <button
          type="button"
          className="nv-icon-btn"
          title={t.diagram.fitView}
          aria-label={t.diagram.fitView}
          onClick={() => setFitNonce((n) => n + 1)}
        >
          <Icon name="fit" />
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
          nodes={displayNodes}
          edges={displayEdges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onNodeDragStop={() => {
            posRef.current = serializePositions(nodesRef.current);
            // Audit #127: the persist can reject — surface the failure
            // instead of leaving an unhandled rejection.
            setDiagramPositions(connId, db, posRef.current).catch((e) => {
              setError(String(e));
            });
          }}
          onNodeDoubleClick={(_event, node) => {
            // Stage D task 4: open the table's grid tab, like the tree's
            // double-click. The connection is already selected (the panel
            // renders inside it), but mirror the tree for safety.
            openTable(node);
          }}
          // Audit #90: keyboard parity for double-click — Enter on a focused
          // node card opens the table's grid tab. Buttons inside the card
          // (focus toggle) handle their own Enter click, so they are skipped.
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            const target = event.target as HTMLElement | null;
            if (target === null || target.closest("button") !== null) return;
            const wrapper = target.closest(".react-flow__node");
            const id = wrapper?.getAttribute("data-id") ?? null;
            if (id === null) return;
            const node = nodesRef.current.find((n) => n.id === id);
            if (node !== undefined) openTable(node);
          }}
          onEdgeClick={(_event, edge) => {
            setHlEdges((prev) => {
              const next = new Set(prev);
              if (next.has(edge.id)) next.delete(edge.id);
              else next.add(edge.id);
              return next;
            });
          }}
          onNodeMouseEnter={(_event, node) => setHoverNodeId(node.id)}
          onNodeMouseLeave={() => setHoverNodeId(null)}
          nodeTypes={nodeTypes}
          fitView
          /* 188-table schemas lay out thousands of px wide; the default
             minZoom 0.5 clamps fitView and shows only a corner of the graph.
             0.05 is the manual zoom-out floor — the auto-fit carries its own
             readability floor (FIT_MIN_ZOOM, see AutoFit). */
          minZoom={0.05}
          proOptions={{ hideAttribution: true }}
          nodesConnectable={false}
        >
          <Background />
          <Controls />
          <AutoFit
            token={`${displayNodes.map((n) => n.id).join("|")}#${fitNonce}`}
          />
        </ReactFlow>
        {!loading && error === null && graph !== null && graph.tables.length === 0 && (
          <div className="nv-dock-hint nv-diagram-empty">{t.diagram.empty}</div>
        )}
      </div>
    </div>
  );
}
