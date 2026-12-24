/**
 * Fuzzy matcher tests: subsequence semantics, scoring bonuses, and the
 * adversarial edges (empty inputs, query longer than target, unicode).
 */

import { describe, expect, it } from "vitest";

import { fuzzyHighlight, fuzzyMatch } from "./fuzzy";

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

describe("fuzzyHighlight", () => {
  const flat = (segs: { text: string; hit: boolean }[]) => segs.map((s) => s.text).join("");

  it("empty query highlights nothing and keeps the text intact", () => {
    const segs = fuzzyHighlight("", "hello");
    expect(segs).toEqual([{ text: "hello", hit: false }]);
  });

  it("non-matching query returns the whole text unhit", () => {
    const segs = fuzzyHighlight("xyz", "hello world");
    expect(segs).toEqual([{ text: "hello world", hit: false }]);
  });

  it("contiguous match produces one hit segment", () => {
    const segs = fuzzyHighlight("lo", "xlo");
    expect(flat(segs)).toBe("xlo");
    expect(segs.filter((s) => s.hit)).toEqual([{ text: "lo", hit: true }]);
  });

  it("scattered matches split into alternating segments (greedy leftmost)", () => {
    const segs = fuzzyHighlight("abc", "aXbYc");
    expect(flat(segs)).toBe("aXbYc");
    expect(segs.filter((s) => s.hit).map((s) => s.text)).toEqual(["a", "b", "c"]);
  });

  it("case-insensitive: query case does not matter", () => {
    const segs = fuzzyHighlight("ABC", "aXbYc");
    expect(segs.filter((s) => s.hit).map((s) => s.text)).toEqual(["a", "b", "c"]);
  });

  it("repeated characters consume leftmost occurrences only", () => {
    const segs = fuzzyHighlight("ll", "hello");
    expect(segs.filter((s) => s.hit).map((s) => s.text)).toEqual(["ll"]);
  });

  it("unicode text highlights correctly", () => {
    const segs = fuzzyHighlight("äh", "nähe");
    expect(flat(segs)).toBe("nähe");
    expect(segs.filter((s) => s.hit).map((s) => s.text)).toEqual(["äh"]);
  });
});
