// @vitest-environment jsdom
/**
 * R2.4 contract (src/components/QueryStorePanel.tsx):
 *
 * - fmtUs: microseconds → human duration (ms below 1 s, seconds above).
 * - trunc: cell truncation with the ellipsis only when over the cap.
 * - statusLine: every template placeholder replaced; OFF/unknown banners.
 * - Component: DB picker defaults to the connection's database when present
 *   (else the first entry); the status banner reaches the DOM; top-query and
 *   regression rows render; Force calls query_store_force_plan and re-loads;
 *   Enable flips SET QUERY_STORE = ON; Disable is a two-step inline confirm.
 *
 * The api module is mocked (same pattern as DiagramPanel.test.tsx).
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import QueryStorePanel, { fmtUs, statusLine, trunc } from "./QueryStorePanel";
import type { QsPlan, QsQueryStat, QsRegression, QsStatus } from "../api";
import { en as t } from "../i18n/en";

const browseCatalog = vi.hoisted(() => vi.fn());
const queryStoreStatus = vi.hoisted(() => vi.fn());
const queryStoreSetEnabled = vi.hoisted(() => vi.fn());
const queryStoreTopQueries = vi.hoisted(() => vi.fn());
const queryStoreRegressions = vi.hoisted(() => vi.fn());
const queryStorePlans = vi.hoisted(() => vi.fn());
const queryStoreForcePlan = vi.hoisted(() => vi.fn());
const queryStoreUnforcePlan = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({
  browseCatalog,
  queryStoreStatus,
  queryStoreSetEnabled,
  queryStoreTopQueries,
  queryStoreRegressions,
  queryStorePlans,
  queryStoreForcePlan,
  queryStoreUnforcePlan,
}));

function status(overrides: Partial<QsStatus> = {}): QsStatus {
  return {
    enabled: true,
    state: "READ_WRITE",
    capture_mode: "ALL",
    storage_used_mb: 8,
    storage_max_mb: 1000,
    interval_minutes: 60,
    ...overrides,
  };
}

const topRow: QsQueryStat = {
  query_id: 22,
  query_text: "SELECT COUNT(*) FROM sys.objects",
  executions: 192,
  avg_duration_us: 10704.1,
  total_duration_us: 2055187.2,
  avg_cpu_us: 120.5,
  avg_logical_reads: 15.3,
  last_execution: "2027-01-01 17:00:00.000",
};

const regRow: QsRegression = {
  query_id: 22,
  query_text: "SELECT COUNT(*) FROM sys.objects",
  baseline_avg_us: 16403.0,
  latest_avg_us: 32873.3,
  ratio: 2.0,
  interval: "2027-01-01 17:03 - 2027-01-01 17:04",
};

const planRow: QsPlan = {
  plan_id: 5,
  query_id: 22,
  query_text: "SELECT COUNT(*) FROM sys.objects",
  forced: false,
  forcing_type: "",
  force_failure_count: 0,
  force_failure_reason: "",
  plan_hash: "0xABC",
  executions: 192,
  avg_duration_us: 10704.1,
};

beforeEach(() => {
  browseCatalog.mockResolvedValue([
    { id: "db:TestDb", name: "TestDb", type_tag: "nvarchar", parent_id: null },
    { id: "db:TestDb2", name: "TestDb2", type_tag: "nvarchar", parent_id: null },
  ]);
  queryStoreStatus.mockResolvedValue(status());
  queryStoreSetEnabled.mockResolvedValue(status({ enabled: true }));
  queryStoreTopQueries.mockResolvedValue([topRow]);
  queryStoreRegressions.mockResolvedValue([regRow]);
  queryStorePlans.mockResolvedValue([planRow]);
  queryStoreForcePlan.mockResolvedValue(undefined);
  queryStoreUnforcePlan.mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("fmtUs", () => {
  it("formats sub-second microseconds as milliseconds", () => {
    expect(fmtUs(19239)).toBe("19.2 ms");
    expect(fmtUs(0)).toBe("0.0 ms");
  });

  it("switches to seconds at 1000 ms", () => {
    expect(fmtUs(1_234_500)).toBe("1.23 s");
    expect(fmtUs(1_000_000)).toBe("1.00 s");
  });
});

describe("trunc", () => {
  it("keeps short text untouched and caps long text with an ellipsis", () => {
    expect(trunc("abc", 5)).toBe("abc");
    expect(trunc("abcde", 5)).toBe("abcde");
    expect(trunc("abcdef", 5)).toBe("abcde…");
  });
});

describe("statusLine", () => {
  it("renders the unknown banner for a null status", () => {
    expect(statusLine(null)).toBe(t.queryStore.statusUnknown);
  });

  it("renders the OFF banner when the store is disabled", () => {
    expect(statusLine(status({ enabled: false }))).toBe(t.queryStore.statusOff);
  });

  it("replaces every placeholder of the ON banner", () => {
    const line = statusLine(status());
    expect(line).toContain("READ_WRITE");
    expect(line).toContain("ALL");
    expect(line).toContain("8");
    expect(line).toContain("1,000");
    expect(line).toContain("60");
    expect(line).not.toContain("{");
  });
});

describe("QueryStorePanel component", () => {
  it("defaults the picker to the connection database and loads its data", async () => {
    render(<QueryStorePanel connId="c1" defaultDatabase="TestDb2" />);
    await waitFor(() => expect(queryStoreStatus).toHaveBeenCalledWith("c1", "TestDb2"));
    const select = screen.getByLabelText(t.queryStore.database) as HTMLSelectElement;
    expect(select.value).toBe("TestDb2");
    expect(screen.getByTestId("qs-status").textContent).toContain("READ_WRITE");
    // Top Queries is the default tab: the row reaches the DOM.
    expect(screen.getByText("22")).toBeTruthy();
    expect(screen.getByText("192")).toBeTruthy();
  });

  it("serializes the catalog queries: status resolves before the next query starts (audit #62)", async () => {
    let releaseStatus: () => void = () => {};
    queryStoreStatus.mockReturnValue(
      new Promise<QsStatus>((resolve) => {
        releaseStatus = () => resolve(status());
      }),
    );
    render(<QueryStorePanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(queryStoreStatus).toHaveBeenCalled());
    // While status is in flight no other query may have been issued — the old
    // Promise.all fired all four at once and exhausted the named-pipe pool on
    // Express ("All pipe instances are busy", error 233).
    expect(queryStoreTopQueries).not.toHaveBeenCalled();
    expect(queryStoreRegressions).not.toHaveBeenCalled();
    expect(queryStorePlans).not.toHaveBeenCalled();
    releaseStatus();
    await waitFor(() => expect(queryStoreTopQueries).toHaveBeenCalled());
    await waitFor(() => expect(queryStoreRegressions).toHaveBeenCalled());
    await waitFor(() => expect(queryStorePlans).toHaveBeenCalled());
  });

  it("falls back to the first database when the default is not in the list", async () => {
    render(<QueryStorePanel connId="c1" defaultDatabase="Missing" />);
    await waitFor(() => expect(queryStoreStatus).toHaveBeenCalledWith("c1", "TestDb"));
  });

  it("switches the target database from the picker", async () => {
    render(<QueryStorePanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(queryStoreStatus).toHaveBeenCalledWith("c1", "TestDb"));
    const select = screen.getByLabelText(t.queryStore.database);
    fireEvent.change(select, { target: { value: "TestDb2" } });
    await waitFor(() => expect(queryStoreStatus).toHaveBeenCalledWith("c1", "TestDb2"));
  });

  it("Force calls the backend and reloads the plan list", async () => {
    render(<QueryStorePanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(queryStorePlans).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("tab", { name: t.queryStore.plans }));
    fireEvent.click(screen.getByText(t.queryStore.force));
    await waitFor(() =>
      expect(queryStoreForcePlan).toHaveBeenCalledWith("c1", "TestDb", 22, 5),
    );
    // A reload re-issued the plans query.
    await waitFor(() => expect(queryStorePlans.mock.calls.length).toBeGreaterThanOrEqual(2));
  });

  it("Unforce calls the backend for an already-forced plan", async () => {
    queryStorePlans.mockResolvedValue([{ ...planRow, forced: true }]);
    render(<QueryStorePanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(queryStorePlans).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("tab", { name: t.queryStore.plans }));
    fireEvent.click(screen.getByText(t.queryStore.unforce));
    await waitFor(() =>
      expect(queryStoreUnforcePlan).toHaveBeenCalledWith("c1", "TestDb", 22, 5),
    );
  });

  it("Enable flips QUERY_STORE on for the targeted database", async () => {
    queryStoreStatus.mockResolvedValue(status({ enabled: false }));
    render(<QueryStorePanel connId="c1" defaultDatabase="TestDb2" />);
    await waitFor(() => expect(queryStoreStatus).toHaveBeenCalledWith("c1", "TestDb2"));
    expect(screen.getByTestId("qs-status").textContent).toContain(t.queryStore.statusOff);
    fireEvent.click(screen.getByText(t.queryStore.enable));
    await waitFor(() =>
      expect(queryStoreSetEnabled).toHaveBeenCalledWith("c1", "TestDb2", true),
    );
  });

  it("Disable is a two-step inline confirm", async () => {
    render(<QueryStorePanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(queryStoreStatus).toHaveBeenCalledWith("c1", "TestDb"));
    fireEvent.click(screen.getByText(t.queryStore.disable));
    // First click only arms — nothing has been sent yet.
    expect(queryStoreSetEnabled).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(t.queryStore.disableConfirm));
    await waitFor(() =>
      expect(queryStoreSetEnabled).toHaveBeenCalledWith("c1", "TestDb", false),
    );
  });

  it("shows the regression rows on the Regressions tab", async () => {
    render(<QueryStorePanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(queryStoreRegressions).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("tab", { name: t.queryStore.regressions }));
    await waitFor(() => expect(screen.getByText("2.00×")).toBeTruthy());
  });
});