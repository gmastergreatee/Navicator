/**
 * Theme resolution tests (docs/roadmap/m1-app-shell.md acceptance:
 * "theme token resolution order"). Pure module — no DOM, no mocks.
 */

import { describe, expect, it } from "vitest";

import { getBuiltinTheme } from "../theme/builtin";
import {
  definedKeys,
  effectiveVariant,
  mergeOverrides,
  resolveTheme,
} from "../theme/resolve";
import { TOKEN_KEYS } from "../theme/tokens";

const slate = getBuiltinTheme("slate");

describe("resolveTheme", () => {
  it("base-only resolution returns the variant untouched, all sources 'base'", () => {
    const resolved = resolveTheme(slate, "dark");
    expect(resolved.tokens).toEqual(slate.dark);
    expect(resolved.variant).toBe("dark");
    for (const key of TOKEN_KEYS) {
      expect(resolved.sources[key]).toBe("base");
    }
  });

  it("light variant resolves against base.light", () => {
    const resolved = resolveTheme(slate, "light");
    expect(resolved.tokens).toEqual(slate.light);
    expect(resolved.variant).toBe("light");
  });

  it("window overrides win over base and are marked 'window'", () => {
    const resolved = resolveTheme(slate, "dark", { window: { accent: "#ff0000" } });
    expect(resolved.tokens.accent).toBe("#ff0000");
    expect(resolved.sources.accent).toBe("window");
    // Untouched tokens stay inherited from base.
    expect(resolved.tokens.bg).toBe(slate.dark.bg);
    expect(resolved.sources.bg).toBe("base");
  });

  it("layer order: tab beats window beats mode", () => {
    const resolved = resolveTheme(slate, "dark", {
      mode: { accent: "#mode", danger: "#mode" },
      window: { accent: "#window" },
      tab: { accent: "#tab" },
    });
    expect(resolved.tokens.accent).toBe("#tab");
    expect(resolved.sources.accent).toBe("tab");
    // Danger was only set by the mode layer.
    expect(resolved.tokens.danger).toBe("#mode");
    expect(resolved.sources.danger).toBe("mode");
  });

  it("empty override layers change nothing", () => {
    const resolved = resolveTheme(slate, "dark", { mode: {}, window: {}, tab: {} });
    expect(resolved.tokens).toEqual(slate.dark);
  });

  it("explicit undefined values are skipped, not applied (edge case)", () => {
    const resolved = resolveTheme(slate, "dark", {
      window: { accent: undefined, danger: "#keep" },
    });
    expect(resolved.tokens.accent).toBe(slate.dark.accent);
    expect(resolved.sources.accent).toBe("base");
    expect(resolved.tokens.danger).toBe("#keep");
  });

  it("does not mutate the base theme's token maps", () => {
    const darkBefore = { ...slate.dark };
    resolveTheme(slate, "dark", { window: { accent: "#ff0000", bg: "#000000" } });
    expect(slate.dark).toEqual(darkBefore);
  });
});

describe("effectiveVariant", () => {
  it("dark/light preferences resolve directly", () => {
    expect(effectiveVariant("dark", true)).toBe("dark");
    expect(effectiveVariant("light", true)).toBe("light");
    expect(effectiveVariant("dark", false)).toBe("dark");
    expect(effectiveVariant("light", false)).toBe("light");
  });

  it("system follows the OS preference", () => {
    expect(effectiveVariant("system", true)).toBe("dark");
    expect(effectiveVariant("system", false)).toBe("light");
  });
});

describe("definedKeys", () => {
  it("undefined layers yield no keys", () => {
    expect(definedKeys(undefined)).toEqual([]);
    expect(definedKeys({})).toEqual([]);
  });

  it("keys with explicit undefined values are excluded (edge case)", () => {
    const keys = definedKeys({ accent: undefined, danger: "#x" });
    expect(keys).toEqual(["danger"]);
  });
});

describe("mergeOverrides", () => {
  it("merges without mutating the base map", () => {
    const base = { ...slate.dark };
    const merged = mergeOverrides(slate.dark, { accent: "#ff0000" });
    expect(merged.accent).toBe("#ff0000");
    expect(merged.bg).toBe(slate.dark.bg);
    expect(slate.dark.accent).toBe(base.accent);
  });

  it("strips undefined override values", () => {
    const merged = mergeOverrides(slate.dark, { accent: undefined });
    expect(merged.accent).toBe(slate.dark.accent);
  });
});
