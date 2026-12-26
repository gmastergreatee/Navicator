/**
 * CRUD grid document store contract (src/editor/gridStore.ts). Covers:
 * doc keying, row tokens (keyed + heap), edit-stack dirty semantics, wire-type
 * coercion, lenient identity parsing, pending-change detection, the pure
 * change builder (page order, delete-wins, insert cells, schema drift), and
 * every action: open/idempotence/error/stale-drop, page paging, cell edits +
 * undo, row delete marks, insert rows, save committed/conflict/error/overlap,
 * reload, UI state recording, reset. The api module is fully mocked.
 */

import { describe, expect, it, beforeEach, vi } from "vitest";

const { mockOpen, mockSave } = vi.hoisted(() => ({
  mockOpen: vi.fn(),
  mockSave: vi.fn(),
}));

vi.mock("../api", () => ({
  tableOpen: (...args: unknown[]) => mockOpen(...args),
  tableSave: (...args: unknown[]) => mockSave(...args),
}));

import type { GridColumn, GridMeta, GridOpenResult } from "../api";
import type { GridDoc } from "./gridStore";
import {
  GRID_PAGE_SIZE,
  applySort,
  buildChanges,
  cellValue,
  coerceForColumn,
  docKey,
  hasPendingChanges,
  hasGridDoc,
  isDirtyCell,
  openDoc,
  parseIdentityValue,
  reloadDoc,
  resetGridStore,
  rowToken,
  scalarEquals,
  saveDoc,
  setCellEdit,
  setDocUiState,
  setInsertCell,
  gridStore,
  toggleRowDeleted,
  undoCellEdit,
  undoInsertCellEdit,
  addInsertRow,
  removeInsertRow,
  ensurePage,
} from "./gridStore";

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

/** Two-column meta with an int PK on column 0 (id, name). */
function meta(overrides: Partial<GridMeta> = {}): GridMeta {
  return {
    columns: [column("id"), column("name")],
    key_columns: [0],
    read_only_reason: null,
    ...overrides,
  };
}

/** A table_open result with the given rows and default meta. */
function openResult(rows: unknown[][], m: GridMeta = meta()): GridOpenResult {
  return {
    meta: m,
    page: { columns: [], rows, total_rows: rows.length, warning: null },
  };
}

const doc = () => gridStore.getState().docs[docKey("c1", "n1")];

beforeEach(() => {
  resetGridStore();
  mockOpen.mockReset();
  mockSave.mockReset();
});

// --- pure helpers -----------------------------------------------------------------

describe("docKey", () => {
  it("is stable for the same pair and distinct across pairs", () => {
    expect(docKey("c1", "n1")).toBe(docKey("c1", "n1"));
    expect(docKey("c1", "n1")).not.toBe(docKey("c2", "n1"));
    expect(docKey("c1", "n1")).not.toBe(docKey("c1", "n2"));
  });
});

describe("rowToken", () => {
  it("keyed tables: JSON of the key-column values in key order", () => {
    const m = meta({ columns: [column("a"), column("b"), column("c")], key_columns: [2, 0] });
    expect(rowToken(m, 0, 3, ["x", "y", 7])).toBe(JSON.stringify([7, "x"]));
  });

  it("keyed tables: missing key value becomes null (JSON-safe)", () => {
    const m = meta();
    expect(rowToken(m, 0, 0, [1, undefined])).toBe("[1]");
  });

  it("heap tables: position-based token within the doc", () => {
    const m = meta({ key_columns: [] });
    expect(rowToken(m, 500, 2, ["x"])).toBe("pos:500:2");
  });

  it("heap tokens never collide with keyed JSON tokens", () => {
    expect(rowToken(meta(), 0, 0, [1])).not.toMatch(/^pos:/);
  });
});

describe("isDirtyCell / cellValue", () => {
  it("no edit or empty stack: clean, value is the original", () => {
    expect(isDirtyCell(undefined)).toBe(false);
    expect(isDirtyCell({ original: "a", stack: [] })).toBe(false);
    expect(cellValue("a", undefined)).toBe("a");
    expect(cellValue("a", { original: "a", stack: [] })).toBe("a");
  });

  it("top differs from original: dirty, value is the top", () => {
    const edit = { original: "a", stack: ["b"] };
    expect(isDirtyCell(edit)).toBe(true);
    expect(cellValue("a", edit)).toBe("b");
  });

  it("top equals original after intermediate edits: clean again", () => {
    const edit = { original: "a", stack: ["b", "a"] };
    expect(isDirtyCell(edit)).toBe(false);
    expect(cellValue("a", edit)).toBe("a");
  });

  it("audit #111: numeric-vs-string drift is NOT dirty (no phantom \"1 → 1\")", () => {
    expect(isDirtyCell({ original: 1, stack: ["1"] })).toBe(false);
    expect(isDirtyCell({ original: "1", stack: [1] })).toBe(false);
    expect(isDirtyCell({ original: null, stack: [null] })).toBe(false);
    expect(isDirtyCell({ original: false, stack: [false] })).toBe(false);
    expect(isDirtyCell({ original: 1, stack: ["2"] })).toBe(true); // real change stays dirty
  });
});

describe("scalarEquals (audit #111)", () => {
  it("number vs equivalent numeric string: equal, both directions", () => {
    expect(scalarEquals(1, "1")).toBe(true);
    expect(scalarEquals("1", 1)).toBe(true);
    expect(scalarEquals(1, " 1 ")).toBe(true); // trimmed
    expect(scalarEquals(1, "+1")).toBe(true);
    expect(scalarEquals(-3, "-3")).toBe(true);
  });

  it("different values, shapes and types: not equal", () => {
    expect(scalarEquals(1, "2")).toBe(false);
    expect(scalarEquals(1, "1.0")).toBe(false); // not a plain integer
    expect(scalarEquals(1, "abc")).toBe(false);
    expect(scalarEquals(1, "")).toBe(false);
    expect(scalarEquals(1.5, "1.5")).toBe(false); // non-integer number side
    expect(scalarEquals(true, 1)).toBe(false);
    expect(scalarEquals(null, "")).toBe(false);
    expect(scalarEquals(1e21, "1e21")).toBe(false); // exponent form: regex rejects
  });

  it("identical primitives: equal via strict equality", () => {
    expect(scalarEquals("a", "a")).toBe(true);
    expect(scalarEquals(1, 1)).toBe(true);
    expect(scalarEquals(null, null)).toBe(true);
    expect(scalarEquals(false, false)).toBe(true);
  });

  it("integers beyond 2^53 compare exactly via BigInt", () => {
    expect(scalarEquals(9007199254740992, "9007199254740992")).toBe(true);
    expect(scalarEquals(9007199254740992, "9007199254740993")).toBe(false);
  });
});

describe("coerceForColumn", () => {
  it("bit: true/false/1/0 strings become booleans (case-insensitive, trimmed)", () => {
    expect(coerceForColumn("true", "bit")).toBe(true);
    expect(coerceForColumn("FALSE", "bit")).toBe(false);
    expect(coerceForColumn(" 1 ", "bit")).toBe(true);
    expect(coerceForColumn("0", "BIT")).toBe(false);
  });

  it("bit: garbage passes through for the engine to reject verbatim", () => {
    expect(coerceForColumn("maybe", "bit")).toBe("maybe");
  });

  it("non-bit columns pass strings through (type precedence binds them)", () => {
    expect(coerceForColumn("5", "int")).toBe("5");
    expect(coerceForColumn("true", "tinyint")).toBe("true");
  });

  it("non-string values pass through untouched", () => {
    expect(coerceForColumn(5, "bit")).toBe(5);
    expect(coerceForColumn(null, "bit")).toBe(null);
  });
});

describe("parseIdentityValue", () => {
  it("SCOPE_IDENTITY() strings render as numeric(38,0): \"4.0\" -> 4", () => {
    expect(parseIdentityValue("4.0")).toBe(4);
    expect(parseIdentityValue("-3.0")).toBe(-3);
    expect(parseIdentityValue("42")).toBe(42);
  });

  it("numbers pass through when finite", () => {
    expect(parseIdentityValue(7)).toBe(7);
    expect(parseIdentityValue(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("defensive rejects: non-finite, empty, garbage, unsafe, wrong types", () => {
    expect(parseIdentityValue(Number.POSITIVE_INFINITY)).toBe(null);
    expect(parseIdentityValue("")).toBe(null);
    expect(parseIdentityValue("abc")).toBe(null);
    expect(parseIdentityValue("9007199254740993")).toBe(null); // beyond safe integer
    expect(parseIdentityValue(true)).toBe(null);
    expect(parseIdentityValue(null)).toBe(null);
  });
});

describe("hasPendingChanges", () => {
  it("fresh doc: nothing pending", () => {
    expect(hasPendingChanges(doc() ?? blankProbe())).toBe(false);
  });

  it("dirty cell, delete mark, or insert each count as pending", () => {
    const d = { ...blankProbe(), edits: new Map([["[1]", new Map([[0, { original: "a", stack: ["b"] }]])]]), deleted: new Set<string>(), inserts: [] };
    expect(hasPendingChanges(d)).toBe(true);
    expect(hasPendingChanges({ ...d, edits: new Map(), deleted: new Set(["[1]"]) })).toBe(true);
    expect(hasPendingChanges({ ...d, edits: new Map(), inserts: [{}] })).toBe(true);
  });

  it("clean edit stacks do not count", () => {
    const d = { ...blankProbe(), edits: new Map([["[1]", new Map([[0, { original: "a", stack: [] }]])]]), deleted: new Set<string>(), inserts: [] };
    expect(hasPendingChanges(d)).toBe(false);
  });

  it("audit #111: a committed-equal numeric edit counts as clean", () => {
    const d = { ...blankProbe(), edits: new Map([["[1]", new Map([[0, { original: 1, stack: ["1"] }]])]]), deleted: new Set<string>(), inserts: [] };
    expect(hasPendingChanges(d)).toBe(false);
  });
});

/** Minimal doc literal for pure-helper tests (Map/Set fields inline). */
function blankProbe(): GridDoc {
  return {
    loading: false, loadError: null, meta: null, pages: new Map(),
    totalRows: null, warning: null, sort: null, saving: false, saveError: null,
    lastResult: null, edits: new Map(), insertStacks: new Map(), deleted: new Set(),
    inserts: [], generation: 0, selectedCell: null, draftText: null, selectAll: false,
  };
}

describe("buildChanges", () => {
  it("no meta: empty change list", () => {
    expect(buildChanges(blankProbe())).toEqual([]);
  });

  function loadedDoc(rows: unknown[][], m: GridMeta = meta()) {
    return { ...blankProbe(), meta: m, pages: new Map([[0, rows]]) };
  }

  it("update carries full original pairs in column order + only dirty cells", () => {
    const d = loadedDoc([[1, "alice"], [2, "bob"]]);
    setCellEditRaw(d, "[1]", 1, "ALICE");
    const changes = buildChanges(d);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      op: "update",
      original: [["id", 1], ["name", "alice"]],
      changed: [["name", "ALICE"]],
    });
  });

  it("pages are emitted in offset order", () => {
    const d = loadedDoc([[2, "bob"]]);
    d.pages.set(500, [[3, "carol"]]);
    setCellEditRaw(d, "[2]", 1, "BOB");
    setCellEditRaw(d, "[3]", 1, "CAROL");
    const changes = buildChanges(d);
    expect(changes.map((c) => (c.op === "update" ? c.original[0][1] : null))).toEqual([2, 3]);
  });

  it("delete wins over edits on the same row", () => {
    const d = loadedDoc([[1, "alice"]]);
    setCellEditRaw(d, "[1]", 1, "ALICE");
    d.deleted.add("[1]");
    const changes = buildChanges(d);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ op: "delete", original: [["id", 1], ["name", "alice"]] });
  });

  it("insert carries only provided cells, coerced per column type", () => {
    const d = loadedDoc([[1, "alice"]]);
    d.inserts.push({ 0: 5, 1: "new" });
    const changes = buildChanges(d);
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ op: "insert", cells: [["id", 5], ["name", "new"]] });
  });

  it("empty insert row emits zero cells (backend sends DEFAULT VALUES)", () => {
    const d = loadedDoc([[1, "alice"]]);
    d.inserts.push({});
    const changes = buildChanges(d);
    expect(changes[0]).toMatchObject({ op: "insert", cells: [] });
  });

  it("clean edits emit no update at all", () => {
    const d = loadedDoc([[1, "alice"]]);
    setCellEditRaw(d, "[1]", 1, "alice"); // same as original
    expect(buildChanges(d)).toEqual([]);
  });

  it("audit #111: committing the loaded numeric value emits no update", () => {
    const d = loadedDoc([[1, "alice"]]);
    setCellEditRaw(d, "[1]", 0, "1"); // typed text for int 1 — renders identically
    expect(buildChanges(d)).toEqual([]);
  });

  it("schema drift: out-of-range column indices are skipped", () => {
    const d = loadedDoc([[1, "alice"]]);
    setCellEditRaw(d, "[1]", 7, "ghost"); // beyond columns.length
    expect(buildChanges(d)).toEqual([]);
  });

  it("bit cells coerce typed strings to booleans in changed pairs", () => {
    const m = meta({ columns: [column("id"), column("active", { type_tag: "bit" })], key_columns: [0] });
    const d = loadedDoc([[1, true]], m);
    setCellEditRaw(d, "[1]", 1, "false");
    const changes = buildChanges(d);
    expect(changes[0]).toMatchObject({ op: "update", changed: [["active", false]] });
  });
});

/** Apply an edit directly onto a doc's edit buffer (pure-helper testing). */
function setCellEditRaw(d: GridDoc, token: string, colIndex: number, value: unknown): void {
  const cells = new Map(d.edits.get(token) ?? new Map());
  const existing = cells.get(colIndex);
  if (existing !== undefined) {
    cells.set(colIndex, { original: existing.original, stack: [...existing.stack, value] });
  } else {
    // Find the original by scanning pages the same way the action does.
    let original: unknown = null;
    for (const [, rows] of d.pages) {
      for (let ri = 0; ri < rows.length; ri += 1) {
        if (rowToken(d.meta as GridMeta, 0, ri, rows[ri]) === token) original = rows[ri][colIndex];
      }
    }
    cells.set(colIndex, { original, stack: [value] });
  }
  d.edits.set(token, cells);
}

// --- actions ----------------------------------------------------------------------

/** Open a doc with the default two-column fixture. */
async function withDoc(rows: unknown[][] = [[1, "alice"], [2, "bob"]]): Promise<void> {
  mockOpen.mockResolvedValue(openResult(rows));
  await openDoc("c1", "n1");
}

describe("openDoc", () => {
  it("loads page 0 with the documented arguments and stores meta/rows", async () => {
    mockOpen.mockResolvedValue(openResult([[1, "alice"]]));
    await openDoc("c1", "n1");
    expect(mockOpen).toHaveBeenCalledWith("c1", "n1", 0, GRID_PAGE_SIZE, undefined);
    expect(doc()).toMatchObject({ loading: false, loadError: null, totalRows: 1 });
    expect(doc()?.meta?.columns.map((c) => c.name)).toEqual(["id", "name"]);
    expect(doc()?.pages.get(0)).toEqual([[1, "alice"]]);
  });

  it("is idempotent — reopening never refetches (edits survive tab close)", async () => {
    mockOpen.mockResolvedValue(openResult([[1, "alice"]]));
    await openDoc("c1", "n1");
    setCellEdit("c1", "n1", "[1]", 1, "ALICE");
    await openDoc("c1", "n1");
    expect(mockOpen).toHaveBeenCalledTimes(1);
    expect(doc()?.edits.get("[1]")?.get(1)).toMatchObject({ stack: ["ALICE"] });
  });

  it("failed load records loadError; a later open retries and clears it", async () => {
    mockOpen.mockRejectedValueOnce(new Error("connection lost"));
    await openDoc("c1", "n1");
    expect(doc()).toMatchObject({ loading: false });
    expect(doc()?.loadError).toContain("connection lost");
    mockOpen.mockResolvedValue(openResult([[1, "alice"]]));
    await openDoc("c1", "n1");
    expect(mockOpen).toHaveBeenCalledTimes(2);
    expect(doc()?.loadError).toBe(null);
    expect(doc()?.meta).not.toBe(null);
  });

  it("concurrent opens dedupe to a single fetch", async () => {
    mockOpen.mockResolvedValue(openResult([[1, "alice"]]));
    await Promise.all([openDoc("c1", "n1"), openDoc("c1", "n1")]);
    expect(mockOpen).toHaveBeenCalledTimes(1);
  });

  it("stale page responses are dropped when a reload bumps the generation", async () => {
    let resolveFirst!: (r: GridOpenResult) => void;
    const first = new Promise<GridOpenResult>((res) => {
      resolveFirst = res;
    });
    mockOpen.mockImplementationOnce(() => first); // gen-0 fetch, hangs
    const p1 = openDoc("c1", "n1");
    mockOpen.mockResolvedValue(openResult([[2, "bob"]])); // fresh data for the reload
    await reloadDoc("c1", "n1"); // bumps to gen 1 and applies fresh rows
    resolveFirst(openResult([[9, "stale"]])); // late gen-0 response
    await p1;
    expect(doc()?.pages.get(0)).toEqual([[2, "bob"]]);
    expect(doc()?.meta?.columns).toHaveLength(2);
  });
});

describe("ensurePage", () => {
  it("fetches a missing page into the doc", async () => {
    mockOpen.mockResolvedValue(openResult([[1, "alice"]]));
    await openDoc("c1", "n1");
    mockOpen.mockResolvedValue(openResult([[2, "bob"]]));
    await ensurePage("c1", "n1", 500);
    expect(mockOpen).toHaveBeenLastCalledWith("c1", "n1", 500, GRID_PAGE_SIZE, undefined);
    expect(doc()?.pages.get(500)).toEqual([[2, "bob"]]);
  });

  it("a cached page is not refetched", async () => {
    mockOpen.mockResolvedValue(openResult([[1, "alice"]]));
    await openDoc("c1", "n1");
    await ensurePage("c1", "n1", 0);
    expect(mockOpen).toHaveBeenCalledTimes(1);
  });

  it("an unknown doc is a no-op", async () => {
    await ensurePage("cX", "nX", 0);
    expect(mockOpen).not.toHaveBeenCalled();
  });
});

describe("setCellEdit / undoCellEdit", () => {
  it("first edit records the loaded original and pushes the value", async () => {
    await withDoc();
    setCellEdit("c1", "n1", "[1]", 1, "ALICE");
    expect(doc()?.edits.get("[1]")?.get(1)).toMatchObject({ original: "alice", stack: ["ALICE"] });
    expect(isDirtyCell(doc()?.edits.get("[1]")?.get(1))).toBe(true);
  });

  it("successive edits push onto the stack; the top is current", async () => {
    await withDoc();
    setCellEdit("c1", "n1", "[1]", 1, "ALICE");
    setCellEdit("c1", "n1", "[1]", 1, "Alice!");
    expect(doc()?.edits.get("[1]")?.get(1)).toMatchObject({ original: "alice", stack: ["ALICE", "Alice!"] });
    expect(cellValue("alice", doc()?.edits.get("[1]")?.get(1))).toBe("Alice!");
  });

  it("setting back to the original pops the entry, restoring intermediates", async () => {
    await withDoc();
    setCellEdit("c1", "n1", "[1]", 1, "ALICE");
    setCellEdit("c1", "n1", "[1]", 1, "Alice!");
    setCellEdit("c1", "n1", "[1]", 1, "alice"); // == original → pop
    expect(doc()?.edits.get("[1]")?.get(1)).toMatchObject({ original: "alice", stack: ["ALICE"] });
    expect(isDirtyCell(doc()?.edits.get("[1]")?.get(1))).toBe(true); // intermediate still differs
  });

  it("undo pops one entry; an empty stack reverts to the original", async () => {
    await withDoc();
    setCellEdit("c1", "n1", "[1]", 1, "ALICE");
    undoCellEdit("c1", "n1", "[1]", 1);
    expect(doc()?.edits.get("[1]")?.get(1)).toMatchObject({ original: "alice", stack: [] });
    expect(isDirtyCell(doc()?.edits.get("[1]")?.get(1))).toBe(false);
  });

  it("undo on a never-edited cell or unknown doc is a no-op", async () => {
    await withDoc();
    undoCellEdit("c1", "n1", "[1]", 1);
    expect(doc()?.edits.has("[1]")).toBe(false);
    undoCellEdit("cX", "nX", "[9]", 0); // must not throw
  });

  it("an edit on an unloaded token is a no-op", async () => {
    await withDoc();
    setCellEdit("c1", "n1", "[999]", 1, "ghost");
    expect(doc()?.edits.size).toBe(0);
  });

  it("heap-table rows address by position token", async () => {
    const m = meta({ key_columns: [] });
    mockOpen.mockResolvedValue(openResult([[1, "alice"]], m));
    await openDoc("c1", "n1");
    setCellEdit("c1", "n1", "pos:0:0", 1, "ALICE");
    expect(doc()?.edits.get("pos:0:0")?.get(1)).toMatchObject({ original: "alice", stack: ["ALICE"] });
  });

  it("audit #111: committing the loaded numeric value creates no entry", async () => {
    await withDoc([[1, "alice"]]);
    setCellEdit("c1", "n1", "[1]", 0, "1"); // typed text for int 1
    expect(doc()?.edits.size).toBe(0);
    expect(hasPendingChanges(doc() ?? blankProbe())).toBe(false);
  });

  it("audit #111: reverting a numeric cell to its original pops the entry", async () => {
    await withDoc([[1, "alice"]]);
    setCellEdit("c1", "n1", "[1]", 0, "2");
    setCellEdit("c1", "n1", "[1]", 0, "1"); // == original 1 → pop
    const edit = doc()?.edits.get("[1]")?.get(0);
    expect(edit).toMatchObject({ original: 1, stack: [] });
    expect(isDirtyCell(edit)).toBe(false);
  });

  it("audit #111: a real numeric change still records and dirties", async () => {
    await withDoc([[1, "alice"]]);
    setCellEdit("c1", "n1", "[1]", 0, "2");
    const edit = doc()?.edits.get("[1]")?.get(0);
    expect(edit).toMatchObject({ original: 1, stack: ["2"] });
    expect(isDirtyCell(edit)).toBe(true);
    expect(buildChanges({ ...(doc() as GridDoc) }).map((c) => c.op)).toEqual(["update"]);
  });
});

describe("toggleRowDeleted", () => {
  it("marks and unmarks a row", async () => {
    await withDoc([[1, "alice"]]);
    toggleRowDeleted("c1", "n1", "[1]");
    expect(doc()?.deleted.has("[1]")).toBe(true);
    toggleRowDeleted("c1", "n1", "[1]");
    expect(doc()?.deleted.has("[1]")).toBe(false);
  });

  it("unknown doc is a no-op", () => {
    toggleRowDeleted("cX", "nX", "[1]"); // must not throw
  });
});

describe("insert rows", () => {
  it("add returns sequential indices; remove shifts and clamps out-of-range", async () => {
    await withDoc([[1, "alice"]]);
    expect(addInsertRow("c1", "n1")).toBe(0);
    expect(addInsertRow("c1", "n1")).toBe(1);
    expect(doc()?.inserts).toHaveLength(2);
    removeInsertRow("c1", "n1", 0);
    expect(doc()?.inserts).toHaveLength(1);
    removeInsertRow("c1", "n1", 5); // out of range — no-op
    removeInsertRow("c1", "n1", -1); // negative — no-op
    expect(doc()?.inserts).toHaveLength(1);
  });

  it("setInsertCell stores provided cells only", async () => {
    await withDoc([[1, "alice"]]);
    addInsertRow("c1", "n1");
    setInsertCell("c1", "n1", 0, 1, "new");
    expect(doc()?.inserts[0]).toEqual({ 1: "new" });
  });

  // --- audit #143: insert-cell undo stacks -----------------------------------

  it("undoInsertCellEdit restores the previous value (stack semantics)", async () => {
    await withDoc([[1, "alice"]]);
    addInsertRow("c1", "n1");
    setInsertCell("c1", "n1", 0, 1, "one");
    setInsertCell("c1", "n1", 0, 1, "two");
    undoInsertCellEdit("c1", "n1", 0, 1);
    expect(doc()?.inserts[0]).toEqual({ 1: "one" });
    undoInsertCellEdit("c1", "n1", 0, 1);
    // Stack empty — the cell is dropped, falling back to its server default.
    expect(doc()?.inserts[0]).toEqual({});
    expect(doc()?.insertStacks.has("0:1")).toBe(false);
  });

  it("undoInsertCellEdit is a no-op on clean cells, unknown rows and docs", async () => {
    await withDoc([[1, "alice"]]);
    addInsertRow("c1", "n1");
    undoInsertCellEdit("c1", "n1", 0, 1); // nothing typed — no-op
    expect(doc()?.inserts[0]).toEqual({});
    undoInsertCellEdit("c1", "n1", 3, 0); // out of range — no-op
    undoInsertCellEdit("cX", "nX", 0, 0); // unknown doc — must not throw
    expect(doc()?.inserts).toHaveLength(1);
  });

  it("removeInsertRow drops the removed row's stacks and rebases later ones", async () => {
    await withDoc([[1, "alice"]]);
    addInsertRow("c1", "n1"); // index 0
    addInsertRow("c1", "n1"); // index 1
    setInsertCell("c1", "n1", 0, 1, "a");
    setInsertCell("c1", "n1", 1, 1, "b");
    removeInsertRow("c1", "n1", 0);
    // Old index-1 stack rebases to index 0 and still undoes correctly.
    expect(doc()?.insertStacks.has("1:1")).toBe(false);
    expect(doc()?.insertStacks.has("0:1")).toBe(true);
    undoInsertCellEdit("c1", "n1", 0, 1);
    expect(doc()?.inserts[0]).toEqual({});
  });

  it("committed saves drop the inserted rows' stacks", async () => {
    await withDoc([[1, "alice"]]);
    addInsertRow("c1", "n1");
    setInsertCell("c1", "n1", 0, 1, "new");
    mockSave.mockResolvedValue({ committed: true, conflict_indices: [], inserted_ids: [42] });
    mockOpen.mockResolvedValue(openResult([[1, "alice"]]));
    const result = await saveDoc("c1", "n1");
    expect(result).toMatchObject({ committed: true });
    expect(doc()?.inserts).toHaveLength(0);
    expect(doc()?.insertStacks.size).toBe(0);
  });

  it("unknown doc returns null index / no-ops", () => {
    expect(addInsertRow("cX", "nX")).toBe(null);
    removeInsertRow("cX", "nX", 0); // must not throw
    setInsertCell("cX", "nX", 0, 0, "x"); // must not throw
  });
});

describe("saveDoc", () => {
  it("empty change list is a no-op with no dispatch", async () => {
    await withDoc([[1, "alice"]]);
    const result = await saveDoc("c1", "n1");
    expect(result).toBe(null);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("save with no loaded meta is a no-op (defensive)", async () => {
    mockOpen.mockRejectedValue(new Error("down"));
    await openDoc("c1", "n1"); // meta stays null
    const result = await saveDoc("c1", "n1");
    expect(result).toBe(null);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("committed save clears the buffer, bumps generation and reloads page 0", async () => {
    await withDoc([[1, "alice"]]);
    setCellEdit("c1", "n1", "[1]", 1, "ALICE");
    const genBefore = doc()?.generation ?? 0;
    mockSave.mockResolvedValue({ committed: true, conflict_indices: [], inserted_ids: [] });
    mockOpen.mockResolvedValue(openResult([[1, "alice"]])); // reload response
    const result = await saveDoc("c1", "n1");
    expect(result).toMatchObject({ committed: true });
    expect(mockSave.mock.calls[0][2]).toHaveLength(1); // one update change
    expect(doc()?.edits.size).toBe(0);
    expect(doc()?.generation).toBe(genBefore + 1);
    expect(mockOpen.mock.calls.map((c) => c[2])).toEqual([0, 0]); // page reloaded
  });

  it("conflict keeps the buffer and records lastResult without reloading", async () => {
    await withDoc([[1, "alice"]]);
    setCellEdit("c1", "n1", "[1]", 1, "ALICE");
    mockSave.mockResolvedValue({ committed: false, conflict_indices: [0], inserted_ids: [] });
    const result = await saveDoc("c1", "n1");
    expect(result).toMatchObject({ committed: false, conflict_indices: [0] });
    expect(doc()?.lastResult).toMatchObject({ committed: false, conflict_indices: [0] });
    expect(doc()?.edits.get("[1]")?.get(1)).toMatchObject({ original: "alice", stack: ["ALICE"] });
    expect(mockOpen).toHaveBeenCalledTimes(1); // no reload on conflict
  });

  it("save error sets saveError and clears the saving flag", async () => {
    await withDoc([[1, "alice"]]);
    setCellEdit("c1", "n1", "[1]", 1, "ALICE");
    mockSave.mockRejectedValue(new Error("boom"));
    const result = await saveDoc("c1", "n1");
    expect(result).toBe(null);
    expect(doc()?.saveError).toContain("boom");
    expect(doc()?.saving).toBe(false);
  });

  it("audit #151: a NOT NULL failure lists every empty required cell at once", async () => {
    const m: GridMeta = {
      columns: [column("Id", { nullable: false }), column("Name")],
      key_columns: [0],
      read_only_reason: null,
    };
    mockOpen.mockResolvedValue(openResult([[1, "alice"]], m));
    await openDoc("c1", "n1");
    addInsertRow("c1", "n1"); // empty required Id
    mockSave.mockRejectedValue(
      new Error(
        "mssql: Token error: 'Cannot insert the value NULL into column 'Id'', " +
          "table 'TestDb.dbo.T'; column does not allow nulls.' executing  on line 7 " +
          "(code: 515, state: 2, class: 16)",
      ),
    );
    await saveDoc("c1", "n1");
    expect(doc()?.saveError).toBe("Fill required cells before saving: Id");
    expect(doc()?.saving).toBe(false);
  });

  it("audit #151: a non-NOT NULL failure is surfaced with whitespace collapsed", async () => {
    await withDoc([[1, "alice"]]);
    setCellEdit("c1", "n1", "[1]", 1, "ALICE");
    mockSave.mockRejectedValue(new Error("line one\n  line   two"));
    await saveDoc("c1", "n1");
    expect(doc()?.saveError).toBe("line one line two");
  });

  it("overlapping saves are blocked while one is in flight", async () => {
    await withDoc([[1, "alice"]]);
    setCellEdit("c1", "n1", "[1]", 1, "ALICE");
    let resolveSave!: (r: { committed: boolean; conflict_indices: number[]; inserted_ids: [number, unknown][] }) => void;
    const savePromise = new Promise<{ committed: boolean; conflict_indices: number[]; inserted_ids: [number, unknown][] }>((res) => {
      resolveSave = res;
    });
    mockSave.mockImplementationOnce(() => savePromise);
    const p1 = saveDoc("c1", "n1");
    const blocked = await saveDoc("c1", "n1"); // second call while first is in flight
    expect(blocked).toBe(null);
    resolveSave({ committed: true, conflict_indices: [], inserted_ids: [] });
    await p1;
    expect(mockSave).toHaveBeenCalledTimes(1);
  });

  it("force flag passes through to the api layer", async () => {
    await withDoc([[1, "alice"]]);
    setCellEdit("c1", "n1", "[1]", 1, "ALICE");
    mockSave.mockResolvedValue({ committed: true, conflict_indices: [], inserted_ids: [] });
    mockOpen.mockResolvedValue(openResult([[1, "alice"]]));
    await saveDoc("c1", "n1", true);
    expect(mockSave.mock.calls[0][3]).toBe(true);
  });
});

describe("reloadDoc", () => {
  it("clears pages and the edit buffer, bumps generation, refetches page 0", async () => {
    await withDoc([[1, "alice"]]);
    setCellEdit("c1", "n1", "[1]", 1, "ALICE");
    toggleRowDeleted("c1", "n1", "[2]");
    const genBefore = doc()?.generation ?? 0;
    await reloadDoc("c1", "n1");
    expect(doc()).toMatchObject({ generation: genBefore + 1 });
    expect(doc()?.edits.size).toBe(0);
    expect(doc()?.deleted.size).toBe(0);
    expect(mockOpen.mock.calls.map((c) => c[2])).toEqual([0, 0]);
  });

  it("an unknown doc is created and loaded", async () => {
    mockOpen.mockResolvedValue(openResult([[1, "alice"]]));
    await reloadDoc("cX", "nX");
    expect(mockOpen).toHaveBeenCalledWith("cX", "nX", 0, GRID_PAGE_SIZE, undefined);
    expect(gridStore.getState().docs[docKey("cX", "nX")]).toBeDefined();
  });
});

describe("applySort", () => {
  it("keyed tables keep the edit buffer; sort, generation and page-0 refetch all update", async () => {
    await withDoc([[1, "alice"], [2, "bob"]]);
    setCellEdit("c1", "n1", "[1]", 1, "ALICE");
    toggleRowDeleted("c1", "n1", "[2]");
    const genBefore = doc()?.generation ?? 0;
    mockOpen.mockResolvedValue(openResult([[2, "bob"], [1, "alice"]]));
    await applySort("c1", "n1", { column: "id", direction: "asc" });
    expect(doc()?.sort).toEqual({ column: "id", direction: "asc" });
    expect(doc()?.generation).toBe(genBefore + 1);
    expect(doc()?.edits.get("[1]")?.get(1)).toMatchObject({ stack: ["ALICE"] });
    expect(doc()?.deleted.has("[2]")).toBe(true);
    expect(mockOpen).toHaveBeenLastCalledWith("c1", "n1", 0, GRID_PAGE_SIZE, {
      column: "id",
      direction: "asc",
    });
  });

  it("heap tables clear edits, deletes and inserts (position tokens shift)", async () => {
    mockOpen.mockResolvedValue(openResult([[1, "alice"], [2, "bob"]], meta({ key_columns: [] })));
    await openDoc("c1", "n1");
    setCellEdit("c1", "n1", "pos:0:0", 1, "ALICE");
    toggleRowDeleted("c1", "n1", "pos:0:1");
    expect(doc()?.edits.size).toBe(1);
    await applySort("c1", "n1", { column: "name", direction: "desc" });
    expect(doc()?.edits.size).toBe(0);
    expect(doc()?.deleted.size).toBe(0);
    expect(doc()?.sort).toEqual({ column: "name", direction: "desc" });
  });

  it("a failed sort keeps the new sort on the doc and surfaces loadError", async () => {
    await withDoc([[1, "alice"]]);
    mockOpen.mockRejectedValue(new Error("boom"));
    await applySort("c1", "n1", { column: "id", direction: "desc" });
    expect(doc()?.sort).toEqual({ column: "id", direction: "desc" });
    expect(doc()?.loadError).toContain("boom");
    expect(doc()?.loading).toBe(false);
  });

  it("null sort restores the backend default order", async () => {
    await withDoc([[1, "alice"]]);
    await applySort("c1", "n1", { column: "id", direction: "asc" });
    await applySort("c1", "n1", null);
    expect(doc()?.sort).toBe(null);
    expect(mockOpen).toHaveBeenLastCalledWith("c1", "n1", 0, GRID_PAGE_SIZE, undefined);
  });

  it("applySort on an unknown doc creates and loads it", async () => {
    mockOpen.mockResolvedValue(openResult([[1, "alice"]]));
    await applySort("cX", "nX", { column: "id", direction: "asc" });
    expect(gridStore.getState().docs[docKey("cX", "nX")]).toMatchObject({
      sort: { column: "id", direction: "asc" },
    });
  });
});

describe("hasGridDoc", () => {
  it("false with no docs, true once a doc exists", async () => {
    expect(hasGridDoc()).toBe(false);
    await withDoc([[1, "alice"]]);
    expect(hasGridDoc()).toBe(true);
    resetGridStore();
    expect(hasGridDoc()).toBe(false);
  });
});

describe("setDocUiState", () => {
  it("records selection and draft text on the doc", async () => {
    await withDoc([[1, "alice"]]);
    setDocUiState("c1", "n1", { selectedCell: { rowToken: "[1]", colIndex: 1 }, draftText: "AL" });
    expect(doc()?.selectedCell).toEqual({ rowToken: "[1]", colIndex: 1 });
    expect(doc()?.draftText).toBe("AL");
  });

  it("partial patches keep the other field; unknown doc is a no-op", async () => {
    await withDoc([[1, "alice"]]);
    setDocUiState("c1", "n1", { selectedCell: { rowToken: "[1]", colIndex: 0 }, draftText: "keep" });
    setDocUiState("c1", "n1", { draftText: "x" }); // selectedCell untouched
    expect(doc()?.selectedCell).toEqual({ rowToken: "[1]", colIndex: 0 });
    expect(doc()?.draftText).toBe("x");
    setDocUiState("cX", "nX", { draftText: "x" }); // must not throw
  });
});

describe("resetGridStore", () => {
  it("clears all docs and in-flight bookkeeping", async () => {
    mockOpen.mockResolvedValue(openResult([[1, "alice"]]));
    await openDoc("c1", "n1");
    expect(Object.keys(gridStore.getState().docs)).toHaveLength(1);
    resetGridStore();
    expect(gridStore.getState().docs).toEqual({});
  });
});
