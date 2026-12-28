/**
 * Theme engine side effects (docs/ui-design.md, "Implementation notes").
 *
 * Owns the DOM-facing part: applying resolved tokens as CSS custom
 * properties on `<html>`, the density attribute, font variables, and the
 * system color-scheme listener. Resolution itself is pure (`resolve.ts`).
 */

import type { TokenMap } from "./tokens";
import { cssVar } from "./tokens";
import type { VariantPref } from "./resolve";
import { effectiveVariant } from "./resolve";

export interface FontSettings {
  ui: string;
  editor: string;
  editorSize: number;
  lineHeight: number;
}

/** Monospace everywhere by default: the UI and the editor share ONE family
 *  stack (Cascadia Code ships with Windows 11/10 + Terminal, Consolas and
 *  JetBrains Mono are common fallbacks); the ONLY difference between UI and
 *  editor typography is the font size (editorSize). Users can change the
 *  family and size later in Settings > Theme > Fonts. */
export const DEFAULT_FONTS: FontSettings = {
  ui: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
  editor: "'Cascadia Code', 'JetBrains Mono', Consolas, monospace",
  editorSize: 13,
  lineHeight: 1.5,
};

/** Apply resolved tokens + fonts to `<html>`. Instant, no re-render flash. */
export function applyTokens(tokens: TokenMap, variant: "dark" | "light"): void {
  const root = document.documentElement;
  for (const [key, value] of Object.entries(tokens)) {
    root.style.setProperty(cssVar(key as keyof TokenMap), value);
  }
  root.style.colorScheme = variant;
}

/** Density is a data attribute; CSS adjusts chrome spacing from it. */
export function applyDensity(density: "compact" | "comfortable"): void {
  document.documentElement.dataset.density = density;
}

/**
 * Global motion level (docs/ui-design.md, "Motion"). A data attribute, same
 * pattern as density: App.css derives every transition/animation duration
 * and easing from `--nv-motion-*` variables that each level overrides, so
 * one switch scales (or zeroes) the entire motion system.
 */
export type MotionPref = "off" | "normal" | "extra" | "party";

export function applyMotion(motion: MotionPref): void {
  document.documentElement.dataset.motion = motion;
}

export function applyFonts(fonts: FontSettings): void {
  const root = document.documentElement.style;
  root.setProperty("--nv-font-ui", fonts.ui);
  root.setProperty("--nv-font-editor", fonts.editor);
  root.setProperty("--nv-editor-size", `${fonts.editorSize}px`);
  root.setProperty("--nv-line-height", String(fonts.lineHeight));
}

/**
 * Listen for the OS color-scheme preference (system-follow mode). Returns an
 * unsubscribe function.
 */
export function watchSystemDark(onChange: (prefersDark: boolean) => void): () => void {
  const mq = window.matchMedia("(prefers-color-scheme: dark)");
  const handler = (e: MediaQueryListEvent) => onChange(e.matches);
  mq.addEventListener("change", handler);
  return () => mq.removeEventListener("change", handler);
}

export function systemPrefersDark(): boolean {
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

/** Convenience: resolve the variant preference against the OS right now. */
export function currentVariant(pref: VariantPref): "dark" | "light" {
  return effectiveVariant(pref, systemPrefersDark());
}
