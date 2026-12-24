/**
 * Theme resolution (docs/ui-design.md, "Per-tab and per-window overrides").
 *
 * Resolution order, most specific wins: **tab -> window -> mode -> base**.
 * Pure module: no DOM, no Tauri — fully unit-testable. The side-effecting
 * application lives in `engine.ts`.
 */

import type { BuiltinTheme } from "./builtin";
import type { TokenKey, TokenMap, TokenOverrides } from "./tokens";
import { TOKEN_KEYS } from "./tokens";

export type VariantPref = "dark" | "light" | "system";

/** Where each resolved token came from (for "inherited" badges in the UI). */
export type TokenSource = "base" | "mode" | "window" | "tab";

export interface OverrideLayers {
  /** Global UI-mode override (rare; modes may adjust tokens). */
  mode?: TokenOverrides;
  /** Per-window override. */
  window?: TokenOverrides;
  /** Per-tab override. */
  tab?: TokenOverrides;
}

export interface ResolvedTheme {
  tokens: TokenMap;
  /** Per-token origin: `base` means inherited (not overridden anywhere). */
  sources: Record<TokenKey, TokenSource>;
  variant: "dark" | "light";
}

/** Resolve the `system` preference; defaults to dark (dark-first product). */
export function effectiveVariant(pref: VariantPref, prefersDark: boolean): "dark" | "light" {
  if (pref === "dark") return "dark";
  if (pref === "light") return "light";
  return prefersDark ? "dark" : "light";
}

/**
 * Merge the base variant with override layers, least specific first. Each
 * later layer replaces only the keys it sets; earlier values remain and are
 * reported as `inherited` (source of the last layer that set them).
 */
export function resolveTheme(
  base: BuiltinTheme,
  variant: "dark" | "light",
  layers: OverrideLayers = {},
): ResolvedTheme {
  const tokens: TokenMap = { ...(variant === "dark" ? base.dark : base.light) };
  const sources = Object.fromEntries(TOKEN_KEYS.map((k) => [k, "base"])) as Record<
    TokenKey,
    TokenSource
  >;

  const ordered: Array<[TokenSource, TokenOverrides | undefined]> = [
    ["mode", layers.mode],
    ["window", layers.window],
    ["tab", layers.tab],
  ];

  for (const [source, overrides] of ordered) {
    if (!overrides) continue;
    for (const key of TOKEN_KEYS) {
      const value = overrides[key];
      if (value !== undefined) {
        tokens[key] = value;
        sources[key] = source;
      }
    }
  }

  return { tokens, sources, variant };
}

/** Keys of a token map that are actually set (defined, non-undefined). */
export function definedKeys(overrides: TokenOverrides | undefined): TokenKey[] {
  if (!overrides) return [];
  return TOKEN_KEYS.filter((k) => overrides[k] !== undefined);
}

/** Merge an override onto a base map without touching other keys. */
export function mergeOverrides(base: TokenMap, overrides: TokenOverrides): TokenMap {
  return { ...base, ...stripUndefined(overrides) };
}

function stripUndefined(overrides: TokenOverrides): TokenOverrides {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined) out[k] = v;
  }
  return out as TokenOverrides;
}
