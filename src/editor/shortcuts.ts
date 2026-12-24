/**
 * Editor-scoped keyboard shortcuts (M3 Stage F).
 *
 * Registered on the Monaco instance itself via `addCommand`, so they only fire
 * while the editor has focus and die with it on dispose — no global listener,
 * no cross-talk between tabs. The numeric keybinding values were verified
 * against monaco-editor 0.58 (standaloneEnums.js + keyCodes.js +
 * keybindings.js): Enter=3, KeyF=36, KeyS=49, KeyW=53, F5=63;
 * CtrlCmd=2048, Alt=512, Shift=1024. No default Monaco binding exists for any
 * of these combos (checked — no conflicts; F5 is unbound in 0.58).
 *
 * Deliberately NOT registered here: Ctrl+/ (toggle comment) and Ctrl+F (find)
 * keep Monaco's own default bindings; the menu/palette reach the same
 * behaviour through src/editor/editCommands.ts.
 */

import type { editor } from "monaco-editor";

/** KeyMod.CtrlCmd — Cmd on macOS, Ctrl elsewhere. */
export const MOD_CTRL = 2048;
/** KeyMod.Alt. */
export const MOD_ALT = 512;
/** KeyMod.Shift. */
export const MOD_SHIFT = 1024;

const KEY_ENTER = 3;
const KEY_F = 36;
const KEY_S = 49;
const KEY_W = 53;
const KEY_F5 = 63;

/** Ctrl+Enter — smart run: selection wins, else statement-at-caret. */
export const KB_SMART_RUN = MOD_CTRL | KEY_ENTER; // 2051
/** F5 — SSMS-parity alias for smart run (selection wins, else script). */
export const KB_SMART_RUN_F5 = KEY_F5; // 63
/** Ctrl+Alt+Enter — run every batch in the active tab. */
export const KB_RUN_ALL = MOD_CTRL | MOD_ALT | KEY_ENTER; // 2563
/** Ctrl+S — save the active tab now. */
export const KB_SAVE = MOD_CTRL | KEY_S; // 2097
/** Ctrl+W — close the active tab. */
export const KB_CLOSE_TAB = MOD_CTRL | KEY_W; // 2101
/** Ctrl+Shift+F — format the whole document. */
export const KB_FORMAT_DOCUMENT = MOD_CTRL | MOD_SHIFT | KEY_F; // 3108

/** What each shortcut does — wired by EditorWorkspace to registry actions. */
export interface ShortcutHandlers {
  smartRun(): void;
  runAll(): void;
  save(): void;
  closeTab(): void;
  formatDocument(): void;
}

/**
 * Wire the editor-scoped commands onto `instance`. Call ONCE per instance
 * (SqlEditor's onReady fires exactly once); bindings live in the editor's own
 * keybinding service and are disposed with it.
 */
export function wireShortcuts(
  instance: editor.IStandaloneCodeEditor,
  handlers: ShortcutHandlers,
): void {
  instance.addCommand(KB_SMART_RUN, () => handlers.smartRun());
  instance.addCommand(KB_SMART_RUN_F5, () => handlers.smartRun());
  instance.addCommand(KB_RUN_ALL, () => handlers.runAll());
  instance.addCommand(KB_SAVE, () => handlers.save());
  instance.addCommand(KB_CLOSE_TAB, () => handlers.closeTab());
  instance.addCommand(KB_FORMAT_DOCUMENT, () => handlers.formatDocument());
}
