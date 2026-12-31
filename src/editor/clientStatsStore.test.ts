/**
 * Client-statistics request store contract (src/editor/clientStatsStore.ts):
 * requestClientStats marks loading and stores the parsed output on success,
 * the backend error string on failure (clearing previous stats), a
 * superseding request drops the stale completion (generation guard — the
 * same contract planStore/runScript enforce), connections never cross wires,
 * and clearClientStats wipes the stored output/error without blocking a
 * later request.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const clientStatisticsMock = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({
  clientStatistics: (...a: unknown[]) => clientStatisticsMock(...a),
}));

import type { ClientStats } from "../api";
import {
  clearClientStats,
  clientStatsFor,
  requestClientStats,
  resetClientStats,
} from "./clientStatsStore";

function stats(msgs: string[]): ClientStats {
  return { messages: msgs, io: [], times: [] };
}

beforeEach(() => {
  resetClientStats();
  clientStatisticsMock.mockReset();
});

describe("requestClientStats", () => {
  it("marks loading, then stores the parsed output on success", async () => {
    let release: (() => void) | null = null;
    clientStatisticsMock.mockImplementation(
      () =>
        new Promise<ClientStats>((resolve) => {
          release = () =>
            resolve(stats(["Table 't'. Scan count 1, logical reads 3, physical reads 0."]));
        }),
    );
    const inflight = requestClientStats("c1", "SELECT 1", null);
    expect(clientStatsFor("c1").loading).toBe(true);
    expect(clientStatsFor("c1").stats).toBeNull();
    release!();
    await inflight;
    const st = clientStatsFor("c1");
    expect(st.loading).toBe(false);
    expect(st.error).toBeNull();
    expect(st.stats?.messages).toHaveLength(1);
    // The backend call carries the editor script + the connection's db.
    expect(clientStatisticsMock).toHaveBeenCalledWith("c1", "SELECT 1", null);
  });

  it("stores the backend error string and clears previous stats", async () => {
    clientStatisticsMock.mockResolvedValue(stats(["first"]));
    await requestClientStats("c1", "SELECT 1", null);
    expect(clientStatsFor("c1").stats?.messages).toEqual(["first"]);
    clientStatisticsMock.mockRejectedValue(new Error("connection lost"));
    await requestClientStats("c1", "SELECT 2", null);
    const st = clientStatsFor("c1");
    expect(st.loading).toBe(false);
    expect(st.stats).toBeNull();
    expect(st.error).toBe("connection lost");
    expect(clientStatisticsMock).toHaveBeenLastCalledWith("c1", "SELECT 2", null);
  });

  it("a superseding request drops the stale completion", async () => {
    const resolvers: Array<(v: ClientStats) => void> = [];
    clientStatisticsMock.mockImplementation(
      () =>
        new Promise<ClientStats>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    const first = requestClientStats("c1", "SELECT 1", null);
    const second = requestClientStats("c1", "SELECT 2", null);
    // Resolve the STALE (first) request last — it must not overwrite.
    resolvers[1]!(stats(["second-wins"]));
    await second;
    resolvers[0]!(stats(["stale-loses"]));
    await first;
    const st = clientStatsFor("c1");
    expect(st.stats?.messages).toEqual(["second-wins"]);
    expect(st.loading).toBe(false);
  });

  it("connections never cross wires", async () => {
    clientStatisticsMock.mockResolvedValue(stats(["x"]));
    await Promise.all([
      requestClientStats("c1", "SELECT 1", null),
      requestClientStats("c2", "SELECT 2", null),
    ]);
    expect(clientStatsFor("c1").stats?.messages).toEqual(["x"]);
    expect(clientStatsFor("c2").stats?.messages).toEqual(["x"]);
    expect(clientStatsFor("c3").stats).toBeNull();
    expect(clientStatsFor("c3").loading).toBe(false);
  });

  it("clearClientStats wipes the stored output and error", async () => {
    clientStatisticsMock.mockResolvedValue(stats(["kept"]));
    await requestClientStats("c1", "SELECT 1", null);
    clientStatisticsMock.mockRejectedValue(new Error("boom"));
    await requestClientStats("c1", "SELECT 2", null);
    expect(clientStatsFor("c1").error).toBe("boom");
    clearClientStats("c1");
    const st = clientStatsFor("c1");
    expect(st.stats).toBeNull();
    expect(st.error).toBeNull();
    expect(st.loading).toBe(false);
    // A request after clearing still works and lands.
    clientStatisticsMock.mockResolvedValue(stats(["fresh"]));
    await requestClientStats("c1", "SELECT 3", null);
    expect(clientStatsFor("c1").stats?.messages).toEqual(["fresh"]);
  });

  it("clearClientStats is a no-op on a blank slot", () => {
    clearClientStats("never");
    expect(clientStatsFor("never").stats).toBeNull();
    expect(clientStatsFor("never").error).toBeNull();
  });
});