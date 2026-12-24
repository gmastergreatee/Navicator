/**
 * toColorInput contract (src/util/color.ts): `<input type="color">` only
 * accepts `#rrggbb`, so every other value must normalize or fall back to the
 * neutral grey. Pure function — tested without a DOM.
 */

import { describe, expect, it } from "vitest";
import { toColorInput } from "./color";

describe("toColorInput", () => {
  it("passes full hex through, normalized to lowercase", () => {
    expect(toColorInput("#aabbcc")).toBe("#aabbcc");
    expect(toColorInput("#AABBCC")).toBe("#aabbcc");
    expect(toColorInput("#AaBbCc")).toBe("#aabbcc");
    expect(toColorInput("#000000")).toBe("#000000");
    expect(toColorInput("#ffffff")).toBe("#ffffff");
  });

  it("trims surrounding whitespace before matching", () => {
    expect(toColorInput("  #aabbcc  ")).toBe("#aabbcc");
    expect(toColorInput("\t#aabbcc\n")).toBe("#aabbcc");
    expect(toColorInput(" #abc ")).toBe("#aabbcc");
  });

  it("expands 3-digit shorthand by doubling each digit", () => {
    expect(toColorInput("#abc")).toBe("#aabbcc");
    expect(toColorInput("#ABC")).toBe("#aabbcc");
    expect(toColorInput("#AbC")).toBe("#aabbcc");
    expect(toColorInput("#000")).toBe("#000000");
    expect(toColorInput("#fff")).toBe("#ffffff");
  });

  it("falls back to neutral grey for every other shape", () => {
    expect(toColorInput("rgba(1, 2, 3, 0.5)")).toBe("#808080");
    expect(toColorInput("rgb(1,2,3)")).toBe("#808080");
    expect(toColorInput("red")).toBe("#808080");
    expect(toColorInput("")).toBe("#808080");
    expect(toColorInput("   ")).toBe("#808080");
  });

  it("rejects near-miss hex shapes (length traps)", () => {
    expect(toColorInput("#ab")).toBe("#808080"); // too short
    expect(toColorInput("#abcd")).toBe("#808080"); // 4 digits: neither 3 nor 6
    expect(toColorInput("#abcde")).toBe("#808080"); // 5 digits
    expect(toColorInput("#abcdef0")).toBe("#808080"); // 7 digits
    expect(toColorInput("#aabbccdd")).toBe("#808080"); // 8 digits (alpha)
    expect(toColorInput("aabbcc")).toBe("#808080"); // missing '#'
    expect(toColorInput("# aabbcc")).toBe("#808080"); // inner space
  });

  it("rejects non-hex characters inside the hash", () => {
    expect(toColorInput("#gg0000")).toBe("#808080");
    expect(toColorInput("#12345g")).toBe("#808080");
    expect(toColorInput("#--ff00")).toBe("#808080");
  });

  it("survives runtime garbage the type system would normally forbid", () => {
    // Persisted JSON can hold anything; the helper must never throw.
    expect(toColorInput(null as unknown as string)).toBe("#808080");
    expect(toColorInput(undefined as unknown as string)).toBe("#808080");
    expect(toColorInput(42 as unknown as string)).toBe("#808080");
    expect(toColorInput({} as unknown as string)).toBe("#808080");
  });
});
