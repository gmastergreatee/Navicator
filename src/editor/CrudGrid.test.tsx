// @vitest-environment jsdom
/**
 * CRUD grid component contract (src/editor/CrudGrid.tsx). Covers: loading
 * note, load error + retry, header with key glyph, empty-table note, read-only
 * banner + edit gating, warning/save-error/conflict banners, click selection,
 * double-click/Enter/F2 edit start, Enter commit + dirty class, Escape cancel,
 * blur commit, revert-to-original pops the edit, bit coercion, empty→NULL on
 * nullable cells, keyboard navigation (arrows), Delete row-mark toggle,
 * Ctrl+Z undo, insert rows (add/edit/remove), save enable/disable + committed
 * buffer clear + reload, and scroll-past-page fetching. The api module is
 * fully mocked; the gridStore is reset per test.
 */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { store } from "../state/store";

const { mockOpen, mockSave } = vi.hoisted(() => ({
  mockOpen: vi.fn(),
  mockSave: vi.fn(),
}));

vi.mock("../api", () => ({
  tableOpen: (...args: unknown[]) => mockOpen(...args),
  tableSave: (...args: unknown[]) => mockSave(...args),
  queryPage: vi.fn(),
  // M4 Stage D: the identity toggle persists through settingsSet; the real
  // store's persistSettings swallows failures, but we assert on it.
  settingsSet: vi.fn().mockResolvedValue(undefined),
}));

import type { GridChange, GridColumn, GridMeta, GridOpenResult } from "../api";
import { en as t } from "../i18n/en";
import CrudGrid from "./CrudGrid";
import { docKey, GRID_PAGE_SIZE, gridStore, resetGridStore } from "./gridStore";
import { ROW_HEIGHT } from "./ResultGrid";

// --- fixtures -------------------------------------------------------------------

function column(name: string, overrides: Partial<GridColumn> = {}): GridColumn {
  return {
    name,
    type_tag: "int",
    nullable: true,
    identity: false,
    computed: false,
    default: null,
    ...overrides,
  };
}

/** (id int PK identity, name varchar) — column 0 is the key. */
function meta(overrides: Partial<GridMeta> = {}): GridMeta {
  return {
    columns: [column("id", { type_tag: "int", identity: true }), column("name", { type_tag: "varchar" })],
    key_columns: [0],
    read_only_reason: null,
    ...overrides,
  };
}

function openResult(
  rows: unknown[][],
  m: GridMeta = meta(),
  totalRows?: number | null,
): GridOpenResult {
  return {
    meta: m,
    page: {
      columns: [],
      rows,
      total_rows: totalRows === undefined ? rows.length : totalRows,
      warning: null,
    },
  };
}

const ROWS: unknown[][] = [
  [1, "alice"],
  [2, "bob"],
];

/** Row token for the keyed fixture (key_columns [0]). */
function tokenOf(id: number): string {
  return JSON.stringify([id]);
}

// --- helpers ----------------------------------------------------------------------

function docState() {
  const d = gridStore.getState().docs[docKey("c1", "n1")];
  if (d === undefined) throw new Error("grid doc missing");
  return d;
}

/** Render with a resolved first page and wait for the header. */
async function renderLoaded(
  rows: unknown[][] = ROWS,
  m: GridMeta = meta(),
  totalRows?: number | null,
) {
  mockOpen.mockResolvedValue(openResult(rows, m, totalRows));
  const view = render(<CrudGrid connectionId="c1" nodeId="n1" />);
  await waitFor(() => expect(view.container.querySelector(".nv-grid-header")).not.toBeNull());
  return view;
}

/** The td element at (rowIndex, colIndex) of the rendered window. */
function cellAt(view: ReturnType<typeof render>, rowIndex: number, colIndex: number): HTMLElement {
  const row = view.container.querySelectorAll(".nv-grid-row")[rowIndex];
  expect(row).toBeDefined();
  return row.querySelectorAll(".nv-grid-td")[colIndex] as HTMLElement;
}

function buttonsByLabel(view: ReturnType<typeof render>, label: string): HTMLElement[] {
  return Array.from(view.container.querySelectorAll("button")).filter(
    (b) => b.textContent === label,
  );
}

beforeEach(() => {
  resetGridStore();
  mockOpen.mockReset();
  mockSave.mockReset();
});

afterEach(() => {
  cleanup();
});

// --- render states ------------------------------------------------------------------

describe("render states", () => {
  it("shows the loading note while the first page is in flight", () => {
    mockOpen.mockReturnValue(new Promise(() => undefined)); // never settles
    const view = render(<CrudGrid connectionId="c1" nodeId="n1" />);
    expect(view.container.querySelector(".nv-grid-note")?.textContent).toBe(t.grid.loadingRows);
  });

  it("surfaces a load error with a retry button that refetches", async () => {
    mockOpen.mockRejectedValueOnce(new Error("boom"));
    const view = render(<CrudGrid connectionId="c1" nodeId="n1" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-error")?.textContent).toContain("boom"));

    // Retry re-attempts the open (doc exists, meta null, not loading).
    mockOpen.mockResolvedValue(openResult(ROWS));
    const retry = buttonsByLabel(view, t.grid.retry)[0];
    expect(retry).toBeDefined();
    fireEvent.click(retry);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-header")).not.toBeNull());
  });

  it("renders the header with a key glyph on key columns only", async () => {
    const view = await renderLoaded();
    const ths = Array.from(view.container.querySelectorAll(".nv-grid-th"));
    expect(ths).toHaveLength(2);
    expect(ths[0].textContent).toContain("id");
    expect(ths[1].textContent).toContain("name");
    const keys = view.container.querySelectorAll(".nv-grid-th-key");
    expect(keys).toHaveLength(1);
    expect(keys[0].parentElement?.textContent).toContain("id");
  });

  it("renders rendered rows with values and NULL ghosts", async () => {
    const view = await renderLoaded([[1, "alice"], [2, null]]);
    expect(cellAt(view, 0, 1).textContent).toBe("alice");
    expect(cellAt(view, 1, 1).querySelector(".nv-null")?.textContent).toBe(t.editor.nullValue);
  });

  it("shows the empty-table note while keeping header and toolbar", async () => {
    const view = await renderLoaded([], meta(), 0);
    expect(view.container.querySelector(".nv-grid-note")?.textContent).toBe(t.editor.noRows);
    expect(view.container.querySelector(".nv-grid-header")).not.toBeNull();
    expect(buttonsByLabel(view, t.grid.save)).toHaveLength(1);
  });

  it("shows the read-only banner and gates editing", async () => {
    const view = await renderLoaded(ROWS, meta({ read_only_reason: "views are read-only" }));
    const banner = view.container.querySelector(".nv-crud-banner");
    expect(banner?.textContent).toBe(t.grid.readOnly.replace("{reason}", "views are read-only"));

    // Double-click selects but never opens the editor.
    fireEvent.doubleClick(cellAt(view, 0, 1));
    expect(view.container.querySelector(".nv-grid-cell-input")).toBeNull();

    // Add row is disabled for read-only targets.
    const addRow = buttonsByLabel(view, t.grid.addRow)[0];
    expect((addRow as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows the page warning banner", async () => {
    mockOpen.mockResolvedValue({
      meta: meta(),
      page: { columns: [], rows: ROWS, total_rows: 2, warning: "heap table — no key" },
    });
    const view = render(<CrudGrid connectionId="c1" nodeId="n1" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-header")).not.toBeNull());
    const banner = view.container.querySelector(".nv-crud-banner.warn");
    expect(banner?.textContent).toBe("heap table — no key");
  });
});

// --- selection and editing ---------------------------------------------------------

describe("selection and editing", () => {
  it("click selects a cell; clicking the selected cell again starts editing", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1));
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 1 });
    expect(cellAt(view, 0, 1).className).toContain("selected");

    // Second click on the selected cell opens the inline editor seeded with the value.
    fireEvent.click(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe("alice");
    expect(docState().draftText).toBe("alice");
  });

  it("double-click on an unselected cell selects and edits it", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 1));
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 1 });
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    expect(input.value).toBe("alice");
  });

  it("identity columns are not editable (double-click is a no-op)", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 0)); // id — identity
    expect(docState().draftText).toBeNull();
    expect(docState().selectedCell).toBeNull();
    expect(view.container.querySelector(".nv-grid-cell-input")).toBeNull();
  });

  it("computed columns are not editable", async () => {
    const m = meta({
      columns: [column("id", { identity: true }), column("name"), column("full", { computed: true })],
    });
    const view = await renderLoaded([[1, "alice", "alice bob"]], m);
    fireEvent.doubleClick(cellAt(view, 0, 2));
    expect(docState().draftText).toBeNull();
    expect(view.container.querySelector(".nv-grid-cell-input")).toBeNull();
  });

  it("Enter commits the edit and marks the cell dirty", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "carol" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(docState().draftText).toBeNull();
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: ["carol"] });
    const cell = cellAt(view, 0, 1);
    expect(cell.className).toContain("dirty");
    expect(cell.textContent).toBe("carol"); // current value renders, not the stale one
  });

  it("Escape cancels the draft without recording an edit", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "carol" } });
    fireEvent.keyDown(input, { key: "Escape" });

    expect(docState().draftText).toBeNull();
    expect(docState().edits.size).toBe(0);
    expect(cellAt(view, 0, 1).textContent).toBe("alice");
    expect(cellAt(view, 0, 1).className).not.toContain("dirty");
  });

  it("blur commits the draft (clicking away)", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "carol" } });
    fireEvent.blur(input);

    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: ["carol"] });
    expect(cellAt(view, 0, 1).className).toContain("dirty");
  });

  it("reverting to the original value pops the edit (clean again)", async () => {
    const view = await renderLoaded();
    // Edit to carol.
    fireEvent.doubleClick(cellAt(view, 0, 1));
    let input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "carol" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: ["carol"] });

    // Edit back to alice — the draft seeds from the current value.
    fireEvent.doubleClick(cellAt(view, 0, 1));
    input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    expect(input.value).toBe("carol");
    fireEvent.change(input, { target: { value: "alice" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: [] });
    const cell = cellAt(view, 0, 1);
    expect(cell.className).not.toContain("dirty");
    expect(cell.textContent).toBe("alice");
  });

  it("bit columns coerce typed strings to booleans", async () => {
    const m = meta({ columns: [column("id", { identity: true }), column("flag", { type_tag: "bit" })] });
    const view = await renderLoaded([[1, true]], m);
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    expect(input.value).toBe("true"); // draft seeds from the rendered value
    fireEvent.change(input, { target: { value: "0" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: true, stack: [false] });
    expect(cellAt(view, 0, 1).textContent).toBe("false");
  });

  it("empty text on a nullable column commits NULL", async () => {
    const view = await renderLoaded([[1, "alice"]]);
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: [null] });
    const cell = cellAt(view, 0, 1);
    expect(cell.querySelector(".nv-null")).not.toBeNull(); // NULL ghost renders
    expect(cell.className).toContain("dirty"); // null !== "alice"
  });

  it("clicks inside the live overlay do not re-seed the draft", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "car" } });
    // A click bubbling up from the input must not reset the typed text.
    fireEvent.click(cellAt(view, 0, 1));
    expect(docState().draftText).toBe("car");
    expect((view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement).value).toBe("car");
  });
});

// --- keyboard navigation -----------------------------------------------------------

describe("keyboard navigation", () => {
  function gridOf(view: ReturnType<typeof render>): HTMLElement {
    return view.container.querySelector(".nv-result-grid") as HTMLElement;
  }

  it("arrows move the selection; vertical moves keep the column", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1)); // select (row 0, col 1)
    const grid = gridOf(view);

    fireEvent.keyDown(grid, { key: "ArrowDown" });
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(2), colIndex: 1 }); // column kept
    expect(cellAt(view, 1, 1).className).toContain("selected");

    fireEvent.keyDown(grid, { key: "ArrowUp" });
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 1 });

    fireEvent.keyDown(grid, { key: "ArrowRight" }); // clamped at the last column
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 1 });

    fireEvent.keyDown(grid, { key: "ArrowLeft" });
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 0 });
  });

  it("arrow moves with no prior selection start at the first cell", async () => {
    const view = await renderLoaded();
    fireEvent.keyDown(gridOf(view), { key: "ArrowDown" });
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(2), colIndex: 0 });
  });

  it("Enter on a selected editable cell starts editing", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1)); // select the name cell
    fireEvent.keyDown(gridOf(view), { key: "Enter" });
    expect(docState().draftText).toBe("alice");
    expect(view.container.querySelector(".nv-grid-cell-input")).not.toBeNull();
  });

  it("F2 also starts editing", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "F2" });
    expect(docState().draftText).toBe("alice");
  });

  it("Delete marks the row for deletion; pressing again unmarks", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1));
    const grid = gridOf(view);

    fireEvent.keyDown(grid, { key: "Delete" });
    expect(docState().deleted.has(tokenOf(1))).toBe(true);
    expect(view.container.querySelectorAll(".nv-grid-row")[0].className).toContain("deleted");

    fireEvent.keyDown(grid, { key: "Delete" });
    expect(docState().deleted.has(tokenOf(1))).toBe(false);
  });

  it("Ctrl+Z undoes the focused cell's last edit", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "carol" } });
    fireEvent.keyDown(input, { key: "Enter" });

    fireEvent.keyDown(gridOf(view), { key: "z", ctrlKey: true });
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: [] });
    expect(cellAt(view, 0, 1).className).not.toContain("dirty");
    expect(cellAt(view, 0, 1).textContent).toBe("alice");
  });

  it("Ctrl+Z restores an intermediate value (stack semantics)", async () => {
    const view = await renderLoaded();
    // Edit to carol, then to dave.
    fireEvent.doubleClick(cellAt(view, 0, 1));
    let input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "carol" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.doubleClick(cellAt(view, 0, 1));
    input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "dave" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: ["carol", "dave"] });

    // Undo pops the top — the intermediate value returns and stays dirty.
    fireEvent.keyDown(gridOf(view), { key: "z", ctrlKey: true });
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: ["carol"] });
    const cell = cellAt(view, 0, 1);
    expect(cell.textContent).toBe("carol");
    expect(cell.className).toContain("dirty");
  });

  it("container keys are ignored while a draft is live (the input owns them)", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 1)); // editing starts on (row 0, col 1)
    fireEvent.keyDown(gridOf(view), { key: "ArrowDown" }); // would move selection — guard drops it
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 1 }); // unchanged
  });
});

// --- insert rows --------------------------------------------------------------------

describe("insert rows", () => {
  it("add row appends an insert row and selects its first editable column", async () => {
    const view = await renderLoaded();
    fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]);

    expect(docState().inserts).toHaveLength(1);
    // id is identity (not editable) → the name column is selected.
    expect(docState().selectedCell).toEqual({ rowToken: "insert:0", colIndex: 1 });

    const rows = view.container.querySelectorAll(".nv-grid-row");
    expect(rows).toHaveLength(3);
    expect(rows[2].className).toContain("insert");
    // Untouched insert cells render empty — they take defaults on save.
    expect(cellAt(view, 2, 0).textContent).toBe("");
    expect(cellAt(view, 2, 1).textContent).toBe("");
  });

  it("editing an insert cell stores the value and renders it", async () => {
    const view = await renderLoaded();
    fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]); // selects (insert:0, col 1)

    // The cell is already selected → a click starts editing.
    fireEvent.click(cellAt(view, 2, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe(""); // untouched insert cell seeds empty
    fireEvent.change(input, { target: { value: "carol" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(docState().inserts[0]).toEqual({ 1: "carol" });
    expect(cellAt(view, 2, 1).textContent).toBe("carol");
  });

  it("Delete on an insert row removes it", async () => {
    const view = await renderLoaded();
    fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]);
    expect(docState().inserts).toHaveLength(1);

    fireEvent.keyDown(view.container.querySelector(".nv-result-grid") as HTMLElement, { key: "Delete" });
    expect(docState().inserts).toHaveLength(0);
    expect(docState().selectedCell).toBeNull();
    expect(view.container.querySelectorAll(".nv-grid-row.insert")).toHaveLength(0);
  });
});

// --- save flow ---------------------------------------------------------------------

describe("save flow", () => {
  it("save is disabled with nothing pending; an edit enables it and dispatches the update", async () => {
    const view = await renderLoaded();
    const saveBtn = buttonsByLabel(view, t.grid.save)[0] as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);

    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "carol" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(saveBtn.disabled).toBe(false);
    mockSave.mockResolvedValue({ committed: true, conflict_indices: [], inserted_ids: [] });
    fireEvent.click(saveBtn);

    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1));
    const call = mockSave.mock.calls[0];
    expect(call[0]).toBe("c1");
    expect(call[1]).toBe("n1");
    const changes = call[2] as GridChange[];
    expect(changes).toHaveLength(1);
    expect(changes[0].op).toBe("update");
    expect(call[3]).toBe(false); // force defaults to false

    // Committed: buffer cleared and page 0 reloaded under a fresh generation.
    await waitFor(() => expect(docState().edits.size).toBe(0));
    expect(docState().inserts).toHaveLength(0);
    expect(docState().deleted.size).toBe(0);
    expect(docState().lastResult?.committed).toBe(true);
    await waitFor(() => expect(mockOpen).toHaveBeenCalledTimes(2));
    const last = mockOpen.mock.calls[mockOpen.mock.calls.length - 1];
    expect(last[2]).toBe(0);
    expect(last[3]).toBe(GRID_PAGE_SIZE);
  });

  it("conflicts roll back: banner shows the count and the edit buffer survives", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "carol" } });
    fireEvent.keyDown(input, { key: "Enter" });

    mockSave.mockResolvedValue({ committed: false, conflict_indices: [0], inserted_ids: [] });
    fireEvent.click(buttonsByLabel(view, t.grid.save)[0]);

    await waitFor(() => {
      const banners = Array.from(view.container.querySelectorAll(".nv-crud-toolbar .nv-crud-banner")).map(
        (b) => b.textContent,
      );
      expect(banners).toContain("1 conflicting change(s) — nothing was saved");
    });
    // Buffer kept so the user can fix or retry.
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: ["carol"] });
    expect((buttonsByLabel(view, t.grid.save)[0] as HTMLButtonElement).disabled).toBe(false);
  });

  it("a rejected save surfaces the error and keeps the buffer", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "carol" } });
    fireEvent.keyDown(input, { key: "Enter" });

    mockSave.mockRejectedValue(new Error("boom"));
    fireEvent.click(buttonsByLabel(view, t.grid.save)[0]);

    await waitFor(() => expect(docState().saveError).toBe("boom"));
    const banners = Array.from(view.container.querySelectorAll(".nv-crud-toolbar .nv-crud-banner")).map(
      (b) => b.textContent,
    );
    expect(banners).toContain("boom");
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: ["carol"] });
    expect((buttonsByLabel(view, t.grid.save)[0] as HTMLButtonElement).disabled).toBe(false);
  });

  it("reload discards the buffer and refetches page 0", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "carol" } });
    fireEvent.keyDown(input, { key: "Enter" });

    fireEvent.click(buttonsByLabel(view, t.grid.reload)[0]);

    await waitFor(() => expect(mockOpen).toHaveBeenCalledTimes(2));
    expect(docState().edits.size).toBe(0);
    expect(docState().meta?.columns).toHaveLength(2); // refetched metadata
  });
});

// --- paging -------------------------------------------------------------------------

describe("paging", () => {
  it("scrolling past the loaded window fetches the next page", async () => {
    // totalRows 1200 with only page 0 loaded → scrolling to row 500 must fetch offset 500.
    const view = await renderLoaded(ROWS, meta(), 1200);
    const grid = view.container.querySelector(".nv-result-grid") as HTMLElement;

    grid.scrollTop = GRID_PAGE_SIZE * ROW_HEIGHT; // one full page down
    fireEvent.scroll(grid);

    await waitFor(() => expect(docState().pages.has(GRID_PAGE_SIZE)).toBe(true));
    const last = mockOpen.mock.calls[mockOpen.mock.calls.length - 1];
    expect(last[2]).toBe(GRID_PAGE_SIZE);
    expect(last[3]).toBe(GRID_PAGE_SIZE);
  });

  it("scrolling within the loaded window does not refetch", async () => {
    const view = await renderLoaded(ROWS, meta(), 1200);
    const grid = view.container.querySelector(".nv-result-grid") as HTMLElement;

    grid.scrollTop = ROW_HEIGHT; // still inside page 0's window
    fireEvent.scroll(grid);

    expect(mockOpen).toHaveBeenCalledTimes(1);
    expect(docState().pages.has(GRID_PAGE_SIZE)).toBe(false);
  });
});

// --- M4 Stage D: identity toggle ----------------------------------------------------

describe("identity toggle (M4 Stage D)", () => {
  beforeEach(() => {
    // The app store is module-level and shared across tests — clear any
    // opt-in leaked by a previous test in this block.
    act(() => {
      store.set({ settings: { ...store.getState().settings, gridIdentityEditing: {} } });
    });
  });

  it("marks identity columns with a distinct header glyph", async () => {
    const view = await renderLoaded();
    const ths = Array.from(view.container.querySelectorAll(".nv-grid-th"));
    expect(ths).toHaveLength(2);
    // id is PK *and* identity — both glyphs, visually distinct markers.
    expect(ths[0].querySelector(".nv-grid-th-key")).not.toBeNull();
    expect(ths[0].querySelector(".nv-grid-th-identity")).not.toBeNull();
    expect(ths[1].querySelector(".nv-grid-th-identity")).toBeNull();
  });

  it("no identity glyph on tables without identity columns", async () => {
    const view = await renderLoaded(ROWS, meta({ columns: [column("id"), column("name")] }));
    expect(view.container.querySelectorAll(".nv-grid-th-identity")).toHaveLength(0);
  });

  it("right-click opens the context menu with the toggle unchecked", async () => {
    const view = await renderLoaded();
    fireEvent.contextMenu(view.container.querySelector(".nv-result-grid") as HTMLElement);

    expect(view.container.querySelector(".nv-ctx-menu")).not.toBeNull();
    const item = buttonsByLabel(view, t.grid.allowIdentityEditing)[0];
    expect(item).toBeDefined();
    expect(item?.getAttribute("aria-checked")).toBe("false");
  });

  it("no context menu on tables without identity columns", async () => {
    const view = await renderLoaded(ROWS, meta({ columns: [column("id"), column("name")] }));
    fireEvent.contextMenu(view.container.querySelector(".nv-result-grid") as HTMLElement);
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
  });

  it("no context menu on read-only targets (nothing to toggle)", async () => {
    const view = await renderLoaded(ROWS, meta({ read_only_reason: "views are read-only" }));
    fireEvent.contextMenu(view.container.querySelector(".nv-result-grid") as HTMLElement);
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
  });

  it("toggling on persists the opt-in and makes identity cells editable", async () => {
    const view = await renderLoaded();
    fireEvent.contextMenu(view.container.querySelector(".nv-result-grid") as HTMLElement);
    fireEvent.click(buttonsByLabel(view, t.grid.allowIdentityEditing)[0]);

    // Persisted per node id (the setter's store update is synchronous).
    expect(store.getState().settings.gridIdentityEditing["n1"]).toBe(true);
    // The menu closed on selection.
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();

    // Identity cells now edit: double-click opens the overlay, commit marks dirty.
    fireEvent.doubleClick(cellAt(view, 0, 0));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.change(input, { target: { value: "9" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(cellAt(view, 0, 0).classList.contains("dirty")).toBe(true);
    expect(docState().edits.get(tokenOf(1))?.get(0)).toBeDefined();
  });

  it("toggling off removes the entry and restores the silent no-op", async () => {
    const view = await renderLoaded();
    // Turn on…
    fireEvent.contextMenu(view.container.querySelector(".nv-result-grid") as HTMLElement);
    fireEvent.click(buttonsByLabel(view, t.grid.allowIdentityEditing)[0]);
    expect(store.getState().settings.gridIdentityEditing["n1"]).toBe(true);

    // …then off: the menu shows the checked state before the flip.
    fireEvent.contextMenu(view.container.querySelector(".nv-result-grid") as HTMLElement);
    const item = buttonsByLabel(view, t.grid.allowIdentityEditing)[0];
    expect(item?.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(item);

    expect(store.getState().settings.gridIdentityEditing["n1"]).toBeUndefined();
    // Identity cells are gated again — double-click is a silent no-op.
    fireEvent.doubleClick(cellAt(view, 0, 0));
    expect(view.container.querySelector(".nv-grid-cell-input")).toBeNull();
  });

  it("the toggle is per-table: another node keeps its own state", async () => {
    act(() => {
      store.set({
        settings: { ...store.getState().settings, gridIdentityEditing: { other: true } },
      });
    });
    const view = await renderLoaded(); // nodeId "n1" — not in the map
    fireEvent.contextMenu(view.container.querySelector(".nv-result-grid") as HTMLElement);
    const item = buttonsByLabel(view, t.grid.allowIdentityEditing)[0];
    expect(item?.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(item);
    expect(store.getState().settings.gridIdentityEditing["other"]).toBe(true);
    expect(store.getState().settings.gridIdentityEditing["n1"]).toBe(true);
  });

  it("Escape and backdrop clicks close the menu without toggling", async () => {
    const view = await renderLoaded();
    fireEvent.contextMenu(view.container.querySelector(".nv-result-grid") as HTMLElement);
    expect(view.container.querySelector(".nv-ctx-menu")).not.toBeNull();

    // Escape closes via the container key handler.
    fireEvent.keyDown(view.container.querySelector(".nv-result-grid") as HTMLElement, {
      key: "Escape",
    });
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();

    // Backdrop click closes too, and neither path touched settings.
    fireEvent.contextMenu(view.container.querySelector(".nv-result-grid") as HTMLElement);
    fireEvent.click(view.container.querySelector(".nv-ctx-backdrop") as HTMLElement);
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
    expect(store.getState().settings.gridIdentityEditing["n1"]).toBeUndefined();
  });

  it("keyboard navigation is suppressed while the menu is open", async () => {
    const view = await renderLoaded();
    // Select a cell first so arrow movement is observable.
    fireEvent.click(cellAt(view, 0, 1));
    expect(docState().selectedCell?.colIndex).toBe(1);

    fireEvent.contextMenu(view.container.querySelector(".nv-result-grid") as HTMLElement);
    fireEvent.keyDown(view.container.querySelector(".nv-result-grid") as HTMLElement, {
      key: "ArrowDown",
    });
    // Selection unchanged while the menu owns the keyboard.
    expect(docState().selectedCell?.rowToken).toBe(tokenOf(1));
  });
});