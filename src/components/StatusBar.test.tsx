// @vitest-environment jsdom
/**
 * Status bar contract (src/components/StatusBar.tsx): always-visible footer
 * showing the active mode and the selected connection; since M3 Stage F it
 * also carries the last FINISHED run's summary for the SELECTED connection —
 * batches · rows · total time, substituted into en.status.runSummary. Hidden
 * while a run is in flight, when nothing ran yet, and when a run failed before
 * any batch started; error/cancelled batches still count as batches. The
 * summary follows the selection: runs on other connections stay invisible.
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import StatusBar from "./StatusBar";
import { store } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import { resetRuns, runs } from "../editor/runs";
import { en as t } from "../i18n/en";
import { copyText } from "../util/clipboard";
import type { BatchOutcome, ConnectionSummary } from "../api";

vi.mock("../util/clipboard", () => ({ copyText: vi.fn(async () => true) }));
const copyTextMock = vi.mocked(copyText);

function connection(id: string, name: string): ConnectionSummary {
  return {
    id,
    name,
    engine: "mssql",
    host: "localhost",
    port: null,
    database: null,
    user: null,
    auth_mode: "windows",
    tls: true,
    color: null,
    note: null,
    has_password: false,
    group_id: null,
    created_at: 0,
    updated_at: 0,
    config: {
      engine: "mssql",
      version: 1,
      host: "localhost",
      port: null,
      instance: null,
      database: null,
      auth: { mode: "windows" },
      tls: { encrypt: true, trust_cert: true, ca_file: null },
      transport: { kind: "tcp" },
      query_timeout_secs: null,
      application_name: "Navicator",
    },
  };
}

function outcome(overrides: Partial<BatchOutcome> = {}): BatchOutcome {
  return {
    index: 0,
    sql: "SELECT 1",
    status: "ok",
    error: null,
    duration_ms: 10,
    row_count: 1,
    result_ids: [],
    message: null,
    stats: null,
    ...overrides,
  };
}

/** Seed every AppState field so tests never inherit each other's state. */
function resetStore(): void {
  store.set({
    loaded: true,
    loadError: null,
    connections: [connection("conn1", "Local"), connection("conn2", "Remote")],
    engines: [],
    customs: [],
    settings: structuredClone(DEFAULT_SETTINGS),
    prefersDark: true,
    managerOpen: false,
    editingId: null,
    selectedConnectionId: "conn1",
    paletteOpen: false,
    settingsOpen: false,
    aboutOpen: false,
    panelPickerOpen: false,
    managerClosing: false,
    paletteClosing: false,
    settingsClosing: false,
    testResults: {},
    busy: false,
    trees: {},
    sessionsOpen: { conn1: true, conn2: true },
    selectedNode: null,
    nodeDdl: {},
    nodeDdlLoading: {},
    nodeDdlError: {},
  });
}

beforeEach(() => {
  copyTextMock.mockClear();
  resetStore();
  resetRuns();
});

afterEach(cleanup);

function summaryText(view: ReturnType<typeof render>): string | null {
  const el = view.container.querySelector('[data-testid="status-run-summary"]');
  return el === null ? null : (el.textContent as string);
}

describe("StatusBar run summary (M3 Stage F)", () => {
  it("always shows the mode and connection, hides the summary when nothing ran", () => {
    const view = render(<StatusBar />);
    expect(view.container.querySelector(".nv-statusbar")).not.toBeNull();
    expect(view.container.textContent).toContain("Local"); // selected connection name
    expect(view.container.textContent).toContain(t.status.ready);
    expect(summaryText(view)).toBeNull();
  });

  it("shows 'no connection' text and no summary when nothing is selected", () => {
    act(() => {
      store.set({ selectedConnectionId: null });
    });
    const view = render(<StatusBar />);
    expect(view.container.textContent).toContain(t.status.noConnection);
    expect(summaryText(view)).toBeNull();
  });

  it("stays hidden while a run is in flight, even with outcomes from before", () => {
    act(() => {
      runs.patch("conn1", { running: true, outcomes: [outcome({ duration_ms: 5, row_count: 2 })] });
    });
    const view = render(<StatusBar />);
    expect(summaryText(view)).toBeNull();
  });

  it("shows aggregated totals for a finished run", () => {
    act(() => {
      runs.patch("conn1", {
        running: false,
        outcomes: [
          outcome({ index: 0, duration_ms: 150, row_count: 3 }),
          outcome({ index: 1, sql: "SELECT 2", duration_ms: 250, row_count: 2 }),
        ],
      });
    });
    const view = render(<StatusBar />);
    expect(summaryText(view)).toBe("2 batches · 5 rows · 400 ms");
  });

  it("counts error and cancelled batches as batches with their rows", () => {
    act(() => {
      runs.patch("conn1", {
        running: false,
        outcomes: [
          outcome({ index: 0, duration_ms: 100, row_count: 4 }),
          outcome({ index: 1, status: "error", error: "boom", duration_ms: 20, row_count: 1 }),
          outcome({ index: 2, status: "cancelled", duration_ms: 80, row_count: 0 }),
        ],
      });
    });
    const view = render(<StatusBar />);
    // totalMs = 200 -> "200 ms"; rows = 5; batches = 3.
    expect(summaryText(view)).toBe("3 batches · 5 rows · 200 ms");
  });

  it("formats sub-second totals in milliseconds and longer ones in seconds", () => {
    act(() => {
      runs.patch("conn1", { running: false, outcomes: [outcome({ duration_ms: 1500, row_count: 1 })] });
    });
    const view = render(<StatusBar />);
    expect(summaryText(view)).toBe("1 batch · 1 row · 1.500s");
  });

  it("stays hidden when a run failed before any batch started", () => {
    act(() => {
      runs.patch("conn1", { running: false, error: "use statement failed", outcomes: [] });
    });
    const view = render(<StatusBar />);
    expect(summaryText(view)).toBeNull();
  });

  it("follows the selected connection — other connections' runs stay invisible", () => {
    act(() => {
      runs.patch("conn2", {
        running: false,
        outcomes: [outcome({ duration_ms: 30, row_count: 7 })],
      });
    });
    const view = render(<StatusBar />); // conn1 selected — no run there
    expect(summaryText(view)).toBeNull();

    act(() => {
      store.set({ selectedConnectionId: "conn2" });
    });
    expect(summaryText(view)).toBe("1 batch · 7 rows · 30 ms");
  });
});

describe("audit #99: busy indicator while a run is in flight", () => {
  it("shows a busy readout instead of 'Ready' while running", () => {
    act(() => {
      runs.patch("conn1", { running: true });
    });
    const view = render(<StatusBar />);
    const busy = view.container.querySelector('[data-testid="status-busy"]');
    expect(busy).not.toBeNull();
    expect(busy!.getAttribute("role")).toBe("status");
    expect(busy!.textContent).toContain(t.editor.running);
    expect(view.container.textContent).not.toContain(t.status.ready);
    expect(summaryText(view)).toBeNull(); // summary stays hidden while running
  });

  it("publishes batch progress once the first progress event lands", () => {
    act(() => {
      runs.patch("conn1", {
        running: true,
        runId: "r1",
        progress: { batchIndex: 1, batchCount: 3, elapsedMs: 1500 },
      });
    });
    const view = render(<StatusBar />);
    const busy = view.container.querySelector('[data-testid="status-busy"]')!;
    expect(busy.textContent).toContain(
      t.editor.runningBatch.replace("{a}", "2").replace("{b}", "3"),
    );
    expect(busy.textContent).toContain("1.500s");
  });

  it("flips back to 'Ready' and shows the summary when the run finishes", () => {
    act(() => {
      runs.patch("conn1", { running: true });
    });
    const view = render(<StatusBar />);
    expect(view.container.querySelector('[data-testid="status-busy"]')).not.toBeNull();
    act(() => {
      runs.patch("conn1", {
        running: false,
        outcomes: [outcome({ duration_ms: 120, row_count: 2 })],
      });
    });
    expect(view.container.querySelector('[data-testid="status-busy"]')).toBeNull();
    expect(view.container.textContent).toContain(t.status.ready);
    expect(summaryText(view)).toBe("1 batch · 2 rows · 120 ms");
  });

  it("ignores runs on other connections — the selected one still reads Ready", () => {
    act(() => {
      runs.patch("conn2", { running: true });
    });
    const view = render(<StatusBar />); // conn1 selected
    expect(view.container.querySelector('[data-testid="status-busy"]')).toBeNull();
    expect(view.container.textContent).toContain(t.status.ready);
  });
});

describe("StatusBar copy-to-clipboard + tooltip (I-6)", () => {
  it("renders the selected connection as a copy button with a tooltip", () => {
    const view = render(<StatusBar />);
    const btn = view.container.querySelector<HTMLButtonElement>("button.nv-status-conn");
    expect(btn).not.toBeNull();
    expect(btn!.title).toBe(t.status.copyConnectionString);
    expect(btn!.textContent).toBe("Local");
  });

  it("clicking copies the T-SQL-style connection string and flashes 'Copied'", async () => {
    const view = render(<StatusBar />);
    const btn = view.container.querySelector<HTMLButtonElement>("button.nv-status-conn")!;
    await act(async () => {
      fireEvent.click(btn);
      await Promise.resolve(); // flush the mocked clipboard promise
    });
    expect(copyTextMock).toHaveBeenCalledTimes(1);
    expect(copyTextMock.mock.calls[0][0]).toContain("Server=localhost;");
    expect(view.container.textContent).toContain(t.status.copied);
  });

  it("copies the selected connection's own config when the selection changes", async () => {
    act(() => {
      store.set({
        selectedConnectionId: "conn2",
        connections: [
          connection("conn1", "Local"),
          { ...connection("conn2", "Remote"), config: { ...connection("conn2", "Remote").config, host: "remote.example" } },
        ],
      });
    });
    const view = render(<StatusBar />);
    expect(view.container.textContent).toContain("Remote");
    await act(async () => {
      fireEvent.click(view.container.querySelector<HTMLButtonElement>("button.nv-status-conn")!);
      await Promise.resolve();
    });
    expect(copyTextMock).toHaveBeenCalledTimes(1);
    expect(copyTextMock.mock.calls[0][0]).toContain("Server=remote.example;");
  });

  it("does not flash 'Copied' when the clipboard write fails", async () => {
    copyTextMock.mockResolvedValueOnce(false);
    const view = render(<StatusBar />);
    fireEvent.click(view.container.querySelector<HTMLButtonElement>("button.nv-status-conn")!);
    await act(async () => {
      await Promise.resolve();
    });
    expect(view.container.textContent).not.toContain(t.status.copied);
  });

  it("shows no button when nothing is selected", () => {
    act(() => {
      store.set({ selectedConnectionId: null });
    });
    const view = render(<StatusBar />);
    expect(view.container.querySelector("button.nv-status-conn")).toBeNull();
  });

  it("the run-summary tooltip carries the per-batch breakdown", () => {
    act(() => {
      runs.patch("conn1", {
        running: false,
        outcomes: [
          outcome({ index: 0, duration_ms: 150, row_count: 3 }),
          outcome({ index: 1, sql: "SELECT 2", status: "error", error: "boom", duration_ms: 20, row_count: 1 }),
        ],
      });
    });
    const view = render(<StatusBar />);
    const el = view.container.querySelector('[data-testid="status-run-summary"]');
    expect(el).not.toBeNull();
    expect((el as HTMLElement).title).toBe(
      "Batch 1: 3 row(s) in 150 ms\nBatch 2: 1 row(s) in 20 ms (error: boom)",
    );
  });
});

describe("StatusBar live region (audit #53)", () => {
  it("announces the selected connection via a polite live region", () => {
    const view = render(<StatusBar />);
    const live = view.container.querySelector(".nv-sr-only[role='status']");
    expect(live).not.toBeNull();
    expect(live!.getAttribute("aria-live")).toBe("polite");
    expect(live!.textContent).toBe("Local");
  });

  it("the live region follows connection changes", () => {
    act(() => {
      store.set({ selectedConnectionId: "conn2" });
    });
    const view = render(<StatusBar />);
    expect(view.container.querySelector(".nv-sr-only")!.textContent).toBe("Remote");
  });

  it("the live region announces 'no connection' when nothing is selected", () => {
    act(() => {
      store.set({ selectedConnectionId: null });
    });
    const view = render(<StatusBar />);
    expect(view.container.querySelector(".nv-sr-only")!.textContent).toBe(t.status.noConnection);
  });

  it("the copy flash updates the live region", async () => {
    const view = render(<StatusBar />);
    await act(async () => {
      fireEvent.click(view.container.querySelector<HTMLButtonElement>("button.nv-status-conn")!);
      await Promise.resolve();
    });
    expect(view.container.querySelector(".nv-sr-only")!.textContent).toBe(t.status.copied);
  });
});
