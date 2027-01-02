/**
 * Run state store contract (src/editor/runs.ts): one slot per connection;
 * runScript marks running + clears stale outcomes, mirrors filtered
 * progress events into runId/progress, stores the completed outcome or the
 * run-level error, ignores a second concurrent run, and tears down the
 * listener. cancelRun signals the in-flight id and swallows "already done"
 * rejections. Pure derivations: resultTabsFor numbers result sets across the
 * run in batch order; buildMessages echoes SQL then one status line per
 * batch (OK with rows+duration, error text, Cancelled) plus info lines for
 * backend messages; formatDuration renders ms below one second, else s.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const editorRunMock = vi.hoisted(() => vi.fn());
const editorCancelMock = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({
  editorRun: (...a: unknown[]) => editorRunMock(...a),
  editorCancel: (...a: unknown[]) => editorCancelMock(...a),
}));

interface ProgressEvent {
  payload: {
    connection_id: string;
    run_id: string;
    batch_index: number;
    batch_count: number;
    elapsed_ms: number;
  };
}
type ProgressHandler = (ev: ProgressEvent) => void;

const listenMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/event", () => ({
  listen: (...a: unknown[]) => listenMock(...a),
}));

import type { BatchOutcome, RunOutcome } from "../api";
import {
  batchDetailLines,
  buildMessages,
  cancelRun,
  formatDuration,
  resetRuns,
  resultTabsFor,
  runScript,
  runStateFor,
  runs,
  summarizeRun,
} from "./runs";

let handlers: ProgressHandler[] = [];
let unlistenMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetRuns();
  handlers = [];
  unlistenMock = vi.fn();
  listenMock.mockImplementation(async (_name: string, cb: ProgressHandler) => {
    handlers.push(cb);
    return unlistenMock;
  });
  editorRunMock.mockReset();
  editorCancelMock.mockReset();
});

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

function outcome(patch: Partial<BatchOutcome> = {}): BatchOutcome {
  return {
    index: 0,
    sql: "SELECT 1",
    status: "ok",
    error: null,
    duration_ms: 64,
    row_count: 1,
    result_ids: [],
    message: null,
    stats: null,
    ...patch,
  };
}

function runOutcome(outcomes: BatchOutcome[], discarded = false): RunOutcome {
  return { outcomes, connection_discarded: discarded };
}

/** Start a run whose editorRun promise stays pending; returns the resolve. */
function startPending(connectionId = "c1", sql = "SELECT 1"): {
  done: Promise<void>;
  resolve: (o: RunOutcome) => void;
  reject: (e: Error) => void;
} {
  let resolve!: (o: RunOutcome) => void;
  let reject!: (e: Error) => void;
  editorRunMock.mockImplementation(
    () =>
      new Promise<RunOutcome>((res, rej) => {
        resolve = res;
        reject = rej;
      }),
  );
  const done = runScript(connectionId, sql, null);
  // The executor only runs once editorRun is invoked (after the listen await),
  // so hand out closures that read the bindings at call time — never values.
  return {
    done,
    resolve: (o: RunOutcome) => resolve(o),
    reject: (e: Error) => reject(e),
  };
}

describe("runScript lifecycle", () => {
  it("marks running and clears the previous run's outcomes", async () => {
    runs.replaceAll({
      byConnection: {
        c1: {
          running: false,
          runId: "old",
          progress: null,
          outcomes: [outcome()],
          connectionDiscarded: true,
          error: "old error",
          generation: 5,
        },
      },
    });
    const pending = startPending();
    await flush();
    const st = runStateFor("c1");
    expect(st.running).toBe(true);
    expect(st.outcomes).toEqual([]);
    expect(st.runId).toBeNull();
    expect(st.error).toBeNull();
    expect(st.connectionDiscarded).toBe(false);
    expect(st.generation).toBe(6);
    pending.resolve(runOutcome([]));
    await pending.done;
  });

  it("mirrors progress events for its own connection only", async () => {
    const pending = startPending();
    await flush();
    expect(handlers).toHaveLength(1);
    handlers[0]({
      payload: { connection_id: "c1", run_id: "run-9", batch_index: 1, batch_count: 3, elapsed_ms: 250 },
    });
    expect(runStateFor("c1").runId).toBe("run-9");
    expect(runStateFor("c1").progress).toEqual({ batchIndex: 1, batchCount: 3, elapsedMs: 250 });
    // A different connection's event must not touch this slot.
    handlers[0]({
      payload: { connection_id: "c2", run_id: "other", batch_index: 0, batch_count: 1, elapsed_ms: 5 },
    });
    expect(runStateFor("c1").runId).toBe("run-9");
    pending.resolve(runOutcome([]));
    await pending.done;
  });

  it("stores the completed outcome and stops running", async () => {
    const pending = startPending();
    await flush();
    pending.resolve(runOutcome([outcome({ result_ids: ["r1"] })], true));
    await pending.done;
    const st = runStateFor("c1");
    expect(st.running).toBe(false);
    expect(st.outcomes).toHaveLength(1);
    expect(st.outcomes[0].result_ids).toEqual(["r1"]);
    expect(st.connectionDiscarded).toBe(true);
    expect(st.progress).toBeNull();
    expect(unlistenMock).toHaveBeenCalled();
  });

  it("surfaces a run-level error and stops running", async () => {
    const pending = startPending();
    await flush();
    pending.reject(new Error("use statement failed"));
    await pending.done;
    const st = runStateFor("c1");
    expect(st.running).toBe(false);
    expect(st.error).toBe("use statement failed");
  });

  it("ignores a second run while one is in flight", async () => {
    const pending = startPending();
    await flush();
    await runScript("c1", "SELECT 2", null);
    expect(editorRunMock).toHaveBeenCalledTimes(1);
    expect(runStateFor("c1").running).toBe(true);
    pending.resolve(runOutcome([]));
    await pending.done;
  });

  it("ignores progress events that arrive after completion", async () => {
    const pending = startPending();
    await flush();
    pending.resolve(runOutcome([outcome()]));
    await pending.done;
    handlers[0]({
      payload: { connection_id: "c1", run_id: "late", batch_index: 0, batch_count: 1, elapsed_ms: 1 },
    });
    expect(runStateFor("c1").runId).toBeNull();
    expect(runStateFor("c1").progress).toBeNull();
  });

  it("keeps running when the event channel fails to subscribe", async () => {
    listenMock.mockRejectedValueOnce(new Error("no webview"));
    let resolve!: (o: RunOutcome) => void;
    editorRunMock.mockImplementation(() => new Promise<RunOutcome>((res) => { resolve = res; }));
    const done = runScript("c1", "SELECT 1", null);
    await flush();
    expect(runStateFor("c1").running).toBe(true);
    resolve(runOutcome([]));
    await done;
    expect(runStateFor("c1").running).toBe(false);
  });
});

describe("cancelRun", () => {
  it("signals the in-flight run id", async () => {
    const pending = startPending();
    await flush();
    handlers[0]({
      payload: { connection_id: "c1", run_id: "run-7", batch_index: 0, batch_count: 2, elapsed_ms: 3 },
    });
    await cancelRun("c1");
    expect(editorCancelMock).toHaveBeenCalledWith("run-7");
    pending.resolve(runOutcome([]));
    await pending.done;
  });

  it("swallows an 'already finished' rejection", async () => {
    const pending = startPending();
    await flush();
    handlers[0]({
      payload: { connection_id: "c1", run_id: "run-7", batch_index: 0, batch_count: 1, elapsed_ms: 1 },
    });
    editorCancelMock.mockRejectedValueOnce(new Error("no run in flight"));
    await expect(cancelRun("c1")).resolves.toBeUndefined();
    pending.resolve(runOutcome([]));
    await pending.done;
  });

  it("is a no-op when nothing is running or no run id arrived yet", async () => {
    await cancelRun("c1");
    expect(editorCancelMock).not.toHaveBeenCalled();
    const pending = startPending();
    await flush();
    await cancelRun("c1"); // running but runId still null — queued, not sent
    expect(editorCancelMock).not.toHaveBeenCalled();
    pending.resolve(runOutcome([]));
    await pending.done;
    expect(editorCancelMock).not.toHaveBeenCalled(); // dropped at completion
  });

  it("queues a cancel clicked before the first progress event and applies it when the id arrives", async () => {
    const pending = startPending();
    await flush();
    await cancelRun("c1"); // issue #80: pre-runId window
    expect(editorCancelMock).not.toHaveBeenCalled();
    handlers[0]({
      payload: { connection_id: "c1", run_id: "run-9", batch_index: 0, batch_count: 1, elapsed_ms: 2 },
    });
    await flush();
    expect(editorCancelMock).toHaveBeenCalledWith("run-9");
    pending.resolve(runOutcome([]));
    await pending.done;
  });

  it("drops a queued cancel when the run finishes before any progress event", async () => {
    const pending = startPending();
    await flush();
    await cancelRun("c1");
    pending.resolve(runOutcome([outcome()]));
    await pending.done;
    expect(editorCancelMock).not.toHaveBeenCalled();
  });

  it("a queued cancel does not leak into a later run on the same connection", async () => {
    const first = startPending();
    await flush();
    await cancelRun("c1");
    first.resolve(runOutcome([]));
    await first.done;
    const second = startPending();
    await flush();
    handlers[0]({
      payload: { connection_id: "c1", run_id: "run-10", batch_index: 0, batch_count: 1, elapsed_ms: 1 },
    });
    await flush();
    expect(editorCancelMock).not.toHaveBeenCalled();
    second.resolve(runOutcome([]));
    await second.done;
  });
});

describe("resultTabsFor", () => {
  it("numbers result sets across the whole run in batch order", () => {
    const tabs = resultTabsFor([
      outcome({ index: 0, result_ids: ["r1", "r2"] }),
      outcome({ index: 1, status: "error", error: "boom", result_ids: [] }),
      outcome({ index: 2, status: "cancelled", result_ids: ["r3"] }),
    ]);
    expect(tabs).toEqual([
      { key: "0:r1", outcomeIndex: 0, resultId: "r1", number: 1 },
      { key: "0:r2", outcomeIndex: 0, resultId: "r2", number: 2 },
      { key: "2:r3", outcomeIndex: 2, resultId: "r3", number: 3 },
    ]);
  });

  it("returns nothing for empty or result-less outcomes", () => {
    expect(resultTabsFor([])).toEqual([]);
    expect(resultTabsFor([outcome()])).toEqual([]);
  });
});

describe("buildMessages", () => {
  it("echoes SQL then one status line per batch", () => {
    const lines = buildMessages([
      outcome({ index: 0, sql: "SELECT 1", duration_ms: 64, row_count: 5 }),
      outcome({ index: 1, sql: "BOGUS", status: "error", error: "Invalid name" }),
      outcome({ index: 2, sql: "WAITFOR DELAY", status: "cancelled" }),
    ]);
    expect(lines).toEqual([
      { kind: "sql", text: "SELECT 1" },
      { kind: "ok", text: "OK — 5 row(s), 64 ms" },
      { kind: "sql", text: "BOGUS" },
      { kind: "error", text: "Invalid name" },
      { kind: "sql", text: "WAITFOR DELAY" },
      { kind: "cancelled", text: "Cancelled" },
    ]);
  });

  it("inserts a backend message as an info line before the status", () => {
    const lines = buildMessages([
      outcome({ message: "Table count restarted.", row_count: 0, duration_ms: 2 }),
    ]);
    expect(lines.map((l) => l.kind)).toEqual(["sql", "info", "ok"]);
    expect(lines[1].text).toBe("Table count restarted.");
  });

  it("appends parsed statistics after the status line (R2.9)", () => {
    const lines = buildMessages([
      outcome({
        stats: {
          messages: [],
          io: [{ table: "dbo.t", scan_count: 1, logical_reads: 3, physical_reads: 0 }],
          times: ["SQL Server Execution Times:"],
        },
      }),
    ]);
    expect(lines.map((l) => l.kind)).toEqual(["sql", "ok", "info", "info"]);
    expect(lines[2].text).toBe("dbo.t: scan 1, logical reads 3, physical reads 0");
    expect(lines[3].text).toBe("SQL Server Execution Times:");
  });

  it("falls back to 'Error' when an error outcome carries no text", () => {
    const lines = buildMessages([outcome({ status: "error", error: null })]);
    // sql echo, then the fallback status line.
    expect(lines[1]).toEqual({ kind: "error", text: "Error" });
  });
});

describe("runScript statementLine (M3 Stage F)", () => {
  it("passes a statement line through to the backend unchanged", async () => {
    let resolve!: (o: RunOutcome) => void;
    editorRunMock.mockImplementation(
      () => new Promise<RunOutcome>((res) => { resolve = res; }),
    );
    const done = runScript("c1", "SELECT 1\nGO\nSELECT 2", null, 4);
    await flush();
    expect(editorRunMock).toHaveBeenCalledWith("c1", "SELECT 1\nGO\nSELECT 2", null, 4, false);
    resolve(runOutcome([]));
    await done;
  });

  it("defaults to null so the omitted-argument path runs every batch", async () => {
    let resolve!: (o: RunOutcome) => void;
    editorRunMock.mockImplementation(
      () => new Promise<RunOutcome>((res) => { resolve = res; }),
    );
    const done = runScript("c1", "SELECT 1", null);
    await flush();
    expect(editorRunMock).toHaveBeenCalledWith("c1", "SELECT 1", null, null, false);
    resolve(runOutcome([]));
    await done;
  });

  it("does not leak a statement line into the next run-all on the same slot", async () => {
    let resolve!: (o: RunOutcome) => void;
    editorRunMock.mockImplementation(
      () => new Promise<RunOutcome>((res) => { resolve = res; }),
    );
    const first = runScript("c1", "SELECT 1", null, 2);
    await flush();
    resolve(runOutcome([]));
    await first;
    let resolve2!: (o: RunOutcome) => void;
    editorRunMock.mockImplementation(
      () => new Promise<RunOutcome>((res) => { resolve2 = res; }),
    );
    const second = runScript("c1", "SELECT 1", null); // no statementLine
    await flush();
    expect(editorRunMock).toHaveBeenLastCalledWith("c1", "SELECT 1", null, null, false);
    resolve2(runOutcome([]));
    await second;
  });
});

describe("runScript captureStatistics (R2.9)", () => {
  it("passes the capture flag through to the backend", async () => {
    let resolve!: (o: RunOutcome) => void;
    editorRunMock.mockImplementation(
      () => new Promise<RunOutcome>((res) => { resolve = res; }),
    );
    const done = runScript("c1", "SELECT 1", null, null, true);
    await flush();
    expect(editorRunMock).toHaveBeenCalledWith("c1", "SELECT 1", null, null, true);
    resolve(runOutcome([]));
    await done;
  });
});

describe("summarizeRun", () => {
  it("is null for a connection that never ran and while one is running", () => {
    const blank = runStateFor("never");
    expect(summarizeRun(blank)).toBeNull();
    expect(summarizeRun({ ...blank, running: true })).toBeNull();
    // Running with stale outcomes still hides the summary.
    expect(
      summarizeRun({ ...blank, running: true, outcomes: [outcome()] }),
    ).toBeNull();
  });

  it("is null for a finished run with no outcomes (error before any batch)", () => {
    const st = runStateFor("never");
    expect(summarizeRun({ ...st, error: "use statement failed" })).toBeNull();
  });

  it("aggregates totals across every batch of a finished run", () => {
    const st = runStateFor("c1");
    expect(
      summarizeRun({ ...st, outcomes: [outcome({ duration_ms: 64, row_count: 5 })] }),
    ).toEqual({ totalMs: 64, rowCount: 5, batches: 1 });
  });

  it("counts error and cancelled batches as batches and adds their rows", () => {
    const st = runStateFor("c1");
    expect(
      summarizeRun({
        ...st,
        outcomes: [
          outcome({ duration_ms: 64, row_count: 5 }),
          outcome({ index: 1, status: "error", error: "boom", duration_ms: 30, row_count: 2 }),
          outcome({ index: 2, status: "cancelled", duration_ms: 10, row_count: 3 }),
        ],
      }),
    ).toEqual({ totalMs: 104, rowCount: 10, batches: 3 });
  });
});

describe("formatDuration", () => {
  it("renders sub-second values in ms and the rest in seconds", () => {
    expect(formatDuration(0)).toBe("0 ms");
    expect(formatDuration(999)).toBe("999 ms");
    expect(formatDuration(1000)).toBe("1.000s");
    expect(formatDuration(1500)).toBe("1.500s");
  });

  it("degrades non-finite and negative values to an em dash", () => {
    expect(formatDuration(-1)).toBe("—");
    expect(formatDuration(Number.NaN)).toBe("—");
    expect(formatDuration(Number.POSITIVE_INFINITY)).toBe("—");
  });
});

describe("batchDetailLines (I-6 status-bar tooltip)", () => {
  it("is empty for a run with no outcomes", () => {
    expect(batchDetailLines(runStateFor("never"))).toEqual([]);
  });

  it("renders one line per outcome in batch order", () => {
    const st = runStateFor("c1");
    expect(
      batchDetailLines({
        ...st,
        outcomes: [
          outcome({ index: 0, duration_ms: 150, row_count: 3 }),
          outcome({ index: 1, sql: "SELECT 2", duration_ms: 2500, row_count: 2 }),
        ],
      }),
    ).toEqual([
      "Batch 1: 3 row(s) in 150 ms",
      "Batch 2: 2 row(s) in 2.500s",
    ]);
  });

  it("notes error messages and cancellation per batch", () => {
    const st = runStateFor("c1");
    expect(
      batchDetailLines({
        ...st,
        outcomes: [
          outcome({ index: 0, status: "error", error: "boom", duration_ms: 10, row_count: 1 }),
          outcome({ index: 1, status: "cancelled", duration_ms: 20, row_count: 0 }),
        ],
      }),
    ).toEqual([
      "Batch 1: 1 row(s) in 10 ms (error: boom)",
      "Batch 2: 0 row(s) in 20 ms (cancelled)",
    ]);
  });

  it("degrades a missing error text to a question mark", () => {
    const st = runStateFor("c1");
    expect(
      batchDetailLines({ ...st, outcomes: [outcome({ status: "error", error: null })] }),
    ).toEqual(["Batch 1: 1 row(s) in 64 ms (error: ?)"]);
  });
});
