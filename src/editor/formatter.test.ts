// @vitest-environment jsdom
/**
 * Formatter wrapper contract (src/editor/formatter.ts, M3 Stage E). The mock
 * pins the WRAPPER's obligations — dialect choice, passthrough on empty/
 * whitespace input, never losing SQL on error — not sql-formatter's own
 * output; one importActual test proves the `transactsql` dialect id is real.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockFormat } = vi.hoisted(() => ({ mockFormat: vi.fn() }));

vi.mock("sql-formatter", () => ({
  format: (...args: unknown[]) => mockFormat(...args),
}));

import { FORMATTER_LANGUAGE, formatSql } from "./formatter";

describe("formatSql wrapper contract", () => {
  beforeEach(() => {
    mockFormat.mockReset();
    mockFormat.mockImplementation((text: string) => `FORMATTED(${text})`);
  });

  it("uses the transactsql dialect, not generic SQL", () => {
    expect(FORMATTER_LANGUAGE).toBe("transactsql");
    formatSql("select 1");
    expect(mockFormat).toHaveBeenCalledWith("select 1", {
      language: "transactsql",
    });
  });

  it("formats non-empty input through the library", () => {
    expect(formatSql("SELECT a,b FROM t")).toBe("FORMATTED(SELECT a,b FROM t)");
  });

  it.each(["", "   ", "\n\t "])(
    "passes %j through untouched without calling the library",
    (text) => {
      expect(formatSql(text)).toBe(text);
      expect(mockFormat).not.toHaveBeenCalled();
    },
  );

  it("returns the ORIGINAL text when the formatter throws", () => {
    mockFormat.mockImplementation(() => {
      throw new Error("parse failure");
    });
    const input = "SELECT ((( broken";
    expect(formatSql(input)).toBe(input);
  });

  it("the real library accepts the transactsql dialect id", async () => {
    const actual = await vi.importActual<typeof import("sql-formatter")>(
      "sql-formatter",
    );
    const out = actual.format("select 1", { language: FORMATTER_LANGUAGE });
    expect(typeof out).toBe("string");
    expect(out.toLowerCase()).toContain("select");
  });
});
