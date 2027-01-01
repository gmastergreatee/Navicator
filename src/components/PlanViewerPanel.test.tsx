// @vitest-environment jsdom
/**
 * Execution-plan viewer contract (src/components/PlanViewerPanel.tsx):
 *
 * - flattenPlan: pre-order rows with depth; cost share is per-root (the
 *   root's own cost is 100%), missing/non-positive root costs yield null.
 * - mergeLive (R2.2): live rows overlay plan rows by node id — numeric DMV
 *   ids match string plan ids; a node without an id never overlays; stats
 *   matching no node are ignored.
 * - Component: empty/loading/error states render their hints; the tree shows
 *   operator + cost% + row estimates; clicking a row opens the details strip
 *   (node id, logical op, parallelism, inputs) and a second click closes it;
 *   estimates the engine did not report stay hidden. Seeded live stats render
 *   the live badge; a failing poll shows the live-error note.
 *
 * The plan store is seeded directly — no api call happens during render,
 * except the live poll while a run is in flight (the real api's invoke
 * rejects in jsdom, which the error-note test exercises).
 */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import PlanViewerPanel, { flattenPlan, mergeLive } from "./PlanViewerPanel";
import type { PlanNode } from "../api";
import { en as t } from "../i18n/en";
import { plans, resetPlans, type PlanState } from "../editor/planStore";
import { resetRuns, runs } from "../editor/runs";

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
      c1: {
        loading: false,
        nodes: [],
        error: null,
        generation: 1,
        liveStats: [],
        liveError: null,
        livePoll: 0,
        ...state,
      },
    },
  });
}

beforeEach(() => {
  resetPlans();
  resetRuns();
});

afterEach(() => {
  cleanup();
  resetPlans();
  resetRuns();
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

describe("mergeLive", () => {
  it("matches numeric stat ids against string plan ids", () => {
    const rows = flattenPlan(FIXTURE); // ids "0", "1", "2"
    const merged = mergeLive(rows, [
      { node_id: 0, operator: "Nested Loops", row_count: 5 },
      { node_id: 2, operator: "Key Lookup", row_count: 9 },
    ]);
    expect(merged.map((r) => r.liveRows)).toEqual([5, null, 9]);
  });

  it("a node without an id never gets an overlay", () => {
    const rows = flattenPlan([node({ operator: "Anon", node_id: null })]);
    const merged = mergeLive(rows, [{ node_id: 0, operator: "Anon", row_count: 3 }]);
    expect(merged[0]!.liveRows).toBeNull();
  });

  it("stats that match no node are ignored", () => {
    const rows = flattenPlan(FIXTURE);
    const merged = mergeLive(rows, [{ node_id: 99, operator: "Ghost", row_count: 1 }]);
    expect(merged.every((r) => r.liveRows === null)).toBe(true);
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

  it("overlays live rows on the matching operator only", () => {
    seed({
      nodes: FIXTURE,
      liveStats: [{ node_id: 0, operator: "Nested Loops", row_count: 12345 }],
    });
    render(<PlanViewerPanel connId="c1" />);
    expect(screen.getByText(t.plan.liveRows("12,345"))).toBeTruthy();
    // Only the matched node carries the badge.
    expect(screen.getAllByText(t.plan.liveRows("12,345"))).toHaveLength(1);
  });

  it("the details strip shows the live count of the selected operator", () => {
    seed({
      nodes: FIXTURE,
      liveStats: [{ node_id: 2, operator: "Key Lookup", row_count: 77 }],
    });
    render(<PlanViewerPanel connId="c1" />);
    fireEvent.click(screen.getAllByRole("treeitem")[2]!); // Key Lookup row
    expect(screen.getByText(t.plan.liveRowsLabel)).toBeTruthy();
    expect(screen.getByText("77")).toBeTruthy();
  });

  it("a failing live poll shows the live-error note", async () => {
    seed({ nodes: FIXTURE });
    runs.patch("c1", { running: true });
    render(<PlanViewerPanel connId="c1" />);
    // The first poll's invoke rejects in jsdom; let it settle.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(screen.getByText(/Live stats unavailable/)).toBeTruthy();
  });
});
