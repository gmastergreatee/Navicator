/**
 * Editor workspace (M3 Stage C4, extended M4 Stage C): per-connection tabs —
 * SQL editors AND CRUD grid tabs in one tab bar.
 *
 * Tab bar + one pane for the active tab: an editor tab renders Monaco, a grid
 * tab renders CrudGrid (which owns its own document store). All state lives in
 * the pure workspace store (workspace.ts) — this component only renders it and
 * wires Monaco's view-state events into autosave persistence, so switching tabs
 * or reopening the window restores text, cursor, selection and scroll exactly
 * (docs/ui-design.md "Editor core" → Persistence). Grid tabs are ephemeral;
 * their document state in gridStore.ts survives tab close/reopen.
 *
 * The editor instance is keyed by tab id: each tab gets its own Monaco model
 * lifecycle, and the persisted contract (text + view state) is what survives.
 */

import { useEffect, useRef, useState } from "react";
import type { editor } from "monaco-editor";
import type { ConnectionSummary } from "../api";
import { en as t } from "../i18n/en";
import { currentVariant } from "../theme/engine";
import { useApp } from "../state/store";
import SqlEditor from "./SqlEditor";
import CrudGrid from "./CrudGrid";
import ResultsPane, { hasRunContent } from "./ResultsPane";
import { setSchemaContext } from "./completion";
import { cancelRun, formatDuration, runScript, runStateFor, useRuns } from "./runs";
import { clearActiveEditor, setActiveEditor } from "./activeEditor";
import { wireShortcuts } from "./shortcuts";
import { closeActiveTab, formatDocument, runAll, runQuery, saveActiveTab } from "./actions";
import {
  closeTab,
  flushAll,
  isEditorTab,
  isGridTab,
  loadTabs,
  newTab,
  selectTab,
  setViewState,
  setText,
  tabsFor,
  useEditorWorkspace,
  workspace,
  type EditorTabState,
} from "./workspace";
import { Icon, kindIcon, type IconName } from "../components/icons";
import SplitHandle from "../components/SplitHandle";
import { clampSplitHeight, loadResultsH, saveResultsH } from "../util/split";

/** Per-kind tab glyph: grid tabs carry the table/view icon of their node (the
 * first id segment is the literal kind); editor tabs get a code glyph. */
function tabIconKind(tab: EditorTabState): IconName {
  if (isGridTab(tab)) return kindIcon(tab.nodeId.split(":")[0]);
  return "code";
}

/** Restore persisted view state and keep it recorded for autosave. */
function wireView(instance: editor.IStandaloneCodeEditor, id: string): void {
  const tab = workspace.getState().tabs[id];
  if (!tab || !isEditorTab(tab)) return; // grid tabs carry no view state
  if (tab.cursor) {
    instance.setPosition({ lineNumber: tab.cursor.line, column: tab.cursor.col });
  }
  if (tab.selection) {
    instance.setSelection({
      startLineNumber: tab.selection.start_line,
      startColumn: tab.selection.start_col,
      endLineNumber: tab.selection.end_line,
      endColumn: tab.selection.end_col,
    });
  }
  if (tab.scrollTop !== null && tab.scrollTop !== undefined) {
    instance.setScrollTop(tab.scrollTop);
  }

  instance.onDidChangeCursorPosition((e) => {
    setViewState(id, { cursor: { line: e.position.lineNumber, col: e.position.column } });
  });
  instance.onDidChangeCursorSelection((e) => {
    setViewState(id, {
      selection: {
        start_line: e.selection.startLineNumber,
        start_col: e.selection.startColumn,
        end_line: e.selection.endLineNumber,
        end_col: e.selection.endColumn,
      },
    });
  });
  instance.onDidScrollChange((e) => {
    setViewState(id, { scrollTop: e.scrollTop });
  });
}

/** Live progress readout for the run button area (Navicat-style). */
function progressText(rs: ReturnType<typeof runStateFor>): string {
  if (rs.progress !== null) {
    const batch = t.editor.runningBatch
      .replace("{a}", String(rs.progress.batchIndex + 1))
      .replace("{b}", String(rs.progress.batchCount));
    return `${batch} · ${formatDuration(rs.progress.elapsedMs)}`;
  }
  return t.editor.running;
}

export default function EditorWorkspace({ connection }: { connection: ConnectionSummary }) {
  const ws = useEditorWorkspace();
  useRuns(); // subscribe to run progress/outcomes
  const app = useApp();
  const dark = currentVariant(app.settings.theme.variant) === "dark";

  // Load persisted tabs whenever the selected connection changes.
  useEffect(() => {
    void loadTabs(connection.id);
  }, [connection.id]);

  // Autocomplete context (Stage E): schema metadata is cached per
  // connection+database; switching either creates a fresh cache key.
  useEffect(() => {
    setSchemaContext(connection.id, connection.config.database ?? null);
  }, [connection.id, connection.config.database]);

  // Flush pending autosaves on window close and workspace unmount so tabs
  // restore exactly (beforeunload cannot await — best-effort by design).
  useEffect(() => {
    const onUnload = (): void => {
      void flushAll();
    };
    window.addEventListener("beforeunload", onUnload);
    return () => {
      window.removeEventListener("beforeunload", onUnload);
      void flushAll();
    };
  }, []);

  const tabs = tabsFor(connection.id);
  const activeId = ws.activeByConnection[connection.id] ?? null;
  const active = activeId !== null ? (ws.tabs[activeId] ?? null) : null;

  // G-xx: closing a DIRTY editor tab asks first (two-step inline confirm, the
  // HistoryPanel "Clear all" pattern) — edits are otherwise lost silently.
  // Non-dirty tabs close immediately, exactly as before. closeActiveTab (all
  // external callers: palette, Ctrl+W) routes dirty tabs here via the
  // nv-editor-close-request event.
  const [confirmCloseId, setConfirmCloseId] = useState<string | null>(null);
  useEffect(() => {
    function onRequest(e: Event): void {
      const detail = (e as CustomEvent<{ tabId: string }>).detail;
      if (detail && ws.tabs[detail.tabId] !== undefined) setConfirmCloseId(detail.tabId);
    }
    window.addEventListener("nv-editor-close-request", onRequest);
    return () => window.removeEventListener("nv-editor-close-request", onRequest);
  }, [ws.tabs]);
  const requestCloseTab = (tab: EditorTabState): void => {
    if (tab.dirty) setConfirmCloseId(tab.id);
    else void closeTab(tab.id);
  };

  // M3 Stage F registry hub: the menu bar, command palette and editor-scoped
  // shortcuts live OUTSIDE this component; they reach the active instance via
  // activeEditor.ts. Cleanup is identity-guarded — a stale cleanup can never
  // wipe a newer registration (React effect ordering + StrictMode safe).
  const registeredRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  useEffect(() => {
    return () => {
      clearActiveEditor(registeredRef.current ?? undefined);
      registeredRef.current = null;
    };
  }, [active?.id, connection.id]);

  const loading = ws.loading[connection.id] === true;
  const loadError = ws.loadError[connection.id] ?? null;
  const rs = runStateFor(connection.id);
  const canRun = active !== null && isEditorTab(active) && active.sqlText.trim().length > 0 && !rs.running;
  // Grid tabs own their pane entirely — the results pane belongs to editor runs.
  const gridActive = active !== null && isGridTab(active);

  // I-3: results split — drag-resized pane height, persisted like grid column
  // widths; null = natural flex sizing. Saved only after an actual change.
  const resultsVisible = hasRunContent(connection.id) && !gridActive;
  const [resultsH, setResultsH] = useState<number | null>(() => loadResultsH());
  const resultsDirty = useRef(false);
  useEffect(() => {
    if (!resultsDirty.current) return;
    saveResultsH(resultsH);
  }, [resultsH]);

  /** Split drag: anchor on the persisted height, else the pane's measured
   *  height at pointer-down (SplitHandle reports it), then apply the delta. */
  const onSplitResize = (deltaPx: number, startPx: number): void => {
    setResultsH((prev) => clampSplitHeight((prev ?? startPx) + deltaPx));
    resultsDirty.current = true;
  };

  return (
    <div className="nv-editor-workspace">
      {/* Controls row: the tab bar scrolls horizontally on its own so Run/
          Cancel never hide behind overflowing tabs. */}
      <div className="nv-editor-controls">
      <div className="nv-tab-bar" role="tablist" aria-label={t.editor.newTab}>
        {tabs.map((tab) => (
          <div
            key={tab.id}
            role="tab"
            aria-selected={tab.id === activeId}
            className={`nv-editor-tab${tab.id === activeId ? " active" : ""}`}
            onClick={() => selectTab(tab.id)}
          >
            <span className="nv-tab-icon">
              <Icon name={tabIconKind(tab)} size={14} />
            </span>
            <span className="nv-tab-name">{tab.name}</span>
            {tab.dirty && (
              <span
                className="nv-unsaved-dot"
                title={t.editor.unsaved}
                aria-label={t.editor.unsaved}
              />
            )}
            {tab.saveError !== null && (
              <span className="nv-tab-save-error" title={`${t.editor.saveError}: ${tab.saveError}`}>
                !
              </span>
            )}
            {confirmCloseId === tab.id ? (
              <span className="nv-tab-confirm">
                <button
                  type="button"
                  className="nv-btn danger sm"
                  title={t.editor.closeConfirm}
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfirmCloseId(null);
                    void closeTab(tab.id);
                  }}
                >
                  {t.editor.closeConfirm}
                </button>
                <button
                  type="button"
                  className="nv-btn sm"
                  onClick={(e) => {
                    e.stopPropagation();
                    setConfirmCloseId(null);
                  }}
                >
                  {t.editor.closeKeep}
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="nv-tab-close"
                title={t.editor.closeTab}
                aria-label={`${t.editor.closeTab}: ${tab.name}`}
                onClick={(e) => {
                  e.stopPropagation();
                  requestCloseTab(tab);
                }}
              >
                <Icon name="x" />
              </button>
            )}
          </div>
        ))}
        <button
          type="button"
          className="nv-new-tab-btn nv-icon-btn"
          title={t.editor.newTab}
          aria-label={t.editor.newTab}
          onClick={() => newTab(connection.id)}
        >
          <Icon name="plus" />
        </button>
      </div>
        <div className="nv-editor-actions">
          {rs.running ? (
            <>
              <span className="nv-run-progress" role="status">
                {progressText(rs)}
              </span>
              <button
                type="button"
                className="nv-icon-btn nv-cancel-btn"
                title={t.editor.cancel}
                aria-label={t.editor.cancel}
                onClick={() => void cancelRun(connection.id)}
              >
                <Icon name="square" />
              </button>
            </>
          ) : (
            <button
              type="button"
              className="nv-icon-btn nv-run-btn"
              title={t.editor.run}
              aria-label={t.editor.run}
              disabled={!canRun}
              onClick={() => {
                if (active === null || !isEditorTab(active)) return;
                void runScript(connection.id, active.sqlText, connection.config.database ?? null);
              }}
            >
              <Icon name="play" />
            </button>
          )}
        </div>
      </div>

      {loading && <div className="nv-editor-note">{t.editor.loadingTabs}</div>}
      {loadError !== null && (
        <div className="nv-load-error">
          <Icon name="alert" /> {loadError}
        </div>
      )}

      {active !== null && isEditorTab(active) ? (
        <SqlEditor
          key={active.id}
          value={active.sqlText}
          dark={dark}
          onChange={(v) => setText(active.id, v)}
          onReady={(instance) => {
            wireView(instance, active.id);
            // Registry hub: expose the instance to menu/palette/shortcuts and
            // bind the five editor-scoped commands (once per instance).
            registeredRef.current = instance;
            setActiveEditor(instance, connection.id, active.id);
            wireShortcuts(instance, {
              smartRun: runQuery,
              runAll: runAll,
              save: saveActiveTab,
              closeTab: closeActiveTab,
              formatDocument: formatDocument,
            });
          }}
        />
      ) : active !== null && isGridTab(active) ? (
        <CrudGrid connectionId={connection.id} nodeId={active.nodeId} />
      ) : !loading && tabs.length === 0 ? (
        <div className="nv-editor-empty">
          <h2>{t.editor.emptyTitle}</h2>
          <p>{t.editor.emptyHint}</p>
          <button type="button" onClick={() => newTab(connection.id)}>
            {t.editor.newTab}
          </button>
        </div>
      ) : null}

      {resultsVisible && (
        <>
          <SplitHandle
            label={t.editor.resizeResults}
            onResize={onSplitResize}
            onReset={() => {
              setResultsH(null);
              resultsDirty.current = true;
            }}
          />
          <ResultsPane connection={connection} heightPx={resultsH} />
        </>
      )}
    </div>
  );
}
