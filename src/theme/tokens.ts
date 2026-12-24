/**
 * Theme token contract (docs/ui-design.md, "Theme tokens").
 *
 * Every component consumes CSS variables named `--nv-*`; no hardcoded
 * colors anywhere. This module is the single source of truth for the token
 * names: the TS key (camelCase) maps 1:1 to the CSS variable.
 */

export const TOKEN_KEYS = [
  // surfaces
  "bg",
  "bgRaised",
  "bgSunken",
  "border",
  "borderStrong",
  // text
  "text",
  "textMuted",
  "textFaint",
  // accents & semantics
  "accent",
  "accentHover",
  "accentText",
  "success",
  "warning",
  "danger",
  "info",
  // editor
  "editorBg",
  "editorSelection",
  "editorCaret",
  "syntaxKeyword",
  "syntaxString",
  "syntaxNumber",
  "syntaxComment",
  "syntaxType",
  "syntaxFunction",
  "syntaxVariable",
  "syntaxOperator",
  // grid
  "gridHeaderBg",
  "gridRowAlt",
  "gridCellEdited",
  "gridSelection",
  "gridNull",
  // chrome
  "scrollbar",
  "scrollbarHover",
  "focusRing",
] as const;

export type TokenKey = (typeof TOKEN_KEYS)[number];

/** A complete token set: every key present. */
export type TokenMap = Record<TokenKey, string>;

/** Partial override layers (per tab / window / mode / scheme). */
export type TokenOverrides = Partial<TokenMap>;

/** CSS variable for a token key, e.g. `bgRaised` -> `--nv-bg-raised`. */
export function cssVar(key: TokenKey): string {
  return `--nv-${key.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
}

/** True when every contract token is present (theme completeness check). */
export function isCompleteTokenMap(value: Record<string, unknown>): value is TokenMap {
  return TOKEN_KEYS.every((k) => typeof value[k] === "string" && value[k].length > 0);
}
