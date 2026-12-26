/**
 * Friendly save-error translation contract (src/editor/saveErrors.ts):
 *
 * - A SQL Server 515 NOT NULL violation is parsed out of the driver wrapper
 *   noise and, when the pending buffer knows the required columns, ONE message
 *   lists every empty required cell (inserts + blank dirty edits) instead of
 *   the server's one-column-at-a-time retries.
 * - SQLite's `NOT NULL constraint failed: t.col` is recognised too.
 * - Identity/computed/defaulted columns never appear as "required".
 * - Unrecognised failures pass through verbatim with whitespace collapsed
 *   (the raw tiberius wrapper contains `executing  on line` — double space).
 * - A parsed violation whose required cells are all filled degrades to the
 *   single-column complaint naming the server's column.
 */

import { describe, expect, it } from "vitest";
import type { GridColumn, GridMeta } from "../api";
import { emptyRequiredColumns, errText, friendlySaveError } from "./saveErrors";
import type { SaveErrorContext } from "./saveErrors";
import type { CellEdit } from "./gridStore";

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

/** id (NOT NULL, no default) + name (nullable) — the audit's shape. */
function meta(): GridMeta {
  return {
    columns: [
      column("Id", { nullable: false }),
      column("Name"),
    ],
    key_columns: [0],
    read_only_reason: null,
  };
}

function ctx(patch: Partial<SaveErrorContext> = {}): SaveErrorContext {
  return { meta: meta(), inserts: [], edits: new Map(), ...patch };
}

/** The raw wrapped message the audit captured (empty statement slot → double
 *  space in "executing  on line"). */
const MSSQL_515 =
  "mssql: Token error: 'Cannot insert the value NULL into column 'Id', " +
  "table 'TestDb.dbo.AcademicSession'; column does not allow nulls. " +
  "INSERT fails.' executing  on line 7 (code: 515, state: 2, class: 16)";

describe("errText", () => {
  it("collapses newlines and repeated spaces, trims", () => {
    expect(errText(new Error("line one\n\n  line   two  "))).toBe("line one line two");
  });

  it("stringifies non-Error throwables", () => {
    expect(errText("plain")).toBe("plain");
    expect(errText(42)).toBe("42");
  });
});

describe("emptyRequiredColumns", () => {
  it("lists NOT NULL columns left blank in insert rows (insert order = column order)", () => {
    expect(emptyRequiredColumns(ctx({ inserts: [{}] }))).toEqual(["Id"]);
    expect(
      emptyRequiredColumns(ctx({ inserts: [{ 0: 999, 1: "x" }, {}] })),
    ).toEqual(["Id"]);
  });

  it("dedupes across multiple insert rows", () => {
    expect(emptyRequiredColumns(ctx({ inserts: [{}, {}, {}] }))).toEqual(["Id"]);
  });

  it("excludes identity, computed and defaulted columns", () => {
    const m: GridMeta = {
      columns: [
        column("Id", { nullable: false, identity: true }),
        column("Hash", { nullable: false, computed: true }),
        column("Ts", { nullable: false, default: "(getdate())" }),
      ],
      key_columns: [0],
      read_only_reason: null,
    };
    expect(emptyRequiredColumns(ctx({ meta: m, inserts: [{}] }))).toEqual([]);
  });

  it("includes blank dirty edits, not filled ones", () => {
    const blank: CellEdit = { original: "x", stack: [null] };
    const filled: CellEdit = { original: null, stack: ["now set"] };
    const out = emptyRequiredColumns(
      ctx({ edits: new Map([["[1]", new Map([[0, blank], [1, filled]])]]) }),
    );
    expect(out).toEqual(["Id"]); // only the blank required column
  });

  it("clean (empty-stack) edits never count", () => {
    const clean: CellEdit = { original: "x", stack: [] };
    expect(
      emptyRequiredColumns(ctx({ edits: new Map([["[1]", new Map([[0, clean]])]]) })),
    ).toEqual([]);
  });

  it("null meta or no required columns yields []", () => {
    expect(emptyRequiredColumns(ctx({ meta: null, inserts: [{}] }))).toEqual([]);
    expect(emptyRequiredColumns(ctx({ inserts: [{}] }))).toEqual(["Id"]);
  });
});

describe("friendlySaveError", () => {
  it("aggregates every empty required cell into ONE message (#151)", () => {
    const m: GridMeta = {
      columns: [
        column("Id", { nullable: false }),
        column("Start", { nullable: false }),
        column("Note"),
      ],
      key_columns: [0],
      read_only_reason: null,
    };
    const msg = friendlySaveError(new Error(MSSQL_515), ctx({ meta: m, inserts: [{}, { 0: 5 }] }));
    expect(msg).toBe("Fill required cells before saving: Id, Start");
  });

  it("names the server's column when required cells are all filled", () => {
    const msg = friendlySaveError(new Error(MSSQL_515), ctx({ inserts: [{ 0: 999 }] }));
    expect(msg).toBe('Cannot save — column "Id" requires a value.');
  });

  it("recognises the SQLite form and falls back to naming the column", () => {
    const m: GridMeta = {
      columns: [column("Note")], // no required columns → aggregation finds none
      key_columns: [],
      read_only_reason: null,
    };
    const msg = friendlySaveError(
      new Error("sqlite: NOT NULL constraint failed: t.Note"),
      ctx({ meta: m, inserts: [{}] }),
    );
    expect(msg).toBe('Cannot save — column "Note" requires a value.');
  });

  it("unknown errors pass through verbatim with whitespace collapsed", () => {
    expect(friendlySaveError(new Error("connection reset by peer"), ctx())).toBe(
      "connection reset by peer",
    );
  });

  it("a non-Error throwable is stringified, not thrown", () => {
    expect(friendlySaveError("boom", ctx())).toBe("boom");
  });
});