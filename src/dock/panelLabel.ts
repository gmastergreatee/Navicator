/**
 * Fix E (E3): the WebviewWindow label for a floated panel.
 *
 * Panel windows are created with this label (E4, src/dock/panelWindows.ts)
 * and every panel-targeted event (boot sync, per-store replication) resolves
 * through it — ONE place owns the mapping so the label can never drift between
 * the creator and the emitter. The sanitize set matches the capability
 * glob `panel-*` (src-tauri/capabilities/panel-window.json) and Tauri's
 * label charset: anything outside [a-zA-Z0-9_-] becomes an underscore.
 */
export function panelWindowLabel(panelId: string): string {
  return `panel-${panelId.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
}
