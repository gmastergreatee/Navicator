/**
 * T-SQL grammar contract (src/editor/tsql.ts). The monarch grammar is pure
 * data, so these tests pin list hygiene (no word in two lists — the grammar
 * checks functions FIRST), real-world vocabulary coverage, and structural
 * invariants of every tokenizer state (first-match-wins ordering, escape
 * rules before their closers, nested block comments).
 */

import { TSQL_FUNCTIONS, TSQL_KEYWORDS, TSQL_TYPES, tsqlLanguage } from "./tsql";
import { describe, expect, it } from "vitest";

type Rule = Array<RegExp | string | Record<string, unknown>>;

const upper = (list: readonly string[]): Set<string> =>
  new Set(list.map((w) => w.toUpperCase()));

describe("T-SQL word lists", () => {
  it("no word appears in two lists", () => {
    const k = upper(TSQL_KEYWORDS);
    const t = upper(TSQL_TYPES);
    const f = upper(TSQL_FUNCTIONS);
    for (const w of f) {
      expect(k.has(w), `${w} in keywords AND functions`).toBe(false);
      expect(t.has(w), `${w} in types AND functions`).toBe(false);
    }
    for (const w of t) {
      expect(k.has(w), `${w} in keywords AND types`).toBe(false);
    }
  });

  it("no duplicates within a list", () => {
    expect(new Set(TSQL_KEYWORDS).size).toBe(TSQL_KEYWORDS.length);
    expect(new Set(TSQL_TYPES).size).toBe(TSQL_TYPES.length);
    expect(new Set(TSQL_FUNCTIONS).size).toBe(TSQL_FUNCTIONS.length);
  });

  it("covers the vocabulary of a real-world T-SQL script", () => {
    const k = upper(TSQL_KEYWORDS);
    for (const w of [
      "SELECT", "FROM", "WHERE", "JOIN", "INNER", "ON", "GROUP", "BY",
      "ORDER", "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE",
      "CREATE", "TABLE", "ALTER", "DROP", "BEGIN", "END", "IF", "EXEC",
      "DECLARE", "TOP", "AS", "NOT", "NULL", "IS", "IN", "EXISTS", "UNION",
      "ALL", "WITH", "WHILE",
    ]) {
      expect(k.has(w), `keyword ${w}`).toBe(true);
    }
    const t = upper(TSQL_TYPES);
    for (const w of [
      "INT", "NVARCHAR", "DATETIME2", "UNIQUEIDENTIFIER", "BIT", "DECIMAL",
      "BIGINT", "DATE", "VARBINARY", "SMALLMONEY", "FLOAT", "XML",
    ]) {
      expect(t.has(w), `type ${w}`).toBe(true);
    }
    const f = upper(TSQL_FUNCTIONS);
    for (const w of [
      "COUNT", "ISNULL", "CONVERT", "CAST", "GETDATE", "LEN", "SUBSTRING",
      "ROW_NUMBER", "NEWID", "COALESCE", "NULLIF", "TRY_CONVERT",
      "STRING_AGG", "DATEDIFF", "OBJECT_NAME",
    ]) {
      expect(f.has(w), `function ${w}`).toBe(true);
    }
  });

  it("dual-purpose words live in the function list only", () => {
    // CONVERT/COALESCE/NULLIF are both T-SQL keywords and functions; the
    // grammar checks @functions first, so listing them once (as functions)
    // is what makes them highlight as calls.
    const k = upper(TSQL_KEYWORDS);
    for (const w of ["CONVERT", "COALESCE", "NULLIF"]) {
      expect(upper(TSQL_FUNCTIONS).has(w), `${w} listed as function`).toBe(true);
      expect(k.has(w), `${w} not duplicated in keywords`).toBe(false);
    }
  });
});

describe("monarch structure", () => {
  const lang = tsqlLanguage();

  /** First root rule whose regex matches `sample` — exactly what monarch
   *  does, so ordering bugs surface here. */
  function firstRootRule(sample: string): Rule | undefined {
    for (const rule of lang.tokenizer.root as Rule[]) {
      const re = rule[0];
      if (re instanceof RegExp && re.test(sample)) return rule;
    }
    return undefined;
  }

  it("matches case-insensitively and namespaces tokens under .tsql", () => {
    expect(lang.ignoreCase).toBe(true);
    expect(lang.tokenPostfix).toBe(".tsql");
    expect(lang.defaultToken).toBe("");
    expect([...(lang.keywords ?? [])]).toEqual([...TSQL_KEYWORDS]);
    expect([...(lang.types ?? [])]).toEqual([...TSQL_TYPES]);
    expect([...(lang.functions ?? [])]).toEqual([...TSQL_FUNCTIONS]);
  });

  it("comments: line comments and nested block comments", () => {
    expect(firstRootRule("-- hi")?.[1]).toBe("comment");
    const block = firstRootRule("/* x");
    expect(block?.[1]).toBe("comment");
    expect(block?.[2]).toBe("@block_comment");
    // Nesting: the block state pushes itself on a nested /* and pops on */.
    const states = lang.tokenizer as Record<string, Rule[]>;
    const push = states.block_comment.some(
      (r) => r[0] instanceof RegExp && r[0].source === "\\/\\*" && r[2] === "@push",
    );
    expect(push).toBe(true);
  });

  it("strings and bracketed identifiers enter their own states", () => {
    expect(firstRootRule("'a'")?.[2]).toBe("@string_single");
    expect(firstRootRule('"a"')?.[2]).toBe("@string_double");
    expect(firstRootRule("[dbo].[Users]")?.[2]).toBe("@bracketed_identifier");
  });

  it("escape rules precede their closers in every quoted state", () => {
    const states = lang.tokenizer as Record<string, Rule[]>;
    const indexOfSource = (rules: Rule[], source: string): number =>
      rules.findIndex((r) => r[0] instanceof RegExp && r[0].source === source);
    // '' before the closing ' ; "" before " ; ]] before ]
    expect(indexOfSource(states.string_single, "''")).toBeLessThan(
      indexOfSource(states.string_single, "'"),
    );
    expect(indexOfSource(states.string_double, '""')).toBeLessThan(
      indexOfSource(states.string_double, '"'),
    );
    expect(indexOfSource(states.bracketed_identifier, "]]")).toBeLessThan(
      indexOfSource(states.bracketed_identifier, "\\]"),
    );
  });

  it("system objects tint whole (sys. and information_schema.)", () => {
    expect(firstRootRule("sys.objects")?.[1]).toBe("support.type");
    expect(firstRootRule("information_schema.tables")?.[1]).toBe("support.type");
  });

  it("variables: @@system and @user both predefined; #temp tables named", () => {
    expect(firstRootRule("@@VERSION")?.[1]).toBe("variable.predefined");
    expect(firstRootRule("@param")?.[1]).toBe("variable.predefined");
    expect(firstRootRule("#tmp")?.[1]).toBe("variable.name");
    expect(firstRootRule("##glob")?.[1]).toBe("variable.name");
    expect(firstRootRule("#1")?.[1]).toBe("variable.name");
  });

  it("hex numbers win over the int rule (0xFF must not split at the 0)", () => {
    expect(firstRootRule("0xFF")?.[1]).toBe("number.number.hex");
    expect(firstRootRule("1.5e3")?.[1]).toBe("number.number.float");
    expect(firstRootRule(".5")?.[1]).toBe("number.number.float");
    expect(firstRootRule("42")?.[1]).toBe("number.number.int");
    // Exponent-only floats must not split into int + identifier.
    expect(firstRootRule("1e5")?.[1]).toBe("number.number.float");
    expect(firstRootRule("2E-3")?.[1]).toBe("number.number.float");
  });

  it("the identifier rule checks functions before types before keywords", () => {
    const ident = (lang.tokenizer.root as Rule[]).find(
      (r) => r[0] instanceof RegExp && r[0].source === "[a-z_][\\w$]*",
    );
    expect(ident).toBeDefined();
    // Monarch case-matching action: the rule's action object carries `cases`.
    const cases = (ident?.[1] as { cases: Record<string, unknown> }).cases;
    const keys = Object.keys(cases);
    expect(keys.indexOf("@functions")).toBeLessThan(keys.indexOf("@types"));
    expect(keys.indexOf("@types")).toBeLessThan(keys.indexOf("@keywords"));
    expect(cases["@default"]).toBe("identifier");
  });

  it("every state referenced by the root exists", () => {
    const states = lang.tokenizer as Record<string, Rule[]>;
    for (const rule of lang.tokenizer.root as Rule[]) {
      const target = rule[2];
      if (typeof target === "string" && target.startsWith("@") && target !== "@push" && target !== "@pop") {
        expect(states[target.replace("@", "")], `state ${target}`).toBeDefined();
      }
    }
  });
});
