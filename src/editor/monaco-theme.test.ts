// @vitest-environment jsdom
/**
 * Monaco theme bridge contract (src/editor/monaco-theme.ts): every syntax
 * token maps to its CSS variable, the base follows dark/light, missing
 * variables fall back deterministically, sync defines-then-sets under the
 * single Navicator theme id, and the DOM reader resolves live :root values
 * (empty -> null).
 */

import {
  MONACO_THEME_ID,
  buildEditorOptions,
  buildMonacoTheme,
  domTokenReader,
  syncMonacoTheme,
} from "./monaco-theme";
import type { MonacoThemeHost } from "./monaco-theme";
import { describe, expect, it } from "vitest";

const FAKE_VARS: Record<string, string> = {
  "--nv-editor-bg": "#101014",
  "--nv-text": "#e8e8ea",
  "--nv-editor-selection": "#2b3a67",
  "--nv-editor-caret": "#ff5c57",
  "--nv-syntax-keyword": "#7aa2f7",
  "--nv-syntax-type": "#2ac3de",
  "--nv-syntax-function": "#e0af68",
  "--nv-syntax-string": "#9ece6a",
  "--nv-syntax-comment": "#565f89",
  "--nv-syntax-number": "#ff9e64",
  "--nv-syntax-variable": "#bb9af7",
  "--nv-syntax-operator": "#89ddff",
};

const reader = (name: string): string | null => FAKE_VARS[name] ?? null;

describe("buildMonacoTheme", () => {
  it("maps every syntax token to its CSS-variable color", () => {
    const theme = buildMonacoTheme(reader, true);
    expect(theme.inherit).toBe(true);
    const expected: Record<string, string> = {
      keyword: "#7aa2f7",
      type: "#2ac3de",
      support: "#2ac3de",
      function: "#e0af68",
      string: "#9ece6a",
      comment: "#565f89",
      number: "#ff9e64",
      variable: "#bb9af7",
      operator: "#89ddff",
    };
    for (const [token, color] of Object.entries(expected)) {
      const rule = theme.rules.find((r) => r.token === token);
      expect(rule, `rule for ${token}`).toBeDefined();
      expect(rule?.foreground).toBe(color);
    }
  });

  it("drives surface colors from the editor tokens", () => {
    const theme = buildMonacoTheme(reader, true);
    expect(theme.colors["editor.background"]).toBe("#101014");
    expect(theme.colors["editor.foreground"]).toBe("#e8e8ea");
    expect(theme.colors["editor.selectionBackground"]).toBe("#2b3a67");
    expect(theme.colors["editorCursor.foreground"]).toBe("#ff5c57");
  });

  it("the base theme follows the dark/light variant", () => {
    expect(buildMonacoTheme(reader, true).base).toBe("vs-dark");
    expect(buildMonacoTheme(reader, false).base).toBe("vs");
  });

  it("missing variables fall back deterministically", () => {
    const none = (): string | null => null;
    const theme = buildMonacoTheme(none, true);
    // Every used variable has a fallback — nothing renders as undefined.
    for (const rule of theme.rules) {
      expect(rule.foreground, `fallback for ${rule.token}`).toMatch(/^#[0-9a-f]{6}$/i);
    }
    for (const color of Object.values(theme.colors ?? {})) {
      expect(color).toMatch(/^#[0-9a-f]{6}$/i);
    }
    // A keyword fallback must differ from the fake map's value (it fell back).
    const kw = theme.rules.find((r) => r.token === "keyword");
    expect(kw?.foreground).not.toBe("#7aa2f7");
  });

  it("a partially-missing variable set falls back only where missing", () => {
    const partial = (name: string): string | null =>
      name === "--nv-syntax-keyword" ? "#111111" : null;
    const theme = buildMonacoTheme(partial, true);
    expect(theme.rules.find((r) => r.token === "keyword")?.foreground).toBe("#111111");
    expect(theme.colors["editor.background"]).toMatch(/^#[0-9a-f]{6}$/i);
  });

  it("empty and whitespace-only values fall back like missing ones", () => {
    // An injected reader may hand back "" / "   " where domTokenReader
    // returns null — both must take the deterministic fallback.
    const blank = (name: string): string | null =>
      name === "--nv-syntax-keyword" ? "" : name === "--nv-editor-bg" ? "   " : null;
    const theme = buildMonacoTheme(blank, true);
    expect(theme.rules.find((r) => r.token === "keyword")?.foreground).toMatch(/^#[0-9a-f]{6}$/i);
    expect(theme.colors["editor.background"]).toMatch(/^#[0-9a-f]{6}$/i);
    // Surrounding whitespace is trimmed off real values.
    const padded = (name: string): string | null =>
      name === "--nv-syntax-keyword" ? " #222222 " : null;
    expect(
      buildMonacoTheme(padded, true).rules.find((r) => r.token === "keyword")?.foreground,
    ).toBe("#222222");
  });
});

describe("syncMonacoTheme", () => {
  it("defines then activates the single Navicator theme id", () => {
    const calls: string[] = [];
    const host: MonacoThemeHost = {
      defineTheme: (id) => calls.push(`define:${id}`),
      setTheme: (id) => calls.push(`set:${typeof id === "string" ? id : "pair"}`),
    };
    syncMonacoTheme(host, reader, true);
    expect(calls).toEqual([`define:${MONACO_THEME_ID}`, `set:${MONACO_THEME_ID}`]);
  });
});

describe("domTokenReader", () => {
  it("reads live :root custom properties and maps empty to null", () => {
    document.documentElement.style.setProperty("--nv-editor-bg", "#123456");
    const read = domTokenReader();
    expect(read("--nv-editor-bg")).toBe("#123456");
    expect(read("--nv-not-defined-anywhere")).toBeNull();
  });

  it("sees values written after the reader was created", () => {
    const read = domTokenReader();
    document.documentElement.style.setProperty("--nv-syntax-keyword", "#abcdef");
    expect(read("--nv-syntax-keyword")).toBe("#abcdef");
  });
});

describe("buildEditorOptions", () => {
  it("uses the theme's font variables when present", () => {
    const read = (name: string): string | null => ({
      "--nv-font-editor": "Fira Code, monospace",
      "--nv-editor-size": "15",
      "--nv-line-height": "1.7",
    }[name] ?? null);
    expect(buildEditorOptions(read)).toEqual({
      fontFamily: "Fira Code, monospace",
      fontSize: 15,
      lineHeight: 1.7,
    });
  });

  it("falls back per-field when variables are missing or malformed", () => {
    const read = (name: string): string | null => ({
      "--nv-font-editor": "", // empty -> fallback family
      "--nv-editor-size": "not-a-number", // NaN -> fallback size
      // --nv-line-height absent -> null -> fallback lineHeight
    }[name] ?? null);
    expect(buildEditorOptions(read)).toEqual({
      fontFamily: "Consolas, 'Courier New', monospace",
      fontSize: 13,
      lineHeight: 1.4,
    });
  });

  it("rejects non-positive numeric values", () => {
    const read = (name: string): string | null => ({
      "--nv-editor-size": "0",
      "--nv-line-height": "-2",
    }[name] ?? null);
    const opts = buildEditorOptions(read);
    expect(opts.fontSize).toBe(13);
    expect(opts.lineHeight).toBe(1.4);
  });

  it("trims whitespace-only font families to the fallback", () => {
    const read = (name: string): string | null =>
      name === "--nv-font-editor" ? "   " : null;
    expect(buildEditorOptions(read).fontFamily).toBe(
      "Consolas, 'Courier New', monospace",
    );
  });
});
