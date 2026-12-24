/**
 * Row-copy contract (src/util/rowCopy.ts): T-SQL literal rendering
 * (NULL ghosts, N-quoted strings with '' escaping, bit 1/0, numeric
 * passthrough, JSON for structures) and RFC4180 CSV quoting (quote only on
 * , " CR LF; doubled quotes; NULL → empty).
 */

import { describe, expect, it } from "vitest";
import { bracket, csvField, rowToCsv, rowToSql, sqlLiteral } from "./rowCopy";

describe("sqlLiteral", () => {
  it("renders NULL ghosts for null/undefined/non-finite numbers", () => {
    expect(sqlLiteral(null)).toBe("NULL");
    expect(sqlLiteral(undefined)).toBe("NULL");
    expect(sqlLiteral(NaN)).toBe("NULL");
  });

  it("passes finite numbers through verbatim", () => {
    expect(sqlLiteral(42)).toBe("42");
    expect(sqlLiteral(-3.5)).toBe("-3.5");
  });

  it("renders booleans as bit literals", () => {
    expect(sqlLiteral(true)).toBe("1");
    expect(sqlLiteral(false)).toBe("0");
  });

  it("N-quotes strings and doubles embedded quotes", () => {
    expect(sqlLiteral("abc")).toBe("N'abc'");
    expect(sqlLiteral("O'Brien")).toBe("N'O''Brien'");
    expect(sqlLiteral("")).toBe("N''");
  });

  it("JSON-encodes structures", () => {
    expect(sqlLiteral({ a: 1 })).toBe("N'{\"a\":1}'");
  });

  it("never throws on circular structures", () => {
    const circ: Record<string, unknown> = {};
    circ.self = circ;
    expect(sqlLiteral(circ)).toBe(`N'${String(circ)}'`);
  });
});

describe("bracket", () => {
  it("brackets identifiers and doubles closing brackets", () => {
    expect(bracket("id")).toBe("[id]");
    expect(bracket("a]b")).toBe("[a]]b]");
  });
});

describe("rowToSql", () => {
  const cols = [
    { name: "id" },
    { name: "name" },
  ];

  it("renders one literal SELECT with bracketed aliases", () => {
    expect(rowToSql(cols, [1, "O'Brien"])).toBe(
      "SELECT 1 AS [id], N'O''Brien' AS [name]",
    );
  });

  it("missing cells become NULL ghosts", () => {
    expect(rowToSql(cols, [7])).toBe("SELECT 7 AS [id], NULL AS [name]");
  });

  it("empty column lists degrade to SELECT NULL", () => {
    expect(rowToSql([], [1])).toBe("SELECT NULL");
  });
});

describe("csvField / rowToCsv", () => {
  it("renders NULL as an empty field", () => {
    expect(csvField(null)).toBe("");
    expect(csvField(undefined)).toBe("");
  });

  it("quotes only when the text contains , \" CR or LF; doubles quotes", () => {
    expect(csvField("plain")).toBe("plain");
    expect(csvField("a,b")).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField("line\nbreak")).toBe('"line\nbreak"');
  });

  it("passes numbers verbatim and quotes JSON structures (they contain quotes)", () => {
    expect(csvField(42)).toBe("42");
    expect(csvField({ a: 1 })).toBe('"{""a"":1}"');
  });

  it("joins a row into one CSV line", () => {
    expect(rowToCsv([1, null, "x,y"])).toBe('1,,"x,y"');
    expect(rowToCsv([])).toBe("");
  });
});
