/**
 * Plan request store contract (src/editor/planStore.ts): requestPlan marks
 * loading, stores the parsed forest on success, the error string on failure,
 * and a superseding request drops the stale completion on the floor
 * (generation guard — the same contract runScript enforces for runs).
 *
 * R2.2 adds pollLive: the live-stats tick stores its rows on success, lands
 * the error string on failure, and a superseding tick drops the stale
 * completion on the floor (the same generation guard, per connection).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const executionPlanMock = vi.hoisted(() => vi.fn());
const liveStatsMock = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({
  executionPlan: (...a: unknown[]) => executionPlanMock(...a),
  liveStats: (...a: unknown[]) => liveStatsMock(...a),
}));

import type { LiveNodeStat, PlanNode } from "../api";
import { planStateFor, pollLive, requestPlan, resetPlans } from "./planStore";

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
  liveStatsMock.mockReset();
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

describe("pollLive", () => {
  it("stores the live rows on success", async () => {
    const stats: LiveNodeStat[] = [
      { node_id: 0, operator: "Nested Loops", row_count: 42 },
      { node_id: 1, operator: "Table Scan", row_count: 7 },
    ];
    liveStatsMock.mockResolvedValue(stats);
    await pollLive("c1");
    const st = planStateFor("c1");
    expect(st.liveStats).toEqual(stats);
    expect(st.liveError).toBeNull();
    expect(liveStatsMock).toHaveBeenCalledWith("c1");
  });

  it("lands the backend error and clears the overlay", async () => {
    liveStatsMock.mockResolvedValue([{ node_id: 0, operator: "X", row_count: 1 }]);
    await pollLive("c1");
    expect(planStateFor("c1").liveStats).toHaveLength(1);
    liveStatsMock.mockRejectedValue(new Error("VIEW SERVER STATE permission denied"));
    await pollLive("c1");
    const st = planStateFor("c1");
    expect(st.liveStats).toEqual([]);
    expect(st.liveError).toBe("VIEW SERVER STATE permission denied");
  });

  it("a superseding tick drops the stale completion", async () => {
    const resolvers: Array<(v: LiveNodeStat[]) => void> = [];
    liveStatsMock.mockImplementation(
      () =>
        new Promise<LiveNodeStat[]>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const first = pollLive("c1");
    const second = pollLive("c1");
    // Resolve the STALE (first) tick last — it must not overwrite.
    resolvers[1]!([{ node_id: 0, operator: "second-wins", row_count: 2 }]);
    await second;
    resolvers[0]!([{ node_id: 0, operator: "stale-loses", row_count: 9 }]);
    await first;
    const st = planStateFor("c1");
    expect(st.liveStats).toHaveLength(1);
    expect(st.liveStats[0]!.operator).toBe("second-wins");
  });

  it("connections never cross wires", async () => {
    liveStatsMock.mockImplementation(async (id: string) => [
      { node_id: 0, operator: `op-${id}`, row_count: 1 },
    ]);
    await Promise.all([pollLive("c1"), pollLive("c2")]);
    expect(planStateFor("c1").liveStats[0]!.operator).toBe("op-c1");
    expect(planStateFor("c2").liveStats[0]!.operator).toBe("op-c2");
    expect(planStateFor("c3").liveStats).toEqual([]);
  });
});
