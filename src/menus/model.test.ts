/**
 * Menu model contract tests (src/menus/model.ts). buildMenu is pure — state
 * + injected actions + i18n dictionary in, data out — so every enabled /
 * checked / label / shortcut rule is asserted here without a DOM. The
 * MenuBar component only renders what this model says.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import type { AppState } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import { BUILTIN_MODES, DEFAULT_MODE_ID } from "../theme/modes";
import { en } from "../i18n/en";
import { modKey, modShortcut } from "../util/platform";
import { buildMenu, type MenuActions, type MenuCommand, type MenuSection } from "./model";

function baseState(overrides: Partial<AppState> = {}): AppState {
  return {
    loaded: true,
    loadError: null,
    connections: [],
    engines: [],
    customs: [],
    settings: structuredClone(DEFAULT_SETTINGS),
    prefersDark: true,
    managerOpen: false,
    editingId: null,
    selectedConnectionId: null,
    paletteOpen: false,
    settingsOpen: false,
    aboutOpen: false,
    managerClosing: false,
    paletteClosing: false,
    settingsClosing: false,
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
    openManager: vi.fn(),
    openSettings: vi.fn(),
    openPalette: vi.fn(),
    openAbout: vi.fn(),
    toggleSidebar: vi.fn(),
    setMode: vi.fn(),
    deleteSelected: vi.fn(),
    testSelected: vi.fn(),
    reload: vi.fn(),
    minimize: vi.fn(),
    toggleMaximize: vi.fn(),
    closeWindow: vi.fn(),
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
      "file.sep1",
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
});

describe("Edit menu", () => {
  let actions: MenuActions;
  let sections: MenuSection[];

  beforeEach(() => {
    actions = spyActions();
    sections = buildMenu(baseState(), actions, en);
  });

  it("ships the full editor surface, all disabled until M3", () => {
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
      "edit.sep3",
      "edit.preferences",
    ]);
    for (const c of edit.commands) {
      if (c.role === "separator" || c.id === "edit.preferences") continue;
      expect(c.enabled).toBe(false);
      expect(c.run).toBeUndefined(); // placeholders ship without callbacks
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
  });

  it("Connection list checkbox mirrors the effective collapse state (inverted)", () => {
    // Default: Minimal starts collapsed -> unchecked.
    let sections = buildMenu(baseState(), actions, en);
    expect(find(sections, "view.sidebar").checked).toBe(false);

    // User expands it via the per-mode override -> checked.
    sections = buildMenu(
      baseState({
        settings: { ...structuredClone(DEFAULT_SETTINGS), sidebarCollapsed: { minimal: false } },
      }),
      actions,
      en,
    );
    expect(find(sections, "view.sidebar").checked).toBe(true);

    // Toggle action is wired.
    find(sections, "view.sidebar").run!();
    expect(actions.toggleSidebar).toHaveBeenCalledTimes(1);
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
});

describe("Window menu", () => {
  let actions: MenuActions;
  let sections: MenuSection[];

  beforeEach(() => {
    actions = spyActions();
    sections = buildMenu(baseState(), actions, en);
  });

  it("ships minimize / maximize / close in order", () => {
    const win = sections.find((s) => s.id === "window")!;
    expect(win.commands.map((c) => c.id)).toEqual([
      "window.minimize",
      "window.maximize",
      "window.sep1",
      "window.close",
    ]);
    expect(find(sections, "window.minimize").label).toBe(en.menu.minimize);
    // Neutral default label; the MenuBar rewrites it from live window state.
    expect(find(sections, "window.maximize").label).toBe(en.menu.maximize);
    expect(find(sections, "window.close").label).toBe(en.menu.closeWindow);
  });

  it("window items carry no checked state and run their actions", () => {
    for (const id of ["window.minimize", "window.maximize", "window.close"]) {
      expect(find(sections, id).checked).toBeUndefined();
    }
    find(sections, "window.minimize").run!();
    find(sections, "window.maximize").run!();
    find(sections, "window.close").run!();
    expect(actions.minimize).toHaveBeenCalledTimes(1);
    expect(actions.toggleMaximize).toHaveBeenCalledTimes(1);
    expect(actions.closeWindow).toHaveBeenCalledTimes(1);
  });
});

describe("Help menu", () => {
  it("single About item runs openAbout", () => {
    const actions = spyActions();
    const sections = buildMenu(baseState(), actions, en);
    const help = sections.find((s) => s.id === "help")!;
    expect(help.commands).toHaveLength(1);
    expect(help.commands[0].id).toBe("help.about");
    expect(help.commands[0].label).toBe(en.menu.about);
    help.commands[0].run!();
    expect(actions.openAbout).toHaveBeenCalledTimes(1);
  });
});