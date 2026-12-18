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

/** Substitute `{shortcut}` placeholders in locale strings. */
export function withShortcut(text: string): string {
  return text.replace("{shortcut}", modShortcut);
}