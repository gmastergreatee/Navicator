// @vitest-environment jsdom
/**
 * Results-split persistence contract (src/util/split.ts): clamp bounds,
 * corrupt/unset data degrades to null, save/load round-trips, null removes.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  MAX_SPLIT_H,
  MIN_SPLIT_H,
  clampSplitHeight,
  loadResultsH,
  saveResultsH,
} from "./split";

const KEY = "nv.editor.resultsH";

afterEach(() => {
  localStorage.clear();
});

describe("clampSplitHeight", () => {
  it("clamps into [MIN, MAX] and rounds", () => {
    expect(clampSplitHeight(10)).toBe(MIN_SPLIT_H);
    expect(clampSplitHeight(99999)).toBe(MAX_SPLIT_H);
    expect(clampSplitHeight(120.6)).toBe(121);
    expect(clampSplitHeight(300)).toBe(300);
  });

  it("non-finite degrades to the minimum", () => {
    expect(clampSplitHeight(NaN)).toBe(MIN_SPLIT_H);
    expect(clampSplitHeight(Infinity)).toBe(MIN_SPLIT_H);
    expect(clampSplitHeight(-Infinity)).toBe(MIN_SPLIT_H);
  });
});

describe("loadResultsH", () => {
  it("returns null when unset", () => {
    expect(loadResultsH()).toBeNull();
  });

  it("round-trips a stored height", () => {
    localStorage.setItem(KEY, "250");
    expect(loadResultsH()).toBe(250);
  });

  it("degrades corrupt, zero and negative values to null", () => {
    for (const raw of ["abc", "", "0", "-50", "{}"]) {
      localStorage.setItem(KEY, raw);
      expect(loadResultsH(), raw).toBeNull();
    }
  });

  it("clamps an out-of-range stored height", () => {
    localStorage.setItem(KEY, "99999");
    expect(loadResultsH()).toBe(MAX_SPLIT_H);
  });
});

describe("saveResultsH", () => {
  it("stores clamped heights and removes on null", () => {
    saveResultsH(250);
    expect(localStorage.getItem(KEY)).toBe("250");
    saveResultsH(10);
    expect(localStorage.getItem(KEY)).toBe(String(MIN_SPLIT_H));
    saveResultsH(null);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("save(null) on an unset key is a no-op", () => {
    saveResultsH(null);
    expect(localStorage.getItem(KEY)).toBeNull();
  });
});
