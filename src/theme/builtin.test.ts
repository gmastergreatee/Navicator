/**
 * Built-in theme contract tests: six themes, complete token maps, distinct
 * dark/light variants, safe fallback for unknown ids.
 */

import { describe, expect, it } from "vitest";

import { BUILTIN_THEMES, getBuiltinTheme } from "../theme/builtin";
import { TOKEN_KEYS, isCompleteTokenMap } from "../theme/tokens";

describe("BUILTIN_THEMES", () => {
  it("ships exactly six themes with unique ids", () => {
    expect(BUILTIN_THEMES).toHaveLength(6);
    const ids = new Set(BUILTIN_THEMES.map((t) => t.id));
    expect(ids.size).toBe(6);
  });

  it("every theme has a name and character description", () => {
    for (const theme of BUILTIN_THEMES) {
      expect(theme.name.length > 0).toBe(true);
      expect(theme.character.length > 0).toBe(true);
    }
  });

  it("dark and light variants are complete token maps", () => {
    for (const theme of BUILTIN_THEMES) {
      expect(isCompleteTokenMap(theme.dark)).toBe(true);
      expect(isCompleteTokenMap(theme.light)).toBe(true);
    }
  });

  it("every token value is a non-empty string (no undefined holes)", () => {
    for (const theme of BUILTIN_THEMES) {
      for (const variant of [theme.dark, theme.light]) {
        for (const key of TOKEN_KEYS) {
          const value = variant[key];
          expect(typeof value === "string").toBe(true);
          expect(value.trim().length > 0).toBe(true);
        }
      }
    }
  });

  it("dark and light variants actually differ per theme", () => {
    for (const theme of BUILTIN_THEMES) {
      const differs = TOKEN_KEYS.some((k) => theme.dark[k] !== theme.light[k]);
      expect(differs).toBe(true);
    }
  });
});

describe("getBuiltinTheme", () => {
  it("finds themes by id", () => {
    expect(getBuiltinTheme("harbor").id).toBe("harbor");
    expect(getBuiltinTheme("solarized").id).toBe("solarized");
  });

  it("unknown ids fall back to the first theme (no crash)", () => {
    expect(getBuiltinTheme("does-not-exist").id).toBe("slate");
    expect(getBuiltinTheme("").id).toBe("slate");
  });
});
