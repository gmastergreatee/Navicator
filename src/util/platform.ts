/**
 * Platform detection for UI affordances only (never in core logic — the Rust
 * side stays platform-neutral; this is a view-layer concern like a titlebar
 * style). Used for the modifier glyph in shortcut labels: Windows/Linux show
 * "Ctrl+K", macOS shows "⌘K".
 */

import { en } from "../i18n/en";

export const isMac =
  typeof navigator !== "undefined" &&
  /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);

/** The platform-correct palette shortcut label (i18n-sourced). */
export const modShortcut = isMac ? en.shortcuts.paletteMac : en.shortcuts.palette;

/** Platform-correct modifier prefix for menu shortcut labels: "Ctrl+Z" on
 * Windows/Linux, "⌘Z" on macOS. Display only — bindings are global. */
export function modKey(key: string): string {
  return isMac ? `⌘${key}` : `Ctrl+${key}`;
}

/** Modifier names recognised by {@link modCombo}. */
const MODIFIER_NAMES = new Set(["ctrl", "alt", "shift"]);

/** Glyphs for multi-modifier labels on macOS. */
const MAC_GLYPH: Record<string, string> = { ctrl: "⌘", alt: "⌥", shift: "⇧" };

/** macOS ordering: ⇧ before ⌘ before ⌥ (matches the app's label convention). */
const MAC_RANK: Record<string, number> = { shift: 0, ctrl: 1, alt: 2 };

/** Capitalize a key name for display: "enter" -> "Enter", "f" -> "F". */
function cap(k: string): string {
  return k.charAt(0).toUpperCase() + k.slice(1);
}

/**
 * Platform-correct label for a multi-modifier shortcut. `keys` lists modifier
 * names ("ctrl"/"alt"/"shift") plus the final key, e.g. ["ctrl","alt","enter"]
 * → "Ctrl+Alt+Enter" on Windows/Linux and "⌘⌥Enter" on macOS;
 * ["ctrl","shift","F"] → "Ctrl+Shift+F" / "⇧⌘F". Display only — the actual
 * bindings are registered numerically in src/editor/shortcuts.ts.
 */
export function modCombo(keys: string[]): string {
  const normalized = keys.map((k) => k.toLowerCase());
  if (!isMac) return normalized.map(cap).join("+");
  const mods = normalized.filter((k) => MODIFIER_NAMES.has(k));
  const rest = normalized.filter((k) => !MODIFIER_NAMES.has(k));
  mods.sort((a, b) => (MAC_RANK[a] ?? 9) - (MAC_RANK[b] ?? 9));
  return [...mods.map((m) => MAC_GLYPH[m]), ...rest.map(cap)].join("");
}

/** Substitute `{shortcut}` placeholders in locale strings. */
export function withShortcut(text: string): string {
  return text.replace("{shortcut}", modShortcut);
}
