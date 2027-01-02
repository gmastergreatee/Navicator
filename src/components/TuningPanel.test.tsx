// @vitest-environment jsdom
/**
 * R2.7 contract (src/components/TuningPanel.tsx):
 *
 * - keyOf: equality columns lead the key, inequality follows.
 * - ddlOf: client-side mirror of the backend CREATE INDEX (name
 *   IX_<table>_<keyjoin>, key columns, INCLUDE list when present).
 * - Component: DB picker defaults to the connection's database when present
 *   (else the first entry); suggestions render ranked with impact formatted;
 *   selecting a row shows the DDL preview; Apply sends tuningApply and
 *   reloads the list.
 *
 * The api module is mocked (same pattern as StatsPanel.test.tsx).
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TuningPanel, { ddlOf, keyOf } from "./TuningPanel";
import type { TuningSuggestion } from "../api";
import { en as t } from "../i18n/en";

const browseCatalog = vi.hoisted(() => vi.fn());
const tuningList = vi.hoisted(() => vi.fn());
const tuningApply = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({
  browseCatalog,
  tuningList,
  tuningApply,
}));

function sug(overrides: Partial<TuningSuggestion> = {}): TuningSuggestion {
  return {
    table: "Attendance",
    equality: ["AcadSessId"],
    inequality: ["PunchingDate"],
    included: [],
    impact: 94.79,
    user_seeks: 1,
    user_scans: 0,
    statement: "SELECT COUNT(*) FROM dbo.Attendance WHERE AcadSessId = 1",
    ...overrides,
  };
}

beforeEach(() => {
  browseCatalog.mockResolvedValue([
    { id: "db:TestDb", name: "TestDb", type_tag: "nvarchar", parent_id: null },
    { id: "db:TestDb2", name: "TestDb2", type_tag: "nvarchar", parent_id: null },
  ]);
  tuningList.mockResolvedValue([sug()]);
  tuningApply.mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("keyOf", () => {
  it("equality leads, inequality follows", () => {
    expect(keyOf(sug())).toEqual(["AcadSessId", "PunchingDate"]);
    expect(keyOf(sug({ equality: [], inequality: ["PersonId"] }))).toEqual(["PersonId"]);
    expect(keyOf(sug({ equality: [], inequality: [] }))).toEqual([]);
  });
});

describe("ddlOf", () => {
  it("mirrors the backend CREATE INDEX with the INCLUDE list", () => {
    expect(ddlOf(sug({ included: ["Remark"] }))).toBe(
      "CREATE INDEX [IX_Attendance_AcadSessId_PunchingDate] ON [Attendance] ([AcadSessId], [PunchingDate]) INCLUDE ([Remark])",
    );
  });

  it("omits INCLUDE when there are no included columns", () => {
    expect(ddlOf(sug())).toBe(
      "CREATE INDEX [IX_Attendance_AcadSessId_PunchingDate] ON [Attendance] ([AcadSessId], [PunchingDate])",
    );
  });
});

describe("TuningPanel component", () => {
  it("defaults the picker to the connection database and loads its suggestions", async () => {
    render(<TuningPanel connId="c1" defaultDatabase="TestDb2" />);
    await waitFor(() => expect(tuningList).toHaveBeenCalledWith("c1", "TestDb2"));
    const select = screen.getByLabelText(t.tuning.database) as HTMLSelectElement;
    expect(select.value).toBe("TestDb2");
    // The row reaches the DOM: table + key columns + formatted impact.
    expect(screen.getByText("Attendance")).toBeTruthy();
    expect(screen.getByText("AcadSessId, PunchingDate")).toBeTruthy();
    expect(screen.getByText("94.8%")).toBeTruthy();
  });

  it("falls back to the first database when the default is not in the list", async () => {
    render(<TuningPanel connId="c1" defaultDatabase="Missing" />);
    await waitFor(() => expect(tuningList).toHaveBeenCalledWith("c1", "TestDb"));
  });

  it("switches the target database from the picker", async () => {
    render(<TuningPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(tuningList).toHaveBeenCalledWith("c1", "TestDb"));
    const select = screen.getByLabelText(t.tuning.database);
    fireEvent.change(select, { target: { value: "TestDb2" } });
    await waitFor(() => expect(tuningList).toHaveBeenCalledWith("c1", "TestDb2"));
  });

  it("shows the empty state when the database has no suggestions", async () => {
    tuningList.mockResolvedValue([]);
    render(<TuningPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(screen.getByText(t.tuning.noSuggestions)).toBeTruthy());
  });

  it("selecting a row shows the DDL preview", async () => {
    render(<TuningPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(tuningList).toHaveBeenCalledWith("c1", "TestDb"));
    // No preview before selection.
    expect(screen.queryByText(t.tuning.ddl)).toBeNull();
    fireEvent.click(screen.getByText("Attendance"));
    expect(screen.getByText(t.tuning.ddl)).toBeTruthy();
    expect(
      screen.getByText(
        "CREATE INDEX [IX_Attendance_AcadSessId_PunchingDate] ON [Attendance] ([AcadSessId], [PunchingDate])",
      ),
    ).toBeTruthy();
  });

  it("Apply sends tuningApply with the suggestion's columns and reloads", async () => {
    render(<TuningPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(tuningList).toHaveBeenCalledWith("c1", "TestDb"));
    fireEvent.click(screen.getByText(t.tuning.apply));
    await waitFor(() =>
      expect(tuningApply).toHaveBeenCalledWith("c1", "TestDb", {
        table: "Attendance",
        equality: ["AcadSessId"],
        inequality: ["PunchingDate"],
        included: [],
      }),
    );
    // The list reloads after applying (the DMV entry is consumed).
    await waitFor(() => expect(tuningList).toHaveBeenCalledTimes(2));
  });

  it("a failed apply surfaces the error and keeps the list", async () => {
    tuningApply.mockRejectedValueOnce("Msg 1917: index name already exists");
    render(<TuningPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(tuningList).toHaveBeenCalledWith("c1", "TestDb"));
    fireEvent.click(screen.getByText(t.tuning.apply));
    await waitFor(() =>
      expect(screen.getByText("Msg 1917: index name already exists")).toBeTruthy(),
    );
    // The suggestion row is still there (no reload happened on failure).
    expect(screen.getByText("Attendance")).toBeTruthy();
    expect(tuningList).toHaveBeenCalledTimes(1);
  });

  it("renders distinct rows when key columns match but INCLUDE lists differ", async () => {
    // Audit: the DMV can emit two groups with identical key columns but
    // different INCLUDE lists; the row key must not collide (React warns and
    // reconciliation misbehaves on updates).
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    tuningList.mockResolvedValue([
      sug({ included: ["Remark"] }),
      sug({ included: ["Coords"], impact: 80 }),
    ]);
    render(<TuningPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(screen.getByText("Remark")).toBeTruthy());
    expect(screen.getByText("Coords")).toBeTruthy();
    expect(document.querySelectorAll(".nv-st-table tbody tr").length).toBe(2);
    expect(spy.mock.calls.some((c) => String(c[0]).includes("same key"))).toBe(false);
    spy.mockRestore();
  });
});