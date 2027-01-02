/**
 * The menu bar model (File / Edit / View / Tools / Window / Help).
 *
 * Pure data, built from app state — the MenuBar component only renders it.
 * Extension rules for future milestones (keep adding here, never in the
 * renderer):
 *
 * - new feature   -> add a MenuCommand to the section it belongs to;
 * - new top area  -> append a section below (array order = display order);
 * - state-driven UI (enabled / checked / visible) -> derive it from AppState
 *   HERE, so the behaviour is testable without a DOM;
 * - labels always come from the i18n dictionary passed in — never hardcoded.
 *
 * Commands that belong to not-yet-built features ship with `enabled: false`
 * so the full menu surface is visible from day one and lights up as the
 * milestones land.
 */

import type { AppState } from "../state/store";
import { selectActiveMode, selectModes } from "../state/store";
import type { en } from "../i18n/en";
import { hasActiveEditor } from "../editor/activeEditor";
import { hasGridDoc } from "../editor/gridStore";
import { dockStore } from "../dock/dockStore";
import { PANEL_ID } from "../dock/layout";
import { modCombo, modKey, modShortcut } from "../util/platform";

/** Audit #142: a dock panel is open iff its id is in the live layout
 *  registry (closePanel deletes it). Read synchronously so buildMenu stays a
 *  pure function of the stores; MenuBar subscribes to dockStore so the
 *  checkmark re-renders when the panel opens/closes. */
function panelOpen(id: string): boolean {
  return dockStore.getState().layout.panels[id] !== undefined;
}

export interface MenuCommand {
  /** Stable unique id (tests and focus management key off it). */
  id: string;
  /** Absent on separators; always present on runnable items. */
  label?: string;
  /** Display-only shortcut label; the global binding lives in App.tsx. */
  shortcut?: string;
  /** Default true. false renders the item disabled. */
  enabled?: boolean;
  /** Default true. false omits the item entirely (feature gating). */
  visible?: boolean;
  /** Checkbox/radio marker (✓). */
  checked?: boolean;
  /** "separator" renders a divider; every other field is ignored. */
  role?: "separator";
  run?: () => void;
}

export interface MenuSection {
  id: string;
  label: string;
  commands: MenuCommand[];
}

/** Callbacks the model needs. The component wires these to the store; tests
 *  pass spies. Keeping them injected makes buildMenu fully pure. */
export interface MenuActions {
  newConnection: () => void;
  /** Audit #43: File > New query — create a query tab on the selection. */
  newQuery: () => void;
  openManager: () => void;
  openSettings: () => void;
  openPalette: () => void;
  openAbout: () => void;
  /** Window > Open panel… — panel picker for rebuilding an empty workspace. */
  openPanel: () => void;
  checkUpdates: () => void;
  setMode: (id: string) => void;
  deleteSelected: () => void;
  testSelected: () => void;
  reload: () => void;
  minimize: () => void;
  toggleMaximize: () => void;
  closeWindow: () => void;
  // M3 Stage F — editor commands (registry-gated no-ops in actions.ts).
  undo: () => void;
  redo: () => void;
  cut: () => void;
  copy: () => void;
  paste: () => void;
  selectAll: () => void;
  find: () => void;
  toggleComment: () => void;
  formatSelection: () => void;
  formatDocument: () => void;
  runQuery: () => void;
  runAll: () => void;
  // M4 Stage F — grid navigation (dispatch window events the grid listens for).
  gridGoToRow: () => void;
  gridFilter: () => void;
  // M5 Stage F — persist the live dock arrangement into the active mode.
  saveArrangement: () => void;
  // M7 Stage D — open the CSV import wizard (connection-gated by buildMenu).
  importCsv: () => void;
  // M8 Stage B/C — bring the opt-in history/snippets/query-log panels on-screen.
  openHistory: () => void;
  openSnippets: () => void;
  openQueryLog: () => void;
  // R1.3 — Template Explorer (SSMS-style categorized template tree).
  openTemplateExplorer: () => void;
  // R2.1 — Execution Plan viewer panel (estimated plans, planStore).
  openPlanViewer: () => void;
  // R2.4 — Query Store panel (top queries, regressions, forced plans).
  openQueryStore: () => void;
  // R2.5 — Index management panel (list, create/edit, rebuild/reorganize/drop).
  openIndexes: () => void;
  // R2.6 — Statistics management panel (list/create/update/drop per table).
  openStats: () => void;
  // R2.7 — Database tuning advisor (missing-index suggestions + apply).
  openTuning: () => void;
  // R2.8 — Active session monitor (sp_whoisactive-style list + kill).
  openSessions: () => void;
  // R2.10 — Slow queries panel (top-N plan-cache statements + plan drill-down).
  openSlowQueries: () => void;
  // R3.2 — Object Explorer Details panel (tabular view of the selected tree node).
  openObjectDetails: () => void;
  // SSMS parity — File > Open / Save file (.sql round-trip).
  openFile: () => void;
  saveFileAs: () => void;
  // Audit #80 — File > Save: persist the active editor tab now (Ctrl+S).
  saveTab: () => void;
}

/** Build the full menu model for the current state. Sections render in
 * array order; hidden commands are filtered out by the renderer (kept here
 * as data so tests can assert visibility rules). */
export function buildMenu(state: AppState, actions: MenuActions, t: typeof en): MenuSection[] {
  const hasSelection = state.selectedConnectionId !== null;
  const activeMode = selectActiveMode(state);
  const modes = selectModes(state);
  // Editor commands light up only while a query tab is mounted (Stage F).
  // The MenuBar subscribes to the registry so this read stays live.
  const editorAvailable = hasActiveEditor();
  // M4 Stage F: grid navigation lights up while a grid document exists (the
  // MenuBar subscribes to the grid store so this read stays live).
  const gridAvailable = hasGridDoc();

  return [
    {
      id: "file",
      label: t.menu.file,
      commands: [
        {
          id: "file.new",
          label: t.menu.newConnection,
          shortcut: modKey("N"),
          run: actions.newConnection,
        },
        { id: "file.manager", label: t.menu.connectionManager, run: actions.openManager },
        // Audit #43: File > New query (SSMS parity). Gated on a selected
        // connection exactly like File > Open — the tab belongs to it.
        {
          id: "file.newQuery",
          label: t.menu.newQuery,
          enabled: hasSelection,
          run: actions.newQuery,
        },
        { id: "file.sep1", role: "separator" },
        // Audit: every built-in panel the user closed is recoverable from here
        // (SSMS/Navicat parity) — the picker re-creates it on screen.
        { id: "file.openPanel", label: t.menu.openPanel, run: actions.openPanel },
        // SSMS parity: File > Open / Save file (.sql round-trip). Open needs a
        // selected connection (the tab belongs to it); Save file needs a
        // mounted editor tab.
        {
          id: "file.open",
          label: t.menu.openFile,
          shortcut: modKey("O"),
          enabled: hasSelection,
          run: actions.openFile,
        },
        {
          id: "file.save",
          // Audit #80: File > Save — persist the active tab (SSMS parity;
          // Ctrl+S is Monaco-scoped, this is the menu-bar path). Editor-gated
          // exactly like Save file….
          label: t.menu.save,
          shortcut: modKey("S"),
          enabled: editorAvailable,
          run: actions.saveTab,
        },
        {
          id: "file.saveAs",
          label: t.menu.saveFile,
          shortcut: modCombo(["ctrl", "shift", "S"]),
          enabled: editorAvailable,
          run: actions.saveFileAs,
        },
        { id: "file.sep2", role: "separator" },
        { id: "file.exit", label: t.menu.exit, run: actions.closeWindow },
      ],
    },
    {
      id: "edit",
      label: t.menu.edit,
      commands: [
        // Editor commands (M3 Stage F): enabled only while a query tab is
        // mounted; handlers are registry-gated no-ops otherwise.
        { id: "edit.undo", label: t.menu.undo, shortcut: modKey("Z"), enabled: editorAvailable, run: actions.undo },
        { id: "edit.redo", label: t.menu.redo, shortcut: modKey("Y"), enabled: editorAvailable, run: actions.redo },
        { id: "edit.sep1", role: "separator" },
        { id: "edit.cut", label: t.menu.cut, shortcut: modKey("X"), enabled: editorAvailable, run: actions.cut },
        { id: "edit.copy", label: t.menu.copy, shortcut: modKey("C"), enabled: editorAvailable, run: actions.copy },
        { id: "edit.paste", label: t.menu.paste, shortcut: modKey("V"), enabled: editorAvailable, run: actions.paste },
        { id: "edit.selectAll", label: t.menu.selectAll, shortcut: modKey("A"), enabled: editorAvailable, run: actions.selectAll },
        { id: "edit.sep2", role: "separator" },
        { id: "edit.find", label: t.menu.find, shortcut: modKey("F"), enabled: editorAvailable, run: actions.find },
        { id: "edit.toggleComment", label: t.menu.toggleComment, shortcut: modKey("/"), enabled: editorAvailable, run: actions.toggleComment },
        { id: "edit.sep3", role: "separator" },
        {
          id: "edit.formatSelection",
          label: t.menu.formatSelection,
          enabled: editorAvailable,
          run: actions.formatSelection,
        },
        {
          id: "edit.formatDocument",
          label: t.menu.formatDocument,
          shortcut: modCombo(["ctrl", "shift", "F"]),
          enabled: editorAvailable,
          run: actions.formatDocument,
        },
        { id: "edit.sep4", role: "separator" },
        { id: "edit.preferences", label: t.menu.preferences, shortcut: modKey(","), run: actions.openSettings },
      ],
    },
    {
      id: "view",
      label: t.menu.view,
      commands: [
        ...modes.map((m) => ({
          id: `view.mode.${m.id}`,
          label: `${t.menu.switchMode}: ${m.name}`,
          checked: activeMode.id === m.id,
          run: () => actions.setMode(m.id),
        })),
        {
          id: "view.saveArrangement",
          label: t.menu.saveArrangement,
          run: actions.saveArrangement,
        },
        { id: "view.sep2", role: "separator" },
        { id: "view.reload", label: t.menu.reload, shortcut: modKey("R"), run: actions.reload },
        { id: "view.sep3", role: "separator" },
        {
          id: "view.goToRow",
          label: t.menu.goToRow,
          enabled: gridAvailable,
          run: actions.gridGoToRow,
        },
        {
          id: "view.filterGrid",
          label: t.menu.filterGrid,
          enabled: gridAvailable,
          run: actions.gridFilter,
        },
        { id: "view.sep4", role: "separator" },
        // M8 Stage B: opt-in panels — always enabled (they work with or
        // without a selected connection). Audit #142: the open-state checkmark
        // mirrors "Connection list" so the menu shows which panels are on.
        {
          id: "view.history",
          label: t.menu.queryHistory,
          checked: panelOpen(PANEL_ID.history),
          run: actions.openHistory,
        },
        {
          id: "view.snippets",
          label: t.menu.snippets,
          checked: panelOpen(PANEL_ID.snippets),
          run: actions.openSnippets,
        },
        {
          id: "view.templates",
          label: t.menu.templateExplorer,
          checked: panelOpen(PANEL_ID.templateExplorer),
          run: actions.openTemplateExplorer,
        },
        {
          id: "view.planViewer",
          label: t.menu.executionPlan,
          checked: panelOpen(PANEL_ID.planViewer),
          run: actions.openPlanViewer,
        },
        {
          id: "view.queryStore",
          label: t.menu.queryStore,
          checked: panelOpen(PANEL_ID.queryStore),
          run: actions.openQueryStore,
        },
        {
          id: "view.indexes",
          label: t.menu.indexes,
          checked: panelOpen(PANEL_ID.indexes),
          run: actions.openIndexes,
        },
        {
          id: "view.stats",
          label: t.menu.stats,
          checked: panelOpen(PANEL_ID.stats),
          run: actions.openStats,
        },
        {
          id: "view.tuning",
          label: t.menu.tuning,
          checked: panelOpen(PANEL_ID.tuning),
          run: actions.openTuning,
        },
        {
          id: "view.sessions",
          label: t.menu.sessions,
          checked: panelOpen(PANEL_ID.sessions),
          run: actions.openSessions,
        },
        {
          id: "view.slowQueries",
          label: t.menu.slowQueries,
          checked: panelOpen(PANEL_ID.slowQueries),
          run: actions.openSlowQueries,
        },
        {
          id: "view.objectDetails",
          label: t.menu.objectDetails,
          checked: panelOpen(PANEL_ID.objectDetails),
          run: actions.openObjectDetails,
        },
        {
          id: "view.queryLog",
          label: t.menu.queryLog,
          checked: panelOpen(PANEL_ID.queryLog),
          run: actions.openQueryLog,
        },
      ],
    },
    {
      id: "tools",
      label: t.menu.tools,
      commands: [
        {
          id: "tools.palette",
          label: t.menu.commandPalette,
          shortcut: modShortcut,
          run: actions.openPalette,
        },
        { id: "tools.sep1", role: "separator" },
        {
          id: "tools.runQuery",
          label: t.menu.runQuery,
          shortcut: modCombo(["ctrl", "enter"]),
          enabled: editorAvailable,
          run: actions.runQuery,
        },
        {
          id: "tools.runAll",
          label: t.menu.runAll,
          shortcut: modCombo(["ctrl", "alt", "enter"]),
          enabled: editorAvailable,
          run: actions.runAll,
        },
        { id: "tools.sep2", role: "separator" },
        { id: "tools.test", label: t.menu.testConnection, enabled: hasSelection, run: actions.testSelected },
        { id: "tools.delete", label: t.menu.deleteConnection, enabled: hasSelection, run: actions.deleteSelected },
        { id: "tools.sep3", role: "separator" },
        // M7 Stage D: CSV import needs a selected connection (the wizard
        // imports into a table on that connection).
        { id: "tools.importCsv", label: t.menu.importCsv, enabled: hasSelection, run: actions.importCsv },
      ],
    },
    {
      id: "window",
      label: t.menu.window,
      commands: [
        // Audit: the dock-recovery entry point — opens the panel picker so any
        // built-in panel the user closed (including after closing ALL panels)
        // can be re-added to rebuild a custom layout from scratch.
        { id: "window.openPanel", label: t.menu.openPanel, run: actions.openPanel },
        { id: "window.sep0", role: "separator" },
        { id: "window.minimize", label: t.menu.minimize, run: actions.minimize },
        // Label flips Maximize <-> Restore; the MenuBar rewrites it from the
        // live window state (async — the model keeps a neutral default).
        { id: "window.maximize", label: t.menu.maximize, run: actions.toggleMaximize },
        { id: "window.sep1", role: "separator" },
        { id: "window.close", label: t.menu.closeWindow, run: actions.closeWindow },
      ],
    },
    {
      id: "help",
      label: t.menu.help,
      commands: [
        { id: "help.about", label: t.menu.about, run: actions.openAbout },
        // M9: updater check against the GitHub Releases latest.json feed.
        { id: "help.updates", label: t.menu.checkUpdates, run: actions.checkUpdates },
      ],
    },
  ];
}
