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

import { cleanup, render } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import StatusBar from "./StatusBar";
import { store } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import { resetRuns, runs } from "../editor/runs";
import { en as t } from "../i18n/en";
import type { BatchOutcome, ConnectionSummary } from "../api";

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
    expect(summaryText(view)).toBe("2 batch(es) · 5 row(s) · 400 ms");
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
    expect(summaryText(view)).toBe("3 batch(es) · 5 row(s) · 200 ms");
  });

  it("formats sub-second totals in milliseconds and longer ones in seconds", () => {
    act(() => {
      runs.patch("conn1", { running: false, outcomes: [outcome({ duration_ms: 1500, row_count: 1 })] });
    });
    const view = render(<StatusBar />);
    expect(summaryText(view)).toBe("1 batch(es) · 1 row(s) · 1.500s");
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
    expect(summaryText(view)).toBe("1 batch(es) · 7 row(s) · 30 ms");
  });
});