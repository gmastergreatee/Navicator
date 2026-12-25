/**
 * Registry-gated editor actions (M3 Stage F).
 *
 * Every function reads the active-editor registry (activeEditor.ts) and is a
 * silent no-op when no tab is mounted, so the menu bar, command palette and
 * keyboard shortcuts can all call the SAME functions without guarding. The
 * connection's database context comes from the app store; run state lives in
 * runs.ts (runScript guards against overlapping runs itself).
 */

import type { editor } from "monaco-editor";
import { store } from "../state/store";
import { getActiveEditor } from "./activeEditor";
import {
  copySelection,
  cutSelection,
  openFind,
  pasteFromClipboard,
  redoEdit,
  selectAllInEditor,
  toggleComment,
  undoEdit,
} from "./editCommands";
import { formatInstance } from "./formatScope";
import { runScript } from "./runs";
import { closeTab, saveNow, workspace } from "./workspace";

/** Database context for a connection (null = server default). */
function databaseFor(connectionId: string): string | null {
  const conn = store.getState().connections.find((c) => c.id === connectionId);
  return conn?.config.database ?? null;
}

/** Run `fn` against the registered instance; no-op when none is mounted. */
function withInstance(fn: (instance: editor.IStandaloneCodeEditor) => void): void {
  const active = getActiveEditor();
  if (active === null) return;
  fn(active.instance);
}

/** True when a non-empty selection exists on the registered editor. */
function hasSelection(instance: editor.IStandaloneCodeEditor): boolean {
  const selections = instance.getSelections();
  if (selections === null) return false;
  return selections.some(
    (s) => s.startLineNumber !== s.endLineNumber || s.startColumn !== s.endColumn,
  );
}

/**
 * Smart run (Ctrl+Enter / Tools ▸ Run query): a non-empty selection wins and
 * runs exactly the selected text (multiple cursors join with the model EOL);
 * otherwise the statement-at-caret runs — the caret line is sent as
 * `statementLine` and the backend executes only the batch whose recorded span
 * contains it (documented v1 fallback: no containment → run everything).
 */
export function runQuery(): void {
  const active = getActiveEditor();
  if (active === null) return;
  const instance = active.instance;
  const model = instance.getModel();
  if (model === null) return;

  if (hasSelection(instance)) {
    const selections = instance.getSelections() ?? [];
    const sql = selections
      .filter((s) => s.startLineNumber !== s.endLineNumber || s.startColumn !== s.endColumn)
      .map((s) => model.getValueInRange(s))
      .join(model.getEOL());
    void runScript(active.connectionId, sql, databaseFor(active.connectionId));
    return;
  }

  const pos = instance.getPosition();
  const statementLine = pos === null ? null : pos.lineNumber;
  void runScript(
    active.connectionId,
    model.getValue(),
    databaseFor(active.connectionId),
    statementLine,
  );
}

/** Run every batch in the active tab (Ctrl+Alt+Enter / Tools ▸ Run all). */
export function runAll(): void {
  const active = getActiveEditor();
  if (active === null) return;
  const model = active.instance.getModel();
  if (model === null) return;
  void runScript(active.connectionId, model.getValue(), databaseFor(active.connectionId));
}

/** Save the active tab now (Ctrl+S). */
export function saveActiveTab(): void {
  const active = getActiveEditor();
  if (active === null) return;
  void saveNow(active.tabId);
}

/** Close the active tab (Ctrl+W). A DIRTY tab asks first: the workspace
 *  listens for `nv-editor-close-request` and shows its inline confirm —
 *  callers outside the workspace (palette) get the same guard for free. */
export function closeActiveTab(): void {
  const active = getActiveEditor();
  if (active === null) return;
  const tab = workspace.getState().tabs[active.tabId];
  if (tab !== undefined && tab.dirty) {
    window.dispatchEvent(
      new CustomEvent("nv-editor-close-request", { detail: { tabId: active.tabId } }),
    );
    return;
  }
  void closeTab(active.tabId);
}

/** Format the current selection (menu/palette only — no shortcut by design). */
export function formatSelection(): void {
  withInstance((instance) => {
    formatInstance(instance, "selection");
  });
}

/** Format the whole document (Ctrl+Shift+F / menu / palette). */
export function formatDocument(): void {
  withInstance((instance) => {
    formatInstance(instance, "document");
  });
}

// --- edit operations (menu + palette; Monaco's own Ctrl+/ and Ctrl+F cover
//     the keyboard paths, these wrappers exist for the menu surface) ---------

export function undoActive(): void {
  withInstance(undoEdit);
}

export function redoActive(): void {
  withInstance(redoEdit);
}

export function cutActive(): void {
  withInstance(cutSelection);
}

export function copyActive(): void {
  withInstance(copySelection);
}

export function pasteActive(): void {
  withInstance((instance) => {
    void pasteFromClipboard(instance);
  });
}

export function selectAllActive(): void {
  withInstance(selectAllInEditor);
}

export function findActive(): void {
  withInstance(openFind);
}

export function toggleCommentActive(): void {
  withInstance(toggleComment);
}
