/**
 * Bridges the app theme (docs/ui-design.md, "Theme tokens") into Monaco.
 *
 * The editor surface consumes the SAME `--nv-*` CSS variables as every other
 * component: this module reads them at sync time and re-defines a Monaco
 * theme so syntax colors follow the active base theme x dark/light variant
 * with zero hardcoded colors. Pure logic (a reader function is injected), so
 * it is unit-testable without a DOM; `domTokenReader` binds it to the real
 * document inside the app.
 */

import type { editor } from "monaco-editor";
import { cssVar, type TokenKey } from "../theme/tokens";

/** The single theme id Navicator defines and sets (never Monaco defaults). */
export const MONACO_THEME_ID = "navicator";

/** Monarch token prefix -> theme token key. Prefix matching means
 *  `string` covers string/string.quote/string.escape alike. */
const SYNTAX_TOKENS: ReadonlyArray<readonly [string, TokenKey]> = [
  ["keyword", "syntaxKeyword"],
  ["type", "syntaxType"],
  ["support", "syntaxType"],
  ["function", "syntaxFunction"],
  ["string", "syntaxString"],
  ["comment", "syntaxComment"],
  ["number", "syntaxNumber"],
  ["variable", "syntaxVariable"],
  ["operator", "syntaxOperator"],
];

/** CSS variable -> fallback color, used only when a variable cannot be read
 *  (no DOM / unthemed document). Mirrors the built-in dark theme's values. */
const FALLBACKS: Readonly<Record<string, string>> = {
  "--nv-editor-bg": "#1e1e1e",
  "--nv-text": "#d4d4d4",
  "--nv-editor-selection": "#264f78",
  "--nv-editor-caret": "#aeafad",
  "--nv-syntax-keyword": "#569cd6",
  "--nv-syntax-type": "#4ec9b0",
  "--nv-syntax-function": "#dcdcaa",
  "--nv-syntax-string": "#ce9178",
  "--nv-syntax-comment": "#6a9955",
  "--nv-syntax-number": "#b5cea8",
  "--nv-syntax-variable": "#9cdcfe",
  "--nv-syntax-operator": "#d4d4d4",
};

/** The minimal Monaco editor surface this module needs (testable seam). */
export interface MonacoThemeHost {
  defineTheme(id: string, data: editor.IStandaloneThemeData): void;
  setTheme(id: string | { light: string; dark: string }): void;
}

function readOrFallback(readVar: (name: string) => string | null, name: string): string {
  // Empty/whitespace-only values count as missing (an injected reader may
  // return "" where domTokenReader returns null).
  const value = readVar(name);
  if (value !== null && value.trim().length > 0) return value.trim();
  return FALLBACKS[name] ?? "#808080";
}

/** Build the theme data. `dark` picks the inherited base theme; every color
 *  comes from `readVar` (a CSS-variable reader) with fallbacks. */
export function buildMonacoTheme(
  readVar: (name: string) => string | null,
  dark: boolean,
): editor.IStandaloneThemeData {
  return {
    base: dark ? "vs-dark" : "vs",
    inherit: true,
    rules: SYNTAX_TOKENS.map(([token, key]) => ({
      token,
      foreground: readOrFallback(readVar, cssVar(key)),
    })),
    colors: {
      "editor.background": readOrFallback(readVar, "--nv-editor-bg"),
      "editor.foreground": readOrFallback(readVar, "--nv-text"),
      "editor.selectionBackground": readOrFallback(readVar, "--nv-editor-selection"),
      "editorCursor.foreground": readOrFallback(readVar, "--nv-editor-caret"),
    },
  };
}

/** Define + activate the Navicator theme. Called after editor creation and
 *  whenever the resolved theme changes (tokens are already on :root by then). */
export function syncMonacoTheme(
  host: MonacoThemeHost,
  readVar: (name: string) => string | null,
  dark: boolean,
): void {
  host.defineTheme(MONACO_THEME_ID, buildMonacoTheme(readVar, dark));
  host.setTheme(MONACO_THEME_ID);
}

/** Reader bound to the document's computed styles. The returned closure
 *  snapshots the variables at call time — safe to keep and re-invoke after
 *  the theme engine has written new values onto :root. */
export function domTokenReader(): (name: string) => string | null {
  const styles = getComputedStyle(document.documentElement);
  return (name: string): string | null => {
    const value = styles.getPropertyValue(name).trim();
    return value.length > 0 ? value : null;
  };
}

/** Monaco font/sizing options derived from the theme's editor variables. */
export interface EditorFontOptions {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
}

const FONT_FALLBACKS = {
  family: "Consolas, 'Courier New', monospace",
  size: 13,
  lineHeight: 1.4,
};

/** Build editor font options from a CSS-variable reader. Non-numeric or
 *  non-positive values fall back; empty strings are treated as missing. */
export function buildEditorOptions(
  readVar: (name: string) => string | null,
): EditorFontOptions {
  const family = readVar("--nv-font-editor")?.trim();
  const size = Number.parseInt(readVar("--nv-editor-size") ?? "", 10);
  const lineHeight = Number.parseFloat(readVar("--nv-line-height") ?? "");
  return {
    fontFamily: family && family.length > 0 ? family : FONT_FALLBACKS.family,
    fontSize: Number.isFinite(size) && size > 0 ? size : FONT_FALLBACKS.size,
    lineHeight:
      Number.isFinite(lineHeight) && lineHeight > 0
        ? lineHeight
        : FONT_FALLBACKS.lineHeight,
  };
}
