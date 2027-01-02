/**
 * Menu model contract tests (src/menus/model.ts). buildMenu is pure — state
 * + injected actions + i18n dictionary in, data out — so every enabled /
 * checked / label / shortcut rule is asserted here without a DOM. The
 * MenuBar component only renders what this model says.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import type { editor } from "monaco-editor";
import type { AppState } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import { BUILTIN_MODES, DEFAULT_MODE_ID } from "../theme/modes";
import { en } from "../i18n/en";
import { modCombo, modKey, modShortcut } from "../util/platform";
import { resetActiveEditor, setActiveEditor } from "../editor/activeEditor";
import { resetGridStore, gridStore } from "../editor/gridStore";
import type { GridDoc } from "../editor/gridStore";
import { dockClose, dockEnsure, dockStore } from "../dock/dockStore";
import { PANEL_ID } from "../dock/layout";
import { buildMenu, type MenuActions, type MenuCommand, type MenuSection } from "./model";

/** Stand-in instance for registry tests (the model never touches it). */
function fakeInstance(): editor.IStandaloneCodeEditor {
  return {} as editor.IStandaloneCodeEditor;
}

function baseState(overrides: Partial<AppState> = {}): AppState {
  return {
    loaded: true,
    loadError: null,
    connections: [],
    engines: [],
    customs: [],
    groups: [],
    favorites: {},
    settings: structuredClone(DEFAULT_SETTINGS),
    themePreview: null,
    prefersDark: true,
    managerOpen: false,
    editingId: null,
    selectedConnectionId: null,
    paletteOpen: false,
    settingsOpen: false,
    aboutOpen: false,
  welcomeOpen: false,
  welcomeClosing: false,
    panelPickerOpen: false,
    importOpen: false,
    managerClosing: false,
    paletteClosing: false,
    settingsClosing: false,
    importClosing: false,
    testResults: {},
    busy: false,
    trees: {},
    sessionsOpen: {},
    selectedNode: null,
    nodeDdl: {},
    nodeDdlLoading: {},
    nodeDdlError: {},
    ...overrides,
  };
}

function spyActions(): MenuActions {
  return {
    newConnection: vi.fn(),
    newQuery: vi.fn(),
    openManager: vi.fn(),
    openSettings: vi.fn(),
    openPalette: vi.fn(),
    openAbout: vi.fn(),
    openPanel: vi.fn(),
    checkUpdates: vi.fn(),
    setMode: vi.fn(),
    deleteSelected: vi.fn(),
    testSelected: vi.fn(),
    reload: vi.fn(),
    minimize: vi.fn(),
    toggleMaximize: vi.fn(),
    closeWindow: vi.fn(),
    // M3 Stage F editor commands.
    undo: vi.fn(),
    redo: vi.fn(),
    cut: vi.fn(),
    copy: vi.fn(),
    paste: vi.fn(),
    selectAll: vi.fn(),
    find: vi.fn(),
    toggleComment: vi.fn(),
    formatSelection: vi.fn(),
    formatDocument: vi.fn(),
    runQuery: vi.fn(),
    runAll: vi.fn(),
    // M4 Stage F grid navigation.
    gridGoToRow: vi.fn(),
    gridFilter: vi.fn(),
    // M5 Stage F arrangement save.
    saveArrangement: vi.fn(),
    // M7 Stage D CSV import wizard.
    importCsv: vi.fn(),
    // M8 Stage B/C opt-in panels.
    openHistory: vi.fn(),
    openSnippets: vi.fn(),
    openQueryLog: vi.fn(),
    openTemplateExplorer: vi.fn(),
    openPlanViewer: vi.fn(),
    openQueryStore: vi.fn(),
    openIndexes: vi.fn(),
    openStats: vi.fn(),
    openTuning: vi.fn(),
    openSessions: vi.fn(),
    openSlowQueries: vi.fn(),
    openObjectDetails: vi.fn(),
    // SSMS parity File > Open / Save file.
    openFile: vi.fn(),
    saveFileAs: vi.fn(),
    // Audit #80: File > Save.
    saveTab: vi.fn(),
  };
}

/** Flatten every command of every section for global assertions. */
function allCommands(sections: MenuSection[]): MenuCommand[] {
  return sections.flatMap((s) => s.commands);
}

function find(sections: MenuSection[], id: string): MenuCommand {
  const cmd = allCommands(sections).find((c) => c.id === id);
  if (!cmd) throw new Error(`command not found: ${id}`);
  return cmd;
}

describe("buildMenu structure", () => {
  let actions: MenuActions;

  beforeEach(() => {
    actions = spyActions();
  });

  it("ships the six sections in display order", () => {
    const sections = buildMenu(baseState(), actions, en);
    expect(sections.map((s) => s.id)).toEqual(["file", "edit", "view", "tools", "window", "help"]);
    expect(sections.map((s) => s.label)).toEqual([
      en.menu.file,
      en.menu.edit,
      en.menu.view,
      en.menu.tools,
      en.menu.window,
      en.menu.help,
    ]);
  });

  it("every command id is unique across the whole model", () => {
    const ids = allCommands(buildMenu(baseState(), actions, en)).map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("every command is visible by default (no feature gating in M1)", () => {
    for (const c of allCommands(buildMenu(baseState(), actions, en))) {
      expect(c.visible).not.toBe(false);
    }
  });

  it("separators carry only an id + role; every enabled item is labelled and runnable", () => {
    for (const c of allCommands(buildMenu(baseState(), actions, en))) {
      if (c.role === "separator") {
        expect(c.label).toBeUndefined();
        expect(c.run).toBeUndefined();
        expect(c.shortcut).toBeUndefined();
        expect(c.enabled).toBeUndefined();
      } else {
        expect(typeof c.label).toBe("string");
        expect((c.label as string).length).toBeGreaterThan(0);
        if (c.enabled !== false) {
          expect(typeof c.run).toBe("function");
        }
        // Disabled items MAY carry a run — selection-gated commands
        // (tools.test/delete) keep their callback and only flip `enabled` —
        // or none at all (unbuilt-feature placeholders in the Edit menu).
      }
    }
  });

  it("labels always come from the i18n dictionary, never hardcoded", () => {
    // Changing the dictionary changes the labels — proof the model injects.
    const customEn = {
      ...en,
      menu: { ...en.menu, file: "Datei" },
    } as unknown as typeof en;
    const sections = buildMenu(baseState(), actions, customEn);
    expect(sections[0].label).toBe("Datei");
  });
});

describe("File menu", () => {
  let actions: MenuActions;
  let sections: MenuSection[];

  beforeEach(() => {
    actions = spyActions();
    sections = buildMenu(baseState(), actions, en);
    const file = sections.find((s) => s.id === "file")!;
    expect(file.commands.map((c) => c.id)).toEqual([
      "file.new",
      "file.manager",
      "file.newQuery",
      "file.sep1",
      "file.openPanel",
      "file.open",
      "file.save",
      "file.saveAs",
      "file.sep2",
      "file.exit",
    ]);
  });

  it("New connection carries the platform-correct shortcut and runs openManager", () => {
    const cmd = find(sections, "file.new");
    expect(cmd.label).toBe(en.menu.newConnection);
    expect(cmd.shortcut).toBe(modKey("N"));
    expect(cmd.enabled).not.toBe(false);
    cmd.run!();
    expect(actions.newConnection).toHaveBeenCalledTimes(1);
  });

  it("Connection manager runs openManager, Exit runs closeWindow", () => {
    find(sections, "file.manager").run!();
    expect(actions.openManager).toHaveBeenCalledTimes(1);
    find(sections, "file.exit").run!();
    expect(actions.closeWindow).toHaveBeenCalledTimes(1);
  });

  // Audit #43: File > New query — palette parity, selection-gated.
  it("New query is gated on a selected connection and runs newQuery", () => {
    const cmd = find(sections, "file.newQuery");
    expect(cmd.label).toBe(en.menu.newQuery);
    expect(cmd.enabled).toBe(false); // no selection in baseState
    const selected = buildMenu(baseState({ selectedConnectionId: "c1" }), actions, en);
    const cmdOn = find(selected, "file.newQuery");
    expect(cmdOn.enabled).toBe(true);
    cmdOn.run!();
    expect(actions.newQuery).toHaveBeenCalledTimes(1);
  });

  it("Open panel… is always enabled and runs the picker (empty-workspace recovery)", () => {
    const cmd = find(sections, "file.openPanel");
    expect(cmd.label).toBe(en.menu.openPanel);
    expect(cmd.enabled).not.toBe(false);
    cmd.run!();
    expect(actions.openPanel).toHaveBeenCalledTimes(1);
  });

  it("Open file is gated on a selected connection and runs openFile", () => {
    const open = find(sections, "file.open");
    expect(open.label).toBe(en.menu.openFile);
    expect(open.shortcut).toBe(modKey("O"));
    expect(open.enabled).toBe(false); // no selection in baseState
    const selected = buildMenu(baseState({ selectedConnectionId: "c1" }), actions, en);
    const openOn = find(selected, "file.open");
    expect(openOn.enabled).toBe(true);
    openOn.run!();
    expect(actions.openFile).toHaveBeenCalledTimes(1);
  });

  it("Save file is gated on the active editor registry and runs saveFileAs", () => {
    resetActiveEditor();
    const off = buildMenu(baseState(), actions, en);
    expect(find(off, "file.saveAs").enabled).toBe(false);
    setActiveEditor(fakeInstance(), "c1", "t1");
    const on = buildMenu(baseState(), actions, en);
    const save = find(on, "file.saveAs");
    expect(save.label).toBe(en.menu.saveFile);
    expect(save.shortcut).toBe(modCombo(["ctrl", "shift", "S"]));
    expect(save.enabled).toBe(true);
    save.run!();
    expect(actions.saveFileAs).toHaveBeenCalledTimes(1);
    resetActiveEditor();
  });

  // Audit #80: File > Save — editor-gated, runs saveTab.
  it("Save is gated on the active editor registry and runs saveTab", () => {
    resetActiveEditor();
    const off = buildMenu(baseState(), actions, en);
    expect(find(off, "file.save").enabled).toBe(false);
    setActiveEditor(fakeInstance(), "c1", "t1");
    const on = buildMenu(baseState(), actions, en);
    const save = find(on, "file.save");
    expect(save.label).toBe(en.menu.save);
    expect(save.enabled).toBe(true);
    save.run!();
    expect(actions.saveTab).toHaveBeenCalledTimes(1);
    resetActiveEditor();
  });
});

describe("Edit menu", () => {
  let actions: MenuActions;
  let sections: MenuSection[];

  beforeEach(() => {
    resetActiveEditor(); // Stage F enablement reads the registry — start empty.
    actions = spyActions();
    sections = buildMenu(baseState(), actions, en);
  });

  afterEach(() => {
    resetActiveEditor();
  });

  it("ships the full editor surface, disabled while no query tab is mounted", () => {
    const edit = sections.find((s) => s.id === "edit")!;
    expect(edit.commands.map((c) => c.id)).toEqual([
      "edit.undo",
      "edit.redo",
      "edit.sep1",
      "edit.cut",
      "edit.copy",
      "edit.paste",
      "edit.selectAll",
      "edit.sep2",
      "edit.find",
      "edit.toggleComment",
      "edit.sep3",
      "edit.formatSelection",
      "edit.formatDocument",
      "edit.sep4",
      "edit.preferences",
    ]);
    for (const c of edit.commands) {
      if (c.role === "separator" || c.id === "edit.preferences") continue;
      // Stage F: callbacks are wired from day one; enablement is gated on the
      // active-editor registry (empty here -> everything editor-scoped off).
      expect(c.enabled).toBe(false);
      expect(c.run).toBeDefined();
    }
  });

  it("Preferences is enabled and opens settings with the platform shortcut", () => {
    const cmd = find(sections, "edit.preferences");
    expect(cmd.enabled).not.toBe(false);
    expect(cmd.shortcut).toBe(modKey(","));
    cmd.run!();
    expect(actions.openSettings).toHaveBeenCalledTimes(1);
  });

  it("disabled items still carry their shortcut labels (surface visible from day one)", () => {
    expect(find(sections, "edit.undo").shortcut).toBe(modKey("Z"));
    expect(find(sections, "edit.redo").shortcut).toBe(modKey("Y"));
    expect(find(sections, "edit.cut").shortcut).toBe(modKey("X"));
    expect(find(sections, "edit.copy").shortcut).toBe(modKey("C"));
    expect(find(sections, "edit.paste").shortcut).toBe(modKey("V"));
    expect(find(sections, "edit.selectAll").shortcut).toBe(modKey("A"));
    expect(find(sections, "edit.find").shortcut).toBe(modKey("F"));
  });
});

describe("View menu", () => {
  let actions: MenuActions;

  beforeEach(() => {
    actions = spyActions();
    resetGridStore(); // grid-gating tests below toggle this
  });

  it("Go to Row / Filter Grid are disabled while no grid doc exists", () => {
    const sections = buildMenu(baseState(), actions, en);
    expect(find(sections, "view.goToRow").enabled).toBe(false);
    expect(find(sections, "view.filterGrid").enabled).toBe(false);
  });

  it("Go to Row / Filter Grid enable and dispatch once a grid doc exists", () => {
    // hasGridDoc() only counts keys — a stub doc is enough for the gate.
    gridStore.set({ docs: { stub: {} as GridDoc } });
    const sections = buildMenu(baseState(), actions, en);
    expect(find(sections, "view.goToRow").enabled).toBe(true);
    expect(find(sections, "view.filterGrid").enabled).toBe(true);
    find(sections, "view.goToRow").run!();
    expect(actions.gridGoToRow).toHaveBeenCalledTimes(1);
    find(sections, "view.filterGrid").run!();
    expect(actions.gridFilter).toHaveBeenCalledTimes(1);
  });

  it("M8: Query History / Snippets / Query Log / Template Explorer / Execution Plan / Query Store / Indexes / Statistics / Tuning are always enabled (no selection or grid gate)", () => {
    const sections = buildMenu(baseState(), actions, en);
    const history = find(sections, "view.history");
    const snippets = find(sections, "view.snippets");
    const queryLog = find(sections, "view.queryLog");
    const templates = find(sections, "view.templates");
    const planViewer = find(sections, "view.planViewer");
    const queryStore = find(sections, "view.queryStore");
    const indexes = find(sections, "view.indexes");
    const stats = find(sections, "view.stats");
    const tuning = find(sections, "view.tuning");
    const sessions = find(sections, "view.sessions");
    const slowQueries = find(sections, "view.slowQueries");
    const objectDetails = find(sections, "view.objectDetails");
    expect(history.label).toBe(en.menu.queryHistory);
    expect(snippets.label).toBe(en.menu.snippets);
    expect(queryLog.label).toBe(en.menu.queryLog);
    expect(templates.label).toBe(en.menu.templateExplorer);
    expect(planViewer.label).toBe(en.menu.executionPlan);
    expect(queryStore.label).toBe(en.menu.queryStore);
    expect(indexes.label).toBe(en.menu.indexes);
    expect(stats.label).toBe(en.menu.stats);
    expect(tuning.label).toBe(en.menu.tuning);
    expect(sessions.label).toBe(en.menu.sessions);
    expect(slowQueries.label).toBe(en.menu.slowQueries);
    expect(objectDetails.label).toBe(en.menu.objectDetails);
    expect(history.enabled).not.toBe(false);
    expect(snippets.enabled).not.toBe(false);
    expect(queryLog.enabled).not.toBe(false);
    expect(templates.enabled).not.toBe(false);
    expect(planViewer.enabled).not.toBe(false);
    expect(queryStore.enabled).not.toBe(false);
    expect(indexes.enabled).not.toBe(false);
    expect(stats.enabled).not.toBe(false);
    expect(tuning.enabled).not.toBe(false);
    expect(sessions.enabled).not.toBe(false);
    expect(slowQueries.enabled).not.toBe(false);
    expect(objectDetails.enabled).not.toBe(false);
    history.run!();
    snippets.run!();
    queryLog.run!();
    templates.run!();
    planViewer.run!();
    queryStore.run!();
    indexes.run!();
    stats.run!();
    tuning.run!();
    sessions.run!();
    slowQueries.run!();
    objectDetails.run!();
    expect(actions.openHistory).toHaveBeenCalledTimes(1);
    expect(actions.openSnippets).toHaveBeenCalledTimes(1);
    expect(actions.openQueryLog).toHaveBeenCalledTimes(1);
    expect(actions.openTemplateExplorer).toHaveBeenCalledTimes(1);
    expect(actions.openPlanViewer).toHaveBeenCalledTimes(1);
    expect(actions.openQueryStore).toHaveBeenCalledTimes(1);
    expect(actions.openIndexes).toHaveBeenCalledTimes(1);
    expect(actions.openStats).toHaveBeenCalledTimes(1);
    expect(actions.openTuning).toHaveBeenCalledTimes(1);
    expect(actions.openSessions).toHaveBeenCalledTimes(1);
    expect(actions.openSlowQueries).toHaveBeenCalledTimes(1);
    expect(actions.openObjectDetails).toHaveBeenCalledTimes(1);
  });

  it("audit #142: panel checkmarks mirror the live dock registry", () => {
    const closeAll = () => {
      for (const id of [
        PANEL_ID.history,
        PANEL_ID.snippets,
        PANEL_ID.queryLog,
        PANEL_ID.templateExplorer,
        PANEL_ID.planViewer,
        PANEL_ID.queryStore,
        PANEL_ID.indexes,
      ]) {
        if (dockStore.getState().layout.panels[id]) dockClose(id);
      }
    };
    closeAll();
    // All closed -> every one of them unchecked.
    let sections = buildMenu(baseState(), actions, en);
    expect(find(sections, "view.history").checked).toBe(false);
    expect(find(sections, "view.snippets").checked).toBe(false);
    expect(find(sections, "view.queryLog").checked).toBe(false);
    expect(find(sections, "view.templates").checked).toBe(false);
    expect(find(sections, "view.planViewer").checked).toBe(false);

    // Open two of the five -> exactly those two are checked.
    dockEnsure(PANEL_ID.history, "history", en.menu.queryHistory);
    dockEnsure(PANEL_ID.snippets, "snippets", en.menu.snippets);
    sections = buildMenu(baseState(), actions, en);
    expect(find(sections, "view.history").checked).toBe(true);
    expect(find(sections, "view.snippets").checked).toBe(true);
    expect(find(sections, "view.queryLog").checked).toBe(false);
    expect(find(sections, "view.templates").checked).toBe(false);
    expect(find(sections, "view.planViewer").checked).toBe(false);

    // Closing one flips its own checkmark back off.
    dockClose(PANEL_ID.history);
    sections = buildMenu(baseState(), actions, en);
    expect(find(sections, "view.history").checked).toBe(false);
    expect(find(sections, "view.snippets").checked).toBe(true);

    // R1.3: the template explorer mirrors like any other opt-in panel.
    dockEnsure(PANEL_ID.templateExplorer, "templateExplorer", en.menu.templateExplorer);
    sections = buildMenu(baseState(), actions, en);
    expect(find(sections, "view.templates").checked).toBe(true);

    // R2.1: the plan viewer mirrors like any other opt-in panel.
    dockEnsure(PANEL_ID.planViewer, "planViewer", en.menu.executionPlan);
    sections = buildMenu(baseState(), actions, en);
    expect(find(sections, "view.planViewer").checked).toBe(true);

    // R2.4: the Query Store panel mirrors like any other opt-in panel.
    dockEnsure(PANEL_ID.queryStore, "queryStore", en.menu.queryStore);
    sections = buildMenu(baseState(), actions, en);
    expect(find(sections, "view.queryStore").checked).toBe(true);

    closeAll();
  });

  it("lists one item per mode with the active mode checked", () => {
    const sections = buildMenu(baseState(), actions, en);
    const view = sections.find((s) => s.id === "view")!;
    const modeIds = view.commands
      .filter((c) => c.id.startsWith("view.mode."))
      .map((c) => c.id.slice("view.mode.".length));
    expect(modeIds).toEqual(BUILTIN_MODES.map((m) => m.id));

    // Default active mode is Minimal.
    for (const c of view.commands) {
      if (!c.id.startsWith("view.mode.")) continue;
      const id = c.id.slice("view.mode.".length);
      expect(c.label).toBe(`${en.menu.switchMode}: ${BUILTIN_MODES.find((m) => m.id === id)!.name}`);
      expect(c.checked).toBe(id === DEFAULT_MODE_ID);
    }
  });

  it("Save arrangement to mode sits after the mode list and is wired", () => {
    const sections = buildMenu(baseState(), actions, en);
    const view = sections.find((s) => s.id === "view")!;
    const ids = view.commands.map((c) => c.id);
    expect(ids).toContain("view.saveArrangement");
    // Ordered right after the last mode item (before the separator).
    const lastMode = ids.filter((id) => id.startsWith("view.mode.")).pop()!;
    expect(ids.indexOf("view.saveArrangement")).toBe(ids.indexOf(lastMode) + 1);
    const cmd = find(sections, "view.saveArrangement");
    expect(cmd.label).toBe(en.menu.saveArrangement);
    expect(cmd.enabled).not.toBe(false);
    cmd.run!();
    expect(actions.saveArrangement).toHaveBeenCalledTimes(1);
  });

  it("mode items follow the active mode when it changes", () => {
    const sections = buildMenu(
      baseState({ settings: { ...structuredClone(DEFAULT_SETTINGS), mode: "advanced" } }),
      actions,
      en,
    );
    expect(find(sections, "view.mode.normal").checked).toBe(false);
    expect(find(sections, "view.mode.advanced").checked).toBe(true);
  });

  it("mode items invoke setMode with their own id", () => {
    const sections = buildMenu(baseState(), actions, en);
    for (const mode of BUILTIN_MODES) {
      find(sections, `view.mode.${mode.id}`).run!();
    }
    expect(vi.mocked(actions.setMode).mock.calls.map((call) => call[0])).toEqual(
      BUILTIN_MODES.map((m) => m.id),
    );
  });

  it("custom modes appear as extra View items (built-ins win id collisions)", () => {
    const sections = buildMenu(
      baseState({
        customs: [
          { id: "mine", name: "Mine", mode: { layout: {}, density: "compact" }, version: 1, created_at: 0 },
          // Collides with a built-in: must not duplicate or override it.
          { id: "minimal", name: "Impostor", mode: { layout: {}, density: "compact" }, version: 1, created_at: 0 },
        ],
      }),
      actions,
      en,
    );
    const view = sections.find((s) => s.id === "view")!;
    const modeLabels = view.commands
      .filter((c) => c.id.startsWith("view.mode."))
      .map((c) => c.label);
    expect(modeLabels).toContain(`${en.menu.switchMode}: Mine`);
    expect(modeLabels.filter((l) => l === `${en.menu.switchMode}: Impostor`)).toHaveLength(0);
    expect(modeLabels).toContain(`${en.menu.switchMode}: Minimal`);
  });

  it("Reload carries the platform shortcut and runs the action", () => {
    const sections = buildMenu(baseState(), actions, en);
    const cmd = find(sections, "view.reload");
    expect(cmd.shortcut).toBe(modKey("R"));
    cmd.run!();
    expect(actions.reload).toHaveBeenCalledTimes(1);
  });
});

describe("Tools menu", () => {
  let actions: MenuActions;

  beforeEach(() => {
    actions = spyActions();
  });

  it("Command palette carries the platform shortcut label", () => {
    const sections = buildMenu(baseState(), actions, en);
    const cmd = find(sections, "tools.palette");
    expect(cmd.shortcut).toBe(modShortcut);
    expect(cmd.shortcut!.length).toBeGreaterThan(0);
    cmd.run!();
    expect(actions.openPalette).toHaveBeenCalledTimes(1);
  });

  it("Test/Delete are enabled only when a connection is selected", () => {
    // No selection -> both disabled.
    let sections = buildMenu(baseState({ selectedConnectionId: null }), actions, en);
    expect(find(sections, "tools.test").enabled).toBe(false);
    expect(find(sections, "tools.delete").enabled).toBe(false);

    // Selection -> both enabled and wired.
    sections = buildMenu(baseState({ selectedConnectionId: "c1" }), actions, en);
    expect(find(sections, "tools.test").enabled).toBe(true);
    expect(find(sections, "tools.delete").enabled).toBe(true);
    find(sections, "tools.test").run!();
    find(sections, "tools.delete").run!();
    expect(actions.testSelected).toHaveBeenCalledTimes(1);
    expect(actions.deleteSelected).toHaveBeenCalledTimes(1);
  });

  it("Import CSV is enabled only when a connection is selected", () => {
    // No selection -> disabled (the wizard imports into a table on the
    // selected connection).
    let sections = buildMenu(baseState({ selectedConnectionId: null }), actions, en);
    expect(find(sections, "tools.importCsv").enabled).toBe(false);

    // Selection -> enabled and wired.
    sections = buildMenu(baseState({ selectedConnectionId: "c1" }), actions, en);
    const cmd = find(sections, "tools.importCsv");
    expect(cmd.enabled).toBe(true);
    cmd.run!();
    expect(actions.importCsv).toHaveBeenCalledTimes(1);
  });
});

describe("Stage F editor enablement", () => {
  let actions: MenuActions;

  beforeEach(() => {
    resetActiveEditor();
    actions = spyActions();
  });

  afterEach(() => {
    resetActiveEditor();
  });

  const EDITOR_IDS = [
    "edit.undo",
    "edit.redo",
    "edit.cut",
    "edit.copy",
    "edit.paste",
    "edit.selectAll",
    "edit.find",
    "edit.toggleComment",
    "edit.formatSelection",
    "edit.formatDocument",
    "tools.runQuery",
    "tools.runAll",
  ];

  it("every editor-scoped item is disabled while the registry is empty", () => {
    const sections = buildMenu(baseState(), actions, en);
    for (const id of EDITOR_IDS) {
      expect(find(sections, id).enabled).toBe(false);
    }
    // Preferences stays enabled regardless (not editor-scoped).
    expect(find(sections, "edit.preferences").enabled).not.toBe(false);
  });

  it("registering an editor enables every editor item and wires its callback", () => {
    setActiveEditor(fakeInstance(), "c1", "t1");
    const sections = buildMenu(baseState(), actions, en);
    for (const id of EDITOR_IDS) {
      const cmd = find(sections, id);
      expect(cmd.enabled).toBe(true);
      expect(cmd.label?.length ?? 0).toBeGreaterThan(0);
      cmd.run!();
    }
    // Each callback fired exactly once through its spy.
    for (const spy of Object.values(actions)) {
      const calls = (spy as ReturnType<typeof vi.fn>).mock.calls.length;
      expect(calls).toBeLessThanOrEqual(1);
    }
    expect(actions.undo).toHaveBeenCalledTimes(1);
    expect(actions.runQuery).toHaveBeenCalledTimes(1);
    expect(actions.runAll).toHaveBeenCalledTimes(1);
    expect(actions.formatDocument).toHaveBeenCalledTimes(1);
  });

  it("Stage F shortcuts carry the multi-modifier platform labels", () => {
    setActiveEditor(fakeInstance(), "c1", "t1");
    const sections = buildMenu(baseState(), actions, en);
    expect(find(sections, "tools.runQuery").shortcut).toBe(modCombo(["ctrl", "enter"]));
    expect(find(sections, "tools.runAll").shortcut).toBe(modCombo(["ctrl", "alt", "enter"]));
    expect(find(sections, "edit.formatDocument").shortcut).toBe(modCombo(["ctrl", "shift", "F"]));
  });

  it("clearing the registry disables them again (tab closed)", () => {
    setActiveEditor(fakeInstance(), "c1", "t1");
    resetActiveEditor();
    const sections = buildMenu(baseState(), actions, en);
    for (const id of EDITOR_IDS) {
      expect(find(sections, id).enabled).toBe(false);
    }
  });
});

describe("Window menu", () => {
  let actions: MenuActions;
  let sections: MenuSection[];

  beforeEach(() => {
    actions = spyActions();
    sections = buildMenu(baseState(), actions, en);
  });

  it("ships Open panel… / minimize / maximize / close in order", () => {
    const win = sections.find((s) => s.id === "window")!;
    expect(win.commands.map((c) => c.id)).toEqual([
      "window.openPanel",
      "window.sep0",
      "window.minimize",
      "window.maximize",
      "window.sep1",
      "window.close",
    ]);
    expect(find(sections, "window.openPanel").label).toBe(en.menu.openPanel);
    expect(find(sections, "window.minimize").label).toBe(en.menu.minimize);
    // Neutral default label; the MenuBar rewrites it from live window state.
    expect(find(sections, "window.maximize").label).toBe(en.menu.maximize);
    expect(find(sections, "window.close").label).toBe(en.menu.closeWindow);
  });

  it("window items carry no checked state and run their actions", () => {
    for (const id of ["window.minimize", "window.maximize", "window.close"]) {
      expect(find(sections, id).checked).toBeUndefined();
    }
    find(sections, "window.openPanel").run!();
    expect(actions.openPanel).toHaveBeenCalledTimes(1);
    find(sections, "window.minimize").run!();
    find(sections, "window.maximize").run!();
    find(sections, "window.close").run!();
    expect(actions.minimize).toHaveBeenCalledTimes(1);
    expect(actions.toggleMaximize).toHaveBeenCalledTimes(1);
    expect(actions.closeWindow).toHaveBeenCalledTimes(1);
  });
});

describe("Help menu", () => {
  it("About and Check for updates items run their actions (M9)", () => {
    const actions = spyActions();
    const sections = buildMenu(baseState(), actions, en);
    const help = sections.find((s) => s.id === "help")!;
    expect(help.commands).toHaveLength(2);
    expect(help.commands[0].id).toBe("help.about");
    expect(help.commands[0].label).toBe(en.menu.about);
    expect(help.commands[1].id).toBe("help.updates");
    expect(help.commands[1].label).toBe(en.menu.checkUpdates);
    help.commands[0].run!();
    help.commands[1].run!();
    expect(actions.openAbout).toHaveBeenCalledTimes(1);
    expect(actions.checkUpdates).toHaveBeenCalledTimes(1);
  });
});
