// @vitest-environment jsdom
/**
 * R3.2 contract (src/components/ObjectDetailsPanel.tsx):
 *
 * - metaColumns: union of wire meta keys in first-appearance order.
 * - columnLabel: dictionary labels for name/kind + known meta keys; unknown
 *   keys humanize their raw snake_case name.
 * - cellText: name → label, kind → kindLabel, meta → formatValue (missing → em dash).
 * - filterNodes: case-insensitive substring across name, kind and meta values;
 *   blank/whitespace-only query keeps all rows.
 * - sortNodes: display-text sort, dir -1 reverses.
 * - Component: loads catalog_browse for the selection's parent ("" = root),
 *   opens the pooled session only when the store says none is open, renders
 *   Name/Kind + meta-union columns, sorts by header click (aria-sort flips),
 *   filters client-side (and the filter resets when navigation re-parents the
 *   grid; a fully filtered-out level shows a distinct "no rows match" state),
 *   double-click selects the node in the tree, stale
 *   loads never overwrite newer ones, errors surface, empty state renders.
 *
 * The api module is mocked (same pattern as SlowQueriesPanel.test.tsx, plus the
 * editor-tab trio workspace.ts imports at module-eval time); the REAL store is
 * used so selection changes drive reloads exactly as in the app.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ObjectDetailsPanel, {
  cellText,
  columnLabel,
  filterNodes,
  metaColumns,
  sortNodes,
} from "./ObjectDetailsPanel";
import type { TreeNode } from "../api";
import { en as t } from "../i18n/en";
import { store } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";

const openConnection = vi.hoisted(() => vi.fn());
const browseCatalog = vi.hoisted(() => vi.fn());
const editorTabDelete = vi.hoisted(() => vi.fn());
const editorTabSave = vi.hoisted(() => vi.fn());
const editorTabsList = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({
  openConnection,
  browseCatalog,
  editorTabDelete,
  editorTabSave,
  editorTabsList,
}));

function node(overrides: Partial<TreeNode> = {}): TreeNode {
  return {
    id: "db:TestDb",
    kind: "database",
    label: "TestDb",
    has_children: true,
    meta: {},
    ...overrides,
  };
}

function columnNode(overrides: Partial<TreeNode> = {}): TreeNode {
  return node({
    id: "table:TestDb:dbo:Attendance:column:PersonId",
    kind: "column",
    label: "PersonId",
    meta: { type: "int", nullable: false, identity: true },
    ...overrides,
  });
}

beforeEach(() => {
  openConnection.mockResolvedValue(undefined);
  browseCatalog.mockResolvedValue([]);
  store.set({
    selectedNode: null,
    settings: structuredClone(DEFAULT_SETTINGS),
    sessionsOpen: {},
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("metaColumns", () => {
  it("unions meta keys in first-appearance order", () => {
    const rows = [
      columnNode({ meta: { type: "int", nullable: false } }),
      node({ meta: { qualified_name: "dbo.Attendance" } }),
    ];
    expect(metaColumns(rows)).toEqual(["type", "nullable", "qualified_name"]);
  });

  it("empty rows and rows without meta yield no columns", () => {
    expect(metaColumns([])).toEqual([]);
    expect(metaColumns([node()])).toEqual([]);
  });
});

describe("columnLabel", () => {
  it("maps the fixed columns and known meta keys to dictionary labels", () => {
    expect(columnLabel("name")).toBe(t.objectDetails.name);
    expect(columnLabel("kind")).toBe(t.objectDetails.kind);
    expect(columnLabel("qualified_name")).toBe(t.node.qualifiedName);
    expect(columnLabel("nullable")).toBe(t.node.nullable);
    expect(columnLabel("key_columns")).toBe(t.node.keyColumns);
  });

  it("humanizes unknown snake_case keys so future metadata still reads", () => {
    expect(columnLabel("foo_bar")).toBe("Foo Bar");
    expect(columnLabel("custom")).toBe("Custom");
  });
});

describe("cellText", () => {
  it("name renders the label and kind the kind label", () => {
    expect(cellText(columnNode(), "name")).toBe("PersonId");
    expect(cellText(columnNode(), "kind")).toBe(t.node.kindColumn);
  });

  it("meta renders formatted values, missing keys render the em dash", () => {
    expect(cellText(columnNode(), "type")).toBe("int");
    expect(cellText(columnNode(), "nullable")).toBe(t.node.no);
    expect(cellText(node(), "type")).toBe(t.node.unknown);
  });
});

describe("filterNodes", () => {
  it("empty or whitespace-only query keeps all rows", () => {
    const rows = [node(), columnNode()];
    expect(filterNodes(rows, "").length).toBe(2);
    expect(filterNodes(rows, "   ").length).toBe(2);
  });

  it("matches case-insensitively across name, kind and meta values", () => {
    const rows = [node(), columnNode()];
    expect(filterNodes(rows, "testdb").length).toBe(1);
    expect(filterNodes(rows, "COLUMN").length).toBe(1);
    expect(filterNodes(rows, "int").length).toBe(1);
    expect(filterNodes(rows, "nosuchtext").length).toBe(0);
  });
});

describe("sortNodes", () => {
  it("sorts by display text ascending; dir -1 reverses", () => {
    const rows = [
      node({ id: "db:Zeta", label: "Zeta" }),
      node({ id: "db:Alpha", label: "Alpha" }),
    ];
    const asc = sortNodes(rows, "name", 1).map((r) => r.label);
    expect(asc).toEqual(["Alpha", "Zeta"]);
    const desc = sortNodes(rows, "name", -1).map((r) => r.label);
    expect(desc).toEqual(["Zeta", "Alpha"]);
  });
});

describe("ObjectDetailsPanel component", () => {
  it("lists the server root when nothing is selected and opens the session", async () => {
    browseCatalog.mockResolvedValue([node(), node({ id: "db:TempDb", label: "TempDb" })]);
    render(<ObjectDetailsPanel connId="c1" />);
    await waitFor(() => expect(openConnection).toHaveBeenCalledWith("c1"));
    await waitFor(() => expect(browseCatalog).toHaveBeenCalledWith("c1", "", false));
    expect(screen.getByText("TestDb")).toBeTruthy();
    expect(screen.getByText("TempDb")).toBeTruthy();
    expect(screen.getByText(t.objectDetails.rootHint)).toBeTruthy();
  });

  it("does not open a session the store already reports open", async () => {
    store.set({ sessionsOpen: { c1: true } });
    render(<ObjectDetailsPanel connId="c1" />);
    await waitFor(() => expect(browseCatalog).toHaveBeenCalledTimes(1));
    expect(openConnection).not.toHaveBeenCalled();
  });

  it("browses the selected node's children", async () => {
    store.set({ selectedNode: node({ id: "db:TestDb" }) });
    render(<ObjectDetailsPanel connId="c1" />);
    await waitFor(() => expect(browseCatalog).toHaveBeenCalledWith("c1", "db:TestDb", false));
    expect(screen.getByText(`${t.objectDetails.contentsOf} TestDb`)).toBeTruthy();
  });

  it("honors the show-system-objects setting", async () => {
    store.set({ settings: { ...structuredClone(DEFAULT_SETTINGS), showSystemObjects: true } });
    render(<ObjectDetailsPanel connId="c1" />);
    await waitFor(() => expect(browseCatalog).toHaveBeenCalledWith("c1", "", true));
  });

  it("renders Name/Kind plus the meta-union columns with dictionary labels", async () => {
    browseCatalog.mockResolvedValue([
      node({ meta: { qualified_name: "dbo.Attendance" } }),
      columnNode(),
    ]);
    render(<ObjectDetailsPanel connId="c1" />);
    await waitFor(() => expect(browseCatalog).toHaveBeenCalledTimes(1));
    const headers = Array.from(document.querySelectorAll(".nv-st-table th button")).map((b) =>
      b.textContent?.replace(/ [▲▼]$/, ""),
    );
    expect(headers).toEqual([
      t.objectDetails.name,
      t.objectDetails.kind,
      t.node.qualifiedName,
      t.node.type,
      t.node.nullable,
      t.node.identity,
    ]);
    expect(screen.getByText("dbo.Attendance")).toBeTruthy();
    expect(screen.getByText("int")).toBeTruthy();
  });

  it("sorts by header click, flipping direction on the second press", async () => {
    browseCatalog.mockResolvedValue([
      node({ id: "db:Zeta", label: "Zeta" }),
      node({ id: "db:Alpha", label: "Alpha" }),
    ]);
    render(<ObjectDetailsPanel connId="c1" />);
    await waitFor(() => expect(browseCatalog).toHaveBeenCalledTimes(1));
    const rows = () =>
      Array.from(document.querySelectorAll(".nv-st-table tbody tr")).map((tr) =>
        (tr as HTMLTableRowElement).cells[0]?.textContent,
      );
    expect(rows()).toEqual(["Zeta", "Alpha"]); // backend order preserved
    const nameBtn = screen.getByRole("button", { name: t.objectDetails.name });
    fireEvent.click(nameBtn);
    await waitFor(() => expect(rows()).toEqual(["Alpha", "Zeta"]));
    expect(nameBtn.closest("th")?.getAttribute("aria-sort")).toBe("ascending");
    fireEvent.click(nameBtn);
    await waitFor(() => expect(rows()).toEqual(["Zeta", "Alpha"]));
    expect(nameBtn.closest("th")?.getAttribute("aria-sort")).toBe("descending");
  });

  it("filter narrows the loaded rows client-side", async () => {
    browseCatalog.mockResolvedValue([
      node({ id: "db:Attendance", label: "Attendance" }),
      columnNode(),
    ]);
    render(<ObjectDetailsPanel connId="c1" />);
    await waitFor(() => expect(browseCatalog).toHaveBeenCalledTimes(1));
    const input = screen.getByLabelText(t.objectDetails.filter);
    fireEvent.change(input, { target: { value: "attend" } });
    await waitFor(() =>
      expect(document.querySelectorAll(".nv-st-table tbody tr").length).toBe(1),
    );
    expect(screen.getByText("Attendance")).toBeTruthy();
    expect(screen.queryByText("PersonId")).toBeNull();
  });

  it("clears the filter when navigation re-parents the grid", async () => {
    browseCatalog
      .mockResolvedValueOnce([node({ id: "db:Attendance", label: "Attendance" }), columnNode()])
      .mockResolvedValueOnce([columnNode({ id: "table:Attendance:column:PersonId", label: "PersonId" })]);
    render(<ObjectDetailsPanel connId="c1" />);
    await waitFor(() => expect(browseCatalog).toHaveBeenCalledTimes(1));
    const input = screen.getByLabelText(t.objectDetails.filter) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "attend" } });
    await waitFor(() => expect(document.querySelectorAll(".nv-st-table tbody tr").length).toBe(1));
    // Double-click the surviving row -> selectNode re-parents the panel; the
    // stale filter must not hide the new level's children.
    fireEvent.doubleClick(screen.getByText("Attendance"));
    await waitFor(() => expect(browseCatalog).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(input.value).toBe(""));
    expect(screen.getByText("PersonId")).toBeTruthy();
  });

  it("shows a distinct message when rows exist but the filter matches none", async () => {
    browseCatalog.mockResolvedValue([columnNode()]);
    render(<ObjectDetailsPanel connId="c1" />);
    await waitFor(() => expect(browseCatalog).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByLabelText(t.objectDetails.filter), {
      target: { value: "zzzq" },
    });
    await waitFor(() => expect(screen.getByText(t.objectDetails.emptyFilter)).toBeTruthy());
    expect(screen.queryByText(t.objectDetails.empty)).toBeNull();
  });

  it("double-click selects the node in the tree", async () => {
    const row = columnNode();
    browseCatalog.mockResolvedValue([row]);
    render(<ObjectDetailsPanel connId="c1" />);
    await waitFor(() => expect(browseCatalog).toHaveBeenCalledTimes(1));
    fireEvent.doubleClick(screen.getByText("PersonId"));
    expect(store.getState().selectedNode?.id).toBe(row.id);
  });

  it("a stale load never overwrites a newer selection (#125 discipline)", async () => {
    let resolveOld!: (v: TreeNode[]) => void;
    let resolveNew!: (v: TreeNode[]) => void;
    browseCatalog
      .mockImplementationOnce(() => new Promise((res) => { resolveOld = res; }))
      .mockImplementationOnce(() => new Promise((res) => { resolveNew = res; }));
    store.set({ selectedNode: node({ id: "db:Old", label: "Old" }) });
    render(<ObjectDetailsPanel connId="c1" />);
    await waitFor(() => expect(browseCatalog).toHaveBeenCalledTimes(1));
    act(() => {
      store.set({ selectedNode: node({ id: "db:New", label: "New" }) });
    });
    await waitFor(() => expect(browseCatalog).toHaveBeenCalledTimes(2));
    act(() => {
      resolveNew([node({ id: "db:New:table:T", label: "Fresh" })]);
    });
    await waitFor(() => expect(screen.getByText("Fresh")).toBeTruthy());
    act(() => {
      resolveOld([node({ id: "db:Old:table:O", label: "Stale" })]);
    });
    await waitFor(() => expect(screen.queryByText("Stale")).toBeNull());
    expect(screen.getByText("Fresh")).toBeTruthy();
  });

  it("shows the empty state when the level has no objects", async () => {
    render(<ObjectDetailsPanel connId="c1" />);
    await waitFor(() => expect(screen.getByText(t.objectDetails.empty)).toBeTruthy());
  });

  it("surfaces string and Error load failures", async () => {
    browseCatalog.mockRejectedValueOnce("Msg 1087: VIEW SERVER STATE permission");
    render(<ObjectDetailsPanel connId="c1" />);
    await waitFor(() =>
      expect(screen.getByText("Msg 1087: VIEW SERVER STATE permission")).toBeTruthy(),
    );
    cleanup();
    browseCatalog.mockRejectedValueOnce(new Error("no open session for 'c1'"));
    render(<ObjectDetailsPanel connId="c1" />);
    await waitFor(() => expect(screen.getByText("no open session for 'c1'")).toBeTruthy());
  });
});