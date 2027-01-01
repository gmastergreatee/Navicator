// @vitest-environment jsdom
/**
 * R2.5 contract (src/components/IndexesPanel.tsx):
 *
 * - parseColList: comma-separated text → trimmed, non-empty entries.
 * - formFromRow: prefill from a stored row; fill factor 0 (server default)
 *   shows blank; an unfiltered index leaves the filter blank.
 * - reqFromForm: columns parsed, blank filter / fill factor nulled.
 * - Component: DB picker defaults to the connection's database when present
 *   (else the first entry); index rows render; create submits indexesCreate;
 *   Edit prefills the form and submits indexesEdit; Rebuild / Reorganize call
 *   their commands; Drop is a two-step inline confirm.
 *
 * The api module is mocked (same pattern as QueryStorePanel.test.tsx).
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import IndexesPanel, { formFromRow, parseColList, reqFromForm } from "./IndexesPanel";
import type { IxInfo } from "../api";
import { en as t } from "../i18n/en";

const browseCatalog = vi.hoisted(() => vi.fn());
const indexesList = vi.hoisted(() => vi.fn());
const indexesCreate = vi.hoisted(() => vi.fn());
const indexesEdit = vi.hoisted(() => vi.fn());
const indexesRebuild = vi.hoisted(() => vi.fn());
const indexesReorganize = vi.hoisted(() => vi.fn());
const indexesDrop = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({
  browseCatalog,
  indexesList,
  indexesCreate,
  indexesEdit,
  indexesRebuild,
  indexesReorganize,
  indexesDrop,
}));

function ixRow(overrides: Partial<IxInfo> = {}): IxInfo {
  return {
    table: "Student",
    name: "PK__Student__32C52B99C93FF4D0",
    type_desc: "CLUSTERED",
    unique: true,
    is_primary_key: true,
    is_unique_constraint: true,
    fill_factor: 0,
    has_filter: false,
    filter_definition: "",
    key_columns: "Id",
    include_columns: "",
    seeks: 120,
    scans: 8,
    lookups: 40,
    updates: 3,
    last_usage: "2027-01-01 17:00:00.000",
    ...overrides,
  };
}

beforeEach(() => {
  browseCatalog.mockResolvedValue([
    { id: "db:TestDb", name: "TestDb", type_tag: "nvarchar", parent_id: null },
    { id: "db:TestDb2", name: "TestDb2", type_tag: "nvarchar", parent_id: null },
  ]);
  indexesList.mockResolvedValue([ixRow()]);
  indexesCreate.mockResolvedValue(undefined);
  indexesEdit.mockResolvedValue(undefined);
  indexesRebuild.mockResolvedValue(undefined);
  indexesReorganize.mockResolvedValue(undefined);
  indexesDrop.mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("parseColList", () => {
  it("splits on commas and trims, dropping empty entries", () => {
    expect(parseColList("Name, Id DESC")).toEqual(["Name", "Id DESC"]);
    expect(parseColList(" a , b , ")).toEqual(["a", "b"]);
    expect(parseColList("")).toEqual([]);
    expect(parseColList("  ")).toEqual([]);
  });
});

describe("formFromRow", () => {
  it("prefills key/include columns and a non-zero fill factor", () => {
    const f = formFromRow(ixRow({ fill_factor: 70, key_columns: "Name, Id DESC", include_columns: "Email" }));
    expect(f.tableName).toBe("Student");
    expect(f.ixName).toBe("PK__Student__32C52B99C93FF4D0");
    expect(f.keyCols).toBe("Name, Id DESC");
    expect(f.includeCols).toBe("Email");
    expect(f.fillFactor).toBe("70");
  });

  it("shows a blank fill factor for the server default (0)", () => {
    expect(formFromRow(ixRow({ fill_factor: 0 })).fillFactor).toBe("");
  });

  it("leaves the filter blank for an unfiltered index", () => {
    expect(formFromRow(ixRow({ has_filter: false, filter_definition: "" })).filter).toBe("");
  });

  it("carries the filter text when a filtered index is edited", () => {
    const f = formFromRow(ixRow({ has_filter: true, filter_definition: "[Grade] > 0" }));
    expect(f.filter).toBe("[Grade] > 0");
  });
});

describe("reqFromForm", () => {
  it("parses columns and nulls blank filter / fill factor", () => {
    const req = reqFromForm({
      tableName: "Student",
      ixName: "IX_Student_Name",
      unique: true,
      keyCols: "Name, Id DESC",
      includeCols: "Email",
      filter: "",
      fillFactor: "",
    });
    expect(req).toEqual({
      table: "Student",
      name: "IX_Student_Name",
      unique: true,
      key_columns: ["Name", "Id DESC"],
      include_columns: ["Email"],
      filter: null,
      fill_factor: null,
    });
  });

  it("keeps a provided filter and numeric fill factor", () => {
    const req = reqFromForm({
      tableName: "Student",
      ixName: "IX_Student_Grade",
      unique: false,
      keyCols: "Grade",
      includeCols: "",
      filter: "[Grade] > 0",
      fillFactor: "70",
    });
    expect(req.filter).toBe("[Grade] > 0");
    expect(req.fill_factor).toBe(70);
    expect(req.unique).toBe(false);
  });
});

describe("IndexesPanel component", () => {
  it("defaults the picker to the connection database and loads its indexes", async () => {
    render(<IndexesPanel connId="c1" defaultDatabase="TestDb2" />);
    await waitFor(() => expect(indexesList).toHaveBeenCalledWith("c1", "TestDb2"));
    const select = screen.getByLabelText(t.indexes.database) as HTMLSelectElement;
    expect(select.value).toBe("TestDb2");
    // The row reaches the DOM: table + index name + usage counters.
    expect(screen.getByText("Student")).toBeTruthy();
    expect(screen.getByText("CLUSTERED")).toBeTruthy();
    expect(screen.getByText("120")).toBeTruthy();
  });

  it("falls back to the first database when the default is not in the list", async () => {
    render(<IndexesPanel connId="c1" defaultDatabase="Missing" />);
    await waitFor(() => expect(indexesList).toHaveBeenCalledWith("c1", "TestDb"));
  });

  it("switches the target database from the picker", async () => {
    render(<IndexesPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(indexesList).toHaveBeenCalledWith("c1", "TestDb"));
    const select = screen.getByLabelText(t.indexes.database);
    fireEvent.change(select, { target: { value: "TestDb2" } });
    await waitFor(() => expect(indexesList).toHaveBeenCalledWith("c1", "TestDb2"));
  });

  it("shows the empty state when the database has no indexes", async () => {
    indexesList.mockResolvedValue([]);
    render(<IndexesPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(screen.getByText(t.indexes.noIndexes)).toBeTruthy());
  });

  it("create submits indexesCreate with the parsed request", async () => {
    render(<IndexesPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(indexesList).toHaveBeenCalledWith("c1", "TestDb"));
    fireEvent.change(screen.getByLabelText(t.indexes.table), { target: { value: "Student" } });
    fireEvent.change(screen.getByLabelText(t.indexes.name), { target: { value: "IX_Student_Name" } });
    fireEvent.change(screen.getByLabelText(t.indexes.keyColumns), { target: { value: "Name, Id DESC" } });
    fireEvent.change(screen.getByLabelText(t.indexes.includeColumns), { target: { value: "Email" } });
    fireEvent.click(screen.getByLabelText(t.indexes.unique));
    fireEvent.click(screen.getByRole("button", { name: t.indexes.create }));
    await waitFor(() =>
      expect(indexesCreate).toHaveBeenCalledWith("c1", "TestDb", {
        table: "Student",
        name: "IX_Student_Name",
        unique: true,
        key_columns: ["Name", "Id DESC"],
        include_columns: ["Email"],
        filter: null,
        fill_factor: null,
      }),
    );
  });

  it("Edit prefills the form and submits indexesEdit with the old name", async () => {
    indexesList.mockResolvedValue([ixRow({ fill_factor: 0, key_columns: "Id" })]);
    render(<IndexesPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(indexesList).toHaveBeenCalledWith("c1", "TestDb"));
    fireEvent.click(screen.getByText(t.indexes.edit));
    // The form is prefilled from the row.
    expect((screen.getByLabelText(t.indexes.table) as HTMLInputElement).value).toBe("Student");
    expect((screen.getByLabelText(t.indexes.keyColumns) as HTMLInputElement).value).toBe("Id");
    // Change the fill factor, then update.
    fireEvent.change(screen.getByLabelText(t.indexes.fillFactor), { target: { value: "70" } });
    fireEvent.click(screen.getByRole("button", { name: t.indexes.update }));
    await waitFor(() =>
      expect(indexesEdit).toHaveBeenCalledWith("c1", "TestDb", "PK__Student__32C52B99C93FF4D0", {
        table: "Student",
        name: "PK__Student__32C52B99C93FF4D0",
        unique: true,
        key_columns: ["Id"],
        include_columns: [],
        filter: null,
        fill_factor: 70,
      }),
    );
  });

  it("Rebuild calls the backend command for the row", async () => {
    render(<IndexesPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(indexesList).toHaveBeenCalledWith("c1", "TestDb"));
    fireEvent.click(screen.getByText(t.indexes.rebuild));
    await waitFor(() =>
      expect(indexesRebuild).toHaveBeenCalledWith("c1", "TestDb", "Student", "PK__Student__32C52B99C93FF4D0", null),
    );
  });

  it("Reorganize calls the backend command for the row", async () => {
    render(<IndexesPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(indexesList).toHaveBeenCalledWith("c1", "TestDb"));
    fireEvent.click(screen.getByText(t.indexes.reorganize));
    await waitFor(() =>
      expect(indexesReorganize).toHaveBeenCalledWith("c1", "TestDb", "Student", "PK__Student__32C52B99C93FF4D0"),
    );
  });

  it("Drop is a two-step inline confirm", async () => {
    render(<IndexesPanel connId="c1" defaultDatabase="TestDb" />);
    await waitFor(() => expect(indexesList).toHaveBeenCalledWith("c1", "TestDb"));
    fireEvent.click(screen.getByText(t.indexes.drop));
    // First click only arms — nothing has been sent yet.
    expect(indexesDrop).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText(t.indexes.confirmDrop));
    await waitFor(() =>
      expect(indexesDrop).toHaveBeenCalledWith("c1", "TestDb", "Student", "PK__Student__32C52B99C93FF4D0"),
    );
  });
});