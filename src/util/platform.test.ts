/**
 * Platform detection contract (src/util/platform.ts): the modifier glyph is
 * display-only, so assertions are made against the DETECTED platform rather
 * than a hardcoded host OS — they pass on Windows, Linux and macOS alike.
 */

import { describe, expect, it } from "vitest";
import { isMac, modCombo, modKey, modShortcut, withShortcut } from "./platform";
import { en } from "../i18n/en";

describe("isMac", () => {
  it("is a boolean (safe to branch on)", () => {
    expect(typeof isMac).toBe("boolean");
  });
});

describe("modShortcut", () => {
  it("is the i18n shortcut for the detected platform", () => {
    expect(modShortcut).toBe(isMac ? en.shortcuts.paletteMac : en.shortcuts.palette);
  });
});

describe("modKey", () => {
  it("prefixes the platform modifier for single keys", () => {
    expect(modKey("N")).toBe(isMac ? "⌘N" : "Ctrl+N");
    expect(modKey("K")).toBe(isMac ? "⌘K" : "Ctrl+K");
    expect(modKey(",")).toBe(isMac ? "⌘," : "Ctrl+,");
  });

  it("does not transform the key itself", () => {
    const key = "Q";
    expect(modKey(key).endsWith(key)).toBe(true);
  });
});

describe("modCombo", () => {
  it("renders the Stage F combos with platform-correct labels", () => {
    expect(modCombo(["ctrl", "enter"])).toBe(isMac ? "⌘Enter" : "Ctrl+Enter");
    expect(modCombo(["ctrl", "alt", "enter"])).toBe(isMac ? "⌘⌥Enter" : "Ctrl+Alt+Enter");
    expect(modCombo(["ctrl", "shift", "F"])).toBe(isMac ? "⇧⌘F" : "Ctrl+Shift+F");
  });

  it("normalizes input case (labels never depend on caller casing)", () => {
    expect(modCombo(["CTRL", "Enter"])).toBe(modCombo(["ctrl", "enter"]));
    expect(modCombo(["Ctrl", "ALT", "ENTER"])).toBe(modCombo(["ctrl", "alt", "enter"]));
  });

  it("handles an empty list and unknown modifier names without throwing", () => {
    expect(modCombo([])).toBe("");
    // Unknown names are not glyphs; they pass through as literal key parts.
    expect(() => modCombo(["ctrl", "weird"])).not.toThrow();
  });
});

describe("withShortcut", () => {
  it("substitutes the {shortcut} placeholder with the platform label", () => {
    expect(withShortcut("Press {shortcut} now")).toBe(`Press ${modShortcut} now`);
  });

  it("substitutes only the first occurrence (single-placeholder contract)", () => {
    expect(withShortcut("{shortcut} and {shortcut}")).toBe(`${modShortcut} and {shortcut}`);
  });

  it("leaves text without the placeholder untouched", () => {
    expect(withShortcut("no placeholder here")).toBe("no placeholder here");
  });

  it("handles the empty string", () => {
    expect(withShortcut("")).toBe("");
  });
});
