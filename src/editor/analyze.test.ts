/**
 * R1.2 lexical analyzer contract (src/editor/analyze.ts). Pins every error
 * class, the zero-marker happy path, and the adversarial cases that must NOT
 * produce markers (comments/strings containing brackets and quotes).
 */

import { describe, expect, it } from "vitest";
import { analyze } from "./analyze";

describe("analyze — clean input", () => {
  it("balanced text produces no markers", () => {
    expect(analyze("SELECT * FROM dbo.Orders WHERE id = 1")).toEqual([]);
    expect(analyze("")).toEqual([]);
    expect(analyze("SELECT (a + b) / c FROM [t]")).toEqual([]);
  });

  it("balanced literals and comments produce no markers", () => {
    expect(analyze("SELECT 'it''s (ok)' -- ] note\nFROM t")).toEqual([]);
    expect(analyze("SELECT /* ] ( */ 1")).toEqual([]);
  });
});

describe("analyze — string literals", () => {
  it("flags an unterminated string at the opening quote", () => {
    const m = analyze("SELECT 'abc");
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ start: 7, severity: "error" });
    expect(m[0].message).toBe("Unterminated string literal");
  });

  it("'' escapes do not close the literal early", () => {
    expect(analyze("SELECT 'it''s'")).toEqual([]);
    // One escape too few: the final quote closes, leaving nothing open.
    expect(analyze("SELECT 'it''")).toHaveLength(1);
  });

  it("quotes inside comments are skipped", () => {
    expect(analyze("SELECT 1 -- it's fine\nFROM t")).toEqual([]);
    expect(analyze("SELECT 1 /* it's */ FROM t")).toEqual([]);
  });
});

describe("analyze — brackets", () => {
  it("flags an unclosed opener at the opener offset", () => {
    const m = analyze("SELECT (a + b");
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ start: 7, message: "Unmatched '('" });
  });

  it("flags an unmatched closer at the closer offset", () => {
    const m = analyze("SELECT a)");
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ start: 8, message: "Unmatched ')'" });
  });

  it("mismatched pairs are reported, not silently paired", () => {
    const m = analyze("SELECT (a]");
    // The closer is flagged at its offset; the opener is still reported at
    // end-of-scan, sorted by offset.
    expect(m.map((x) => x.message)).toEqual(["Unmatched '('", "Unmatched ']'"]);
  });

  it("brackets inside strings and comments are skipped", () => {
    expect(analyze("SELECT '([' -- ]\nFROM t")).toEqual([]);
  });

  it("multiple errors are all reported, sorted by offset", () => {
    const m = analyze("((a) ] 'x");
    expect(m.map((x) => x.start)).toEqual([...m.map((x) => x.start)].sort((a, b) => a - b));
    expect(m.length).toBeGreaterThanOrEqual(2);
  });
});

describe("analyze — block comments", () => {
  it("flags an unterminated block comment as a warning", () => {
    const m = analyze("SELECT /* abc");
    expect(m).toHaveLength(1);
    expect(m[0]).toMatchObject({ start: 7, severity: "warning" });
  });

  it("only the first */ closes the comment (no nesting, like T-SQL)", () => {
    expect(analyze("/* a /* b */ (")).toHaveLength(1);
  });
});