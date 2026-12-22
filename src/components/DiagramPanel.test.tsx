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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import DiagramPanel, {
  buildFlow,
  decodeDbNodeId,
  edgeLabel,
} from "./DiagramPanel";
import type { DiagramEdge, DiagramGraph } from "../api";
import { en as t } from "../i18n/en";
import { mergeSettings } from "../state/settings";
import { store } from "../state/store";

const browseCatalog = vi.hoisted(() => vi.fn());
const diagramGraph = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({ browseCatalog, diagramGraph }));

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

beforeEach(() => {
  browseCatalog.mockReset();
  diagramGraph.mockReset();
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
    expect(select.value).toBe("master");
    cleanup();
    render(<DiagramPanel connId="c1" defaultDatabase="ghost" />);
    await waitFor(() => expect(browseCatalog).toHaveBeenCalled());
    const s2 = screen.getByLabelText(t.diagram.database) as HTMLSelectElement;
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
});