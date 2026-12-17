/**
 * Fuzzy matcher tests: subsequence semantics, scoring bonuses, and the
 * adversarial edges (empty inputs, query longer than target, unicode).
 */

import { describe, expect, it } from "vitest";

import { fuzzyMatch } from "./fuzzy";

describe("fuzzyMatch", () => {
  it("non-subsequence queries return null", () => {
    expect(fuzzyMatch("xyz", "hello world")).toBeNull();
    expect(fuzzyMatch("abc", "acb")).toBeNull();
  });

  it("empty query matches everything", () => {
    expect(fuzzyMatch("", "anything")).toBe(0);
    expect(fuzzyMatch("", "")).toBe(0);
  });

  it("matching is case-insensitive", () => {
    expect(fuzzyMatch("ABC", "abc")).not.toBeNull();
    expect(fuzzyMatch("abc", "ABC")).not.toBeNull();
  });

  it("consecutive runs score higher than scattered matches", () => {
    const consecutive = fuzzyMatch("abc", "abc");
    const scattered = fuzzyMatch("abc", "axbxc");
    expect(consecutive !== null).toBe(true);
    expect(scattered !== null).toBe(true);
    expect((consecutive as number) > (scattered as number)).toBe(true);
  });

  it("word-boundary hits beat mid-word matches", () => {
    const prefix = fuzzyMatch("sa", "save x");
    const mid = fuzzyMatch("sa", "axsa");
    expect(prefix !== null).toBe(true);
    expect(mid !== null).toBe(true);
    expect((prefix as number) > (mid as number)).toBe(true);
  });

  it("all separator characters count as word boundaries", () => {
    for (const sep of [" ", "_", "-", ":", "."]) {
      const withBoundary = fuzzyMatch("ab", `x${sep}ab`);
      const midWord = fuzzyMatch("ab", "xabz");
      expect((withBoundary as number) > (midWord as number)).toBe(true);
    }
  });

  it("empty target with non-empty query returns null", () => {
    expect(fuzzyMatch("a", "")).toBeNull();
  });

  it("query longer than the target returns null", () => {
    expect(fuzzyMatch("abcdef", "abc")).toBeNull();
  });

  it("handles unicode matches", () => {
    expect(fuzzyMatch("ä", "nähe")).not.toBeNull();
    expect(fuzzyMatch("xyz", "nähe")).toBeNull();
  });

  it("scores are stable across repeated calls", () => {
    const a = fuzzyMatch("conn", "Connection");
    const b = fuzzyMatch("conn", "Connection");
    expect(a).toBe(b);
  });
});