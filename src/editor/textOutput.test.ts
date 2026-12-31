/**
 * R1.4 text output mode formatter (src/editor/textOutput.ts): column
 * alignment, NULL ghosts, the 10k-row cap with truncation flag, cell clipping
 * and short-row safety. Pure — no DOM involved.
 */

import { describe, expect, it } from "vitest";
import type { ColumnMeta } from "../api";
import { TEXT_ROW_CAP, cellText, formatResultText } from "./textOutput";

const cols = (...names: string[]): ColumnMeta[] =>
  names.map((name) => ({ name, type_tag: "Nvarchar" }));

describe("cellText", () => {
  it("renders NULL ghosts and plain values", () => {
    expect(cellText(null)).toBe("NULL");
    expect(cellText(undefined)).toBe("NULL");
    expect(cellText("x")).toBe("x");
    expect(cellText(42)).toBe("42");
    expect(cellText(Number.NaN)).toBe("NULL");
    expect(cellText(true)).toBe("1");
    expect(cellText(false)).toBe("0");
  });

  it("renders structures as compact JSON and never throws", () => {
    expect(cellText({ a: 1 })).toBe('{"a":1}');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(typeof cellText(circular)).toBe("string");
  });
});

describe("formatResultText", () => {
  it("aligns columns to the widest rendered value", () => {
    const out = formatResultText(cols("id", "name"), [
      ["1", "ab"],
      ["22", "c"],
    ]);
    expect(out.truncated).toBe(false);
    expect(out.lines[0]).toBe("id  name");
    expect(out.lines[1]).toBe("1   ab");
    expect(out.lines[2]).toBe("22  c");
  });

  it("renders NULL for missing/short-row cells", () => {
    const out = formatResultText(cols("a", "b"), [["x"]]);
    expect(out.lines[1]).toContain("NULL");
  });

  it("caps rows at TEXT_ROW_CAP and flags truncation", () => {
    const rows = Array.from({ length: TEXT_ROW_CAP + 1 }, (_, i) => [String(i)]);
    const out = formatResultText(cols("n"), rows);
    // Header + cap rows exactly; one row dropped.
    expect(out.lines).toHaveLength(TEXT_ROW_CAP + 1);
    expect(out.truncated).toBe(true);
    expect(out.lines[TEXT_ROW_CAP]).not.toContain(String(TEXT_ROW_CAP));
  });

  it("does not flag truncation at exactly the cap", () => {
    const rows = Array.from({ length: TEXT_ROW_CAP }, (_, i) => [String(i)]);
    const out = formatResultText(cols("n"), rows);
    expect(out.truncated).toBe(false);
  });

  it("clips oversized cells with an ellipsis", () => {
    const wide = "x".repeat(500);
    const out = formatResultText(cols("c"), [[wide]]);
    expect(out.lines[1].length).toBeLessThanOrEqual(128);
    expect(out.lines[1].endsWith("…")).toBe(true);
  });

  it("handles empty results", () => {
    const out = formatResultText(cols("a"), []);
    expect(out.lines).toEqual(["a"]);
    expect(out.truncated).toBe(false);
  });
});