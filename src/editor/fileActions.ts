/**
 * File > Open / Save file actions (SSMS parity).
 *
 * `openSqlFile` runs the native open dialog (SQL filter), reads the file
 * through the backend, and opens it in a new editor tab named after the file.
 * `saveSqlFile` writes the active editor tab's text to disk: to the tab's
 * remembered `filePath` when it has one, otherwise via a Save As dialog.
 * Fix #34: saving over a remembered path that already exists asks first via
 * the native confirm dialog (Save As never needs it — the OS dialog itself
 * warns about clobbering).
 * Failures land in the tab's `saveError` (surfaced on the tab bar) instead of
 * an unhandled rejection — the menu/palette callers are fire-and-forget.
 * Audit #119: open-read failures also alert (#61 channel) — there is no tab
 * yet to carry a saveError when the read itself fails.
 */

import { confirm, open, save } from "@tauri-apps/plugin-dialog";
import { fileExists, readTextFile, writeTextFile } from "../api";
import { getActiveEditor } from "./activeEditor";
import { isEditorTab, openFileTab, workspace } from "./workspace";
import { en as t } from "../i18n/en";

const SQL_FILTER = [{ name: "SQL", extensions: ["sql"] }];

/** Open a .sql file in a new tab on `connectionId`. No-op when the dialog is
 *  dismissed; a read failure alerts and creates no tab (audit #119). */
export async function openSqlFile(connectionId: string | null): Promise<void> {
  if (connectionId === null) return;
  let path: string | null;
  try {
    path = await open({ filters: SQL_FILTER });
  } catch (e) {
    console.warn("file open dialog failed", e);
    return;
  }
  if (typeof path !== "string") return; // dismissed
  try {
    const text = await readTextFile(path);
    openFileTab(connectionId, path, text);
  } catch (e) {
    // Audit #119: read failures were console-only — alert like the
    // update/delete flows (audit #61/#117 precedent) so the user knows
    // the chosen file never made it into a tab.
    console.warn(`file open failed: ${path}`, e);
    window.alert(t.menu.openFileFailed(path, describeError(e)));
  }
}

/** Normalize an unknown rejection to a user-readable message (#119). */
function describeError(e: unknown): string {
  return typeof e === "string" ? e : e instanceof Error ? e.message : String(e);
}

/** Save the active editor tab to a .sql file. Writes to the tab's remembered
 *  filePath when set; otherwise asks for a path via the Save dialog. The
 *  dialog's chosen path becomes the tab's filePath for next time. When the
 *  remembered path already exists, an overwrite confirm runs first (fix #34);
 *  declining leaves the file and tab untouched. */
export async function saveSqlFile(): Promise<void> {
  const reg = getActiveEditor();
  if (reg === null) return;
  const tab = workspace.getState().tabs[reg.tabId];
  if (!tab || !isEditorTab(tab)) return;
  let path = tab.filePath;
  if (path === null) {
    const suggested = tab.name.toLowerCase().endsWith(".sql") ? tab.name : `${tab.name}.sql`;
    let chosen: string | null;
    try {
      chosen = await save({ defaultPath: suggested });
    } catch (e) {
      console.warn("file save dialog failed", e);
      return;
    }
    if (typeof chosen !== "string") return; // dismissed
    path = chosen;
  } else {
    // Fix #34: remembered path — confirm before clobbering an existing file.
    // A failed existence check is not fatal: fall through and save (the OS
    // write itself will surface real errors via saveError).
    try {
      if (await fileExists(path) && !(await confirm(t.menu.overwriteConfirm))) return;
    } catch (e) {
      console.warn("overwrite check failed", e);
    }
  }
  try {
    await writeTextFile(path, tab.sqlText);
    workspace.patchTab(tab.id, { filePath: path, saveError: null });
  } catch (e) {
    workspace.patchTab(tab.id, {
      saveError: e instanceof Error ? e.message : String(e),
    });
  }
}
