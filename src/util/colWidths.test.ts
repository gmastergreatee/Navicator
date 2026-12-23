// @vitest-environment jsdom
/**
 * Column-width persistence tests (src/util/colWidths.ts): sanitization of
 * corrupted/hostile payloads, round-trip, and the pure template builder
 * (fixed px vs fluid defaults, degenerate column counts).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  MAX_COL_WIDTH,
  MIN_COL_WIDTH,
  gridTemplate,
  loadColWidths,
  saveColWidths,
} from "./colWidths";

const KEY = "nv.grid.colWidths.s";

beforeEach(() => {
  localStorage.clear();
});

describe("loadColWidths", () => {
  it("empty storage returns {}", () => {
    expect(loadColWidths("s")).toEqual({});
  });

  it("corrupted JSON returns {} instead of throwing", () => {
    localStorage.setItem(KEY, "{nope");
    expect(loadColWidths("s")).toEqual({});
  });

  it("non-object payloads (array, number, null) return {}", () => {
    for (const raw of ["[1,2]", "5", "null"]) {
      localStorage.setItem(KEY, raw);
      expect(loadColWidths("s")).toEqual({});
    }
  });

  it("drops non-numeric, non-finite and out-of-range widths", () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        0: 200,
        1: "300", // string — dropped
        2: Number.NaN,
        3: MIN_COL_WIDTH - 1, // below min
        4: MAX_COL_WIDTH + 1, // above max
        "-1": 200, // negative index
        x: 200, // non-integer key
      }),
    );
    expect(loadColWidths("s")).toEqual({ 0: 200 });
  });

  it("rounds fractional widths", () => {
    localStorage.setItem(KEY, JSON.stringify({ 0: 150.6 }));
    expect(loadColWidths("s")).toEqual({ 0: 151 });
  });

  it("caps stored entries at 64", () => {
    const big: Record<number, number> = {};
    for (let i = 0; i < 100; i += 1) big[i] = 200;
    localStorage.setItem(KEY, JSON.stringify(big));
    expect(Object.keys(loadColWidths("s")).length).toBe(64);
  });

  it("unavailable storage (getItem throws) degrades to {}", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(loadColWidths("s")).toEqual({});
    vi.restoreAllMocks();
  });
});

describe("saveColWidths", () => {
  it("round-trips through loadColWidths", () => {
    saveColWidths("s", { 0: 250, 3: 40 });
    expect(loadColWidths("s")).toEqual({ 0: 250, 3: 40 });
  });

  it("setItem failures (private mode) do not throw", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("quota");
    });
    expect(() => saveColWidths("s", { 0: 250 })).not.toThrow();
    vi.restoreAllMocks();
  });
});

describe("gridTemplate", () => {
  it("renders the fluid default for every column when no widths exist", () => {
    expect(gridTemplate(3, {})).toBe(
      "minmax(120px, 1fr) minmax(120px, 1fr) minmax(120px, 1fr)",
    );
  });

  it("mixes fixed px and fluid defaults by column index", () => {
    expect(gridTemplate(3, { 1: 300 })).toBe("minmax(120px, 1fr) 300px minmax(120px, 1fr)");
  });

  it("degenerate counts still yield at least one track", () => {
    expect(gridTemplate(0, {})).toBe("minmax(120px, 1fr)");
    expect(gridTemplate(-5, { 0: 40 })).toBe("40px");
  });
});
