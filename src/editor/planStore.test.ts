/**
 * Plan request store contract (src/editor/planStore.ts): requestPlan marks
 * loading, stores the parsed forest on success, the error string on failure,
 * and a superseding request drops the stale completion on the floor
 * (generation guard — the same contract runScript enforces for runs).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const executionPlanMock = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({
  executionPlan: (...a: unknown[]) => executionPlanMock(...a),
}));

import type { PlanNode } from "../api";
import { planStateFor, requestPlan, resetPlans } from "./planStore";

function node(operator: string): PlanNode {
  return {
    operator,
    logical_op: null,
    cost: 1.0,
    rows: 10,
    node_id: "0",
    parallel: null,
    children: [],
  };
}

beforeEach(() => {
  resetPlans();
  executionPlanMock.mockReset();
});

describe("requestPlan", () => {
  it("marks loading, then stores the forest on success", async () => {
    let release: (() => void) | null = null;
    executionPlanMock.mockImplementation(
      () =>
        new Promise<PlanNode[]>((resolve) => {
          release = () => resolve([node("Nested Loops")]);
        }),
    );
    const inflight = requestPlan("c1", "SELECT 1", null);
    expect(planStateFor("c1").loading).toBe(true);
    expect(planStateFor("c1").nodes).toEqual([]);
    release!();
    await inflight;
    const st = planStateFor("c1");
    expect(st.loading).toBe(false);
    expect(st.error).toBeNull();
    expect(st.nodes).toHaveLength(1);
    expect(st.nodes[0]!.operator).toBe("Nested Loops");
    // The backend call carries the editor script + the connection's db.
    expect(executionPlanMock).toHaveBeenCalledWith("c1", "SELECT 1", null);
  });

  it("stores the backend error string and clears nodes", async () => {
    executionPlanMock.mockRejectedValue(new Error("the server returned no execution plan"));
    await requestPlan("c1", "SELECT 1", "master");
    const st = planStateFor("c1");
    expect(st.loading).toBe(false);
    expect(st.nodes).toEqual([]);
    expect(st.error).toBe("the server returned no execution plan");
    expect(executionPlanMock).toHaveBeenCalledWith("c1", "SELECT 1", "master");
  });

  it("a superseding request drops the stale completion", async () => {
    const resolvers: Array<(v: PlanNode[]) => void> = [];
    executionPlanMock.mockImplementation(
      () =>
        new Promise<PlanNode[]>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const first = requestPlan("c1", "SELECT 1", null);
    const second = requestPlan("c1", "SELECT 2", null);
    // Resolve the STALE (first) request last — it must not overwrite.
    resolvers[1]!([node("second-wins")]);
    await second;
    resolvers[0]!([node("stale-loses")]);
    await first;
    const st = planStateFor("c1");
    expect(st.nodes).toHaveLength(1);
    expect(st.nodes[0]!.operator).toBe("second-wins");
    expect(st.loading).toBe(false);
  });

  it("connections never cross wires", async () => {
    executionPlanMock.mockResolvedValue([node("Compute Scalar")]);
    await Promise.all([requestPlan("c1", "SELECT 1", null), requestPlan("c2", "SELECT 2", null)]);
    expect(planStateFor("c1").nodes).toHaveLength(1);
    expect(planStateFor("c2").nodes).toHaveLength(1);
    expect(planStateFor("c3").nodes).toEqual([]);
    expect(planStateFor("c3").loading).toBe(false);
  });
});
