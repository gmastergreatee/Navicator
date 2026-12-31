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
 * behaviour through src/editor/editCommands.ts. R1.5 added Ctrl+M / Ctrl+L
 * (plan hotkeys) and R1.6 adds Ctrl+Alt+Z (client statistics) — verified
 * against monaco 0.58 keybindings: no default binding exists for 2048|43,
 * 2048|42 or 2560|56 (Ctrl+Alt+Z is free).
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
const KEY_L = 42;
const KEY_M = 43;
const KEY_Z = 56;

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
/** Ctrl+M — SSMS "Include Actual Execution Plan": request the plan (R1.5).
 *  v1 shows the estimated plan (actual capture lands with R2.2); both plan
 *  hotkeys delegate to the same registry action as the toolbar button. */
export const KB_INCLUDE_PLAN = MOD_CTRL | KEY_M; // 2091
/** Ctrl+L — SSMS "Display Estimated Execution Plan": request the plan (R1.5). */
export const KB_ESTIMATE_PLAN = MOD_CTRL | KEY_L; // 2090
/** Ctrl+Alt+Z — SSMS "Client Statistics": SET STATISTICS IO/TIME output for
 *  the script, rendered in the Messages pane (R1.6). */
export const KB_CLIENT_STATS = MOD_CTRL | MOD_ALT | KEY_Z; // 2616

/** What each shortcut does — wired by EditorWorkspace to registry actions. */
export interface ShortcutHandlers {
  smartRun(): void;
  runAll(): void;
  save(): void;
  closeTab(): void;
  formatDocument(): void;
  showPlan(): void;
  clientStats(): void;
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
  instance.addCommand(KB_INCLUDE_PLAN, () => handlers.showPlan());
  instance.addCommand(KB_ESTIMATE_PLAN, () => handlers.showPlan());
  instance.addCommand(KB_CLIENT_STATS, () => handlers.clientStats());
}
