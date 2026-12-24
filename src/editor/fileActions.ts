/**
 * File > Open / Save file actions (SSMS parity).
 *
 * `openSqlFile` runs the native open dialog (SQL filter), reads the file
 * through the backend, and opens it in a new editor tab named after the file.
 * `saveSqlFile` writes the active editor tab's text to disk: to the tab's
 * remembered `filePath` when it has one, otherwise via a Save As dialog.
 * Failures land in the tab's `saveError` (surfaced on the tab bar) instead of
 * an unhandled rejection — the menu/palette callers are fire-and-forget.
 */

import { open, save } from "@tauri-apps/plugin-dialog";
import { readTextFile, writeTextFile } from "../api";
import { getActiveEditor } from "./activeEditor";
import { isEditorTab, openFileTab, workspace } from "./workspace";

const SQL_FILTER = [{ name: "SQL", extensions: ["sql"] }];

/** Open a .sql file in a new tab on `connectionId`. No-op when the dialog is
 *  dismissed; a read failure is logged (no tab is created for a failed read). */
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
    console.warn(`file open failed: ${path}`, e);
  }
}

/** Save the active editor tab to a .sql file. Writes to the tab's remembered
 *  filePath when set; otherwise asks for a path via the Save dialog. The
 *  dialog's chosen path becomes the tab's filePath for next time. */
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
