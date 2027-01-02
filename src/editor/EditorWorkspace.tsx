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
import MultiServerDialog from "./MultiServerDialog";
import MultiServerResults from "./MultiServerResults";
import { runMultiServer, useMultiServer } from "./multi";
import { setSchemaContext } from "./completion";
import { cancelRun, formatDuration, runScript, runStateFor, useRuns } from "./runs";
import { getCaptureStatistics } from "./captureToggle";
import { useClientStats } from "./clientStatsStore";
import { bookmarkStore } from "./bookmarkStore";
import { requestPlan } from "./planStore";
import { dockActivate, dockEnsure } from "../dock/dockStore";
import { PANEL_ID } from "../dock/layout";
import { clearActiveEditor, setActiveEditor } from "./activeEditor";
import { wireShortcuts } from "./shortcuts";
import { closeActiveTab, clientStats, formatDocument, runAll, runQuery, saveActiveTab, showPlan } from "./actions";
import {
  closeTab,
  flushAll,
  isEditorTab,
  isGridTab,
  loadTabs,
  newTab,
  renameTab,
  selectTab,
  selectTabInPanel,
  setGridTabDirty,
  setViewState,
  setText,
  tabsFor,
  useEditorWorkspace,
  workspace,
  type EditorTabState,
  type SqlTabState,
} from "./workspace";
import { docKey, hasPendingChanges, useGridStore } from "./gridStore";
import { applyTabOrder, loadTabOrder, moveBefore, saveTabOrder } from "./tabOrder";
import { scrollTabIntoView, useWheelHorizontalScroll } from "../util/wheelScroll";
import { confirm as dialogConfirm } from "@tauri-apps/plugin-dialog";
import ContextMenu from "../components/ContextMenu";
import { Icon, kindIcon, type IconName } from "../components/icons";
import SplitHandle from "../components/SplitHandle";
import { clampSplitHeight, loadResultsH, saveResultsH, workspaceMaxSplitH } from "../util/split";
import { createFrameScheduler } from "../util/perf";

/** Per-kind tab glyph: grid tabs carry the table/view icon of their node (the
 * first id segment is the literal kind); editor tabs get a code glyph. */
function tabIconKind(tab: EditorTabState): IconName {
  if (isGridTab(tab)) return kindIcon(tab.nodeId.split(":")[0]);
  return "code";
}

/** Per-(dock-panel, workspace-tab) view state overlay. The workspace tab
 *  record is ONE shared document-state row per connection, so without this
 *  overlay every panel/tab switch converges onto the last written shared
 *  cursor/scroll (#192 follow-up: "what is the use of tabs if the views do
 *  not change?"). Each panel keeps its own view per tab for the session; the
 *  shared tab record still autosaves so a restart restores something sane. */
type PanelView = Partial<Pick<SqlTabState, "cursor" | "selection" | "scrollTop">>;
const panelViewStates = new Map<string, PanelView>();

/** Restore persisted view state and keep it recorded for autosave. When the
 *  (panel, tab) pair has its own overlay entry, that wins over the shared
 *  tab record. SqlEditor is keyed by tab id, so wireView re-runs on every
 *  workspace-tab switch — the overlay is what keeps each pair's view stable. */
function wireView(
  instance: editor.IStandaloneCodeEditor,
  id: string,
  panelId?: string,
): void {
  const tab = workspace.getState().tabs[id];
  if (!tab || !isEditorTab(tab)) return; // grid tabs carry no view state
  const overlayKey = panelId !== undefined ? `${panelId}|${id}` : undefined;
  const overlay = overlayKey !== undefined ? panelViewStates.get(overlayKey) : undefined;
  const cursor = overlay?.cursor !== undefined ? overlay.cursor : tab.cursor;
  const selection = overlay?.selection !== undefined ? overlay.selection : tab.selection;
  const scrollTop = overlay?.scrollTop !== undefined ? overlay.scrollTop : tab.scrollTop;
  if (cursor) {
    instance.setPosition({ lineNumber: cursor.line, column: cursor.col });
  }
  if (selection) {
    instance.setSelection({
      startLineNumber: selection.start_line,
      startColumn: selection.start_col,
      endLineNumber: selection.end_line,
      endColumn: selection.end_col,
    });
  }
  if (scrollTop !== null && scrollTop !== undefined) {
    instance.setScrollTop(scrollTop);
  }
  const remember = (patch: PanelView): void => {
    if (overlayKey === undefined) return;
    panelViewStates.set(overlayKey, { ...panelViewStates.get(overlayKey), ...patch });
  };

  instance.onDidChangeCursorPosition((e) => {
    const view = { cursor: { line: e.position.lineNumber, col: e.position.column } };
    setViewState(id, view);
    remember(view);
  });
  instance.onDidChangeCursorSelection((e) => {
    const view = {
      selection: {
        start_line: e.selection.startLineNumber,
        start_col: e.selection.startColumn,
        end_line: e.selection.endLineNumber,
        end_col: e.selection.endColumn,
      },
    };
    setViewState(id, view);
    remember(view);
  });
  // Perf pass §3/§5: Monaco fires onDidScrollChange per scroll tick — several
  // per frame with smooth wheel/touchpad scrolling. Each tick used to patch the
  // shared tab record, re-rendering every tab-state subscriber inside the
  // scroll frame (editor-scroll jank). Coalesce the persisted write into ONE
  // frame, latest-wins; the per-panel overlay stays synchronous (O(1) map
  // write) so an immediate tab switch still restores the exact scroll.
  const scrollFrames = createFrameScheduler();
  let pendingScrollTop: number | null = null;
  instance.onDidScrollChange((e) => {
    remember({ scrollTop: e.scrollTop });
    pendingScrollTop = e.scrollTop;
    scrollFrames.schedule(() => {
      const top = pendingScrollTop;
      pendingScrollTop = null;
      if (top !== null) setViewState(id, { scrollTop: top });
    });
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

export default function EditorWorkspace({
  connection,
  panelId,
}: {
  connection: ConnectionSummary;
  /** Dock panel hosting this workspace — keys the per-panel view-state
   *  overlay so mirrored/tabbbed panels keep independent views. */
  panelId?: string;
}) {
  const ws = useEditorWorkspace();
  useRuns(); // subscribe to run progress/outcomes
  useClientStats(); // subscribe to R1.6 client stats (hasRunContent gate)
  const app = useApp();
  const dark = currentVariant(app.settings.theme.variant) === "dark";

  // Load persisted tabs whenever the selected connection changes.
  useEffect(() => {
    void loadTabs(connection.id);
  }, [connection.id]);

  // Audit #112: grid tabs mirror their document's pending state (edits,
  // inserts, deletes) into tab.dirty, so the unsaved dot and the dirty-close
  // confirm behave exactly as on code tabs. Grid saves bypass the workspace
  // autosave chain, so this one-way sync is the only bridge; setGridTabDirty
  // is a no-op when the flag already matches, so it cannot loop.
  const gridDocs = useGridStore().docs;
  useEffect(() => {
    for (const tab of Object.values(ws.tabs)) {
      if (!isGridTab(tab)) continue;
      const doc = gridDocs[docKey(tab.connectionId, tab.nodeId)];
      setGridTabDirty(tab.id, doc !== undefined && doc.meta !== null && hasPendingChanges(doc));
    }
  }, [gridDocs, ws.tabs]);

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
  // Fix H: per-panel selection. Two editor panels on the same connection keep
  // independent tabs — this panel's own click (selectTabInPanel) wins; a
  // missing entry, a dead tab, or a tab from another connection falls back to
  // the connection-level active tab (external opens, close fallbacks).
  const externalId = ws.activeByConnection[connection.id] ?? null;
  const panelSel = panelId !== undefined ? (ws.activeByPanel?.[panelId] ?? null) : null;
  const activeId =
    panelSel !== null && ws.tabs[panelSel]?.connectionId === connection.id
      ? panelSel
      : externalId;
  const active = activeId !== null ? (ws.tabs[activeId] ?? null) : null;
  /** Panel-aware tab selection (click / arrow keys / context menu). */
  const select = (id: string): void => {
    if (panelId !== undefined) selectTabInPanel(panelId, id);
    else selectTab(id);
  };
  // Fix H: a panel that has no override of its own CLAIMS the currently
  // active tab, so a later click in the other panel can never drag it along
  // through the shared activeByConnection fallback. External activations
  // (new/open/select/close) clear the connection's overrides first, so this
  // re-claims for everyone — the externally chosen tab still surfaces in all
  // panels, exactly like the old mirror behavior.
  useEffect(() => {
    if (panelId === undefined || activeId === null) return;
    if (ws.activeByPanel?.[panelId] === undefined) selectTabInPanel(panelId, activeId);
  }, [panelId, activeId, ws.activeByPanel]);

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

  // Audit #93: "Close all tabs" — every tab closes at once. When any tab is
  // dirty the per-tab inline confirm would be N prompts, so a single
  // destructive-action confirm (the menu-bar pattern) covers the batch; the
  // all-clean path closes immediately without asking.
  // Audit #134: every await is guarded — a failing confirm aborts the batch
  // with the reason shown inline, and a failing per-tab close no longer
  // aborts the remaining tabs nor escapes as an unhandled rejection.
  const [closeError, setCloseError] = useState<string | null>(null);
  const closeAllTabs = (): void => {
    const all = Object.values(ws.tabs);
    if (all.length === 0) return;
    const dirtyCount = all.filter((tab) => tab.dirty).length;
    void (async () => {
      setCloseError(null);
      if (dirtyCount > 0) {
        const msg =
          dirtyCount === 1
            ? t.editor.closeAllConfirmOne
            : t.editor.closeAllConfirm.replace("{n}", String(dirtyCount));
        try {
          if (!(await dialogConfirm(msg))) return;
        } catch (e) {
          setCloseError(e instanceof Error ? e.message : String(e));
          return;
        }
      }
      setTabMenu(null);
      let firstError: string | null = null;
      for (const id of Object.keys(ws.tabs)) {
        try {
          await closeTab(id);
        } catch (e) {
          if (firstError === null) firstError = e instanceof Error ? e.message : String(e);
        }
      }
      if (firstError !== null) setCloseError(firstError);
    })();
  };

  // Fix #31: drag-to-reorder. The user-chosen order persists through the pure
  // localStorage tabOrder module; ids never seen before (new tabs) keep their
  // relative order after the known ones, so persistence can never lose a tab.
  const [tabOrder, setTabOrder] = useState<string[]>(() => loadTabOrder());
  const dragIdRef = useRef<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const orderedTabs = applyTabOrder(tabs, tabOrder);

  // Post-v1 dock pass: the wheel scrolls the query tab bar horizontally when it
  // overflows, and the active tab is scrolled into view on every selection
  // change so the tab the user works on is always visible.
  const tabBarRef = useRef<HTMLDivElement>(null);
  useWheelHorizontalScroll(tabBarRef, app.settings.wheelScrollTabs, app.settings.wheelScrollInvert);
  useEffect(() => {
    const bar = tabBarRef.current;
    if (bar === null || activeId === null) return;
    const tab = bar.querySelector<HTMLElement>(`[data-tab-id="${activeId}"]`);
    if (tab !== null) scrollTabIntoView(bar, tab);
  }, [activeId]);

  // Fix #25: inline tab rename (double-click the name, or the right-click menu).
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const commitRename = (id: string, raw: string): void => {
    setRenamingId(null);
    const name = raw.trim();
    if (name !== "") renameTab(id, name);
  };

  // Fix #36: right-click menu on tabs (rename / close).
  const [tabMenu, setTabMenu] = useState<{ tabId: string; x: number; y: number } | null>(null);
  // R1.7: "Save Query Bookmark…" prompt — names the tab captured at open time.
  const [bookmarkPromptId, setBookmarkPromptId] = useState<string | null>(null);
  const [bookmarkName, setBookmarkName] = useState("");

  // R3.4: multi-server query dialog visibility.
  const [multiDialogOpen, setMultiDialogOpen] = useState(false);
  const multiState = useMultiServer();

  // R1.7: the palette's "Save Query Bookmark…" dispatches this event — the
  // prompt lives here because it names a live tab (same window-event pattern
  // as the grid jump-to-row / filter entries).
  useEffect(() => {
    const onSave = (): void => {
      if (activeId === null) return;
      setBookmarkName("");
      setBookmarkPromptId(activeId);
    };
    window.addEventListener("nv-save-bookmark", onSave);
    return () => window.removeEventListener("nv-save-bookmark", onSave);
  }, [activeId]);

  /** Persist the prompted name against the captured tab; empty names no-op. */
  const commitBookmark = (tabId: string): void => {
    const tab = ws.tabs[tabId];
    if (tab !== undefined && isEditorTab(tab)) {
      void bookmarkStore.save(bookmarkName, tab.sqlText, tab.connectionId);
    }
    setBookmarkPromptId(null);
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
  // R3.4: multi-server run needs a non-empty editor script and no run in flight.
  const canMulti = active !== null && isEditorTab(active) && active.sqlText.trim().length > 0;
  // Grid tabs own their pane entirely — the results pane belongs to editor runs.
  const gridActive = active !== null && isGridTab(active);

  // I-3: results split — drag-resized pane height, persisted like grid column
  // widths; null = natural flex sizing. Saved only after an actual change.
  const resultsVisible = hasRunContent(connection.id) && !gridActive;
  const [resultsH, setResultsH] = useState<number | null>(() => loadResultsH());
  const resultsDirty = useRef(false);
  const workspaceRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!resultsDirty.current) return;
    saveResultsH(resultsH);
  }, [resultsH]);

  /** The pane may never consume the whole workspace: clamp against the live
   *  workspace height (0/unmeasurable — jsdom — disables the tightened bound).
   *  A persisted height from a larger window is normalized on mount. */
  const workspaceMax = (): number | undefined => {
    const h = workspaceRef.current?.clientHeight ?? 0;
    return h > 0 ? workspaceMaxSplitH(h) : undefined;
  };
  useEffect(() => {
    const max = workspaceMax();
    if (max === undefined) return;
    // External-system sync: a height persisted by a LARGER window can
    // overflow this one; normalize once on mount against the live workspace.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setResultsH((prev) => (prev !== null && prev > max ? max : prev));
  }, []);

  /** Split drag: anchor on the persisted height, else the pane's measured
   *  height at pointer-down (SplitHandle reports it), then apply the delta. */
  const onSplitResize = (deltaPx: number, startPx: number): void => {
    // Delta is boundary movement (positive = down); the pane sits below the
    // boundary, so downward movement SHRINKS it.
    setResultsH((prev) => clampSplitHeight((prev ?? startPx) - deltaPx, workspaceMax()));
    resultsDirty.current = true;
  };

  return (
    <div className="nv-editor-workspace" ref={workspaceRef}>
      {/* Controls row: the tab bar scrolls horizontally on its own so Run/
          Cancel never hide behind overflowing tabs. */}
      <div className="nv-editor-controls">
      <div className="nv-tab-bar" role="tablist" aria-label={t.editor.newTab} ref={tabBarRef}>
        {orderedTabs.map((tab) => (
          <div
            key={tab.id}
            role="tab"
            aria-selected={tab.id === activeId}
            // Audit #44: roving tabindex — the selected tab is the single tab
            // stop, so keyboard focus can land on a tab and F2 renames it
            // (arrow-key navigation arrives with #49).
            tabIndex={tab.id === activeId ? 0 : -1}
            data-tab-id={tab.id}
            onKeyDown={(e) => {
              if (e.key === "F2") {
                e.preventDefault();
                setRenamingId(tab.id);
                return;
              }
              // Audit #49: ARIA tablist pattern — ArrowLeft/Right move focus
              // to the neighbouring tab and activate it (wrap at both ends).
              if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
                e.preventDefault();
                if (orderedTabs.length < 2) return;
                const idx = orderedTabs.findIndex((tb) => tb.id === tab.id);
                const dir = e.key === "ArrowRight" ? 1 : -1;
                const next = orderedTabs[(idx + dir + orderedTabs.length) % orderedTabs.length];
                select(next.id);
                // The keyed element survives the re-render, so focus lands
                // on it directly; the roving tabindex follows the selection.
                e.currentTarget
                  .parentElement?.querySelector<HTMLElement>(
                    `[data-tab-id="${next.id}"]`,
                  )
                  ?.focus();
              }
            }}
            className={`nv-editor-tab${tab.id === activeId ? " active" : ""}${
              dragOverId === tab.id ? " nv-tab-drag-over" : ""
            }`}
            draggable={renamingId !== tab.id}
            onClick={() => select(tab.id)}
            // Fix #31: HTML5 drag-reorder — the drop target receives the
            // dragged tab immediately before it; the order persists.
            onDragStart={(e) => {
              dragIdRef.current = tab.id;
              if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
            }}
            onDragOver={(e) => {
              if (dragIdRef.current === null) return;
              e.preventDefault();
              setDragOverId(tab.id);
            }}
            onDrop={(e) => {
              e.preventDefault();
              const dragId = dragIdRef.current;
              dragIdRef.current = null;
              setDragOverId(null);
              if (dragId === null || dragId === tab.id) return;
              const order = moveBefore(
                orderedTabs.map((tb) => tb.id),
                dragId,
                tab.id,
              );
              saveTabOrder(order);
              setTabOrder(order);
            }}
            // Fix #32: middle-click closes the tab — dirty tabs route through
            // the same inline confirm as the close button.
            onMouseDown={(e) => {
              if (e.button === 1) e.preventDefault(); // suppress autoscroll
            }}
            onAuxClick={(e) => {
              if (e.button !== 1) return;
              e.preventDefault();
              requestCloseTab(tab);
            }}
            // Fix #36: right-click selects the tab and opens its menu.
            onContextMenu={(e) => {
              e.preventDefault();
              select(tab.id);
              setTabMenu({ tabId: tab.id, x: e.clientX, y: e.clientY });
            }}
          >
            <span className="nv-tab-icon">
              <Icon name={tabIconKind(tab)} size={14} />
            </span>
            {renamingId === tab.id ? (
              // Fix #25: inline rename — Enter commits, Escape cancels, blur
              // commits (the inline-confirm pattern used across this app).
              <input
                className="nv-tab-rename"
                defaultValue={tab.name}
                autoFocus
                aria-label={t.editor.renameTab}
                onClick={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") commitRename(tab.id, e.currentTarget.value);
                  else if (e.key === "Escape") setRenamingId(null);
                }}
                onBlur={(e) => commitRename(tab.id, e.currentTarget.value)}
              />
            ) : (
              <span
                className="nv-tab-name"
                title={tab.name}
                onDoubleClick={() => setRenamingId(tab.id)}
              >
                {tab.name}
              </span>
            )}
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
          {/* R3.4: multi-server query — fan the script out to a chosen set of
              saved connections (SSMS MultiServer Query). The dialog picks the
              servers; results render per server in the results region. */}
          <button
            type="button"
            className="nv-icon-btn nv-multi-btn"
            title={t.editor.multiServer}
            aria-label={t.editor.multiServer}
            disabled={!canMulti}
            onClick={() => setMultiDialogOpen(true)}
          >
            <Icon name="server" />
          </button>
          {/* R2.1: estimated-plan request — runs SET SHOWPLAN_XML over the
              script on the editor session and opens the plan viewer. Gated
              exactly like Run: the session is single (no MARS yet), so a plan
              request never interleaves with a live run. */}
          <button
            type="button"
            className="nv-icon-btn nv-plan-btn"
            title={t.editor.showPlan}
            aria-label={t.editor.showPlan}
            disabled={!canRun}
            onClick={() => {
              if (active === null || !isEditorTab(active)) return;
              void requestPlan(connection.id, active.sqlText, connection.config.database ?? null);
              dockEnsure(PANEL_ID.planViewer, "planViewer", t.menu.executionPlan);
              dockActivate(PANEL_ID.planViewer);
            }}
          >
            <Icon name="layers" />
          </button>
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
                void runScript(
                  connection.id,
                  active.sqlText,
                  connection.config.database ?? null,
                  null,
                  getCaptureStatistics(connection.id),
                );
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
      {/* Audit #134: why a close-all batch failed, inline. */}
      {closeError !== null && (
        <div className="nv-load-error" role="alert">
          <Icon name="alert" /> {closeError}
        </div>
      )}

      {active !== null && isEditorTab(active) ? (
        <SqlEditor
          key={active.id}
          value={active.sqlText}
          dark={dark}
          // R1.8: editor defaults from Settings (word wrap / auto list
          // completion); re-applied live by SqlEditor on every change.
          wordWrap={app.settings.editor.wordWrap}
          autoListCompletion={app.settings.editor.autoListCompletion}
          onChange={(v) => setText(active.id, v)}
          onReady={(instance) => {
            wireView(instance, active.id, panelId);
            // Registry hub: expose the instance to menu/palette/shortcuts and
            // bind the five editor-scoped commands (once per instance).
            registeredRef.current = instance;
            setActiveEditor(instance, connection.id, active.id);
            // Registry follows FOCUS (SSMS-migration exercise F2/F3): dock
            // mirrors each own an independent view state, and every
            // registry-gated action (smart run reads the caret, save, close,
            // format, copy) must target the editor the user is typing in —
            // not whichever mirror happened to mount last.
            instance.onDidFocusEditorWidget(() => {
              setActiveEditor(instance, connection.id, active.id);
            });
            wireShortcuts(instance, {
              smartRun: runQuery,
              runAll: runAll,
              save: saveActiveTab,
              closeTab: closeActiveTab,
              formatDocument: formatDocument,
              showPlan: showPlan,
              clientStats: clientStats,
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

      {/* R3.4: while a multi-server run is active, the results region shows the
          per-server tab strip (each server's runs slot via ResultsPane) instead
          of the single-connection pane. */}
      {multiState.active !== null && !gridActive ? (
        <>
          <SplitHandle
            label={t.editor.resizeResults}
            onResize={onSplitResize}
            onReset={() => {
              setResultsH(null);
              resultsDirty.current = true;
            }}
          />
          <MultiServerResults connections={app.connections} heightPx={resultsH} />
        </>
      ) : resultsVisible && (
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

      {/* Fix #36: tab context menu — rename inline, close via the shared guard. */}
      {tabMenu !== null && ws.tabs[tabMenu.tabId] !== undefined && (
        <ContextMenu x={tabMenu.x} y={tabMenu.y} onClose={() => setTabMenu(null)}>
          <button
            type="button"
            className="nv-ctx-item"
            role="menuitem"
            onClick={() => {
              setTabMenu(null);
              setRenamingId(tabMenu.tabId);
            }}
          >
            {t.editor.renameTab}
          </button>
          {isEditorTab(ws.tabs[tabMenu.tabId]) && (
            <button
              type="button"
              className="nv-ctx-item"
              role="menuitem"
              onClick={() => {
                setTabMenu(null);
                setBookmarkName("");
                setBookmarkPromptId(tabMenu.tabId);
              }}
            >
              {t.editor.saveBookmark}
            </button>
          )}
          <button
            type="button"
            className="nv-ctx-item"
            role="menuitem"
            onClick={() => {
              const tab = ws.tabs[tabMenu.tabId];
              setTabMenu(null);
              if (tab !== undefined) requestCloseTab(tab);
            }}
          >
            {t.editor.closeTab}
          </button>
          <button
            type="button"
            className="nv-ctx-item"
            role="menuitem"
            onClick={closeAllTabs}
          >
            {t.editor.closeAllTabs}
          </button>
        </ContextMenu>
      )}

      {/* R1.7: name prompt for "Save Query Bookmark…" — Enter saves, Esc cancels. */}
      {bookmarkPromptId !== null && (
        <div
          className="nv-overlay nv-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label={t.editor.saveBookmark}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setBookmarkPromptId(null);
          }}
        >
          <div className="nv-modal-card nv-bookmark-card">
            <h3>{t.editor.saveBookmark}</h3>
            <input
              type="text"
              className="nv-bookmark-input"
              autoFocus
              value={bookmarkName}
              placeholder={t.editor.bookmarkNamePlaceholder}
              maxLength={120}
              aria-label={t.editor.bookmarkNameLabel}
              onChange={(e) => setBookmarkName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitBookmark(bookmarkPromptId);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setBookmarkPromptId(null);
                }
              }}
            />
            <div className="nv-bookmark-actions">
              <button
                type="button"
                className="nv-btn primary"
                disabled={bookmarkName.trim() === ""}
                onClick={() => commitBookmark(bookmarkPromptId)}
              >
                {t.editor.bookmarkSave}
              </button>
              <button type="button" className="nv-btn" onClick={() => setBookmarkPromptId(null)}>
                {t.editor.bookmarkCancel}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* R3.4: multi-server query picker. */}
      {multiDialogOpen && active !== null && isEditorTab(active) && (
        <MultiServerDialog
          connections={app.connections}
          currentConnectionId={connection.id}
          onCancel={() => setMultiDialogOpen(false)}
          onRun={(ids) => {
            setMultiDialogOpen(false);
            void runMultiServer(ids, active.sqlText);
          }}
        />
      )}
    </div>
  );
}
