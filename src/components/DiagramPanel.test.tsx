// @vitest-environment jsdom
/**
 * M6 Stage B contract (src/components/DiagramPanel.tsx):
 *
 * - decodeDbNodeId: percent-decoding of `db:<encoded>` tree ids (order:
 *   %3A first, then %25 — the Rust encode order), colon-free ids unchanged.
 * - edgeLabel: child→parent column pairs in constraint order, referential
 *   actions appended, engine name fallback when the catalog row has no
 *   columns, "?" for a missing paired column.
 * - buildFlow: pure graph→React Flow — one card node per table at a
 *   deterministic sorted grid position, one labeled edge per FK, edges with
 *   an endpoint outside the graph dropped (the Stage C acceptance surface
 *   without mounting React Flow).
 * - Component: DB picker defaults to the connection's database when present
 *   (else the first entry); cards render with PK/NOT NULL flags; the counts
 *   line and the edge label text reach the DOM; a failed graph load shows the
 *   error + Retry button and re-loads on click.
 *
 * The api module is mocked; React Flow renders for real (the DOMMatrix
 * shim in src/test/shims.ts covers its jsdom gap).
 */

import { cleanup, configure, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DiagramPanel, {
  buildFlow,
  decodeDbNodeId,
  edgeLabel,
  encodeSeg,
  FIT_MIN_ZOOM,
  focusSubgraph,
  highlightEndpoints,
  matchesQuery,
  tableNodeId,
  touchingEdges,
} from "./DiagramPanel";
import type { DiagramEdge, DiagramGraph, DiagramTable } from "../api";
import { en as t } from "../i18n/en";
import { mergeSettings } from "../state/settings";
import { store } from "../state/store";

const browseCatalog = vi.hoisted(() => vi.fn());
const diagramGraph = vi.hoisted(() => vi.fn());
const openGridTab = vi.hoisted(() => vi.fn());
const fitView = vi.hoisted(() => vi.fn(async () => true));
const flowProps = vi.hoisted(() => [] as Array<Record<string, unknown>>);
// Audit #126/#127: the store's diagram-position persist is spied so tests can
// make it reject; the default delegates to the real implementation.
const setDiagramPositions = vi.hoisted(() => vi.fn());
vi.mock("../state/store", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../state/store")>();
  setDiagramPositions.mockImplementation(
    (...a: unknown[]) => (mod.setDiagramPositions as (...x: unknown[]) => Promise<void>)(...a),
  );
  return { ...mod, setDiagramPositions: (...a: unknown[]) => setDiagramPositions(...a) };
});
vi.mock("../api", () => ({ browseCatalog, diagramGraph }));
vi.mock("../editor/workspace", () => ({ openGridTab }));
// Only the AutoFit helper consumes useReactFlow; everything else React Flow
// renders passes through untouched. ReactFlow is wrapped to record the props
// it receives (the minZoom regression test asserts on them).
vi.mock("@xyflow/react", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@xyflow/react")>();
  const React = await import("react");
  return {
    ...mod,
    useReactFlow: () => ({ fitView }),
    ReactFlow: (props: Record<string, unknown>) => {
      flowProps.push(props);
      return React.createElement(mod.ReactFlow as never, props as never);
    },
  };
});

// The Stage C ELK step makes the first React Flow mount slower; under a full
// suite's CPU contention the default 1s wait can flake. Be generous here.
configure({ asyncUtilTimeout: 5000 });

/** Two tables, one CASCADE FK — the smallest graph that exercises cards,
 *  labels and actions. */
function fixture(): DiagramGraph {
  return {
    tables: [
      {
        id: "dbo.customers",
        schema: "dbo",
        name: "customers",
        columns: [
          { name: "id", type_tag: "int", nullable: false, is_pk: true },
          { name: "name", type_tag: "nvarchar", nullable: true, is_pk: false },
        ],
      },
      {
        id: "dbo.orders",
        schema: "dbo",
        name: "orders",
        columns: [
          { name: "id", type_tag: "int", nullable: false, is_pk: true },
          { name: "customer_id", type_tag: "int", nullable: false, is_pk: false },
        ],
      },
    ],
    edges: [
      {
        id: "dbo.FK_orders_customers",
        name: "FK_orders_customers",
        from: "dbo.orders",
        to: "dbo.customers",
        from_cols: ["customer_id"],
        to_cols: ["id"],
        delete_action: "CASCADE",
        update_action: "",
      },
    ],
  };
}

const fk: DiagramEdge = fixture().edges[0] as DiagramEdge;

function ghostTable(): DiagramTable {
  return {
    id: "dbo.ghost",
    schema: "dbo",
    name: "ghost",
    columns: [{ name: "id", type_tag: "int", nullable: false, is_pk: true }],
  };
}

/** Audit #125: a distinct single-table graph for the stale-response test. */
function widgetFixture(): DiagramGraph {
  return {
    tables: [
      {
        id: "dbo.widgets",
        schema: "dbo",
        name: "widgets",
        columns: [{ name: "id", type_tag: "int", nullable: false, is_pk: true }],
      },
    ],
    edges: [],
  };
}

beforeEach(() => {
  browseCatalog.mockReset();
  diagramGraph.mockReset();
  openGridTab.mockReset();
  fitView.mockClear();
  setDiagramPositions.mockClear();
  browseCatalog.mockResolvedValue([
    { id: "db:TestDb", kind: "db", label: "TestDb" },
    { id: "db:master", kind: "db", label: "master" },
  ]);
  diagramGraph.mockResolvedValue(fixture());
});

afterEach(() => {
  cleanup();
  // The store singleton outlives tests — reset saved positions each time.
  store.set({ settings: mergeSettings({}) });
});

describe("decodeDbNodeId", () => {
  it("decodes plain and percent-encoded database names", () => {
    expect(decodeDbNodeId("db:TestDb")).toBe("TestDb");
    expect(decodeDbNodeId("db:my%3AdB")).toBe("my:dB");
    // %3A BEFORE %25 — the engine encodes "100%:" as "100%25%3A"; decoding
    // in the reverse order would corrupt it.
    expect(decodeDbNodeId("db:100%25%3A")).toBe("100%:");
    // Colon-free ids pass through untouched.
    expect(decodeDbNodeId("nocolon")).toBe("nocolon");
  });
});

describe("tableNodeId / encodeSeg (Stage D click-through)", () => {
  it("encodes segments with the Rust codec order (% then :)", () => {
    expect(encodeSeg("dbo")).toBe("dbo");
    expect(encodeSeg("a:b")).toBe("a%3Ab");
    expect(encodeSeg("100%")).toBe("100%25");
    expect(encodeSeg("a%b:c")).toBe("a%25b%3Ac");
  });

  it("builds the tree node id of a diagram table", () => {
    expect(tableNodeId("TestDb", fixture().tables[0] as DiagramTable)).toBe(
      "table:TestDb:dbo:customers",
    );
    expect(
      tableNodeId("my:db", {
        id: "s.t",
        schema: "s:t",
        name: "a%b",
        columns: [],
      }),
    ).toBe("table:my%3Adb:s%3At:a%25b");
  });
});

describe("matchesQuery (Stage D search)", () => {
  const customers = fixture().tables[0] as DiagramTable;

  it("empty query matches everything", () => {
    expect(matchesQuery(customers, "")).toBe(true);
    expect(matchesQuery(customers, "   ")).toBe(true);
  });

  it("matches schema.name case-insensitively", () => {
    expect(matchesQuery(customers, "CUSTOMERS")).toBe(true);
    expect(matchesQuery(customers, "dbo.")).toBe(true);
    expect(matchesQuery(customers, "orders")).toBe(false);
  });

  it("matches any column name", () => {
    expect(matchesQuery(customers, "name")).toBe(true);
    expect(matchesQuery(customers, "zzz")).toBe(false);
  });
});

describe("focusSubgraph (Stage D focus mode)", () => {
  it("1 hop keeps the center and its FK neighbor plus their edges", () => {
    const g = fixture();
    g.tables.push(ghostTable());
    const sub = focusSubgraph(g, "dbo.orders", 1);
    expect(sub.tables.map((tb) => tb.id).sort()).toEqual(["dbo.customers", "dbo.orders"]);
    expect(sub.edges).toHaveLength(1);
  });

  it("hops grow the neighborhood; edges need both endpoints inside", () => {
    const g = fixture();
    // Chain: orders -> customers -> bridge -> deep. Each hop adds one table.
    g.tables.push(
      { ...ghostTable(), id: "dbo.bridge", name: "bridge" },
      {
        id: "dbo.deep",
        schema: "dbo",
        name: "deep",
        columns: [{ name: "id", type_tag: "int", nullable: false, is_pk: true }],
      },
    );
    g.edges.push(
      { ...fk, id: "dbo.FK2", from: "dbo.bridge", to: "dbo.customers", from_cols: [], to_cols: [] },
      { ...fk, id: "dbo.FK3", from: "dbo.deep", to: "dbo.bridge", from_cols: [], to_cols: [] },
    );
    expect(focusSubgraph(g, "dbo.orders", 1).tables).toHaveLength(2);
    expect(focusSubgraph(g, "dbo.orders", 2).tables).toHaveLength(3);
    expect(focusSubgraph(g, "dbo.orders", 3).tables).toHaveLength(4);
    // 2 hops: the deep<->bridge edge is half-outside, so only 2 edges remain.
    expect(focusSubgraph(g, "dbo.orders", 2).edges).toHaveLength(2);
  });

  it("an unknown center or hop count < 1 gives the empty subgraph", () => {
    const g = fixture();
    expect(focusSubgraph(g, "dbo.nope", 1).tables).toEqual([]);
    expect(focusSubgraph(g, "dbo.orders", 0).tables).toEqual([]);
  });
});

describe("highlightEndpoints (Stage D edge highlight)", () => {
  it("returns the endpoints of highlighted edges only", () => {
    const { edges } = buildFlow(fixture());
    expect(highlightEndpoints(edges, new Set(["dbo.FK_orders_customers"]))).toEqual(
      new Set(["dbo.orders", "dbo.customers"]),
    );
    expect(highlightEndpoints(edges, new Set())).toEqual(new Set());
    expect(highlightEndpoints(edges, new Set(["missing"]))).toEqual(new Set());
  });
});

describe("touchingEdges (I-7 card-hover highlight)", () => {
  it("returns the edge ids touching the given card", () => {
    const { edges } = buildFlow(fixture());
    expect([...touchingEdges(edges, "dbo.orders")]).toEqual(["dbo.FK_orders_customers"]);
    // Undirected: the target side touches it too.
    expect([...touchingEdges(edges, "dbo.customers")]).toEqual(["dbo.FK_orders_customers"]);
    expect(touchingEdges(edges, "dbo.gone").size).toBe(0);
    expect(touchingEdges([], "dbo.orders").size).toBe(0);
  });
});

describe("edgeLabel", () => {
  it("labels the child→parent column pair with its actions", () => {
    expect(edgeLabel(fk)).toBe("customer_id → id (DELETE CASCADE)");
  });

  it("joins composite pairs in constraint order and appends both actions", () => {
    const multi: DiagramEdge = {
      ...fk,
      from_cols: ["a", "b"],
      to_cols: ["x", "y"],
      delete_action: "CASCADE",
      update_action: "SET NULL",
    };
    expect(edgeLabel(multi)).toBe("a → x, b → y (DELETE CASCADE, UPDATE SET NULL)");
  });

  it("falls back to the constraint name when no columns are reported", () => {
    expect(edgeLabel({ ...fk, from_cols: [], to_cols: [] })).toBe(
      "FK_orders_customers (DELETE CASCADE)",
    );
  });

  it("marks a missing paired column with ?", () => {
    expect(edgeLabel({ ...fk, to_cols: [] })).toBe("customer_id → ? (DELETE CASCADE)");
  });
});

describe("buildFlow", () => {
  it("places one deterministic card per table and one labeled edge per FK", () => {
    const { nodes, edges } = buildFlow(fixture());
    expect(nodes).toHaveLength(2);
    // Sorted by schema, name: customers before orders; grid cell 0 and 1.
    expect(nodes[0]?.id).toBe("dbo.customers");
    expect(nodes[1]?.id).toBe("dbo.orders");
    expect(nodes[0]?.position).toEqual({ x: 0, y: 0 });
    expect(nodes[1]?.position.x).toBeGreaterThan(0);
    expect(nodes[0]?.type).toBe("tableCard");
    expect(edges).toHaveLength(1);
    expect(edges[0]).toMatchObject({
      id: "dbo.FK_orders_customers",
      source: "dbo.orders",
      target: "dbo.customers",
      label: "customer_id → id (DELETE CASCADE)",
    });
  });

  it("drops edges whose endpoint is not a table card", () => {
    const g = fixture();
    g.edges.push({ ...fk, id: "dbo.orphan", from: "dbo.gone", to: "dbo.customers" });
    const { edges } = buildFlow(g);
    expect(edges).toHaveLength(1);
  });

  it("renders an empty graph as empty flow", () => {
    const { nodes, edges } = buildFlow({ tables: [], edges: [] });
    expect(nodes).toEqual([]);
    expect(edges).toEqual([]);
  });
});

describe("DiagramPanel", () => {
  it("renders cards, the counts line and the edge label", async () => {
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    expect(await screen.findByText("customers")).toBeTruthy();
    expect(screen.getByText("orders")).toBeTruthy();
    // Column rows with flags: both tables have a PK column; only
    // orders.customer_id is NOT NULL without being a key.
    expect(screen.getAllByText(t.diagram.pk)).toHaveLength(2);
    expect(screen.getAllByText(t.diagram.notNull)).toHaveLength(1);
    // Counts summary. Edge LABEL text is asserted in the pure buildFlow
    // tests above — jsdom gives nodes 0×0 dimensions, so React Flow never
    // renders the edge paths/labels itself; the container is all it commits.
    expect(
      screen.getByText(
        t.diagram.counts.replace("{tables}", "2").replace("{relations}", "1"),
      ),
    ).toBeTruthy();
    expect(document.querySelector(".react-flow__edges")).toBeTruthy();
    expect(diagramGraph).toHaveBeenCalledWith("c1", "TestDb");
  });

  it("prefers the connection's configured database, else the first entry", async () => {
    render(<DiagramPanel connId="c1" defaultDatabase="master" />);
    await waitFor(() => expect(browseCatalog).toHaveBeenCalled());
    const select = screen.getByLabelText(t.diagram.database) as HTMLSelectElement;
    // Wait for the options commit, not just the catalog call — under
    // full-suite CPU load the call fires before React renders the list.
    await waitFor(() => expect(select.options.length).toBeGreaterThan(0));
    expect(select.value).toBe("master");
    cleanup();
    render(<DiagramPanel connId="c1" defaultDatabase="ghost" />);
    await waitFor(() => expect(browseCatalog).toHaveBeenCalled());
    const s2 = screen.getByLabelText(t.diagram.database) as HTMLSelectElement;
    await waitFor(() => expect(s2.options.length).toBeGreaterThan(0));
    expect(s2.value).toBe("TestDb");
  });

  it("shows the error and Retry, and re-loads on click", async () => {
    diagramGraph.mockRejectedValue(new Error("boom"));
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    expect(await screen.findByText(/boom/)).toBeTruthy();
    expect(screen.getByText(t.diagram.retry)).toBeTruthy();
    diagramGraph.mockResolvedValue(fixture());
    fireEvent.click(screen.getByText(t.diagram.retry));
    expect(await screen.findByText("customers")).toBeTruthy();
    expect(diagramGraph).toHaveBeenCalledTimes(2);
  });

  it("switching the picker re-loads the graph", async () => {
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("customers");
    const select = screen.getByLabelText(t.diagram.database) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "master" } });
    await waitFor(() => expect(diagramGraph).toHaveBeenCalledWith("c1", "master"));
  });

  it("audit #125: a stale load response cannot overwrite a newer database's graph", async () => {
    // No initializer: TS must not narrow this to `null` at the use site —
    // the mock assigns it synchronously when the TestDb load starts.
    let resolveTestDb: ((g: DiagramGraph) => void) | undefined;
    diagramGraph.mockImplementation((_conn: string, database: string) =>
      database === "TestDb"
        ? new Promise<DiagramGraph>((res) => {
            resolveTestDb = res;
          })
        : Promise.resolve(widgetFixture()),
    );
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    const select = screen.getByLabelText(t.diagram.database) as HTMLSelectElement;
    await waitFor(() => expect(select.options.length).toBeGreaterThan(0));
    // Switch while the TestDb load is still in flight; master resolves first.
    fireEvent.change(select, { target: { value: "master" } });
    expect(await screen.findByText("widgets")).toBeTruthy();
    // The stale TestDb response lands late — the guard must discard it.
    resolveTestDb?.(fixture());
    await waitFor(() => expect(screen.queryByText("customers")).toBeNull());
    expect(screen.getByText("widgets")).toBeTruthy();
  });

  it("audit #126: a failing layout-reset persist surfaces the error and skips the reload", async () => {
    setDiagramPositions.mockRejectedValueOnce(new Error("reset boom"));
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("customers");
    fireEvent.click(screen.getByLabelText(t.diagram.resetLayout));
    expect(await screen.findByText(/reset boom/)).toBeTruthy();
    // The reload never ran — the graph stays as it was.
    expect(diagramGraph).toHaveBeenCalledTimes(1);
    expect(screen.getByText("customers")).toBeTruthy();
  });

  it("audit #127: a failing drag-position persist surfaces the error", async () => {
    setDiagramPositions.mockRejectedValueOnce(new Error("persist boom"));
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("customers");
    const last = [...flowProps].reverse().find((p) => typeof p.onNodeDragStop === "function");
    expect(last).toBeTruthy();
    (last!.onNodeDragStop as () => void)();
    expect(await screen.findByText(/persist boom/)).toBeTruthy();
  });

  it("applies saved positions over the auto-layout (M6 Stage C)", async () => {
    store.set({
      settings: mergeSettings({
        diagramPositions: {
          [JSON.stringify(["c1", "TestDb"])]: JSON.stringify({
            "dbo.customers": { x: 777, y: 333 },
          }),
        },
      }),
    });
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    const card = await screen.findByText("customers");
    // React Flow positions nodes via a translate transform on the card.
    await waitFor(() => {
      const wrapper = card.closest(".nv-diagram-card")?.parentElement;
      expect(wrapper?.style.transform).toContain("translate(777px, 333px)");
    });
    // The untouched table keeps its auto-layout position (not the saved one).
    const orders = screen.getByText("orders").closest(".nv-diagram-card")
      ?.parentElement;
    expect(orders?.style.transform).not.toContain("translate(777px, 333px)");
  });

  it("Reset layout drops the saved positions and re-loads (M6 Stage C)", async () => {
    store.set({
      settings: mergeSettings({
        diagramPositions: {
          [JSON.stringify(["c1", "TestDb"])]: '{"dbo.customers":{"x":1,"y":1}}',
        },
      }),
    });
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("customers");
    fireEvent.click(screen.getByLabelText(t.diagram.resetLayout));
    await waitFor(() => expect(diagramGraph).toHaveBeenCalledTimes(2));
    expect(
      store.getState().settings.diagramPositions[JSON.stringify(["c1", "TestDb"])],
    ).toBeUndefined();
  });

  it("search dims non-matching tables (M6 Stage D)", async () => {
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("customers");
    fireEvent.change(screen.getByLabelText(t.diagram.search), {
      target: { value: "orders" },
    });
    const customersCard = screen
      .getByText("customers")
      .closest(".nv-diagram-card");
    const ordersCard = screen.getByText("orders").closest(".nv-diagram-card");
    expect(customersCard?.className).toContain("is-dim");
    expect(ordersCard?.className).not.toContain("is-dim");
  });

  it("double-click opens the table grid tab (M6 Stage D)", async () => {
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("customers");
    fireEvent.doubleClick(screen.getByText("customers"));
    expect(openGridTab).toHaveBeenCalledWith("c1", "table:TestDb:dbo:customers", "dbo.customers");
  });

  it("focus mode narrows to the N-hop neighborhood and clears (M6 Stage D)", async () => {
    const g = fixture();
    g.tables.push(ghostTable());
    diagramGraph.mockResolvedValue(g);
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("ghost");
    // Focus on orders (1 hop): customers stays (FK neighbor), ghost drops.
    // Sorted cards are [customers, ghost, orders] — orders' button is index 2.
    fireEvent.click(screen.getAllByLabelText(t.diagram.focusOn)[2] as HTMLElement);
    await waitFor(() => expect(screen.queryByText("ghost")).toBeNull());
    expect(screen.getByText("customers")).toBeTruthy();
    // The focus bar shows the center; clear restores everything.
    expect(screen.getByText("dbo.orders")).toBeTruthy();
    fireEvent.click(screen.getByLabelText(t.diagram.focusClear));
    await waitFor(() => expect(screen.getByText("ghost")).toBeTruthy());
  });

  // Audit #160: the highlight/hover reset on graph/focus changes moved to the
  // render-time pattern. Pinned: an edge-click highlight is cleared when the
  // focus changes, and the narrowed graph is applied in the same render.
  it("focus change clears the edge highlight (audit #160)", async () => {
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("customers");
    const last = [...flowProps].reverse().find((p) => typeof p.onEdgeClick === "function");
    expect(last).toBeTruthy();
    act(() => {
      (last!.onEdgeClick as (e: unknown, edge: { id: string }) => void)(
        new MouseEvent("click"),
        fk,
      );
    });
    const customersCard = screen.getByText("customers").closest(".nv-diagram-card");
    const ordersCard = screen.getByText("orders").closest(".nv-diagram-card");
    expect(customersCard?.className).toContain("is-highlighted");
    expect(ordersCard?.className).toContain("is-highlighted");
    // Sorted cards are [customers, orders] — orders' focus button is index 1.
    fireEvent.click(screen.getAllByLabelText(t.diagram.focusOn)[1] as HTMLElement);
    await waitFor(() =>
      expect(
        screen.getByText("customers").closest(".nv-diagram-card")?.className,
      ).not.toContain("is-highlighted"),
    );
  });

  it("the hops selector widens the focus neighborhood (M6 Stage D)", async () => {
    const g = fixture();
    // Chain: orders -> customers -> bridge. 2 hops must reveal bridge.
    g.tables.push({ ...ghostTable(), id: "dbo.bridge", name: "bridge" });
    g.edges.push({
      ...fk,
      id: "dbo.FK2",
      from: "dbo.bridge",
      to: "dbo.customers",
      from_cols: [],
      to_cols: [],
    });
    diagramGraph.mockResolvedValue(g);
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("bridge");
    // Focus on orders (index 2 of [bridge, customers, orders]... sorted: bridge,
    // customers, orders) then widen to 2 hops — bridge must reappear.
    fireEvent.click(screen.getAllByLabelText(t.diagram.focusOn)[2] as HTMLElement);
    expect(screen.queryByText("bridge")).toBeNull();
    fireEvent.change(screen.getByLabelText(t.diagram.focusHops), {
      target: { value: "2" },
    });
    await waitFor(() => expect(screen.getByText("bridge")).toBeTruthy());
  });

  it("cards carry source and target handles (regression: RF error #008)", async () => {
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("customers");
    // FK edges have no handle ids, so every card must expose the default
    // source+target pair or React Flow drops the edge entirely.
    for (const name of ["customers", "orders"]) {
      const card = screen.getByText(name).closest(".nv-diagram-card");
      expect(card?.querySelectorAll(".react-flow__handle")).toHaveLength(2);
    }
  });

  it("fits the view after the async load, never re-fits on search (regression)", async () => {
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("customers");
    await waitFor(() => expect(fitView).toHaveBeenCalled());
    // The auto-fit carries the readability floor: a 188-table schema must not
    // fit down to the store's 0.05 minZoom (cards become blobs).
    expect(fitView).toHaveBeenCalledWith({ padding: 0.15, minZoom: FIT_MIN_ZOOM });
    const callsAfterLoad = fitView.mock.calls.length;
    // Search dimming keeps the node ids stable — the fit token must not change.
    fireEvent.change(screen.getByLabelText(t.diagram.search), {
      target: { value: "orders" },
    });
    expect(fitView.mock.calls.length).toBe(callsAfterLoad);
  });

  it("ReactFlow keeps a low store minZoom for manual zoom-out (regression)", async () => {
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("customers");
    // The store floor stays at 0.05 so the user can always zoom out to see a
    // 188-table layout whole; the auto-fit floor (FIT_MIN_ZOOM) is separate.
    const last = flowProps[flowProps.length - 1];
    expect(last?.minZoom).toBeLessThanOrEqual(0.1);
    expect(last?.minZoom).toBeLessThan(FIT_MIN_ZOOM);
  });

  it("every card carries an accessible name (audit #90)", () => {
    const { nodes } = buildFlow(fixture());
    expect(nodes[0]?.ariaLabel).toBe(t.diagram.nodeAria("dbo.customers", 2));
    expect(nodes[1]?.ariaLabel).toBe(t.diagram.nodeAria("dbo.orders", 2));
    // Names differ per card — a screen reader can tell them apart.
    expect(nodes[0]?.ariaLabel).not.toBe(nodes[1]?.ariaLabel);
    // Even a column-less table gets a sane name.
    const [bare] = buildFlow({
      tables: [{ id: "s.t", schema: "s", name: "t", columns: [] }],
      edges: [],
    }).nodes;
    expect(bare?.ariaLabel).toBe(t.diagram.nodeAria("s.t", 0));
  });

  it("Enter on a focused card opens its grid tab; buttons are excluded (audit #90)", async () => {
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("customers");
    // Enter on the card body (not a button) = keyboard double-click.
    const card = screen.getByText("customers").closest(".nv-diagram-card");
    fireEvent.keyDown(card as HTMLElement, { key: "Enter" });
    expect(openGridTab).toHaveBeenCalledWith(
      "c1",
      "table:TestDb:dbo:customers",
      "dbo.customers",
    );
    openGridTab.mockClear();
    // Enter on the focus button belongs to the button — no grid tab.
    const focusBtn = screen.getAllByLabelText(t.diagram.focusOn)[0] as HTMLElement;
    fireEvent.keyDown(focusBtn, { key: "Enter" });
    expect(openGridTab).not.toHaveBeenCalled();
    // Other keys are inert.
    fireEvent.keyDown(card as HTMLElement, { key: "Escape" });
    expect(openGridTab).not.toHaveBeenCalled();
  });

  it("the canvas key handler ignores non-node and unknown targets (audit #90)", async () => {
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("customers");
    const onKeyDown = flowProps[flowProps.length - 1]?.onKeyDown as
      | ((ev: { key: string; target: HTMLElement }) => void)
      | undefined;
    expect(onKeyDown).toBeTypeOf("function");
    const fake = (target: HTMLElement | null) =>
      onKeyDown?.({ key: "Enter", target: target as HTMLElement });
    // A target outside any node wrapper: no open.
    fake(document.createElement("div"));
    // A wrapper whose id matches no table: no open. The fake closest() is
    // selector-aware so the button guard (closest "button") still sees null.
    const orphan = document.createElement("div");
    orphan.closest = ((sel: string) =>
      sel === ".react-flow__node" ? ({ getAttribute: () => "dbo.gone" } as never) : null) as never;
    fake(orphan);
    expect(openGridTab).not.toHaveBeenCalled();
  });

  it("the Fit button re-fits the view on demand (I-7)", async () => {
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("customers");
    await waitFor(() => expect(fitView).toHaveBeenCalled());
    const calls = fitView.mock.calls.length;
    fireEvent.click(screen.getByLabelText(t.diagram.fitView));
    expect(fitView.mock.calls.length).toBe(calls + 1);
  });

  it("hovering a card accent-highlights its FK edges and clears on leave (I-7)", async () => {
    const g = fixture();
    g.tables.push(ghostTable());
    diagramGraph.mockResolvedValue(g);
    render(<DiagramPanel connId="c1" defaultDatabase="TestDb" />);
    await screen.findByText("customers");
    const edgeStroke = (id: string): unknown => {
      const last = flowProps[flowProps.length - 1];
      const edge = (last?.edges as Array<Record<string, unknown>>)?.find(
        (e) => e.id === id,
      );
      return (edge?.style as Record<string, unknown> | undefined)?.stroke;
    };
    const last = flowProps[flowProps.length - 1];
    const enter = last?.onNodeMouseEnter as
      | ((ev: MouseEvent, node: { id: string }) => void)
      | undefined;
    const leave = last?.onNodeMouseLeave as
      | ((ev: MouseEvent, node: { id: string }) => void)
      | undefined;
    expect(enter).toBeTypeOf("function");
    expect(leave).toBeTypeOf("function");
    // A card with no edges highlights nothing.
    enter?.(new MouseEvent("mouseenter"), { id: "dbo.ghost" });
    await waitFor(() =>
      expect(edgeStroke("dbo.FK_orders_customers")).toBeUndefined(),
    );
    // Hovering orders accent-highlights its FK edge.
    enter?.(new MouseEvent("mouseenter"), { id: "dbo.orders" });
    await waitFor(() =>
      expect(edgeStroke("dbo.FK_orders_customers")).toContain("--nv-accent"),
    );
    // Leaving the card clears the highlight again.
    leave?.(new MouseEvent("mouseleave"), { id: "dbo.orders" });
    await waitFor(() =>
      expect(edgeStroke("dbo.FK_orders_customers")).toBeUndefined(),
    );
  });
});
