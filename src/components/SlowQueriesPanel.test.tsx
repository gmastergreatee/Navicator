// @vitest-environment jsdom
/**
 * R2.10 contract (src/components/SlowQueriesPanel.tsx):
 *
 * - filterRows: case-insensitive substring across statement text and hash;
 *   empty query keeps all.
 * - shortStatement: flattens whitespace, caps at 80 chars with an ellipsis.
 * - Component: loads slowQueriesList on mount and renders the table (hash,
 *   execs, ms metrics, truncated statement); filter narrows client-side;
 *   empty state when the cache is empty; the Plan button fetches the cached
 *   plan, patches it into the plan store (generation bumped) and opens the
 *   plan viewer; a failed plan fetch or load surfaces the error.
 *
 * The api module is mocked (same pattern as SessionMonitorPanel.test.tsx);
 * the dock store is mocked so the drill-down assertions stay pure.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SlowQueriesPanel, { filterRows, shortStatement } from "./SlowQueriesPanel";
import type { PlanNode, SlowQueryRow } from "../api";
import { plans, resetPlans } from "../editor/planStore";
import { en as t } from "../i18n/en";

const slowQueriesList = vi.hoisted(() => vi.fn());
const slowQueriesPlan = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({
  slowQueriesList,
  slowQueriesPlan,
}));

const dockEnsure = vi.hoisted(() => vi.fn());
const dockActivate = vi.hoisted(() => vi.fn());
vi.mock("../dock/dockStore", () => ({
  dockEnsure,
  dockActivate,
}));

function row(overrides: Partial<SlowQueryRow> = {}): SlowQueryRow {
  return {
    query_hash: "0000000000abcdef", // 16-char lowercase hex (varbinary(8))
    execution_count: 3,
    total_elapsed_ms: 148,
    min_elapsed_ms: 49,
    max_elapsed_ms: 222,
    total_cpu_ms: 140,
    logical_reads: 2580,
    rows: 3,
    sql_text: "SELECT COUNT(*) FROM Attendance WHERE PersonId < 200000",
    ...overrides,
  };
}

function node(): PlanNode {
  return {
    operator: "Table Scan",
    logical_op: null,
    cost: 0.003,
    rows: 383805,
    node_id: "0",
    parallel: false,
    children: [],
  };
}

beforeEach(() => {
  resetPlans();
  slowQueriesList.mockResolvedValue([row()]);
  slowQueriesPlan.mockResolvedValue([node()]);
  dockEnsure.mockReset();
  dockActivate.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("filterRows", () => {
  it("empty query keeps all rows", () => {
    expect(filterRows([row()], "").length).toBe(1);
  });

  it("matches case-insensitively across statement text and hash", () => {
    const rows = [row(), row({ query_hash: "0000000042abcdef", sql_text: "WAITFOR DELAY '00:00:02'" })];
    expect(filterRows(rows, "attendance").length).toBe(1);
    expect(filterRows(rows, "waitfor").length).toBe(1);
    expect(filterRows(rows, "42abcdef").length).toBe(1);
    expect(filterRows(rows, "nosuchtext").length).toBe(0);
  });

  it("ignores a leading 0x so a copied displayed hash matches", () => {
    const rows = [row()];
    expect(filterRows(rows, "0x0000000000abcdef").length).toBe(1);
    expect(filterRows(rows, "0X0000000000ABCDEF").length).toBe(1);
    expect(filterRows(rows, "0xdeadbeef").length).toBe(0);
  });
});

describe("shortStatement", () => {
  it("keeps short single-line text as-is", () => {
    expect(shortStatement("SELECT 1")).toBe("SELECT 1");
  });

  it("flattens whitespace and caps at 80 chars with an ellipsis", () => {
    const long = "a".repeat(100);
    const out = shortStatement(long);
    expect(out.length).toBe(81); // 80 chars + ellipsis
    expect(out.endsWith("…")).toBe(true);
    expect(shortStatement("  SELECT\n  1  ")).toBe("SELECT 1");
  });
});

describe("SlowQueriesPanel component", () => {
  it("loads slow queries on mount and renders the table", async () => {
    render(<SlowQueriesPanel connId="c1" />);
    await waitFor(() => expect(slowQueriesList).toHaveBeenCalledWith("c1", 100));
    expect(screen.getByText("148")).toBeTruthy();
    expect(screen.getByText("2,580")).toBeTruthy();
    expect(screen.getByText("SELECT COUNT(*) FROM Attendance WHERE PersonId < 200000")).toBeTruthy();
    // The hash renders as a fixed-width hex string with the 0x prefix.
    expect(screen.getByText("0x0000000000abcdef")).toBeTruthy();
  });

  it("truncates a long statement in the cell", async () => {
    slowQueriesList.mockResolvedValue([row({ sql_text: "b".repeat(120) })]);
    render(<SlowQueriesPanel connId="c1" />);
    await waitFor(() => expect(slowQueriesList).toHaveBeenCalledTimes(1));
    const cell = screen.getByText(`${"b".repeat(80)}…`);
    expect(cell.getAttribute("title")).toBe("b".repeat(120));
  });

  it("filter narrows the loaded rows client-side", async () => {
    slowQueriesList.mockResolvedValue([
      row(),
      row({ query_hash: "0000000042abcdef", sql_text: "WAITFOR DELAY '00:00:02'" }),
    ]);
    render(<SlowQueriesPanel connId="c1" />);
    await waitFor(() => expect(slowQueriesList).toHaveBeenCalledTimes(1));
    const input = screen.getByLabelText(t.slowQueries.filter);
    fireEvent.change(input, { target: { value: "waitfor" } });
    await waitFor(() => expect(document.querySelectorAll(".nv-st-table tbody tr").length).toBe(1));
    expect(screen.getByText("WAITFOR DELAY '00:00:02'")).toBeTruthy();
  });

  it("issue #72: repeated hashes render one row per plan without key collisions", async () => {
    // The backend dedupes by hash, but the parser can still hand the panel
    // two rows with the same hash (e.g. malformed hashes degrading to the
    // zero hash). Both must render, React must not warn about duplicate
    // keys, and filtering must keep the right row.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    slowQueriesList.mockResolvedValue([
      row({ total_elapsed_ms: 500, sql_text: "SELECT A" }),
      row({ total_elapsed_ms: 100, sql_text: "SELECT B" }), // same hash
    ]);
    render(<SlowQueriesPanel connId="c1" />);
    await waitFor(() => expect(document.querySelectorAll(".nv-st-table tbody tr").length).toBe(2));
    expect(
      errors.mock.calls.some((call) => String(call[0]).includes("same key")),
      "no duplicate-key warning",
    ).toBe(false);
    const input = screen.getByLabelText(t.slowQueries.filter);
    fireEvent.change(input, { target: { value: "select b" } });
    await waitFor(() => expect(document.querySelectorAll(".nv-st-table tbody tr").length).toBe(1));
    expect(screen.getByText("SELECT B")).toBeTruthy();
    expect(screen.queryByText("SELECT A")).toBeNull();
  });

  it("shows the empty state when the plan cache is empty", async () => {
    slowQueriesList.mockResolvedValue([]);
    render(<SlowQueriesPanel connId="c1" />);
    await waitFor(() => expect(screen.getByText(t.slowQueries.noQueries)).toBeTruthy());
  });

  it("Plan fetches the cached plan, patches the plan store and opens the viewer", async () => {
    render(<SlowQueriesPanel connId="c1" />);
    await waitFor(() => expect(slowQueriesList).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText(t.slowQueries.plan));
    await waitFor(() => expect(slowQueriesPlan).toHaveBeenCalledWith("c1", "0000000000abcdef"));
    // The cached plan landed in the connection's plan slot…
    expect(plans.getState().byConnection.c1?.nodes).toEqual([node()]);
    // …and the plan viewer was surfaced.
    expect(dockEnsure).toHaveBeenCalledWith("main:planviewer", "planViewer", t.menu.executionPlan);
    expect(dockActivate).toHaveBeenCalledWith("main:planviewer");
  });

  it("a failed plan fetch surfaces the error and keeps the list", async () => {
    slowQueriesPlan.mockRejectedValueOnce("Msg 8115: plan handle evicted");
    render(<SlowQueriesPanel connId="c1" />);
    await waitFor(() => expect(slowQueriesList).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByText(t.slowQueries.plan));
    await waitFor(() =>
      expect(screen.getByText("Msg 8115: plan handle evicted")).toBeTruthy(),
    );
    expect(screen.getByText("148")).toBeTruthy();
    expect(dockEnsure).not.toHaveBeenCalled();
  });

  it("a failed load surfaces the error", async () => {
    slowQueriesList.mockRejectedValueOnce("Msg 1087: VIEW SERVER STATE permission");
    render(<SlowQueriesPanel connId="c1" />);
    await waitFor(() =>
      expect(screen.getByText("Msg 1087: VIEW SERVER STATE permission")).toBeTruthy(),
    );
  });
});
