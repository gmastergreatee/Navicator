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
import { store, selectConnection } from "../state/store";
import { dockActivate, dockEnsure } from "../dock/dockStore";
import { PANEL_ID } from "../dock/layout";
import { en as t } from "../i18n/en";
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
import { saveDoc } from "./gridStore";
import { getCaptureStatistics } from "./captureToggle";
import { requestClientStats } from "./clientStatsStore";
import { requestPlan } from "./planStore";
import { runScript } from "./runs";
import { closeTab, isEditorTab, isGridTab, openDdlTab, saveNow, workspace } from "./workspace";
import type { EditorTabState } from "./workspace";
import type { Bookmark } from "./bookmarkStore";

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
    void runScript(
      active.connectionId,
      sql,
      databaseFor(active.connectionId),
      null,
      getCaptureStatistics(active.connectionId),
    );
    return;
  }

  const pos = instance.getPosition();
  const statementLine = pos === null ? null : pos.lineNumber;
  void runScript(
    active.connectionId,
    model.getValue(),
    databaseFor(active.connectionId),
    statementLine,
    getCaptureStatistics(active.connectionId),
  );
}

/** Run every batch in the active tab (Ctrl+Alt+Enter / Tools ▸ Run all). */
export function runAll(): void {
  const active = getActiveEditor();
  if (active === null) return;
  const model = active.instance.getModel();
  if (model === null) return;
  void runScript(
    active.connectionId,
    model.getValue(),
    databaseFor(active.connectionId),
    null,
    getCaptureStatistics(active.connectionId),
  );
}

/**
 * Audit #104/#148/#152: the Monaco registry only holds SQL-editor tabs — on a
 * grid tab `getActiveEditor()` is null and every registry-gated action was a
 * silent no-op (Ctrl+W closed nothing, Ctrl+S saved nothing, the whole Edit
 * menu rendered disabled). This resolver keeps the registry as the primary
 * source (it carries the live instance) and falls back to the workspace's
 * per-connection active tab, preferring the app's selected connection so
 * multi-connection setups resolve the tab the user is actually looking at.
 */
function resolveActiveTab(): EditorTabState | null {
  const active = getActiveEditor();
  if (active !== null) {
    const tab = workspace.getState().tabs[active.tabId];
    if (tab !== undefined) return tab;
  }
  const state = workspace.getState();
  const selected = store.getState().selectedConnectionId;
  if (selected !== null) {
    const selId = state.activeByConnection?.[selected];
    if (selId !== null && selId !== undefined) {
      const tab = state.tabs[selId];
      if (tab !== undefined) return tab;
    }
  }
  for (const activeId of Object.values(state.activeByConnection ?? {})) {
    if (activeId === null || activeId === undefined) continue;
    const tab = state.tabs[activeId];
    if (tab !== undefined) return tab;
  }
  return null;
}

/** Save the active tab now (Ctrl+S). Grid tabs have no Monaco document —
 *  their pending edit buffer commits through gridStore.saveDoc instead. */
export function saveActiveTab(): void {
  const tab = resolveActiveTab();
  if (tab === null) return;
  if (isGridTab(tab)) {
    void saveDoc(tab.connectionId, tab.nodeId, false);
    return;
  }
  void saveNow(tab.id);
}

/** Close the active tab (Ctrl+W). A DIRTY tab asks first: the workspace
 *  listens for `nv-editor-close-request` and shows its inline confirm —
 *  callers outside the workspace (palette) get the same guard for free.
 *  Grid tabs are ephemeral and never dirty, so they close directly. */
export function closeActiveTab(): void {
  const tab = resolveActiveTab();
  if (tab === null) return;
  if (tab.dirty) {
    window.dispatchEvent(
      new CustomEvent("nv-editor-close-request", { detail: { tabId: tab.id } }),
    );
    return;
  }
  void closeTab(tab.id);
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

/**
 * R1.5: the plan hotkeys (Ctrl+M "Include Actual Execution Plan", Ctrl+L
 * "Display Estimated Execution Plan") both call this — the same registry
 * action the toolbar button runs. v1 shows the estimated plan for both;
 * actual capture lands with R2.2. Grid tabs have no SQL to plan: no-op,
 * exactly like every other registry-gated action.
 */
export function showPlan(): void {
  const tab = resolveActiveTab();
  if (tab === null || !isEditorTab(tab)) return;
  const database = databaseFor(tab.connectionId);
  void requestPlan(tab.connectionId, tab.sqlText, database);
  dockEnsure(PANEL_ID.planViewer, "planViewer", t.menu.executionPlan);
  dockActivate(PANEL_ID.planViewer);
}

/**
 * R1.6: Ctrl+Alt+Z "Client Statistics" — the same registry action SSMS
 * exposes under Query. Runs the script under SET STATISTICS IO/TIME and
 * appends the server's counter lines to the Messages pane (no new panel,
 * exactly where SSMS prints them). Grid tabs have no SQL: no-op, like every
 * other registry-gated action.
 */
export function clientStats(): void {
  const tab = resolveActiveTab();
  if (tab === null || !isEditorTab(tab)) return;
  const database = databaseFor(tab.connectionId);
  void requestClientStats(tab.connectionId, tab.sqlText, database);
}

/**
 * R1.7: restore a bookmark — select its connection, open the saved text in a
 * new tab, then run it (SSMS restores by re-running; v1 reproduces the
 * result that way). Waits for the new tab's editor to take the active-editor
 * registry so the run targets the restored text, not the previous tab.
 */
export async function restoreBookmark(b: Bookmark): Promise<void> {
  selectConnection(b.connectionId);
  const tab = openDdlTab(b.connectionId, b.name, b.sqlText);
  for (let i = 0; i < 60; i += 1) {
    const reg = getActiveEditor();
    if (reg !== null && reg.tabId === tab.id) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  runQuery();
}

// --- edit operations (menu + palette; Monaco's own Ctrl+/ and Ctrl+F cover
//     the keyboard paths, these wrappers exist for the menu surface) ---------

export function undoActive(): void {
  // Audit #143: grid tabs have no Monaco document — route the undo through the
  // mounted grid (same window-event pattern as View > Go to Row / Filter).
  const tab = resolveActiveTab();
  if (tab !== null && isGridTab(tab)) {
    window.dispatchEvent(new CustomEvent("nv-grid-undo"));
    return;
  }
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
  // Audit #145: grid tabs have no Monaco document — route the paste through the
  // mounted grid (same window-event pattern as undoActive / nv-grid-undo).
  const tab = resolveActiveTab();
  if (tab !== null && isGridTab(tab)) {
    window.dispatchEvent(new CustomEvent("nv-grid-paste"));
    return;
  }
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
