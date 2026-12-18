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
import { selectActiveMode, selectModes, selectSidebarCollapsed } from "../state/store";
import type { en } from "../i18n/en";
import { modKey, modShortcut } from "../util/platform";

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
  openManager: () => void;
  openSettings: () => void;
  openPalette: () => void;
  openAbout: () => void;
  toggleSidebar: () => void;
  setMode: (id: string) => void;
  deleteSelected: () => void;
  testSelected: () => void;
  reload: () => void;
  minimize: () => void;
  toggleMaximize: () => void;
  closeWindow: () => void;
}

/** Build the full menu model for the current state. Sections render in
 * array order; hidden commands are filtered out by the renderer (kept here
 * as data so tests can assert visibility rules). */
export function buildMenu(state: AppState, actions: MenuActions, t: typeof en): MenuSection[] {
  const hasSelection = state.selectedConnectionId !== null;
  const activeMode = selectActiveMode(state);
  const collapsed = selectSidebarCollapsed(state);
  const modes = selectModes(state);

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
        { id: "file.sep1", role: "separator" },
        { id: "file.exit", label: t.menu.exit, run: actions.closeWindow },
      ],
    },
    {
      id: "edit",
      label: t.menu.edit,
      commands: [
        // Editor commands arrive with the query editor (M3); disabled until
        // then so the full surface is visible.
        { id: "edit.undo", label: t.menu.undo, shortcut: modKey("Z"), enabled: false },
        { id: "edit.redo", label: t.menu.redo, shortcut: modKey("Y"), enabled: false },
        { id: "edit.sep1", role: "separator" },
        { id: "edit.cut", label: t.menu.cut, shortcut: modKey("X"), enabled: false },
        { id: "edit.copy", label: t.menu.copy, shortcut: modKey("C"), enabled: false },
        { id: "edit.paste", label: t.menu.paste, shortcut: modKey("V"), enabled: false },
        { id: "edit.selectAll", label: t.menu.selectAll, shortcut: modKey("A"), enabled: false },
        { id: "edit.sep2", role: "separator" },
        { id: "edit.find", label: t.menu.find, shortcut: modKey("F"), enabled: false },
        { id: "edit.sep3", role: "separator" },
        { id: "edit.preferences", label: t.menu.preferences, shortcut: modKey(","), run: actions.openSettings },
      ],
    },
    {
      id: "view",
      label: t.menu.view,
      commands: [
        {
          id: "view.sidebar",
          label: t.menu.connectionList,
          checked: !collapsed,
          run: actions.toggleSidebar,
        },
        { id: "view.sep1", role: "separator" },
        ...modes.map((m) => ({
          id: `view.mode.${m.id}`,
          label: `${t.menu.switchMode}: ${m.name}`,
          checked: activeMode.id === m.id,
          run: () => actions.setMode(m.id),
        })),
        { id: "view.sep2", role: "separator" },
        { id: "view.reload", label: t.menu.reload, shortcut: modKey("R"), run: actions.reload },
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
        { id: "tools.test", label: t.menu.testConnection, enabled: hasSelection, run: actions.testSelected },
        { id: "tools.delete", label: t.menu.deleteConnection, enabled: hasSelection, run: actions.deleteSelected },
      ],
    },
    {
      id: "window",
      label: t.menu.window,
      commands: [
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
      commands: [{ id: "help.about", label: t.menu.about, run: actions.openAbout }],
    },
  ];
}