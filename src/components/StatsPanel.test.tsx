// @vitest-environment jsdom
/**
 * R2.6 contract (src/components/StatsPanel.tsx):
 *
 * - parseColList: comma-separated text → trimmed, non-empty entries.
 * - reqFromForm: columns parsed, blank filter nulled; sampling is fullscan XOR
 *   sample percent (fullscan nulls the sample; a blank sample nulls it too).
 * - tablesOf: distinct table names in first-seen order.
 * - Component: DB picker defaults to the connection's database when present
 *   (else the first entry); stats rows render with DMV counters; the table
 *   picker narrows the list client-side; create submits statsCreate; Update
 *   sends a fullscan refresh; the No-recompute button toggles the flag; Drop
 *   is a two-step inline confirm.
 *
 * The api module is mocked (same pattern as IndexesPanel.test.tsx).
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import StatsPanel, { parseColList, reqFromForm, tablesOf } from "./StatsPanel";
import type { StatsInfo } from "../api";
import { en as t } from "../i18n/en";

const browseCatalog = vi.hoisted(() => vi.fn());
const statsList = vi.hoisted(() => vi.fn());
const statsCreate = vi.hoisted(() => vi.fn());
const statsUpdate = vi.hoisted(() => vi.fn());
const statsDrop = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({
  browseCatalog,
  statsList,
  statsCreate,
  statsUpdate,
  statsDrop,
}));

function stRow(overrides: Partial<StatsInfo> = {}): StatsInfo {
  return {
    table: "Student",
    name: "Stats_Student_FirstName",
    auto_created: false,
    user_created: true,
    no_recompute: false,
    has_filter: true,
    filter_definition: "[IsActive]=(1)",
    columns: "FirstName",
    last_updated: "2027-01-02 10:00:00.000",
    rows: 1232,
    rows_sampled: 1232,
    steps: 199,
    modification_counter: 548,
    ...overrides,
  };
}

beforeEach(() => {
  browseCatalog.mockResolvedValue([
    { id: "db:TestDb", name: "TestDb", type_tag: "nvarchar", parent_id: null },
    { id: "db:TestDb2", name: "TestDb2", type_tag: "nvarchar", parent_id: null },
  ]);
  statsList.mockResolvedValue([stRow()]);
  statsCreate.mockResolvedValue(undefined);
  statsUpdate.mockResolvedValue(undefined);
  statsDrop.mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("parseColList", () => {
  it("splits on commas and trims, dropping empty entries", () => {
    expect(parseColList("FirstName, LastName")).toEqual(["FirstName", "LastName"]);
    expect(parseColList(" a , b , ")).toEqual(["a", "b"]);
    expect(parseColList("")).toEqual([]);
    expect(parseColList("  ")).toEqual([]);
  });
});

describe("reqFromForm", () => {
  it("parses columns and nulls the blank filter under fullscan", () => {
    const req = reqFromForm({
      tableName: "Student",
      statsName: "Stats_Student_Name",
      columns: "FirstName, LastName",
      filter: "",
      fullscan: true,
      samplePercent: "",
    });
    expect(req).toEqual({
      table: "Student",
      name: "Stats_Student_Name",
      columns: ["FirstName", "LastName"],
      filter: null,
      fullscan: true,
      sample_percent: null,
    });
  });

  it("carries a sample percent when fullscan is off", () => {
    const req = reqFromForm({
      tableName: "Student",
      statsName: "S",
      columns: "Grade",
      filter: "[Grade] > 0",
      fullscan: false,
      samplePercent: "30",
    });
    expect(req.filter).toBe("[Grade] > 0");
    expect(req.fullscan).toBe(false);
    expect(req.sample_percent).toBe(30);
  });

  it("nulls the sample percent when fullscan is on (XOR rule)", () => {
    const req = reqFromForm({
      tableName: "Student",
      statsName: "S",
      columns: "Grade",
      filter: "",
      fullscan: true,
      samplePercent: "30",
    });
    expect(req.fullscan).toBe(true);
    expect(req.sample_percent).toBe(null);
  });
});

describe("tablesOf", () => {
  it("returns distinct table names in first-seen order", () => {
    expect(
      tablesOf([stRow({ table: "Student" }), stRow({ table: "Course" }), stRow({ table: "Student" })]),
    ).toEqual(["Student", "Course"]);
    expect(tablesOf([])).toEqual([]);
  });
});

describe("StatsPanel component", () => {
  it("defaults the picker to the connection database and loads its statistics", async () => {
    render(<StatsPanel connId="c1" defaultDatabase="TestDb2" />);
    await waitFor(() => expect(statsList).toHaveBeenCalledWith("c1", "TestDb2"));
    const select = screen.getByLabelText(t.stats.database) as HTMLSelectElement;
    expect(select.value).toBe("TestDb2");
    // The row reaches the DOM: table + statistic name + DMV counters.
    // "Student" appears in both the table-picker option and the stats cell.
    expect(screen.getAllByText("Student").length).toBeGreaterThan(0);
    expect(screen.getByText("Stats_Student_FirstName")).toBeTruthy();
    // rows and rows_sampled are both 1232 -> "1,232" twice.
    expect(screen.getAllByText("1,232").length).toBeGreaterThan(0);
  });

  it("falls back to the first database when the default is not in the list", async () => {
    render(<StatsPanel connId="c1" defaultDatabase="Missing" />);
    await waitFor(() => expect(statsList).toHaveBeenCalledWith("c1", "TestDb"));
  });

  it("switches the target database from the picker", async () => {
    render(<StatsPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(statsList).toHaveBeenCalledWith("c1", "TestDb"));
    const select = screen.getByLabelText(t.stats.database);
    fireEvent.change(select, { target: { value: "TestDb2" } });
    await waitFor(() => expect(statsList).toHaveBeenCalledWith("c1", "TestDb2"));
  });

  it("shows the empty state when the database has no statistics", async () => {
    statsList.mockResolvedValue([]);
    render(<StatsPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(screen.getByText(t.stats.noStats)).toBeTruthy());
  });

  it("the table picker narrows the list client-side", async () => {
    statsList.mockResolvedValue([
      stRow({ table: "Student", name: "S_Student" }),
      stRow({ table: "Course", name: "S_Course" }),
    ]);
    render(<StatsPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(statsList).toHaveBeenCalledWith("c1", "TestDb"));
    // Both tables visible under "All tables".
    expect(screen.getByText("S_Student")).toBeTruthy();
    expect(screen.getByText("S_Course")).toBeTruthy();
    // Narrow to Course: only its statistic remains.
    fireEvent.change(screen.getByLabelText(t.stats.tableFilter), { target: { value: "Course" } });
    expect(screen.getByText("S_Course")).toBeTruthy();
    expect(screen.queryByText("S_Student")).toBeNull();
  });

  it("create submits statsCreate with the parsed request", async () => {
    render(<StatsPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(statsList).toHaveBeenCalledWith("c1", "TestDb"));
    fireEvent.change(screen.getByLabelText(t.stats.table), { target: { value: "Student" } });
    fireEvent.change(screen.getByLabelText(t.stats.statsName), { target: { value: "IX_Student_Name" } });
    fireEvent.change(screen.getByLabelText(t.stats.columns), { target: { value: "Name, Id" } });
    fireEvent.change(screen.getByLabelText(t.stats.filter), { target: { value: "[Grade] > 0" } });
    // Turn fullscan off so the sample percent is accepted.
    fireEvent.click(screen.getByLabelText(t.stats.fullscan));
    fireEvent.change(screen.getByLabelText(t.stats.samplePercent), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: t.stats.create }));
    await waitFor(() =>
      expect(statsCreate).toHaveBeenCalledWith("c1", "TestDb", {
        table: "Student",
        name: "IX_Student_Name",
        columns: ["Name", "Id"],
        filter: "[Grade] > 0",
        fullscan: false,
        sample_percent: 30,
      }),
    );
  });

  it("Update sends a fullscan refresh for the row", async () => {
    render(<StatsPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(statsList).toHaveBeenCalledWith("c1", "TestDb"));
    fireEvent.click(screen.getByText(t.stats.update));
    await waitFor(() =>
      expect(statsUpdate).toHaveBeenCalledWith("c1", "TestDb", "Student", "Stats_Student_FirstName", {
        fullscan: true,
        sample_percent: null,
        no_recompute: false,
      }),
    );
  });

  it("the No-recompute button toggles the auto-update flag", async () => {
    render(<StatsPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(statsList).toHaveBeenCalledWith("c1", "TestDb"));
    // Row starts with no_recompute=false; the button turns it ON.
    fireEvent.click(screen.getByText(t.stats.noRecompute));
    await waitFor(() =>
      expect(statsUpdate).toHaveBeenCalledWith("c1", "TestDb", "Student", "Stats_Student_FirstName", {
        fullscan: false,
        sample_percent: null,
        no_recompute: true,
      }),
    );
  });

  it("Drop is a two-step inline confirm", async () => {
    render(<StatsPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(statsList).toHaveBeenCalledWith("c1", "TestDb"));
    fireEvent.click(screen.getByText(t.stats.drop));
    // First click only arms — nothing has been sent yet.
    expect(statsDrop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(t.stats.confirmDrop));
    await waitFor(() =>
      expect(statsDrop).toHaveBeenCalledWith("c1", "TestDb", "Student", "Stats_Student_FirstName"),
    );
  });
});