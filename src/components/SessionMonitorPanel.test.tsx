// @vitest-environment jsdom
/**
 * R2.8 contract (src/components/SessionMonitorPanel.tsx):
 *
 * - filterRows: case-insensitive substring across login/host/program/database/
 *   status/session id/wait type; empty query keeps all.
 * - blockedOnly: keeps only rows with a blocker set.
 * - Component: loads sessionsList on mount and renders the table (blocker and
 *   wait columns, formatted metrics); filter narrows client-side; the Blocked
 *   only toggle keeps blocked rows; Kill confirms then sends sessionsKill and
 *   reloads; a failed kill surfaces the error.
 *
 * The api module is mocked (same pattern as TuningPanel.test.tsx).
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SessionMonitorPanel, { blockedOnly, filterRows } from "./SessionMonitorPanel";
import type { SessionRow } from "../api";
import { en as t } from "../i18n/en";

const sessionsList = vi.hoisted(() => vi.fn());
const sessionsKill = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({
  sessionsList,
  sessionsKill,
}));

function row(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    session_id: 62,
    login_name: "sa",
    host_name: "DESKTOP-BDK882B",
    program_name: "Navicator",
    database: "TestDb",
    status: "runnable",
    blocker: 58,
    wait_type: "LCK_M_S",
    wait_time_ms: 1200,
    cpu_ms: 45,
    logical_reads: 100,
    physical_reads: 8,
    writes: 3,
    ...overrides,
  };
}

function sleepingRow(): SessionRow {
  return row({
    session_id: 53,
    login_name: "dba",
    status: "sleeping",
    blocker: null,
    wait_type: null,
    wait_time_ms: null,
    cpu_ms: null,
    logical_reads: null,
    physical_reads: null,
    writes: null,
  });
}

beforeEach(() => {
  sessionsList.mockResolvedValue([row(), sleepingRow()]);
  sessionsKill.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("filterRows", () => {
  it("empty query keeps all rows", () => {
    expect(filterRows([row(), sleepingRow()], "").length).toBe(2);
  });

  it("matches case-insensitively across columns", () => {
    const rows = [row(), sleepingRow()];
    expect(filterRows(rows, "lck_m_s").length).toBe(1);
    expect(filterRows(rows, "62").length).toBe(1);
    expect(filterRows(rows, "testdb").length).toBe(2);
    expect(filterRows(rows, "navicator").length).toBe(2);
    expect(filterRows(rows, "nosuchlogin")).toHaveLength(0);
  });
});

describe("blockedOnly", () => {
  it("keeps only rows with a blocker", () => {
    const blocked = blockedOnly([row(), sleepingRow()]);
    expect(blocked).toHaveLength(1);
    expect(blocked[0].session_id).toBe(62);
  });
});

describe("SessionMonitorPanel component", () => {
  it("loads sessions on mount and renders the table", async () => {
    render(<SessionMonitorPanel connId="c1" />);
    await waitFor(() => expect(sessionsList).toHaveBeenCalledWith("c1"));
    expect(screen.getByText("62")).toBeTruthy();
    expect(screen.getByText("sa")).toBeTruthy();
    expect(screen.getByText("LCK_M_S")).toBeTruthy();
    expect(screen.getByText("sleeping")).toBeTruthy();
    // Sleeping row shows dashes for its null metrics (blocker, wait, CPU,
    // reads, writes) — several cells carry one, so count them.
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(5);
  });

  it("filter narrows the loaded rows client-side", async () => {
    render(<SessionMonitorPanel connId="c1" />);
    await waitFor(() => expect(sessionsList).toHaveBeenCalledTimes(1));
    const input = screen.getByLabelText(t.sessions.filter);
    fireEvent.change(input, { target: { value: "sleeping" } });
    await waitFor(() => expect(document.querySelectorAll(".nv-st-table tbody tr").length).toBe(1));
    expect(screen.getByText("53")).toBeTruthy();
    expect(screen.queryByText("62")).toBeNull();
  });

  it("Blocked only keeps just the blocked session", async () => {
    render(<SessionMonitorPanel connId="c1" />);
    await waitFor(() => expect(sessionsList).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByLabelText(t.sessions.blockingOnly));
    await waitFor(() => expect(document.querySelectorAll(".nv-st-table tbody tr").length).toBe(1));
    expect(screen.getByText("62")).toBeTruthy();
    expect(screen.queryByText("53")).toBeNull();
  });

  it("shows the empty state when there are no sessions", async () => {
    sessionsList.mockResolvedValue([]);
    render(<SessionMonitorPanel connId="c1" />);
    await waitFor(() => expect(screen.getByText(t.sessions.noSessions)).toBeTruthy());
  });

  it("Kill confirms, sends sessionsKill and reloads", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<SessionMonitorPanel connId="c1" />);
    await waitFor(() => expect(sessionsList).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getAllByText(t.sessions.kill)[0]);
    expect(confirm).toHaveBeenCalledWith("Kill 62?");
    await waitFor(() => expect(sessionsKill).toHaveBeenCalledWith("c1", 62));
    // The list reloads after the kill.
    await waitFor(() => expect(sessionsList).toHaveBeenCalledTimes(2));
  });

  it("cancelling the confirm skips the kill", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<SessionMonitorPanel connId="c1" />);
    await waitFor(() => expect(sessionsList).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getAllByText(t.sessions.kill)[0]);
    expect(sessionsKill).not.toHaveBeenCalled();
    expect(sessionsList).toHaveBeenCalledTimes(1);
  });

  it("a failed kill surfaces the error and keeps the list", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    sessionsKill.mockRejectedValueOnce("Msg 6106: Cannot kill process id itself");
    render(<SessionMonitorPanel connId="c1" />);
    await waitFor(() => expect(sessionsList).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getAllByText(t.sessions.kill)[0]);
    await waitFor(() =>
      expect(screen.getByText("Msg 6106: Cannot kill process id itself")).toBeTruthy(),
    );
    expect(screen.getByText("62")).toBeTruthy();
  });

  it("a failed load surfaces the error", async () => {
    sessionsList.mockRejectedValueOnce("Msg 1087: VIEW SERVER STATE permission");
    render(<SessionMonitorPanel connId="c1" />);
    await waitFor(() =>
      expect(screen.getByText("Msg 1087: VIEW SERVER STATE permission")).toBeTruthy(),
    );
  });
});
