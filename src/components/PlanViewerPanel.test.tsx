// @vitest-environment jsdom
/**
 * Execution-plan viewer contract (src/components/PlanViewerPanel.tsx):
 *
 * - flattenPlan: pre-order rows with depth; cost share is per-root (the
 *   root's own cost is 100%), missing/non-positive root costs yield null.
 * - Component: empty/loading/error states render their hints; the tree shows
 *   operator + cost% + row estimates; clicking a row opens the details strip
 *   (node id, logical op, parallelism, inputs) and a second click closes it;
 *   estimates the engine did not report stay hidden.
 *
 * The plan store is seeded directly — no api call happens during render.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import PlanViewerPanel, { flattenPlan } from "./PlanViewerPanel";
import type { PlanNode } from "../api";
import { en as t } from "../i18n/en";
import { plans, resetPlans, type PlanState } from "../editor/planStore";

function node(partial: Partial<PlanNode> & { operator: string }): PlanNode {
  return {
    logical_op: null,
    cost: null,
    rows: null,
    node_id: null,
    parallel: null,
    children: [],
    ...partial,
  };
}

/** The batch-01 fixture: Nested Loops (parallel) over two children. */
const FIXTURE: PlanNode[] = [
  node({
    operator: "Nested Loops",
    logical_op: "Inner Join",
    cost: 0.0033649,
    rows: 996,
    node_id: "0",
    parallel: true,
    children: [
      node({
        operator: "Clustered Index Scan",
        logical_op: "Clustered Index Scan",
        cost: 0.003185,
        rows: 996,
        node_id: "1",
        parallel: false,
      }),
      node({ operator: "Key Lookup", cost: 0.0001, rows: 1, node_id: "2" }),
    ],
  }),
];

function seed(state: Partial<PlanState>): void {
  plans.replaceAll({
    byConnection: {
      c1: { loading: false, nodes: [], error: null, generation: 1, ...state },
    },
  });
}

beforeEach(() => {
  resetPlans();
});

afterEach(() => {
  cleanup();
  resetPlans();
});

describe("flattenPlan", () => {
  it("pre-orders with depth and per-root cost shares", () => {
    const rows = flattenPlan(FIXTURE);
    expect(rows.map((r) => r.node.operator)).toEqual([
      "Nested Loops",
      "Clustered Index Scan",
      "Key Lookup",
    ]);
    expect(rows.map((r) => r.depth)).toEqual([0, 1, 1]);
    // Root = 100%; children relative to the ROOT cost, rounded.
    expect(rows[0]!.costPct).toBe(100);
    expect(rows[1]!.costPct).toBe(95); // 0.003185 / 0.0033649
    expect(rows[2]!.costPct).toBe(3); // 0.0001 / 0.0033649
  });

  it("missing or zero root cost hides every share", () => {
    const rows = flattenPlan([
      node({ operator: "A", cost: null, children: [node({ operator: "B", cost: 5 })] }),
      node({ operator: "C", cost: 0 }),
    ]);
    expect(rows.map((r) => r.costPct)).toEqual([null, null, null]);
  });
});

describe("PlanViewerPanel", () => {
  it("shows the empty hint when no plan was requested", () => {
    seed({});
    render(<PlanViewerPanel connId="c1" />);
    expect(screen.getByText(t.plan.empty)).toBeTruthy();
  });

  it("shows the loading state while a request is in flight", () => {
    seed({ loading: true });
    render(<PlanViewerPanel connId="c1" />);
    expect(screen.getByText(t.plan.loading)).toBeTruthy();
  });

  it("shows the backend error", () => {
    seed({ error: "the server returned no execution plan for this script" });
    render(<PlanViewerPanel connId="c1" />);
    expect(
      screen.getByText("the server returned no execution plan for this script"),
    ).toBeTruthy();
  });

  it("renders the operator tree with cost shares and row estimates", () => {
    seed({ nodes: FIXTURE });
    render(<PlanViewerPanel connId="c1" />);
    expect(screen.getByText(t.plan.estimatedNote)).toBeTruthy();
    expect(screen.getByText("Nested Loops")).toBeTruthy();
    expect(screen.getByText("Clustered Index Scan")).toBeTruthy();
    expect(screen.getByText("Key Lookup")).toBeTruthy();
    expect(screen.getByText(t.plan.costOf(100))).toBeTruthy();
    // 996 rows appears on BOTH Nested Loops and its Clustered Index Scan.
    expect(screen.getAllByText(t.plan.rows("996"))).toHaveLength(2);
    // Key Lookup's own estimate renders.
    expect(screen.getByText(t.plan.rows("1"))).toBeTruthy();
  });

  it("clicking an operator opens the details strip; clicking again closes it", () => {
    seed({ nodes: FIXTURE });
    render(<PlanViewerPanel connId="c1" />);
    // Details strip absent before any click (an <aside> = role complementary).
    expect(screen.queryByRole("complementary", { name: t.plan.details })).toBeNull();
    // Target the tree row itself — the details header repeats the operator name.
    fireEvent.click(screen.getAllByRole("treeitem")[0]!);
    expect(screen.getByRole("complementary", { name: t.plan.details })).toBeTruthy();
    expect(screen.getByText("Inner Join")).toBeTruthy(); // logical op
    expect(screen.getByText("0")).toBeTruthy(); // node id
    expect(screen.getByText(t.plan.parallelYes)).toBeTruthy();
    expect(screen.getByText(t.plan.inputs(2))).toBeTruthy(); // inputs count
    // Second click on the same row closes the strip.
    fireEvent.click(screen.getAllByRole("treeitem")[0]!);
    expect(screen.queryByRole("complementary", { name: t.plan.details })).toBeNull();
  });

  it("reported estimates hide when the engine reported nothing", () => {
    seed({ nodes: [node({ operator: "Always" })] });
    render(<PlanViewerPanel connId="c1" />);
    expect(screen.getByText("Always")).toBeTruthy();
    // No "%" and no "rows" badge anywhere in the tree.
    expect(screen.queryByText(/%/)).toBeNull();
    expect(screen.queryByText(/rows/)).toBeNull();
  });
});
