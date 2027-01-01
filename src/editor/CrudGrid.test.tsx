// @vitest-environment jsdom
/**
 * CRUD grid component contract (src/editor/CrudGrid.tsx). Covers: loading
 * note, load error + retry, header with key glyph, empty-table note, read-only
 * banner + edit gating, warning/save-error/conflict banners, click selection,
 * double-click/Enter/F2 edit start, Enter commit + dirty class, Escape cancel,
 * blur commit, revert-to-original pops the edit, bit coercion, empty→NULL on
 * nullable cells, keyboard navigation (arrows), Delete row-mark toggle,
 * Ctrl+Z undo, insert rows (add/edit/remove), save enable/disable + committed
 * buffer clear + reload, and scroll-past-page fetching. Stage D2 adds the
 * type-aware editor contract: classification helpers, bit checkbox toggling,
 * native date picker seeding/commit, the long-value modal dialog, and the
 * explicit NULL button. Stage E adds the diff review dialog (per-change
 * toggles, subset commit with partial buffer clearing) and the conflict
 * retry/force actions. The api module is fully mocked; the gridStore is
 * reset per test.
 */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { store } from "../state/store";

const { mockOpen, mockSave } = vi.hoisted(() => ({
  mockOpen: vi.fn(),
  mockSave: vi.fn(),
}));

// Fix #24: the copy path is asserted on the mock, never the real clipboard.
const copyTextMock = vi.hoisted(() => vi.fn(async (_text: string) => true));
// Fix #55: the paste path reads through the same mocked clipboard module.
const readTextMock = vi.hoisted(() => vi.fn(async (): Promise<string | null> => null));
vi.mock("../util/clipboard", () => ({
  copyText: (text: string) => copyTextMock(text),
  readText: () => readTextMock(),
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
import CrudGrid, {
  CrudRow,
  crudRowRenders,
  describeChange,
  isBit,
  isDateOnly,
  isLongText,
  type CrudRowHandlers,
  type CrudRowProps,
} from "./CrudGrid";
import {
  buildChanges,
  docKey,
  GRID_PAGE_SIZE,
  gridStore,
  reloadDoc,
  resetGridStore,
  saveChanges,
  setCellEdit,
  setDocUiState,
  setInsertCell,
} from "./gridStore";
import { setGridIdentityEditing } from "../state/store";
import { mergeSettings } from "../state/settings";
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
  localStorage.clear();
  mockOpen.mockReset();
  mockSave.mockReset();
  copyTextMock.mockClear();
  readTextMock.mockResolvedValue(null);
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

  // Audit #48: the editable grid is an accessible grid, not an anonymous box.
  it("fix #48: the grid root is role=grid with an accessible name", async () => {
    const view = await renderLoaded();
    const root = view.container.querySelector(".nv-result-grid") as HTMLElement;
    expect(root.getAttribute("role")).toBe("grid");
    expect(root.getAttribute("aria-label")).toBe(t.grid.gridAria);
    expect(root.tabIndex).toBe(0);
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

  it("bit columns render a checkbox and commit booleans on toggle", async () => {
    const m = meta({ columns: [column("id", { identity: true }), column("flag", { type_tag: "bit" })] });
    const view = await renderLoaded([[1, true]], m);
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const box = view.container.querySelector(".nv-grid-bit-input") as HTMLInputElement;
    expect(box.type).toBe("checkbox");
    expect(box.checked).toBe(true); // seeds from the boolean value

    // Toggle commits false immediately — no Enter needed (picker-style UX).
    fireEvent.click(box);
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: true, stack: [false] });
    expect(cellAt(view, 0, 1).textContent).toBe("false");
    expect(cellAt(view, 0, 1).className).toContain("dirty");

    // Toggle back to the original pops the stack — not dirty again.
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const box2 = view.container.querySelector(".nv-grid-bit-input") as HTMLInputElement;
    expect(box2.checked).toBe(false);
    fireEvent.click(box2);
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: true, stack: [] });
    expect(cellAt(view, 0, 1).className).not.toContain("dirty");
  });

  it("bit editor Escape cancels without touching the buffer", async () => {
    const m = meta({ columns: [column("id", { identity: true }), column("flag", { type_tag: "bit" })] });
    const view = await renderLoaded([[1, false]], m);
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const box = view.container.querySelector(".nv-grid-bit-input") as HTMLInputElement;
    expect(box.checked).toBe(false);

    fireEvent.keyDown(box, { key: "Escape" });
    expect(docState().draftText).toBeNull();
    expect(docState().edits.get(tokenOf(1))).toBeUndefined(); // no edit recorded
    expect(view.container.querySelector(".nv-grid-bit-input")).toBeNull(); // overlay closed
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

  // Fix #24: Ctrl+C copies the selected cell's current value as one CSV field.

  it("fix #24: Ctrl+C copies the selected cell value", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1)); // select "alice"
    fireEvent.keyDown(gridOf(view), { key: "c", ctrlKey: true });
    expect(copyTextMock).toHaveBeenCalledWith("alice");
  });

  it("fix #24: Ctrl+C copies the top of the edit stack, CSV-quoted when needed", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "car, 3" } });
    fireEvent.keyDown(input, { key: "Enter" }); // commits — selection stays on the cell
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 1 });
    fireEvent.keyDown(gridOf(view), { key: "c", ctrlKey: true });
    expect(copyTextMock).toHaveBeenCalledWith('"car, 3"');
  });

  it("fix #24: Ctrl+C on a NULL cell copies an empty field", async () => {
    const view = await renderLoaded([[1, null]]);
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "c", ctrlKey: true });
    expect(copyTextMock).toHaveBeenCalledWith("");
  });

  // Fix #55: Ctrl+V pastes the clipboard into the selected cell editor.

  it("fix #55: Ctrl+V seeds the cell editor and Enter commits the paste", async () => {
    const view = await renderLoaded();
    readTextMock.mockResolvedValue("pasted");
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "v", ctrlKey: true });

    await waitFor(() => expect(docState().draftText).toBe("pasted"));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    expect(input.value).toBe("pasted");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({
      original: "alice",
      stack: ["pasted"],
    });
  });

  it("fix #55: Ctrl+V with no selection never touches the clipboard", async () => {
    const view = await renderLoaded();
    readTextMock.mockResolvedValue("pasted");
    fireEvent.keyDown(gridOf(view), { key: "v", ctrlKey: true });
    expect(readTextMock).not.toHaveBeenCalled();
    expect(docState().draftText ?? null).toBeNull();
  });

  it("fix #55: an empty clipboard is a silent no-op", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "v", ctrlKey: true });
    await waitFor(() => expect(readTextMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(docState().draftText ?? null).toBeNull();
  });

  it("fix #55: paste into a gated (identity) column stays a no-op", async () => {
    const view = await renderLoaded();
    readTextMock.mockResolvedValue("999");
    fireEvent.click(cellAt(view, 0, 0)); // identity column — not editable
    fireEvent.keyDown(gridOf(view), { key: "v", ctrlKey: true });
    await waitFor(() => expect(readTextMock).toHaveBeenCalledTimes(1));
    await act(async () => {
      await Promise.resolve();
    });
    expect(docState().draftText ?? null).toBeNull();
  });

  // Audit #145: Edit > Paste routes through the same seeded-edit path.

  it("audit #145: the nv-grid-paste event seeds the cell editor like Ctrl+V", async () => {
    const view = await renderLoaded();
    readTextMock.mockResolvedValue("pasted");
    fireEvent.click(cellAt(view, 0, 1));
    act(() => {
      window.dispatchEvent(new CustomEvent("nv-grid-paste"));
    });
    await waitFor(() => expect(docState().draftText).toBe("pasted"));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    expect(input.value).toBe("pasted");
  });

  it("audit #145: nv-grid-paste with no selection never touches the clipboard", async () => {
    await renderLoaded();
    readTextMock.mockResolvedValue("pasted");
    act(() => {
      window.dispatchEvent(new CustomEvent("nv-grid-paste"));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(readTextMock).not.toHaveBeenCalled();
    expect(docState().draftText ?? null).toBeNull();
  });

  it("fix #24: Ctrl+C copies an insert-row draft", async () => {
    const view = await renderLoaded();
    fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]); // selects (insert:0, col 1)
    fireEvent.keyDown(gridOf(view), { key: "x" }); // seeded edit
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "zed" } });
    fireEvent.keyDown(input, { key: "Enter" }); // commits into the insert row
    fireEvent.keyDown(gridOf(view), { key: "c", ctrlKey: true });
    expect(copyTextMock).toHaveBeenCalledWith("zed");
  });

  it("fix #24: Ctrl+C with no selection copies nothing", async () => {
    const view = await renderLoaded();
    fireEvent.keyDown(gridOf(view), { key: "c", ctrlKey: true });
    expect(copyTextMock).not.toHaveBeenCalled();
  });
});

// --- select-all (audit #86) ---------------------------------------------------------

describe("Ctrl+A select-all (audit #86)", () => {
  function gridOf(view: ReturnType<typeof render>): HTMLElement {
    return view.container.querySelector(".nv-result-grid") as HTMLElement;
  }

  it("Ctrl+A selects every row and highlights them", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1)); // a cell selection exists first
    fireEvent.keyDown(gridOf(view), { key: "a", ctrlKey: true });
    expect(docState().selectAll).toBe(true);
    expect(docState().selectedCell).toBeNull();
    const rows = view.container.querySelectorAll(".nv-grid-row");
    expect(rows.length).toBe(2);
    for (const r of rows) expect(r.className).toContain("select-all");
  });

  it("clicking a cell clears the select-all highlight", async () => {
    const view = await renderLoaded();
    fireEvent.keyDown(gridOf(view), { key: "a", ctrlKey: true });
    expect(docState().selectAll).toBe(true);
    fireEvent.click(cellAt(view, 1, 0));
    expect(docState().selectAll).toBe(false);
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(2), colIndex: 0 });
  });

  it("arrow navigation clears the select-all highlight", async () => {
    const view = await renderLoaded();
    fireEvent.keyDown(gridOf(view), { key: "a", ctrlKey: true });
    fireEvent.keyDown(gridOf(view), { key: "ArrowDown" });
    expect(docState().selectAll).toBe(false);
  });

  it("Ctrl+A while an inline draft is open is a no-op (input owns keys)", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 1)); // start editing "alice"
    fireEvent.keyDown(gridOf(view), { key: "a", ctrlKey: true });
    expect(docState().selectAll).toBe(false);
    expect(docState().draftText).toBe("alice");
  });

  it("Ctrl+A on an empty grid is a no-op", async () => {
    const view = await renderLoaded([]);
    fireEvent.keyDown(gridOf(view), { key: "a", ctrlKey: true });
    expect(docState().selectAll).toBe(false);
  });

  it("reload clears the select-all flag", async () => {
    const view = await renderLoaded();
    fireEvent.keyDown(gridOf(view), { key: "a", ctrlKey: true });
    expect(docState().selectAll).toBe(true);
    await act(async () => {
      await reloadDoc("c1", "n1");
    });
    expect(docState().selectAll).toBe(false);
    expect(view.container.querySelector(".nv-grid-header")).not.toBeNull();
  });
});

// --- row duplicate (audit #91) ------------------------------------------------------

describe("Ctrl+D row duplicate (audit #91)", () => {
  function gridOf(view: ReturnType<typeof render>): HTMLElement {
    return view.container.querySelector(".nv-result-grid") as HTMLElement;
  }

  afterEach(() => {
    // The identity-editing toggle persists in app settings — reset it so the
    // toggled test does not leak into later describes.
    store.set({ settings: mergeSettings({}) });
  });

  it("duplicates a loaded row into a new insert row and selects it", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1)); // select alice's name cell
    fireEvent.keyDown(gridOf(view), { key: "d", ctrlKey: true });
    expect(docState().inserts).toHaveLength(1);
    // Only editable columns are copied: the identity id column is gated off.
    expect(docState().inserts[0]).toEqual({ 1: "alice" });
    expect(docState().selectedCell).toEqual({ rowToken: "insert:0", colIndex: 0 });
    // The duplicate renders as a third row carrying the copied value.
    const rows = view.container.querySelectorAll(".nv-grid-row");
    expect(rows).toHaveLength(3);
    expect(rows[2].querySelectorAll(".nv-grid-td")[1].textContent).toContain("alice");
  });

  it("the copy carries uncommitted edits, not just loaded values", async () => {
    const view = await renderLoaded();
    setCellEdit("c1", "n1", tokenOf(1), 1, "ALICE");
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "d", ctrlKey: true });
    expect(docState().inserts[0]).toEqual({ 1: "ALICE" });
  });

  it("an inserted row duplicates adjacent to its source", async () => {
    const view = await renderLoaded();
    fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]);
    setInsertCell("c1", "n1", 0, 1, "temp");
    setDocUiState("c1", "n1", { selectedCell: { rowToken: "insert:0", colIndex: 1 } });
    fireEvent.keyDown(gridOf(view), { key: "d", ctrlKey: true });
    expect(docState().inserts).toHaveLength(2);
    expect(docState().inserts[1]).toEqual({ 1: "temp" });
    expect(docState().selectedCell).toEqual({ rowToken: "insert:1", colIndex: 0 });
  });

  it("the identity column is copied once identity editing is allowed", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "d", ctrlKey: true });
    expect(docState().inserts[0]).toEqual({ 1: "alice" });
    await act(async () => {
      await setGridIdentityEditing("n1", true);
    });
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "d", ctrlKey: true });
    expect(docState().inserts).toHaveLength(2);
    expect(docState().inserts[1]).toEqual({ 0: 1, 1: "alice" });
  });

  it("a read-only table duplicates nothing", async () => {
    const view = await renderLoaded(ROWS, meta({ read_only_reason: "view" }));
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "d", ctrlKey: true });
    expect(docState().inserts).toHaveLength(0);
  });

  it("no selection, an open draft and an empty grid are no-ops", async () => {
    const view = await renderLoaded();
    fireEvent.keyDown(gridOf(view), { key: "d", ctrlKey: true }); // no selection
    expect(docState().inserts).toHaveLength(0);
    fireEvent.doubleClick(cellAt(view, 0, 1)); // draft owns the keys
    fireEvent.keyDown(gridOf(view), { key: "d", ctrlKey: true });
    expect(docState().inserts).toHaveLength(0);
    expect(docState().draftText).toBe("alice");
    cleanup();
    const empty = await renderLoaded([]);
    fireEvent.keyDown(gridOf(empty), { key: "d", ctrlKey: true });
    expect(docState().inserts).toHaveLength(0);
  });

  it("the duplicate reaches buildChanges as an insert", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "d", ctrlKey: true });
    const changes = buildChanges(docState());
    const inserts = changes.filter((c) => c.op === "insert");
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ op: "insert", cells: [["name", "alice"]] });
  });
});

// --- spreadsheet focus model (M4 Stage D3) -------------------------------------------

describe("spreadsheet focus model (M4 Stage D3)", () => {
  const longMeta = (): GridMeta =>
    meta({ columns: [column("id", { identity: true }), column("doc", { type_tag: "text" })] });

  function gridOf(view: ReturnType<typeof render>): HTMLElement {
    return view.container.querySelector(".nv-result-grid") as HTMLElement;
  }

  it("a printable key starts editing seeded with that character (replaces content)", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1)); // select the name cell
    fireEvent.keyDown(gridOf(view), { key: "x" });
    expect(docState().draftText).toBe("x");
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    expect(input.value).toBe("x"); // the old content is replaced, not appended
  });

  it("a seeded draft commits through the normal path", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "x" });
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "xy" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: ["xy"] });
  });

  it("typing on a gated (identity) column is a silent no-op", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 0)); // identity column, toggle off
    fireEvent.keyDown(gridOf(view), { key: "9" });
    expect(docState().draftText).toBeNull();
    expect(view.container.querySelector(".nv-grid-cell-input")).toBeNull();
  });

  it("typing with no selection does nothing", async () => {
    const view = await renderLoaded();
    fireEvent.keyDown(gridOf(view), { key: "x" });
    expect(docState().draftText).toBeNull();
    expect(docState().selectedCell).toBeNull();
  });

  it("modifier combos are not typing (Ctrl+Z keeps undoing)", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "x", ctrlKey: true });
    expect(docState().draftText).toBeNull();
    // Seed an edit, then Ctrl+Z must still undo it (not seed "z").
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "bob2" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(gridOf(view), { key: "z", ctrlKey: true });
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: [] });
  });

  it("Space seeds a single space", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: " " });
    expect(docState().draftText).toBe(" ");
  });

  it("typing on a long-text column opens the modal seeded with the character", async () => {
    const view = await renderLoaded([[1, "hello world"]], longMeta());
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "z" });
    const area = view.container.querySelector(".nv-grid-text-area") as HTMLTextAreaElement;
    expect(area.value).toBe("z");
    // Audit #76: the modal card is a proper modal dialog.
    const card = view.container.querySelector(".nv-grid-text-card") as HTMLElement;
    expect(card.getAttribute("role")).toBe("dialog");
    expect(card.getAttribute("aria-modal")).toBe("true");
  });

  it("typing on an insert cell seeds that insert cell", async () => {
    const view = await renderLoaded([[1, "alice"]]);
    fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]); // selects (insert:0, col 1)
    fireEvent.keyDown(gridOf(view), { key: "x" });
    expect(docState().draftText).toBe("x");
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.keyDown(input, { key: "Enter" });
    expect(docState().inserts[0]).toEqual({ 1: "x" });
  });

  // --- audit #143: undo on grid tabs -------------------------------------------

  it("Ctrl+Z undoes an insert-row cell edit", async () => {
    const view = await renderLoaded([[1, "alice"]]);
    fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]); // selects (insert:0, col 1)
    fireEvent.keyDown(gridOf(view), { key: "x" });
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.keyDown(input, { key: "Enter" });
    expect(docState().inserts[0]).toEqual({ 1: "x" });
    // The selection stays on the insert cell — undo drops it back to empty.
    fireEvent.keyDown(gridOf(view), { key: "z", ctrlKey: true });
    expect(docState().inserts[0]).toEqual({});
  });

  it("the nv-grid-undo window event undoes the selected cell (Edit > Undo)", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "carol" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({
      original: "alice",
      stack: ["carol"],
    });
    act(() => {
      window.dispatchEvent(new CustomEvent("nv-grid-undo"));
    });
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: [] });
    expect(cellAt(view, 0, 1).textContent).toBe("alice");
  });

  it("nv-grid-undo with no selection is a silent no-op", async () => {
    await renderLoaded();
    expect(() => window.dispatchEvent(new CustomEvent("nv-grid-undo"))).not.toThrow();
    expect(docState().edits.size).toBe(0);
  });

  it("Tab moves the selection row-major to the next cell", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1)); // (row 0, col 1)
    fireEvent.keyDown(gridOf(view), { key: "Tab" });
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(2), colIndex: 0 });
  });

  it("Shift+Tab moves back row-major", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 1, 0)); // (row 1, col 0)
    fireEvent.keyDown(gridOf(view), { key: "Tab", shiftKey: true });
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 1 });
  });

  it("Tab clamps at the last cell and Shift+Tab at the first", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 1, 1)); // last cell
    fireEvent.keyDown(gridOf(view), { key: "Tab" });
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(2), colIndex: 1 });
    fireEvent.click(cellAt(view, 0, 0)); // first cell
    fireEvent.keyDown(gridOf(view), { key: "Tab", shiftKey: true });
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 0 });
  });

  it("Tab with no selection starts at the first cell; Shift+Tab clamps there", async () => {
    const view = await renderLoaded();
    fireEvent.keyDown(gridOf(view), { key: "Tab" });
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 0 });
    fireEvent.keyDown(gridOf(view), { key: "Tab", shiftKey: true });
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 0 });
  });

  it("Tab navigation spans insert rows", async () => {
    const view = await renderLoaded([[1, "alice"]]);
    fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]); // selects (insert:0, col 1)
    expect(docState().selectedCell).toEqual({ rowToken: "insert:0", colIndex: 1 });
    // Shift+Tab walks back through the insert row, then onto the last
    // existing cell — insert rows are part of the navigation order.
    fireEvent.keyDown(gridOf(view), { key: "Tab", shiftKey: true });
    expect(docState().selectedCell).toEqual({ rowToken: "insert:0", colIndex: 0 });
    fireEvent.keyDown(gridOf(view), { key: "Tab", shiftKey: true });
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 1 });
  });

  it("Tab is ignored while a draft is live", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.doubleClick(cellAt(view, 0, 1)); // editing starts
    fireEvent.keyDown(gridOf(view), { key: "Tab" });
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 1 }); // unchanged
  });

  // --- adversarial edge cases ---------------------------------------------------------

  it("Alt combos are not typing either", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "x", altKey: true });
    expect(docState().draftText).toBeNull();
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 1 });
  });

  it("a printable key is ignored while the context menu is open", async () => {
    const view = await renderLoaded();
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.contextMenu(gridOf(view));
    expect(view.container.querySelector(".nv-ctx-menu")).not.toBeNull();
    fireEvent.keyDown(gridOf(view), { key: "x" });
    expect(docState().draftText).toBeNull();
  });

  it("the context menu clamps to the viewport and closes on Escape (audit #68)", async () => {
    const view = await renderLoaded();
    fireEvent.contextMenu(gridOf(view), { clientX: 5000, clientY: 5000 });
    const menu = view.container.querySelector(".nv-ctx-menu") as HTMLElement;
    expect(menu).not.toBeNull();
    // The shared ContextMenu measures + clamps inside the jsdom viewport.
    expect(parseInt(menu.style.left, 10)).toBeLessThanOrEqual(window.innerWidth);
    expect(parseInt(menu.style.top, 10)).toBeLessThanOrEqual(window.innerHeight);
    // Escape closes it from anywhere (shared window-level contract).
    fireEvent.keyDown(window, { key: "Escape" });
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
  });

  it("a printable key is ignored while the long-value modal is open", async () => {
    const view = await renderLoaded([[1, "hello world"]], longMeta());
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.doubleClick(cellAt(view, 0, 1)); // modal opens
    expect(view.container.querySelector(".nv-modal-card")).not.toBeNull();
    fireEvent.keyDown(gridOf(view), { key: "x" });
    expect(docState().draftText).toBeNull();
    expect(view.container.querySelector(".nv-modal-card")).not.toBeNull(); // modal survives
  });

  it("typing 1 on a bit cell seeds the checked checkbox (blur closes it)", async () => {
    const m = meta({ columns: [column("id", { identity: true }), column("flag", { type_tag: "bit" })] });
    const view = await renderLoaded([[1, false]], m);
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "1" });
    const box = view.container.querySelector(".nv-grid-bit-input") as HTMLInputElement;
    expect(box.checked).toBe(true); // seeded draft "1" renders checked
    // The toggle is the commit — a blur just closes the picker.
    fireEvent.blur(box);
    expect(docState().draftText).toBeNull();
    expect(docState().edits.get(tokenOf(1))).toBeUndefined();
  });

  it("a single-column grid: Tab moves row by row", async () => {
    const m = meta({ columns: [column("id", { identity: true })] });
    const view = await renderLoaded([[1], [2]], m);
    fireEvent.click(cellAt(view, 0, 0));
    fireEvent.keyDown(gridOf(view), { key: "Tab" });
    expect(docState().selectedCell).toEqual({ rowToken: tokenOf(2), colIndex: 0 });
  });

  it("Tab crosses from one insert row to the next", async () => {
    const view = await renderLoaded([[1, "alice"]]);
    const add = buttonsByLabel(view, t.grid.addRow)[0];
    fireEvent.click(add); // selects (insert:0, col 1)
    fireEvent.click(add); // selects (insert:1, col 1)
    // Walk back to the first insert row, then Tab into the second.
    fireEvent.keyDown(gridOf(view), { key: "Tab", shiftKey: true }); // (insert:1, col 0)
    fireEvent.keyDown(gridOf(view), { key: "Tab", shiftKey: true }); // (insert:0, col 1)
    expect(docState().selectedCell).toEqual({ rowToken: "insert:0", colIndex: 1 });
    fireEvent.keyDown(gridOf(view), { key: "Tab" });
    expect(docState().selectedCell).toEqual({ rowToken: "insert:1", colIndex: 0 });
  });
});

// --- type-aware editors (M4 Stage D2) ------------------------------------------------

describe("editor classification helpers", () => {
  it("isLongText covers LOBs, every (max) variant and structured types", () => {
    expect(isLongText(column("a", { type_tag: "text" }))).toBe(true);
    expect(isLongText(column("a", { type_tag: "ntext" }))).toBe(true);
    expect(isLongText(column("a", { type_tag: "xml" }))).toBe(true);
    expect(isLongText(column("a", { type_tag: "json" }))).toBe(true);
    expect(isLongText(column("a", { type_tag: "varchar(max)" }))).toBe(true);
    expect(isLongText(column("a", { type_tag: "nvarchar(max)" }))).toBe(true);
    expect(isLongText(column("a", { type_tag: "TEXT" }))).toBe(true); // case-insensitive
    expect(isLongText(column("a", { type_tag: "varchar(50)" }))).toBe(false);
    expect(isLongText(column("a", { type_tag: "int" }))).toBe(false);
    expect(isLongText(column("a", { type_tag: "datetime2(7)" }))).toBe(false);
  });

  it("isBit matches only bit, case-insensitively", () => {
    expect(isBit(column("a", { type_tag: "bit" }))).toBe(true);
    expect(isBit(column("a", { type_tag: "BIT" }))).toBe(true);
    expect(isBit(column("a", { type_tag: "int" }))).toBe(false);
    expect(isBit(column("a", { type_tag: "tinyint" }))).toBe(false);
  });

  it("isDateOnly matches only date — the datetime family stays text", () => {
    expect(isDateOnly(column("a", { type_tag: "date" }))).toBe(true);
    expect(isDateOnly(column("a", { type_tag: "DATE" }))).toBe(true);
    expect(isDateOnly(column("a", { type_tag: "datetime" }))).toBe(false);
    expect(isDateOnly(column("a", { type_tag: "datetime2" }))).toBe(false);
    expect(isDateOnly(column("a", { type_tag: "smalldatetime" }))).toBe(false);
  });
});

describe("date editor", () => {
  const dateMeta = (): GridMeta =>
    meta({ columns: [column("id", { identity: true }), column("day", { type_tag: "date" })] });

  it("renders a native date input seeded from the ISO value", async () => {
    const view = await renderLoaded([[1, "2024-05-01"]], dateMeta());
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-date-input") as HTMLInputElement;
    expect(input.type).toBe("date");
    expect(input.value).toBe("2024-05-01"); // lossless seeding (backend emits strict ISO)
  });

  it("a complete date commits immediately on change", async () => {
    const view = await renderLoaded([[1, "2024-05-01"]], dateMeta());
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-date-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "2024-06-15" } });

    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({
      original: "2024-05-01",
      stack: ["2024-06-15"],
    });
    expect(docState().draftText).toBeNull(); // picker UX: committed, overlay closed
    expect(cellAt(view, 0, 1).textContent).toBe("2024-06-15");
    expect(cellAt(view, 0, 1).className).toContain("dirty");
  });

  it("a partial date does not commit prematurely", async () => {
    const view = await renderLoaded([[1, "2024-05-01"]], dateMeta());
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-date-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "2024-06" } }); // incomplete — no commit yet

    expect(docState().edits.get(tokenOf(1))).toBeUndefined();
    expect(docState().draftText).not.toBeNull(); // still editing (Enter/blur commits later)
  });

  it("empty date + Enter on a nullable column commits NULL", async () => {
    const view = await renderLoaded([[1, "2024-05-01"]], dateMeta());
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-date-input") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "2024-05-01", stack: [null] });
    expect(cellAt(view, 0, 1).querySelector(".nv-null")).not.toBeNull();
  });
});

describe("long-value modal editor", () => {
  const longMeta = (): GridMeta =>
    meta({ columns: [column("id", { identity: true }), column("doc", { type_tag: "text" })] });

  /** The dialog's own buttons (the toolbar also has a Save — scope to the card). */
  function dialogButtons(view: ReturnType<typeof render>): { save: HTMLElement; cancel: HTMLElement } {
    const card = view.container.querySelector(".nv-modal-card");
    expect(card).not.toBeNull();
    const all = Array.from((card as HTMLElement).querySelectorAll("button"));
    const save = all.find((b) => b.textContent === t.grid.save)!;
    const cancel = all.find((b) => b.textContent === t.editor.cancel)!;
    return { save, cancel };
  }

  it("double-click opens the modal seeded from the current value, no inline input", async () => {
    const view = await renderLoaded([[1, "hello world"]], longMeta());
    fireEvent.doubleClick(cellAt(view, 0, 1));

    expect(view.container.querySelector(".nv-grid-cell-input")).toBeNull(); // no inline overlay
    expect(docState().draftText).toBeNull();
    const area = view.container.querySelector(".nv-grid-text-area") as HTMLTextAreaElement;
    expect(area.value).toBe("hello world");
  });

  it("the modal respects the read-only gate", async () => {
    const ro = await renderLoaded([[1, "hello world"]], {
      ...longMeta(),
      read_only_reason: "views are read-only",
    });
    fireEvent.doubleClick(cellAt(ro, 0, 1));
    expect(ro.container.querySelector(".nv-modal-card")).toBeNull();
  });

  it("the modal respects the computed-column gate", async () => {
    const comp = await renderLoaded(
      [[1, "hello world"]],
      meta({ columns: [column("id", { identity: true }), column("doc", { type_tag: "text", computed: true })] }),
    );
    fireEvent.doubleClick(cellAt(comp, 0, 1));
    expect(comp.container.querySelector(".nv-modal-card")).toBeNull();
  });

  it("Save commits the typed text and closes the dialog", async () => {
    const view = await renderLoaded([[1, "hello world"]], longMeta());
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const area = view.container.querySelector(".nv-grid-text-area") as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "updated body" } });

    fireEvent.click(dialogButtons(view).save);
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({
      original: "hello world",
      stack: ["updated body"],
    });
    expect(view.container.querySelector(".nv-modal-card")).toBeNull(); // closed
    expect(cellAt(view, 0, 1).textContent).toBe("updated body");
    expect(cellAt(view, 0, 1).className).toContain("dirty");
  });

  it("empty text + Save on a nullable column commits NULL", async () => {
    const view = await renderLoaded([[1, "hello world"]], longMeta());
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const area = view.container.querySelector(".nv-grid-text-area") as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "" } });

    fireEvent.click(dialogButtons(view).save);
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "hello world", stack: [null] });
    expect(cellAt(view, 0, 1).querySelector(".nv-null")).not.toBeNull();
  });

  it("Escape cancels without touching the buffer", async () => {
    const view = await renderLoaded([[1, "hello world"]], longMeta());
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const area = view.container.querySelector(".nv-grid-text-area") as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "discarded" } });

    fireEvent.keyDown(area, { key: "Escape" });
    expect(view.container.querySelector(".nv-modal-card")).toBeNull();
    expect(docState().edits.get(tokenOf(1))).toBeUndefined(); // nothing committed
  });

  it("scrim click cancels; clicks inside the card do not", async () => {
    const view = await renderLoaded([[1, "hello world"]], longMeta());
    fireEvent.doubleClick(cellAt(view, 0, 1));

    // Clicking the card body must NOT close (stopPropagation).
    fireEvent.click(view.container.querySelector(".nv-modal-card")!);
    expect(view.container.querySelector(".nv-modal-card")).not.toBeNull();

    // Clicking the scrim cancels.
    fireEvent.click(view.container.querySelector(".nv-modal-overlay")!);
    expect(view.container.querySelector(".nv-modal-card")).toBeNull();
    expect(docState().edits.get(tokenOf(1))).toBeUndefined();
  });

  it("the Cancel button discards", async () => {
    const view = await renderLoaded([[1, "hello world"]], longMeta());
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const area = view.container.querySelector(".nv-grid-text-area") as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "discarded" } });

    fireEvent.click(dialogButtons(view).cancel);
    expect(view.container.querySelector(".nv-modal-card")).toBeNull();
    expect(docState().edits.get(tokenOf(1))).toBeUndefined();
  });

  it("Ctrl+Enter commits", async () => {
    const view = await renderLoaded([[1, "hello world"]], longMeta());
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const area = view.container.querySelector(".nv-grid-text-area") as HTMLTextAreaElement;
    fireEvent.change(area, { target: { value: "via keyboard" } });

    fireEvent.keyDown(area, { key: "Enter", ctrlKey: true });
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({
      original: "hello world",
      stack: ["via keyboard"],
    });
    expect(view.container.querySelector(".nv-modal-card")).toBeNull();
  });

  it("the dialog works on insert rows too (value lands in the insert cells)", async () => {
    const view = await renderLoaded(ROWS, longMeta());
    fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]); // selects (insert:0, col 1)
    fireEvent.doubleClick(cellAt(view, 2, 1));

    const area = view.container.querySelector(".nv-grid-text-area") as HTMLTextAreaElement;
    expect(area.value).toBe(""); // untouched insert cell seeds empty
    fireEvent.change(area, { target: { value: "new row body" } });
    fireEvent.click(dialogButtons(view).save);

    expect(docState().inserts[0]).toEqual({ 1: "new row body" });
    expect(cellAt(view, 2, 1).textContent).toBe("new row body");
  });
});

describe("explicit NULL button", () => {
  it("applies null on a nullable column and marks the cell dirty", async () => {
    const view = await renderLoaded([[1, "alice"]]); // name is nullable
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const nullBtn = view.container.querySelector(".nv-grid-null-btn")!;
    expect(nullBtn).not.toBeNull();

    fireEvent.click(nullBtn);
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: [null] });
    expect(docState().draftText).toBeNull(); // overlay closed after commit
    const cell = cellAt(view, 0, 1);
    expect(cell.querySelector(".nv-null")).not.toBeNull(); // NULL ghost renders
    expect(cell.className).toContain("dirty");
  });

  it("is absent on non-nullable columns", async () => {
    const m = meta({
      columns: [
        column("id", { identity: true, nullable: false }),
        column("name", { type_tag: "varchar", nullable: false }),
      ],
    });
    const view = await renderLoaded([[1, "alice"]], m);
    fireEvent.doubleClick(cellAt(view, 0, 1));
    expect(view.container.querySelector(".nv-grid-cell-input")).not.toBeNull(); // inline editor opens
    expect(view.container.querySelector(".nv-grid-null-btn")).toBeNull();
  });

  it("NULL on an insert cell stores null in the insert row", async () => {
    const view = await renderLoaded();
    fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]); // selects (insert:0, col 1)
    fireEvent.doubleClick(cellAt(view, 2, 1));
    const nullBtn = view.container.querySelector(".nv-grid-null-btn")!;
    expect(nullBtn).not.toBeNull();

    fireEvent.click(nullBtn);
    expect(docState().inserts[0]).toEqual({ 1: null });
  });
});

describe("numeric precision", () => {
  it("full-precision decimal strings survive editing verbatim (no float round-trip)", async () => {
    const m = meta({
      columns: [column("id", { identity: true }), column("amount", { type_tag: "decimal(38,10)" })],
    });
    const view = await renderLoaded([[1, "12345678901234567890.1234567890"]], m);
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    expect(input.value).toBe("12345678901234567890.1234567890"); // seeded verbatim

    fireEvent.change(input, { target: { value: "98765432109876543210.9876543210" } });
    fireEvent.keyDown(input, { key: "Enter" });

    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({
      original: "12345678901234567890.1234567890",
      stack: ["98765432109876543210.9876543210"], // exact string, every digit intact
    });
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
  /** Stage E: Save opens the review dialog — commit clicks its primary button. */
  function commitReview(view: ReturnType<typeof render>): HTMLElement {
    const btn = view.container.querySelector(".nv-review-card button.primary") as HTMLElement;
    expect(btn).not.toBeNull();
    fireEvent.click(btn);
    return btn;
  }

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
    commitReview(view);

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
    commitReview(view);

    await waitFor(() => {
      const banners = Array.from(view.container.querySelectorAll(".nv-crud-toolbar .nv-crud-banner")).map(
        (b) => b.textContent,
      );
      expect(banners).toContain("1 conflicting change — nothing was saved");
    });
    // Stage E: the conflict banner carries Retry and Force follow-up actions.
    const conflict = view.container.querySelector(".nv-crud-conflict");
    expect(conflict).not.toBeNull();
    expect(
      Array.from((conflict as HTMLElement).querySelectorAll("button")).map((b) => b.textContent),
    ).toEqual([t.grid.retry, t.grid.force]);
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
    commitReview(view);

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

    // Audit #96: dirty buffer — first click arms the inline confirm.
    fireEvent.click(buttonsByLabel(view, t.grid.reload)[0]);
    expect(buttonsByLabel(view, t.grid.reload)[0]).toBeUndefined();
    expect(buttonsByLabel(view, t.grid.reloadConfirm)[0]).toBeTruthy();
    expect(docState().edits.size).toBe(1); // not discarded yet
    fireEvent.click(buttonsByLabel(view, t.grid.reloadConfirm)[0]);

    await waitFor(() => expect(mockOpen).toHaveBeenCalledTimes(2));
    expect(docState().edits.size).toBe(0);
    expect(docState().meta?.columns).toHaveLength(2); // refetched metadata
  });

  describe("reload confirm (audit #96)", () => {
    it("a clean buffer reloads on a single click — no confirm", async () => {
      const view = await renderLoaded();
      fireEvent.click(buttonsByLabel(view, t.grid.reload)[0]);
      await waitFor(() => expect(mockOpen).toHaveBeenCalledTimes(2));
      expect(buttonsByLabel(view, t.grid.reloadConfirm)).toHaveLength(0);
      expect(docState().meta?.columns).toHaveLength(2);
    });

    it("arming keeps the edits until the second click", async () => {
      const view = await renderLoaded();
      fireEvent.doubleClick(cellAt(view, 0, 1));
      const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
      fireEvent.change(input, { target: { value: "carol" } });
      fireEvent.keyDown(input, { key: "Enter" });

      fireEvent.click(buttonsByLabel(view, t.grid.reload)[0]);
      expect(mockOpen).toHaveBeenCalledTimes(1); // no refetch yet
      expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({
        original: "alice",
        stack: ["carol"],
      });
      // The armed button carries the danger/armed styling like #60 rows.
      const armed = buttonsByLabel(view, t.grid.reloadConfirm)[0] as HTMLButtonElement;
      expect(armed.className).toContain("armed");
      expect(armed.title).toBe(t.grid.reloadConfirm);
    });

    it("saving first disarms: the next reload is one click", async () => {
      const view = await renderLoaded();
      fireEvent.doubleClick(cellAt(view, 0, 1));
      const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
      fireEvent.change(input, { target: { value: "carol" } });
      fireEvent.keyDown(input, { key: "Enter" });

      // Arm, then save (pending -> false clears the armed state).
      mockSave.mockResolvedValue({ committed: true, conflict_indices: [], inserted_ids: [] });
      fireEvent.click(buttonsByLabel(view, t.grid.reload)[0]);
      fireEvent.click(buttonsByLabel(view, t.grid.save)[0]);
      commitReview(view);
      await waitFor(() => expect(docState().edits.size).toBe(0));
      expect(buttonsByLabel(view, t.grid.reloadConfirm)).toHaveLength(0);

      // Direct reload — the arm did not survive the save. (The save flow
      // already refetched once, so assert on the delta, not an absolute.)
      const before = mockOpen.mock.calls.length;
      fireEvent.click(buttonsByLabel(view, t.grid.reload)[0]);
      await waitFor(() => expect(mockOpen).toHaveBeenCalledTimes(before + 1));
      expect(buttonsByLabel(view, t.grid.reloadConfirm)).toHaveLength(0);
    });

    it("insert rows also arm the confirm", async () => {
      const view = await renderLoaded();
      fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]);
      expect(docState().inserts).toHaveLength(1);
      fireEvent.click(buttonsByLabel(view, t.grid.reload)[0]);
      expect(mockOpen).toHaveBeenCalledTimes(1);
      expect(buttonsByLabel(view, t.grid.reloadConfirm)[0]).toBeTruthy();
      fireEvent.click(buttonsByLabel(view, t.grid.reloadConfirm)[0]);
      await waitFor(() => expect(mockOpen).toHaveBeenCalledTimes(2));
      expect(docState().inserts).toHaveLength(0);
    });
  });
});

describe("audit #98: grid ARIA structure", () => {
  it("rows are role=row with aria-rowindex and cells are gridcells", async () => {
    const view = await renderLoaded();
    const grid = view.container.querySelector(".nv-result-grid") as HTMLElement;
    expect(grid.getAttribute("role")).toBe("grid");
    expect(grid.getAttribute("aria-rowcount")).toBe("2"); // server total
    const header = view.container.querySelector(".nv-grid-header") as HTMLElement;
    expect(header.getAttribute("aria-rowindex")).toBe("1");
    const rows = [...view.container.querySelectorAll<HTMLElement>(".nv-grid-row")];
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.getAttribute("role")).toBe("row");
    }
    expect(rows.map((r) => r.getAttribute("aria-rowindex"))).toEqual(["2", "3"]);
    const tds = [...rows[0].querySelectorAll<HTMLElement>(".nv-grid-td")];
    for (const td of tds) expect(td.getAttribute("role")).toBe("gridcell");
  });

  it("insert rows carry the same row structure after the loaded rows", async () => {
    const view = await renderLoaded();
    fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]);
    const rows = [...view.container.querySelectorAll<HTMLElement>(".nv-grid-row")];
    expect(rows).toHaveLength(3);
    expect(rows[2].getAttribute("role")).toBe("row");
    expect(rows[2].getAttribute("aria-rowindex")).toBe("4");
    const tds = [...rows[2].querySelectorAll<HTMLElement>(".nv-grid-td")];
    for (const td of tds) expect(td.getAttribute("role")).toBe("gridcell");
  });
});

// --- diff review dialog (M4 Stage E) --------------------------------------------------

describe("diff review dialog", () => {
  /** Two pending updates: row 0 name → carol, row 1 name → dave. */
  async function renderTwoEdits(): Promise<ReturnType<typeof render>> {
    const view = await renderLoaded();
    const edits: Array<[number, string]> = [
      [0, "carol"],
      [1, "dave"],
    ];
    for (const [row, value] of edits) {
      fireEvent.doubleClick(cellAt(view, row, 1));
      const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
      fireEvent.change(input, { target: { value } });
      fireEvent.keyDown(input, { key: "Enter" });
    }
    return view;
  }

  function reviewCheckboxes(view: ReturnType<typeof render>): HTMLInputElement[] {
    return Array.from(view.container.querySelectorAll(".nv-review-row input"));
  }

  function reviewCommit(view: ReturnType<typeof render>): HTMLButtonElement {
    return view.container.querySelector(".nv-review-card button.primary") as HTMLButtonElement;
  }

  function openReview(view: ReturnType<typeof render>): void {
    fireEvent.click(buttonsByLabel(view, t.grid.save)[0]);
    expect(view.container.querySelector(".nv-review-card")).not.toBeNull();
  }

  it("Save opens the dialog listing every pending change with old → new", async () => {
    const view = await renderTwoEdits();
    openReview(view);

    const card = view.container.querySelector(".nv-review-card") as HTMLElement;
    // Audit #76: the review dialog is a proper modal dialog.
    expect(card.getAttribute("role")).toBe("dialog");
    expect(card.getAttribute("aria-modal")).toBe("true");
    expect(card.querySelector(".nv-review-title")?.textContent).toBe(t.grid.reviewTitle);
    expect(card.querySelector(".nv-review-count")?.textContent).toBe("2");
    const rows = Array.from(card.querySelectorAll(".nv-review-row"));
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.querySelector(".nv-review-op")?.textContent)).toEqual([
      t.grid.reviewUpdate,
      t.grid.reviewUpdate,
    ]);
    expect(rows.map((r) => r.querySelector(".nv-review-key")?.textContent)).toEqual(["[1]", "[2]"]);
    expect(rows.map((r) => r.querySelector(".nv-review-old")?.textContent)).toEqual(["alice", "bob"]);
    expect(rows.map((r) => r.querySelector(".nv-review-new")?.textContent)).toEqual(["carol", "dave"]);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("shows the selection count and a pluralized save label", async () => {
    const view = await renderTwoEdits();
    openReview(view);
    const card = view.container.querySelector(".nv-review-card") as HTMLElement;
    expect(card.querySelector(".nv-review-selected")?.textContent).toBe("2 of 2 selected");
    expect(reviewCommit(view).textContent).toBe(t.grid.reviewSaveMany.replace("{n}", "2"));
    fireEvent.click(reviewCheckboxes(view)[0]);
    expect(card.querySelector(".nv-review-selected")?.textContent).toBe("1 of 2 selected");
    expect(reviewCommit(view).textContent).toBe(t.grid.reviewSaveOne);
    expect(card.querySelectorAll(".nv-review-row")[0].className).toContain("off");
  });

  it("unchecking a change excludes it from the save and keeps it in the buffer", async () => {
    const view = await renderTwoEdits();
    mockSave.mockResolvedValue({ committed: true, conflict_indices: [], inserted_ids: [] });
    openReview(view);

    fireEvent.click(reviewCheckboxes(view)[0]); // exclude row 0's change
    expect(reviewCommit(view).textContent).toBe(t.grid.reviewSaveOne);
    fireEvent.click(reviewCommit(view));

    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1));
    const changes = mockSave.mock.calls[0][2] as GridChange[];
    expect(changes).toHaveLength(1);
    expect(changes[0]).toEqual({
      op: "update",
      original: [["id", 2], ["name", "bob"]],
      changed: [["name", "dave"]],
    });

    // The committed change leaves the buffer; the unchecked row-0 edit survives.
    await waitFor(() => expect(docState().edits.size).toBe(1));
    expect(docState().edits.has(tokenOf(2))).toBe(false); // bob's committed edit left
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: ["carol"] });
  });

  it("the commit button is disabled when every change is unchecked", async () => {
    const view = await renderTwoEdits();
    openReview(view);
    fireEvent.click(reviewCheckboxes(view)[0]);
    fireEvent.click(reviewCheckboxes(view)[1]);
    expect(reviewCommit(view).disabled).toBe(true);
    expect(reviewCommit(view).textContent).toBe(t.grid.reviewSaveMany.replace("{n}", "0"));
  });

  it("Escape, the overlay and Cancel all close the dialog without saving", async () => {
    const view = await renderTwoEdits();

    openReview(view);
    fireEvent.keyDown(view.container.querySelector(".nv-result-grid") as HTMLElement, { key: "Escape" });
    expect(view.container.querySelector(".nv-review-card")).toBeNull();

    openReview(view);
    fireEvent.click(view.container.querySelector(".nv-overlay") as HTMLElement);
    expect(view.container.querySelector(".nv-review-card")).toBeNull();

    openReview(view);
    const cancel = Array.from(view.container.querySelectorAll(".nv-review-card button")).find(
      (b) => b.textContent === t.editor.cancel,
    ) as HTMLElement;
    fireEvent.click(cancel);
    expect(view.container.querySelector(".nv-review-card")).toBeNull();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("labels insert rows and deletes honestly", async () => {
    const view = await renderLoaded();
    const grid = view.container.querySelector(".nv-result-grid") as HTMLElement;
    fireEvent.click(cellAt(view, 0, 1)); // select row 0
    fireEvent.keyDown(grid, { key: "Delete" }); // delete-mark it
    fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]); // append an untouched insert

    openReview(view);
    const rows = Array.from(
      (view.container.querySelector(".nv-review-card") as HTMLElement).querySelectorAll(".nv-review-row"),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector(".nv-review-op")?.className).toContain("op-delete");
    expect(rows[0].querySelector(".nv-review-key")?.textContent).toBe("[1]");
    expect(rows[1].querySelector(".nv-review-op")?.className).toContain("op-insert");
    expect(rows[1].querySelector(".nv-review-defaults")?.textContent).toBe(t.grid.reviewInsertDefaults);
  });

  it("Retry re-saves the buffer as-is; Force re-saves with key-only conditions", async () => {
    const view = await renderTwoEdits();
    mockSave.mockResolvedValue({ committed: false, conflict_indices: [0, 1], inserted_ids: [] });
    openReview(view);
    fireEvent.click(reviewCommit(view));
    await waitFor(() => expect(view.container.querySelector(".nv-crud-conflict")).not.toBeNull());
    mockSave.mockClear();

    const conflictButtons = (): HTMLElement[] =>
      Array.from(
        (view.container.querySelector(".nv-crud-conflict") as HTMLElement).querySelectorAll("button"),
      );

    fireEvent.click(conflictButtons().find((b) => b.textContent === t.grid.retry) as HTMLElement);
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1));
    expect(mockSave.mock.calls[0][2]).toHaveLength(2); // full buffer re-sent
    expect(mockSave.mock.calls[0][3]).toBe(false);
    mockSave.mockClear();

    fireEvent.click(conflictButtons().find((b) => b.textContent === t.grid.force) as HTMLElement);
    await waitFor(() => expect(mockSave).toHaveBeenCalledTimes(1));
    expect(mockSave.mock.calls[0][3]).toBe(true);
  });

  it("an empty change list is a no-op", async () => {
    await renderLoaded();
    const result = await saveChanges("c1", "n1", [], false);
    expect(result).toBeNull();
    expect(mockSave).not.toHaveBeenCalled();
  });
});

describe("describeChange", () => {
  it("renders updates, inserts, deletes and NULL values", () => {
    const m = meta();
    expect(
      describeChange(
        { op: "update", original: [["id", 1], ["name", "alice"]], changed: [["name", "carol"]] },
        m,
      ),
    ).toBe(`${t.grid.reviewUpdate} [1]: name: alice → carol`);
    expect(describeChange({ op: "insert", cells: [["name", "zed"]] }, m)).toBe(
      `${t.grid.reviewInsert}: name = zed`,
    );
    expect(describeChange({ op: "insert", cells: [] }, m)).toBe(t.grid.reviewInsertDefaults);
    expect(describeChange({ op: "delete", original: [["id", 2], ["name", "bob"]] }, m)).toBe(
      `${t.grid.reviewDelete} [2]`,
    );
    expect(
      describeChange(
        { op: "update", original: [["id", 1], ["name", null]], changed: [["name", "x"]] },
        m,
      ),
    ).toBe(`${t.grid.reviewUpdate} [1]: name: NULL → x`);
  });

  it("falls back to ? for keyless targets", () => {
    const heap = meta({ key_columns: [] });
    expect(
      describeChange(
        { op: "update", original: [["id", 1], ["name", "alice"]], changed: [["name", "x"]] },
        heap,
      ),
    ).toBe(`${t.grid.reviewUpdate} ?: name: alice → x`);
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

// --- R1.8: app-level identity-editing default -------------------------------------

describe("R1.8 grid default identity editing", () => {
  beforeEach(() => {
    // Global default ON; no per-table records — every table follows the default.
    act(() => {
      store.set({
        settings: {
          ...store.getState().settings,
          gridIdentityEditing: {},
          grid: { defaultIdentityEditing: true },
        },
      });
    });
  });

  it("tables without a per-table record follow the global default", async () => {
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 0));
    expect(view.container.querySelector(".nv-grid-cell-input")).not.toBeNull();
  });

  it("an explicit false record still wins over the global default", async () => {
    act(() => {
      store.set({
        settings: { ...store.getState().settings, gridIdentityEditing: { n1: false } },
      });
    });
    const view = await renderLoaded();
    fireEvent.doubleClick(cellAt(view, 0, 0));
    expect(view.container.querySelector(".nv-grid-cell-input")).toBeNull();
  });

  it("the context menu reflects the inherited default (checked)", async () => {
    const view = await renderLoaded();
    fireEvent.contextMenu(view.container.querySelector(".nv-result-grid") as HTMLElement);
    const item = buttonsByLabel(view, t.grid.allowIdentityEditing)[0];
    expect(item?.getAttribute("aria-checked")).toBe("true");
  });
});

// --- M4 Stage D: identity toggle ----------------------------------------------------

describe("identity toggle (M4 Stage D)", () => {
  beforeEach(() => {
    // The app store is module-level and shared across tests — clear any
    // opt-in leaked by a previous test in this block (and the R1.8 global
    // default, so absent keys mean read-only again).
    act(() => {
      store.set({
        settings: {
          ...store.getState().settings,
          gridIdentityEditing: {},
          grid: { defaultIdentityEditing: false },
        },
      });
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

  it("toggling off stores an explicit false and restores the silent no-op", async () => {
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

    // R1.8: explicit false wins over the app-level default (absent would
    // follow settings.grid.defaultIdentityEditing instead).
    expect(store.getState().settings.gridIdentityEditing["n1"]).toBe(false);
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

// --- M4 Stage F: sort, filter, paging --------------------------------------------

describe("header sort (M4 Stage F)", () => {
  it("clicking a header cycles none → asc → desc → none, refetching each time", async () => {
    mockOpen.mockResolvedValue(openResult([[2, "bob"], [1, "alice"]]));
    const view = await renderLoaded();
    const sortBtn = (i: number): HTMLElement =>
      Array.from(view.container.querySelectorAll(".nv-grid-th-sort"))[i] as HTMLElement;

    fireEvent.click(sortBtn(0));
    await waitFor(() => expect(docState().sort).toEqual({ column: "id", direction: "asc" }));
    expect(mockOpen).toHaveBeenLastCalledWith("c1", "n1", 0, GRID_PAGE_SIZE, {
      column: "id",
      direction: "asc",
    });

    fireEvent.click(sortBtn(0));
    await waitFor(() => expect(docState().sort).toEqual({ column: "id", direction: "desc" }));
    expect(mockOpen).toHaveBeenLastCalledWith("c1", "n1", 0, GRID_PAGE_SIZE, {
      column: "id",
      direction: "desc",
    });

    fireEvent.click(sortBtn(0));
    await waitFor(() => expect(docState().sort).toBe(null));
    expect(mockOpen).toHaveBeenLastCalledWith("c1", "n1", 0, GRID_PAGE_SIZE, undefined);
  });

  it("the active sort column shows its direction indicator", async () => {
    mockOpen.mockResolvedValue(openResult(ROWS));
    const view = await renderLoaded();
    const sortBtn = (): HTMLElement =>
      view.container.querySelector(".nv-grid-th-sort") as HTMLElement;

    fireEvent.click(sortBtn());
    await waitFor(() => expect(sortBtn().querySelector(".nv-grid-sort-ind")?.textContent).toBe(" ▲"));
    expect(docState().sort).toEqual({ column: "id", direction: "asc" });
  });

  // Audit #109: ResultGrid parity (#67) for the editable grid — every header
  // cell is a columnheader publishing aria-sort, cycling with the sort state.
  it("header cells are columnheaders that publish aria-sort (audit #109)", async () => {
    mockOpen.mockResolvedValue(openResult(ROWS));
    const view = await renderLoaded();
    const ths = [...view.container.querySelectorAll<HTMLElement>(".nv-grid-th")];
    expect(ths.length).toBeGreaterThanOrEqual(2);
    expect(ths.every((th) => th.getAttribute("role") === "columnheader")).toBe(true);
    expect(ths[0].getAttribute("aria-sort")).toBe("none");

    fireEvent.click(ths[0].querySelector(".nv-grid-th-sort") as HTMLElement);
    await waitFor(() => expect(ths[0].getAttribute("aria-sort")).toBe("ascending"));
    fireEvent.click(ths[0].querySelector(".nv-grid-th-sort") as HTMLElement);
    await waitFor(() => expect(ths[0].getAttribute("aria-sort")).toBe("descending"));
    fireEvent.click(ths[0].querySelector(".nv-grid-th-sort") as HTMLElement);
    await waitFor(() => expect(ths[0].getAttribute("aria-sort")).toBe("none"));
  });

  // Audit #46: the tooltip must advertise the NEXT action (ResultGrid parity).
  it("fix #46: sort tooltip advertises the NEXT action, not the current state", async () => {
    mockOpen.mockResolvedValue(openResult(ROWS));
    const view = await renderLoaded();
    const sortBtn = (): HTMLElement =>
      view.container.querySelector(".nv-grid-th-sort") as HTMLElement;

    expect(sortBtn().title).toBe(t.grid.sortAsc); // none -> next asc
    fireEvent.click(sortBtn());
    await waitFor(() => expect(docState().sort).toEqual({ column: "id", direction: "asc" }));
    expect(sortBtn().title).toBe(t.grid.sortDesc); // asc -> next desc
    fireEvent.click(sortBtn());
    await waitFor(() => expect(docState().sort).toEqual({ column: "id", direction: "desc" }));
    expect(sortBtn().title).toBe(t.grid.sortNone); // desc -> next none
  });

  it("a failed sort surfaces the error with a Retry that re-runs the same request", async () => {
    const view = await renderLoaded();
    mockOpen.mockRejectedValueOnce(new Error("sort boom"));
    const sortBtn = view.container.querySelector(".nv-grid-th-sort") as HTMLElement;
    fireEvent.click(sortBtn);

    await waitFor(() =>
      expect(view.container.querySelector(".nv-crud-toolbar")?.textContent).toContain("sort boom"),
    );
    expect(docState().sort).toEqual({ column: "id", direction: "asc" });

    // Retry re-runs the same sort request.
    const retry = Array.from(
      (view.container.querySelector(".nv-crud-toolbar") as HTMLElement).querySelectorAll("button"),
    ).find((b) => b.textContent === t.grid.retry) as HTMLElement;
    expect(retry).toBeDefined();
    fireEvent.click(retry);
    await waitFor(() => expect(docState().loadError).toBe(null));
    expect(mockOpen).toHaveBeenLastCalledWith("c1", "n1", 0, GRID_PAGE_SIZE, {
      column: "id",
      direction: "asc",
    });
  });
});

describe("client-side filter (M4 Stage F)", () => {
  it("filters loaded rows case-insensitively and compacts the render list", async () => {
    const view = await renderLoaded();
    const input = view.container.querySelector(".nv-grid-filter") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "BOB" } });
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row")).toHaveLength(1));
    expect(view.container.querySelector(".nv-grid-row")?.textContent).toContain("bob");
    // Clearing restores the full list.
    fireEvent.change(input, { target: { value: "" } });
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row")).toHaveLength(2));
  });

  it("shows the no-match note when nothing matches", async () => {
    const view = await renderLoaded();
    const input = view.container.querySelector(".nv-grid-filter") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "zzz" } });
    await waitFor(() =>
      expect(view.container.querySelector(".nv-grid-note")?.textContent).toBe(
        t.grid.noFilterMatches,
      ),
    );
  });

  it("Escape clears the filter and restores the rows (audit #141)", async () => {
    const view = await renderLoaded();
    const input = view.container.querySelector(".nv-grid-filter") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "zzz" } });
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row")).toHaveLength(0));
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row")).toHaveLength(2));
    expect(input.value).toBe("");
  });

  it("Escape on an empty filter is a harmless no-op (audit #141)", async () => {
    const view = await renderLoaded();
    const input = view.container.querySelector(".nv-grid-filter") as HTMLInputElement;
    fireEvent.keyDown(input, { key: "Escape" });
    await Promise.resolve();
    expect(input.value).toBe("");
    expect(view.container.querySelectorAll(".nv-grid-row")).toHaveLength(2);
  });
});

describe("audit #100: filter match counts in the range slot", () => {
  /** The pager's live range readout. */
  function rangeText(view: ReturnType<typeof render>): string {
    return view.container.querySelector(".nv-grid-range")?.textContent ?? "";
  }

  it("shows the match count over loaded rows while filtering", async () => {
    const view = await renderLoaded();
    const input = view.container.querySelector(".nv-grid-filter") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "BOB" } });
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row")).toHaveLength(1));
    expect(rangeText(view)).toBe(t.editor.filterMatchCount(1, 2));
  });

  it("zero matches read as an explicit '0 of N rows match.'", async () => {
    const view = await renderLoaded();
    const input = view.container.querySelector(".nv-grid-filter") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "zzz" } });
    await waitFor(() =>
      expect(view.container.querySelector(".nv-grid-note")?.textContent).toBe(
        t.grid.noFilterMatches,
      ),
    );
    expect(rangeText(view)).toBe(t.editor.filterMatchCount(0, 2));
  });

  it("insert rows never inflate the match count", async () => {
    const view = await renderLoaded();
    fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]);
    const input = view.container.querySelector(".nv-grid-filter") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "BOB" } });
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row")).toHaveLength(1));
    expect(rangeText(view)).toBe(t.editor.filterMatchCount(1, 2));
  });

  it("the range slot is a polite live region and returns to rows-range when cleared", async () => {
    const view = await renderLoaded();
    const range = view.container.querySelector(".nv-grid-range") as HTMLElement;
    expect(range.getAttribute("role")).toBe("status");
    expect(range.getAttribute("aria-live")).toBe("polite");
    const input = view.container.querySelector(".nv-grid-filter") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "BOB" } });
    await waitFor(() => expect(rangeText(view)).toBe(t.editor.filterMatchCount(1, 2)));
    fireEvent.change(input, { target: { value: "" } });
    await waitFor(() =>
      expect(rangeText(view)).toBe(
        t.grid.rowsRange.replace("{a}", "1").replace("{b}", "2").replace("{n}", "2"),
      ),
    );
  });
});

describe("pager (M4 Stage F)", () => {
  /** Pager buttons in display order: first, prev, next, last. */
  function pagerButtons(view: ReturnType<typeof render>): HTMLElement[] {
    return Array.from(
      (view.container.querySelector(".nv-grid-pager") as HTMLElement).querySelectorAll("button"),
    );
  }

  it("shows the rows-range indicator from totalRows", async () => {
    const view = await renderLoaded();
    expect(view.container.querySelector(".nv-grid-range")?.textContent).toBe(
      t.grid.rowsRange.replace("{a}", "1").replace("{b}", "2").replace("{n}", "2"),
    );
  });

  it("next/first/last fetch the page containing the target row", async () => {
    const view = await renderLoaded(ROWS, meta(), 1200);
    // Next from page 0 → row 500 → offset 500.
    fireEvent.click(pagerButtons(view)[2]);
    await waitFor(() => expect(docState().pages.has(GRID_PAGE_SIZE)).toBe(true));
    expect(mockOpen).toHaveBeenLastCalledWith("c1", "n1", GRID_PAGE_SIZE, GRID_PAGE_SIZE, undefined);
    // Last → row 1199 → offset 1000.
    fireEvent.click(pagerButtons(view)[3]);
    await waitFor(() => expect(docState().pages.has(1000)).toBe(true));
    expect(mockOpen).toHaveBeenLastCalledWith("c1", "n1", 1000, GRID_PAGE_SIZE, undefined);
    // First → row 0 → offset 0 (cached, no extra fetch).
    const before = mockOpen.mock.calls.length;
    fireEvent.click(pagerButtons(view)[0]);
    await waitFor(() => expect(docState().pages.has(0)).toBe(true));
    expect(mockOpen).toHaveBeenCalledTimes(before);
  });

  it("jump-to-row commits a 1-based row number and scrolls to it", async () => {
    const view = await renderLoaded(ROWS, meta(), 1200);
    const goto = view.container.querySelector(".nv-grid-goto") as HTMLInputElement;
    fireEvent.change(goto, { target: { value: "600" } });
    fireEvent.keyDown(goto, { key: "Enter" });
    await waitFor(() => expect(docState().pages.has(GRID_PAGE_SIZE)).toBe(true));
    const grid = view.container.querySelector(".nv-result-grid") as HTMLElement;
    // Perf pass §4: the jump is lerped (motion setting defaults to normal in
    // tests), so the target is reached when the animation settles.
    await waitFor(() => expect(grid.scrollTop).toBe(599 * ROW_HEIGHT));
  });

  it("an out-of-range jump clamps to the last row", async () => {
    const view = await renderLoaded(ROWS, meta(), 3);
    const goto = view.container.querySelector(".nv-grid-goto") as HTMLInputElement;
    fireEvent.change(goto, { target: { value: "99" } });
    fireEvent.keyDown(goto, { key: "Enter" });
    const grid = view.container.querySelector(".nv-result-grid") as HTMLElement;
    await waitFor(() => expect(grid.scrollTop).toBe(2 * ROW_HEIGHT));
  });

  // --- audit #149: pager buttons carry real disabled edge states ------------

  /** The four pager buttons (first, prev, next, last) in display order. */
  function pagerFour(view: ReturnType<typeof render>): boolean[] {
    return pagerButtons(view)
      .slice(0, 4)
      .map((b) => (b as HTMLButtonElement).disabled);
  }

  it("audit #149: a two-row table disables all four pager buttons", async () => {
    const view = await renderLoaded(); // default fixture: 2 rows, totalRows 2
    expect(pagerFour(view)).toEqual([true, true, true, true]);
  });

  it("audit #149: the three-row audit fixture disables all four buttons", async () => {
    const view = await renderLoaded(ROWS, meta(), 3);
    expect(pagerFour(view)).toEqual([true, true, true, true]);
  });

  it("audit #149: an empty table disables all four pager buttons", async () => {
    const view = await renderLoaded([], meta(), 0);
    expect(pagerFour(view)).toEqual([true, true, true, true]);
  });

  it("audit #149: a multi-page table disables only the top edge at scrollTop 0", async () => {
    const view = await renderLoaded(ROWS, meta(), 1200);
    expect(pagerFour(view)).toEqual([true, true, false, false]);
  });

  it("audit #149: jumping to the last page disables the bottom edge", async () => {
    const view = await renderLoaded(ROWS, meta(), 1200);
    fireEvent.click(pagerButtons(view)[3]); // » last
    await waitFor(() => expect(docState().pages.has(1000)).toBe(true));
    await waitFor(() => expect(pagerFour(view)).toEqual([false, false, true, true]));
    // …and « first brings the top edge back.
    fireEvent.click(pagerButtons(view)[0]);
    await waitFor(() => expect(pagerFour(view)).toEqual([true, true, false, false]));
  });

  it("audit #149: an unknown row count keeps the whole pager disabled (probe preserved)", async () => {
    const view = await renderLoaded(ROWS, meta(), null);
    expect(pagerFour(view)).toEqual([true, true, true, true]);
  });
});

describe("grid focus model (M4 Stage F)", () => {
  it("selecting a cell focuses the grid container", async () => {
    const view = await renderLoaded();
    const grid = view.container.querySelector(".nv-result-grid") as HTMLElement;
    expect(grid.tabIndex).toBe(0);
    fireEvent.click(cellAt(view, 0, 1));
    expect(view.container.contains(document.activeElement)).toBe(true);
  });
});

// --- I-1: column resize handles + persisted widths ------------------------------

/** Width persistence scope for the (c1, n1) fixture table. */
const WIDTH_KEY = "nv.grid.colWidths.crud:c1:n1";

/** Drag a handle by `dx` px from an arbitrary anchor (jsdom measures 0). */
function dragHandle(handle: HTMLElement, dx: number): void {
  fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
  fireEvent.pointerMove(handle, { clientX: 100 + dx, pointerId: 1 });
  fireEvent.pointerUp(handle, { clientX: 100 + dx, pointerId: 1 });
}

describe("column resize handles (I-1)", () => {
  it("renders one resize handle per header cell", async () => {
    const view = await renderLoaded();
    expect(view.container.querySelectorAll(".nv-col-resizer")).toHaveLength(2);
  });

  it("dragging a handle fixes that column's width and persists it", async () => {
    const view = await renderLoaded();
    const handle = view.container.querySelectorAll(".nv-col-resizer")[0] as HTMLElement;
    const header = view.container.querySelector(".nv-grid-header") as HTMLElement;
    dragHandle(handle, 60);
    await waitFor(() => expect(header.style.gridTemplateColumns).toContain("60px"));
    expect(JSON.parse(localStorage.getItem(WIDTH_KEY) ?? "{}")).toEqual({ 0: 60 });
  });

  it("clamps tiny drags to the minimum width", async () => {
    const view = await renderLoaded();
    const handle = view.container.querySelectorAll(".nv-col-resizer")[0] as HTMLElement;
    const header = view.container.querySelector(".nv-grid-header") as HTMLElement;
    dragHandle(handle, 5); // measured width is 0 in jsdom → 0 + 5 → min 40
    await waitFor(() => expect(header.style.gridTemplateColumns).toContain("40px"));
  });

  it("double-click resets the column to the fluid default", async () => {
    const view = await renderLoaded();
    const handle = view.container.querySelectorAll(".nv-col-resizer")[1] as HTMLElement;
    const header = view.container.querySelector(".nv-grid-header") as HTMLElement;
    dragHandle(handle, 50);
    await waitFor(() => expect(header.style.gridTemplateColumns).toContain("50px"));
    fireEvent.doubleClick(handle);
    await waitFor(() => expect(header.style.gridTemplateColumns).not.toContain("50px"));
    expect(JSON.parse(localStorage.getItem(WIDTH_KEY) ?? "{}")).toEqual({});
  });

  it("arrow keys resize the focused handle (min width when unmeasured)", async () => {
    const view = await renderLoaded();
    const handle = view.container.querySelectorAll(".nv-col-resizer")[1] as HTMLElement;
    const header = view.container.querySelector(".nv-grid-header") as HTMLElement;
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    await waitFor(() => expect(header.style.gridTemplateColumns).toContain("40px"));
  });

  it("a remount of the same table inherits persisted widths", async () => {
    const first = await renderLoaded();
    dragHandle(first.container.querySelectorAll(".nv-col-resizer")[0] as HTMLElement, 80);
    await waitFor(() =>
      expect((first.container.querySelector(".nv-grid-header") as HTMLElement).style.gridTemplateColumns).toContain("80px"),
    );
    cleanup();
    const second = await renderLoaded();
    expect((second.container.querySelector(".nv-grid-header") as HTMLElement).style.gridTemplateColumns).toContain(
      "80px",
    );
  });

  it("corrupted persisted widths degrade to fluid defaults", async () => {
    localStorage.setItem(WIDTH_KEY, "{oops");
    const view = await renderLoaded();
    expect((view.container.querySelector(".nv-grid-header") as HTMLElement).style.gridTemplateColumns).toBe(
      "minmax(120px, 1fr) minmax(120px, 1fr)",
    );
  });

  // Audit #152: EditorWorkspace renders ONE CrudGrid instance for all grid
  // tabs (no key) — switching tabs changes connectionId/nodeId in place. The
  // resize/reset handlers must persist under the CURRENT scope, not the one
  // captured at first render.
  const N2_KEY = "nv.grid.colWidths.crud:c1:n2";

  it("a tab switch persists widths under the NEW table's scope", async () => {
    const view = await renderLoaded();
    dragHandle(view.container.querySelectorAll(".nv-col-resizer")[0] as HTMLElement, 60);
    await waitFor(() => expect(JSON.parse(localStorage.getItem(WIDTH_KEY) ?? "{}")).toEqual({ 0: 60 }));
    view.rerender(<CrudGrid connectionId="c1" nodeId="n2" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-header")).not.toBeNull());
    dragHandle(view.container.querySelectorAll(".nv-col-resizer")[0] as HTMLElement, 70);
    await waitFor(() => expect(JSON.parse(localStorage.getItem(N2_KEY) ?? "{}")).toEqual({ 0: 70 }));
    // The old table's scope must be untouched by the new table's drag.
    expect(JSON.parse(localStorage.getItem(WIDTH_KEY) ?? "{}")).toEqual({ 0: 60 });
  });

  it("double-click reset after a tab switch clears the NEW scope", async () => {
    const view = await renderLoaded();
    dragHandle(view.container.querySelectorAll(".nv-col-resizer")[0] as HTMLElement, 60);
    await waitFor(() => expect(JSON.parse(localStorage.getItem(WIDTH_KEY) ?? "{}")).toEqual({ 0: 60 }));
    localStorage.setItem(N2_KEY, JSON.stringify({ 0: 90 }));
    view.rerender(<CrudGrid connectionId="c1" nodeId="n2" />);
    await waitFor(() =>
      expect((view.container.querySelector(".nv-grid-header") as HTMLElement).style.gridTemplateColumns).toContain(
        "90px",
      ),
    );
    fireEvent.doubleClick(view.container.querySelectorAll(".nv-col-resizer")[0] as HTMLElement);
    await waitFor(() => expect(JSON.parse(localStorage.getItem(N2_KEY) ?? "{}")).toEqual({}));
  });

  it("switching back to the original table inherits its own persisted widths", async () => {
    const view = await renderLoaded();
    dragHandle(view.container.querySelectorAll(".nv-col-resizer")[0] as HTMLElement, 60);
    await waitFor(() => expect(JSON.parse(localStorage.getItem(WIDTH_KEY) ?? "{}")).toEqual({ 0: 60 }));
    view.rerender(<CrudGrid connectionId="c1" nodeId="n2" />);
    await waitFor(() => expect(view.container.querySelector(".nv-grid-header")).not.toBeNull());
    dragHandle(view.container.querySelectorAll(".nv-col-resizer")[0] as HTMLElement, 70);
    await waitFor(() => expect(JSON.parse(localStorage.getItem(N2_KEY) ?? "{}")).toEqual({ 0: 70 }));
    view.rerender(<CrudGrid connectionId="c1" nodeId="n1" />);
    await waitFor(() =>
      expect((view.container.querySelector(".nv-grid-header") as HTMLElement).style.gridTemplateColumns).toContain(
        "60px",
      ),
    );
  });

  it("add row hands keyboard focus to the grid container", async () => {
    const view = await renderLoaded();
    fireEvent.click(buttonsByLabel(view, t.grid.addRow)[0]);
    expect(document.activeElement).toBe(view.container.querySelector(".nv-result-grid"));
  });
});

// Audit #153: the grid keydown handler's dep array must list undoSelection —
// its triggers (connectionId, nodeId) match the handler's own, so the two
// regenerate in lockstep; the test pins that Ctrl+Z still reverts committed
// edits after an in-place tab switch (the instance is NOT remounted).
describe("undo across in-place tab switches (audit #153)", () => {
  function docOf(nodeId: string) {
    const d = gridStore.getState().docs[docKey("c1", nodeId)];
    if (d === undefined) throw new Error("grid doc missing");
    return d;
  }

  /** Type-and-commit an edit in cell (0,1); returns once the store has it. */
  function commitEdit(view: ReturnType<typeof render>, nodeId: string): void {
    const grid = view.container.querySelector(".nv-result-grid") as HTMLElement;
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(grid, { key: "x" });
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.change(input, { target: { value: "xy" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(docOf(nodeId).edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: ["xy"] });
  }

  it("Ctrl+Z reverts the committed edit after switching tables in place", async () => {
    const view = await renderLoaded();
    commitEdit(view, "n1");

    view.rerender(<CrudGrid connectionId="c1" nodeId="n2" />);
    await waitFor(() => expect(gridStore.getState().docs[docKey("c1", "n2")]).toBeDefined());
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBeGreaterThan(0));
    commitEdit(view, "n2");

    // Undo on BOTH scopes: the handler must call the CURRENT undoSelection
    // (its (connectionId, nodeId) triggers match its own dep entries). One
    // pop reverts the commit to the original value (empty stack remains).
    // After a commit the cell stays selected with focus back on the grid, so
    // the keydown reaches the undo branch directly — no extra click: a click
    // on the already-selected cell re-opens the editor and the draft guard
    // would swallow the key.
    const grid = view.container.querySelector(".nv-result-grid") as HTMLElement;
    expect(docOf("n2").selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 1 });
    fireEvent.keyDown(grid, { key: "z", ctrlKey: true });
    expect(docOf("n2").edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: [] });

    view.rerender(<CrudGrid connectionId="c1" nodeId="n1" />);
    await waitFor(() => expect(view.container.querySelectorAll(".nv-grid-row").length).toBeGreaterThan(0));
    expect(docOf("n1").selectedCell).toEqual({ rowToken: tokenOf(1), colIndex: 1 });
    fireEvent.keyDown(grid, { key: "z", ctrlKey: true });
    expect(docOf("n1").edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: [] });
  });
});

// Audit #136: Enter/F2/Escape closed the inline editors and dropped focus to
// BODY — arrows and typing went dead until the next click. Every keyboard-driven
// editor close must hand focus back to the grid container.
describe("editor close refocus (audit #136)", () => {
  function gridOf(view: ReturnType<typeof render>): HTMLElement {
    return view.container.querySelector(".nv-result-grid") as HTMLElement;
  }

  /** Select a cell and seed an inline draft with "x" (type-to-edit). */
  function seedDraft(view: ReturnType<typeof render>): void {
    fireEvent.click(cellAt(view, 0, 1));
    fireEvent.keyDown(gridOf(view), { key: "x" });
  }

  it("Enter commit returns focus to the grid container", async () => {
    const view = await renderLoaded();
    seedDraft(view);
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.keyDown(input, { key: "Enter" });
    expect(docState().draftText).toBeNull();
    expect(document.activeElement).toBe(gridOf(view));
  });

  it("Escape cancel returns focus to the grid container", async () => {
    const view = await renderLoaded();
    seedDraft(view);
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    fireEvent.keyDown(input, { key: "Escape" });
    expect(docState().draftText).toBeNull();
    expect(document.activeElement).toBe(gridOf(view));
  });

  it("blur-driven commit does NOT steal focus back (the click target keeps it)", async () => {
    const view = await renderLoaded();
    seedDraft(view);
    const input = view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement;
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    fireEvent.blur(input); // committing via blur must respect the new focus
    expect(docState().edits.get(tokenOf(1))?.get(1)).toEqual({ original: "alice", stack: ["x"] });
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("bit toggle commit returns focus to the grid container", async () => {
    const view = await renderLoaded(
      [[1, true]],
      meta({ columns: [column("id", { identity: true }), column("flag", { type_tag: "bit" })] }),
    );
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const box = view.container.querySelector(".nv-grid-bit-input") as HTMLInputElement;
    expect(box.type).toBe("checkbox");
    // React normalizes checkbox onChange to the click event — a real toggle
    // click is how a user commits (and how the existing bit tests toggle).
    fireEvent.click(box);
    expect(document.activeElement).toBe(gridOf(view));
  });

  it("long-text modal Save returns focus to the grid container", async () => {
    const view = await renderLoaded(
      [[1, "hello"]],
      meta({ columns: [column("id", { identity: true }), column("doc", { type_tag: "text" })] }),
    );
    fireEvent.doubleClick(cellAt(view, 0, 1));
    fireEvent.click(buttonsByLabel(view, t.grid.save)[buttonsByLabel(view, t.grid.save).length - 1]);
    expect(view.container.querySelector(".nv-grid-text-card")).toBeNull();
    expect(document.activeElement).toBe(gridOf(view));
  });

  it("long-text modal Escape returns focus to the grid container", async () => {
    const view = await renderLoaded(
      [[1, "hello"]],
      meta({ columns: [column("id", { identity: true }), column("doc", { type_tag: "text" })] }),
    );
    fireEvent.doubleClick(cellAt(view, 0, 1));
    const area = view.container.querySelector(".nv-grid-text-area") as HTMLTextAreaElement;
    fireEvent.keyDown(area, { key: "Escape" });
    expect(view.container.querySelector(".nv-grid-text-card")).toBeNull();
    expect(document.activeElement).toBe(gridOf(view));
  });

  it("review dialog Cancel returns focus to the grid container", async () => {
    const view = await renderLoaded();
    seedDraft(view);
    fireEvent.keyDown(view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement, { key: "Enter" });
    fireEvent.click(buttonsByLabel(view, t.grid.save)[0]); // open the review dialog
    expect(view.container.querySelector(".nv-review-card")).not.toBeNull();
    fireEvent.click(buttonsByLabel(view, t.editor.cancel)[0]);
    expect(view.container.querySelector(".nv-review-card")).toBeNull();
    expect(document.activeElement).toBe(gridOf(view));
  });

  it("review dialog commit returns focus to the grid container", async () => {
    const view = await renderLoaded();
    seedDraft(view);
    fireEvent.keyDown(view.container.querySelector(".nv-grid-cell-input") as HTMLInputElement, { key: "Enter" });
    fireEvent.click(buttonsByLabel(view, t.grid.save)[0]);
    // The review dialog's primary button carries a count-aware label; pick it
    // from inside the review card.
    const reviewSave = Array.from(view.container.querySelectorAll(".nv-review-foot button")).find(
      (b) => b.textContent === t.grid.reviewSaveOne,
    ) as HTMLButtonElement;
    expect(reviewSave).toBeDefined();
    fireEvent.click(reviewSave);
    expect(view.container.querySelector(".nv-review-card")).toBeNull();
    expect(document.activeElement).toBe(gridOf(view));
  });
});

// Perf pass §4: the memoized CRUD row must skip re-render when props are
// unchanged (scroll-only window shifts keep row/edits/selection identity) and
// must re-render when row data, selection or draft state changes.
describe("CrudRow memoization (perf pass §4)", () => {
  // Stable identity across the identical-props re-render — a fresh array per
  // call would defeat the memo comparison and re-render every time.
  const BENCH_META = meta().columns;
  const handlers: CrudRowHandlers = {
    onCellClick: () => {},
    onStartEdit: () => {},
    onApplyEdit: () => {},
    onSetDraft: () => {},
    onCommitDraft: () => {},
    onCancelDraft: () => {},
    onCommitNull: () => {},
    onRefocus: () => {},
  };
  const hints = {
    removeInsertHint: "remove",
    deleteRowHint: "delete row",
    setNull: "NULL",
    nullValue: "NULL",
  };

  function rowEl(overrides: Partial<CrudRowProps> = {}) {
    return (
      <CrudRow
        abs={0}
        rowIndex={0}
        top={0}
        template="80px 1fr 1fr"
        kind="existing"
        token="0.0"
        insertIndex={-1}
        row={["a", 1]}
        edits={null}
        insertCells={null}
        selectedCol={null}
        draftText={null}
        meta={BENCH_META}
        deleted={false}
        selectAll={false}
        hints={hints}
        handlers={handlers}
        {...overrides}
      />
    );
  }

  it("identical props skip the render; row/selection/draft changes re-render", () => {
    crudRowRenders.count = 0;
    const row = ["a", 1];
    const view = render(rowEl({ row }));
    expect(crudRowRenders.count).toBe(1);

    // Identical props → memo skips the render body.
    view.rerender(rowEl({ row }));
    expect(crudRowRenders.count).toBe(1);

    // Changed row data → re-render with the new content.
    view.rerender(rowEl({ row: ["b", 2] }));
    expect(crudRowRenders.count).toBe(2);
    expect(view.container.textContent).toContain("b");

    // Selection + draft → re-render and the type-aware editor overlay appears.
    view.rerender(rowEl({ row: ["b", 2], selectedCol: 1, draftText: "z" }));
    expect(crudRowRenders.count).toBe(3);
    expect(view.container.querySelector("input.nv-grid-cell-input")).not.toBeNull();
  });

  it("blank (unfetched) and insert rows render empty cells without fake NULLs", () => {
    crudRowRenders.count = 0;
    const blank = render(rowEl({ row: null, token: null }));
    expect(blank.container.querySelectorAll(".nv-grid-td").length).toBe(2);
    expect(blank.container.textContent).not.toContain("NULL");

    crudRowRenders.count = 0;
    const ins = render(rowEl({ kind: "insert", token: "__insert__0", insertIndex: 0, row: null }));
    expect(crudRowRenders.count).toBe(1);
    expect(ins.container.querySelectorAll(".nv-grid-td").length).toBe(2);
    expect(ins.container.querySelector(".insert")).not.toBeNull();
  });
});
