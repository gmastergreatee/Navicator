/**
 * Multi-server query store contract (src/editor/multi.ts): runMultiServer
 * dedupes ids, ignores empty selections, ignores a second multi-run while one
 * is in flight, fans out one runScript per distinct id (database = null),
 * and clears `running` once every server settles. cancelMultiServer signals
 * every in-flight server run (no-op without an active run). selectMultiServer
 * only accepts ids inside the active run. closeMultiServer dismisses the view.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const runScriptMock = vi.hoisted(() => vi.fn());
const cancelRunMock = vi.hoisted(() => vi.fn());
vi.mock("./runs", () => ({
  runScript: (...a: unknown[]) => runScriptMock(...a),
  cancelRun: (...a: unknown[]) => cancelRunMock(...a),
}));

import {
  cancelMultiServer,
  closeMultiServer,
  multi,
  resetMulti,
  runMultiServer,
  selectMultiServer,
} from "./multi";

/** Deferred promise so tests can hold a run in flight. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  resetMulti();
  runScriptMock.mockReset();
  cancelRunMock.mockReset();
  runScriptMock.mockResolvedValue(undefined);
});

describe("runMultiServer", () => {
  it("ignores an empty selection", async () => {
    await runMultiServer([], "SELECT 1");
    expect(multi.getState().active).toBeNull();
    expect(runScriptMock).not.toHaveBeenCalled();
  });

  it("dedupes ids and fans out one runScript per server", async () => {
    await runMultiServer(["a", "b", "a"], "SELECT 2");
    const st = multi.getState().active;
    expect(st).not.toBeNull();
    expect(st?.connectionIds).toEqual(["a", "b"]);
    expect(st?.activeServerId).toBe("a");
    expect(st?.running).toBe(false);
    expect(runScriptMock).toHaveBeenCalledTimes(2);
    expect(runScriptMock).toHaveBeenNthCalledWith(1, "a", "SELECT 2", null);
    expect(runScriptMock).toHaveBeenNthCalledWith(2, "b", "SELECT 2", null);
  });

  it("marks running while in flight and ignores a second multi-run", async () => {
    const gate = deferred();
    runScriptMock.mockReturnValueOnce(gate.promise);
    const first = runMultiServer(["a"], "SELECT 1");
    expect(multi.getState().active?.running).toBe(true);
    // Second call while the first is in flight: ignored entirely.
    await runMultiServer(["b"], "SELECT 2");
    expect(multi.getState().active?.connectionIds).toEqual(["a"]);
    expect(runScriptMock).toHaveBeenCalledTimes(1);
    gate.resolve();
    await first;
    expect(multi.getState().active?.running).toBe(false);
  });

  it("survives a rejected per-server run without throwing", async () => {
    // runScript itself never rejects (errors land in the runs slot), but a
    // defensive reject must not wedge the store in `running`.
    runScriptMock.mockRejectedValueOnce(new Error("boom"));
    await expect(runMultiServer(["a"], "SELECT 1")).resolves.toBeUndefined();
    expect(multi.getState().active?.running).toBe(false);
  });

  it("a settled earlier fan-out does not flip a newer run's running flag (#81)", async () => {
    const gate1 = deferred();
    runScriptMock.mockReturnValueOnce(gate1.promise);
    const first = runMultiServer(["a"], "SELECT 1");
    // Close the strip, then start a new run while the first is still in flight.
    closeMultiServer();
    const gate2 = deferred();
    runScriptMock.mockReturnValueOnce(gate2.promise);
    const second = runMultiServer(["b"], "SELECT 2");
    expect(multi.getState().active?.running).toBe(true);
    // First fan-out settles — must NOT touch the newer run.
    gate1.resolve();
    await first;
    expect(multi.getState().active?.running).toBe(true);
    expect(multi.getState().active?.connectionIds).toEqual(["b"]);
    gate2.resolve();
    await second;
    expect(multi.getState().active?.running).toBe(false);
  });

  it("a settled fan-out still flips running when the tab strip was switched (#81)", async () => {
    // selectMultiServer replaces the active object; the completion must still
    // clear `running` because it is identity-tracked by runSeq.
    const gate = deferred();
    runScriptMock.mockReturnValueOnce(gate.promise);
    const run = runMultiServer(["a", "b"], "SELECT 1");
    selectMultiServer("b");
    expect(multi.getState().active?.activeServerId).toBe("b");
    gate.resolve();
    await run;
    expect(multi.getState().active?.running).toBe(false);
    expect(multi.getState().active?.activeServerId).toBe("b");
  });
});

describe("cancelMultiServer", () => {
  it("signals every server in the active run", async () => {
    const gate = deferred();
    runScriptMock.mockReturnValue(gate.promise);
    const run = runMultiServer(["a", "b"], "SELECT 1");
    cancelMultiServer();
    expect(cancelRunMock).toHaveBeenCalledTimes(2);
    expect(cancelRunMock).toHaveBeenCalledWith("a");
    expect(cancelRunMock).toHaveBeenCalledWith("b");
    gate.resolve();
    await run;
  });

  it("is a no-op without an active run", () => {
    cancelMultiServer();
    expect(cancelRunMock).not.toHaveBeenCalled();
  });
});

describe("selectMultiServer", () => {
  it("switches the active server within the run", async () => {
    await runMultiServer(["a", "b"], "SELECT 1");
    selectMultiServer("b");
    expect(multi.getState().active?.activeServerId).toBe("b");
  });

  it("ignores ids outside the run and a missing run", async () => {
    await runMultiServer(["a"], "SELECT 1");
    selectMultiServer("zzz");
    expect(multi.getState().active?.activeServerId).toBe("a");
    closeMultiServer();
    selectMultiServer("a");
    expect(multi.getState().active).toBeNull();
  });
});

describe("closeMultiServer", () => {
  it("dismisses the view", async () => {
    await runMultiServer(["a"], "SELECT 1");
    closeMultiServer();
    expect(multi.getState().active).toBeNull();
  });
});