// @vitest-environment jsdom
/**
 * Completion contract (src/editor/completion.ts, M3 Stage E). Pins:
 *  - wordPrefix / aliasTables / stripNoise edge cases;
 *  - context-aware narrowing of the pure suggest() (introducers, USE,
 *    dot-context columns with alias + bracket resolution, prefix filtering);
 *  - the Monaco glue registered by registerTsqlCompletion: trigger chars,
 *    range math, kind mapping, schema-cache de-duplication, error eviction,
 *    per-connection cache keys, and keyword-only degradation when the
 *    backend is unreachable.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CompletionItem } from "../api";
import { stripNoise } from "./sqltext";
import {
  aliasTables,
  resetSchemaCache,
  setSchemaContext,
  suggest,
  wordPrefix,
} from "./completion";
import { registerTsqlCompletion } from "./completion";
import {
  TSQL_FUNCTIONS,
  TSQL_KEYWORDS,
  TSQL_LANGUAGE_ID,
  TSQL_TYPES,
} from "./tsql";

const apiMock = vi.hoisted(() => vi.fn());
vi.mock("../api", () => ({
  completionContext: (...args: unknown[]) => apiMock(...args),
}));

/** Representative backend metadata for a database context. */
const SCHEMA: CompletionItem[] = [
  { label: "master", kind: "database", owner: null, detail: null },
  { label: "dbo", kind: "schema", owner: null, detail: null },
  { label: "Orders", kind: "table", owner: null, detail: null },
  { label: "vw_RecentOrders", kind: "view", owner: null, detail: null },
  { label: "usp_Orders", kind: "procedure", owner: null, detail: null },
  { label: "fn_Tax", kind: "function", owner: null, detail: null },
  { label: "Id", kind: "column", owner: "dbo.Orders", detail: "int" },
  { label: "CustomerName", kind: "column", owner: "dbo.Orders", detail: "nvarchar" },
  { label: "Qty", kind: "column", owner: "dbo.[Order Items]", detail: "int" },
];

function labels(items: readonly { label: string }[]): string[] {
  return items.map((i) => i.label).sort();
}

/** Sorted labels of every schema-object entry in SCHEMA (all kinds except columns). */
const OBJECT_LABELS = ["Orders", "dbo", "fn_Tax", "master", "usp_Orders", "vw_RecentOrders"];

describe("wordPrefix", () => {
  it("returns the trailing word characters, including $", () => {
    expect(wordPrefix("SELECT ab$c")).toBe("ab$c");
  });

  it("returns empty after whitespace or punctuation", () => {
    expect(wordPrefix("SELECT ")).toBe("");
    expect(wordPrefix("t.")).toBe("");
    expect(wordPrefix("")).toBe("");
  });
});

describe("stripNoise", () => {
  it("replaces balanced literals with ''", () => {
    expect(stripNoise("WHERE x = 'abc' AND y")).toBe(
      "WHERE x = '' AND y",
    );
  });

  it("handles doubled-quote escapes inside one literal", () => {
    expect(stripNoise("WHERE n = 'it''s, ok' AND ")).toBe(
      "WHERE n = '' AND ",
    );
  });

  it("leaves unbalanced quotes untouched (best-effort)", () => {
    expect(stripNoise("WHERE x = 'abc")).toBe("WHERE x = 'abc");
  });

  it("strips multiple literals independently", () => {
    expect(stripNoise("'a,b' + 'c,d'")).toBe("'' + ''");
  });

  it("replaces line comments with a single space", () => {
    expect(stripNoise("x -- y")).toBe("x  ");
    expect(stripNoise("x -- y\nz")).toBe("x  \nz");
  });

  it("replaces block comments, keeping token boundaries", () => {
    expect(stripNoise("a /* b */ c")).toBe("a   c");
    // Unterminated block comment runs to end-of-text, like T-SQL.
    expect(stripNoise("a /* b")).toBe("a  ");
  });

  it("a line comment may contain an unterminated /* without eating SQL", () => {
    // Chained regexes in either order lose live SQL here; the single pass wins.
    expect(stripNoise("SELECT 1 -- /* note\nFROM t")).toBe(
      "SELECT 1  \nFROM t",
    );
  });

  it("a block comment may span lines containing -- without eating SQL", () => {
    expect(stripNoise("/* a\n-- b */\nSELECT 1")).toBe(" \nSELECT 1");
  });

  it("-- inside a string literal is not a comment", () => {
    expect(stripNoise("'a--b' + c")).toBe("'' + c");
  });
});

describe("aliasTables", () => {
  it("maps plain aliases", () => {
    const m = aliasTables("SELECT * FROM Orders o WHERE");
    expect(m.get("o")).toBe("Orders");
  });

  it("maps AS aliases, case-insensitively on the lookup side", () => {
    const m = aliasTables("FROM Orders AS ord");
    expect(m.get("ord")).toBe("Orders");
  });

  it("handles bracketed schema-qualified tables and owners", () => {
    const m = aliasTables("FROM [dbo].[Orders] o");
    expect(m.get("o")).toBe("Orders");
  });

  it("skips clause keywords that follow a table name", () => {
    const m = aliasTables("FROM Orders WHERE x = 1 JOIN Items i ON 1=1");
    expect(m.has("where")).toBe(false);
    expect(m.get("i")).toBe("Items");
  });

  it("returns an empty map when there are no aliases", () => {
    expect(aliasTables("SELECT * FROM Orders").size).toBe(0);
  });
});

describe("suggest — introducer narrowing", () => {
  it.each(["FROM ", "JOIN ", "INTO ", "UPDATE ", "EXEC "])(
    "after %s only schema objects are offered",
    (text) => {
      expect(labels(suggest(text, SCHEMA))).toEqual(OBJECT_LABELS);
    },
  );

  it("after USE only databases are offered", () => {
    expect(labels(suggest("USE ", SCHEMA))).toEqual(["master"]);
  });

  it("introducer matching is case-insensitive", () => {
    expect(labels(suggest("from ", SCHEMA))).toEqual(OBJECT_LABELS);
  });

  it("prefix filters introducer suggestions", () => {
    expect(labels(suggest("FROM Or", SCHEMA))).toEqual(["Orders"]);
    expect(labels(suggest("FROM ord", SCHEMA))).toEqual(["Orders"]);
  });

  it("offers nothing after an introducer when the schema list is empty", () => {
    // Narrowing excludes static keywords — an unreachable/empty backend must
    // not flood object positions with SELECT/JOIN noise.
    expect(suggest("FROM ", [])).toEqual([]);
    expect(suggest("USE ", [])).toEqual([]);
  });
});

describe("suggest — dot context", () => {
  it("offers the typed table's columns", () => {
    expect(
      labels(suggest("SELECT * FROM Orders o WHERE o.", SCHEMA)),
    ).toEqual(["CustomerName", "Id"]);
  });

  it("resolves AS aliases", () => {
    expect(labels(suggest("FROM Orders AS ord WHERE ord.", SCHEMA))).toEqual([
      "CustomerName",
      "Id",
    ]);
  });

  it("handles bracketed owners on both sides", () => {
    expect(
      labels(suggest("FROM [dbo].[Orders] o WHERE [o].", SCHEMA)),
    ).toEqual(["CustomerName", "Id"]);
    expect(labels(suggest("SELECT [Order Items].", SCHEMA))).toEqual(["Qty"]);
  });

  it("is case-insensitive on owner and table names", () => {
    expect(labels(suggest("FROM orders o WHERE O.", SCHEMA))).toEqual([
      "CustomerName",
      "Id",
    ]);
  });

  it("prefix-filters column suggestions", () => {
    expect(
      labels(suggest("FROM Orders o WHERE o.Cus", SCHEMA)),
    ).toEqual(["CustomerName"]);
  });

  it("unknown owners yield nothing (no noise)", () => {
    expect(suggest("SELECT x.", SCHEMA)).toEqual([]);
  });

  it("FROM sch. narrows to objects without schema tagging", () => {
    // Documented v1 limit: backend does not tag objects with schemas, so a
    // partial `sch.` prefix filters by kind only.
    expect(labels(suggest("SELECT * FROM dbo.", SCHEMA))).toEqual(OBJECT_LABELS);
  });

  it("an alias declared only inside a comment is not an alias", () => {
    // "-- FROM Orders o" must not fabricate the mapping (single-pass strip).
    expect(suggest("-- FROM Orders o\nSELECT o.", SCHEMA)).toEqual([]);
  });

  it("a real alias survives comments between the clause and the caret", () => {
    expect(
      labels(suggest("FROM Orders o -- note\nWHERE o.", SCHEMA)),
    ).toEqual(["CustomerName", "Id"]);
  });
});

describe("suggest — R1.1 schema-qualified paths", () => {
  /** Tagged fixture: schemas owned by a database, objects owned by
   *  "schema.name" (the shape the backend now emits). */
  const OWNERS: CompletionItem[] = [
    { label: "Sales", kind: "database", owner: null, detail: null },
    { label: "hr", kind: "schema", owner: "Sales", detail: null },
    { label: "finance", kind: "schema", owner: "Sales", detail: null },
    { label: "Employees", kind: "table", owner: "hr.Employees", detail: null },
    { label: "Contracts", kind: "table", owner: "finance.Contracts", detail: null },
    { label: "Id", kind: "column", owner: "hr.Employees", detail: "int" },
    { label: "Name", kind: "column", owner: "hr.Employees", detail: "nvarchar" },
    { label: "Amount", kind: "column", owner: "finance.Contracts", detail: "money" },
    { label: "Ref", kind: "column", owner: "dbo.Orders", detail: "int" },
  ];

  it("FROM db. offers that database's schemas", () => {
    expect(labels(suggest("FROM Sales.", OWNERS))).toEqual(["finance", "hr"]);
  });

  it("FROM db.schema. offers that schema's objects only", () => {
    expect(labels(suggest("FROM Sales.hr.", OWNERS))).toEqual(["Employees"]);
    expect(labels(suggest("FROM Sales.finance.", OWNERS))).toEqual(["Contracts"]);
  });

  it("path matching is case-insensitive and prefix-filtered", () => {
    expect(labels(suggest("FROM sales.HR.", OWNERS))).toEqual(["Employees"]);
    expect(labels(suggest("FROM Sales.hr.Emp", OWNERS))).toEqual(["Employees"]);
  });

  it("db.schema.table. resolves columns by owner path, not just table name", () => {
    expect(
      labels(suggest("SELECT * FROM Sales.hr.Employees WHERE Employees.", OWNERS)),
    ).toEqual(["Id", "Name"]);
    expect(labels(suggest("SELECT hr.Employees.", OWNERS))).toEqual(["Id", "Name"]);
  });

  it("an owner path resolves columns with no FROM clause at all", () => {
    // `dbo.Orders.` matches the owner directly — no alias needed.
    expect(labels(suggest("SELECT dbo.Orders.", OWNERS))).toEqual(["Ref"]);
  });

  it("unknown multi-segment paths yield nothing (no noise)", () => {
    expect(suggest("SELECT x.y.z.", OWNERS)).toEqual([]);
    expect(suggest("SELECT nope.nada.", OWNERS)).toEqual([]);
  });

  it("an unknown db prefix falls back to kind-only narrowing", () => {
    // Documented v1 limit: `FROM unknown.` cannot scope schemas, so object
    // kinds are offered instead of nothing.
    expect(labels(suggest("FROM unknown.", OWNERS))).toEqual([
      "Contracts",
      "Employees",
      "Sales",
      "finance",
      "hr",
    ]);
  });

  it("bracketed multi-segment references resolve", () => {
    expect(
      labels(suggest("SELECT [Sales].[hr].[Employees].", OWNERS)),
    ).toEqual(["Id", "Name"]);
  });
});

describe("suggest — generic context", () => {
  it("merges static and schema suggestions when no introducer precedes", () => {
    const out = suggest("SELECT *, ", SCHEMA);
    expect(labels(out)).toContain("Orders");
    expect(labels(out)).toContain("Id");
    expect(out.some((s) => s.kind === "keyword")).toBe(true);
  });

  it("static suggestions cover keywords, types and functions", () => {
    const out = suggest("", []);
    expect(out.length).toBe(
      TSQL_KEYWORDS.length + TSQL_TYPES.length + TSQL_FUNCTIONS.length,
    );
    expect(labels(out)).toContain("SELECT");
    expect(labels(out)).toContain("NVARCHAR");
    expect(labels(out)).toContain("COUNT");
  });

  it("prefix filtering applies to the merged list", () => {
    const out = suggest("SEL", []);
    expect(labels(out)).toEqual(["SELECT"]);
  });

  it("string literals never leak into prefix detection", () => {
    // The literal's trailing content must not become a word prefix.
    expect(suggest("WHERE n = 'it''s' AND ", SCHEMA).length).toBeGreaterThan(0);
    const out = suggest("WHERE n = 'abc' WHERE sel", SCHEMA);
    expect(labels(out)).toEqual(["SELECT"]);
  });
});

// --- Monaco glue --------------------------------------------------------------

interface FakeProvider {
  triggerCharacters?: string[];
  provideCompletionItems: (model: unknown, position: unknown) => Promise<{
    suggestions: Array<{ label: string; kind: number; detail?: string }>;
  }>;
}

let capturedId = "";
let capturedProvider!: FakeProvider;
const rangeCalls: number[][] = [];

class FakeRange {
  constructor(l1: number, c1: number, l2: number, c2: number) {
    rangeCalls.push([l1, c1, l2, c2]);
  }
}

/** Distinct numeric stand-ins so kind mapping is assertable. */
const KINDS = {
  Folder: 21,
  Module: 22,
  Class: 23,
  Interface: 24,
  Method: 25,
  Function: 26,
  Field: 27,
  Keyword: 19,
  TypeParameter: 28,
  Text: 12,
};

const fakeMonaco = {
  languages: {
    registerCompletionItemProvider: (id: string, provider: FakeProvider) => {
      capturedId = id;
      capturedProvider = provider;
    },
    CompletionItemKind: KINDS,
  },
  Range: FakeRange,
} as unknown as typeof import("monaco-editor");

/** Fire the captured provider at the end of `text` (single line). */
async function trigger(text: string) {
  return capturedProvider.provideCompletionItems(
    { getValue: () => text, getOffsetAt: () => text.length } as never,
    { lineNumber: 1, column: text.length + 1 } as never,
  );
}

describe("completion provider glue", () => {
  beforeEach(() => {
    resetSchemaCache();
    apiMock.mockReset();
    capturedId = "";
    rangeCalls.length = 0;
    registerTsqlCompletion(fakeMonaco);
  });

  it("registers on the T-SQL language with a dot trigger", () => {
    expect(capturedId).toBe(TSQL_LANGUAGE_ID);
    expect(capturedProvider.triggerCharacters).toEqual(["."]);
  });

  it("offers keywords without a schema context and never calls the API", async () => {
    const out = await trigger("SEL");
    expect(labels(out.suggestions)).toEqual(["SELECT"]);
    expect(out.suggestions[0].kind).toBe(KINDS.Keyword);
    expect(apiMock).not.toHaveBeenCalled();
  });

  it("degrades to keywords when the backend rejects, then retries next time", async () => {
    setSchemaContext("c1", "db");
    apiMock.mockRejectedValueOnce(new Error("boom"));
    const degraded = await trigger("SEL");
    expect(labels(degraded.suggestions)).toEqual(["SELECT"]);

    apiMock.mockResolvedValue(SCHEMA);
    const retry = await trigger("FROM Or");
    expect(labels(retry.suggestions)).toEqual(["Orders"]);
    expect(apiMock).toHaveBeenCalledTimes(2); // failed fetch evicted its entry
  });

  it("de-duplicates concurrent fetches for one context", async () => {
    setSchemaContext("c1", "db");
    let resolveApi!: (v: CompletionItem[]) => void;
    apiMock.mockImplementation(
      () => new Promise((res) => { resolveApi = res; }),
    );
    const p1 = trigger("SELECT * FROM ");
    const p2 = trigger("SELECT * FROM ");
    resolveApi(SCHEMA);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(apiMock).toHaveBeenCalledTimes(1);
    expect(labels(r1.suggestions)).toEqual(labels(r2.suggestions));
    expect(labels(r1.suggestions)).toContain("Orders");
  });

  it("caches per connection+database and reuses entries", async () => {
    apiMock.mockResolvedValue(SCHEMA);
    setSchemaContext("c1", "db1");
    await trigger("SELECT * FROM ");
    expect(apiMock).toHaveBeenLastCalledWith("c1", "db1");

    setSchemaContext("c1", "db2");
    await trigger("SELECT * FROM ");
    expect(apiMock).toHaveBeenCalledTimes(2);
    expect(apiMock).toHaveBeenLastCalledWith("c1", "db2");

    // Back to the first context: cached, no third fetch.
    setSchemaContext("c1", "db1");
    await trigger("SELECT * FROM ");
    expect(apiMock).toHaveBeenCalledTimes(2);
  });

  it("reuses a settled entry for sequential triggers in one context", async () => {
    apiMock.mockResolvedValue(SCHEMA);
    setSchemaContext("c1", "db");
    await trigger("SELECT * FROM ");
    await trigger("SELECT * FROM Or");
    expect(apiMock).toHaveBeenCalledTimes(1); // second trigger hits the cache
  });

  it("passes a null database through to the API", async () => {
    apiMock.mockResolvedValue([SCHEMA[0]]); // master (database kind)
    setSchemaContext("c2", null);
    const out = await trigger("USE ");
    expect(apiMock).toHaveBeenCalledWith("c2", null);
    expect(labels(out.suggestions)).toEqual(["master"]);
  });

  it("maps kinds and replaces only the typed prefix", async () => {
    apiMock.mockResolvedValue(SCHEMA);
    setSchemaContext("c1", "db");
    const text = "SELECT * FROM Or"; // caret at column 17, prefix "Or"
    const out = await trigger(text);
    const orders = out.suggestions.find((s) => s.label === "Orders");
    expect(orders?.kind).toBe(KINDS.Class);
    expect(rangeCalls[rangeCalls.length - 1]).toEqual([1, text.length + 1 - 2, 1, text.length + 1]);
  });
});
