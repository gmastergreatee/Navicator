// @vitest-environment jsdom
/**
 * MenuBar interaction contract (src/components/MenuBar.tsx). The menu MODEL
 * is covered in src/menus/model.test.ts; this file tests the renderer:
 * open/close/toggle, mouse-open parks the cursor (clean, no row highlighted)
 * while keyboard-open lands the cursor on the first runnable item,
 * hover-switch only while open, outside-click close, the full keyboard
 * surface (Alt/F10, arrows, Enter/Space, Escape), cursor stepping that skips
 * separators and disabled items, per-section dropdown anchoring, checked
 * markers, shortcut labels, and the live Maximize/Restore label.
 */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { act } from "react";
import type { editor } from "monaco-editor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MenuBar from "./MenuBar";
import { store } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import { en } from "../i18n/en";
import { isWindowMaximized } from "../util/window";
import { modCombo, modKey } from "../util/platform";
import { resetActiveEditor, setActiveEditor } from "../editor/activeEditor";
import { dockClose, dockStore } from "../dock/dockStore";
import { PANEL_ID, findPanelOfType } from "../dock/layout";
import { resetGridStore, gridStore } from "../editor/gridStore";
import type { GridDoc } from "../editor/gridStore";
import { newTab, resetWorkspace, workspace } from "../editor/workspace";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
// Audit #45: Tools > Delete connection confirms through the Tauri dialog.
const dialogConfirm = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ confirm: dialogConfirm }));
vi.mock("../util/window", () => ({
  closeWindow: vi.fn(),
  isWindowMaximized: vi.fn(async () => false),
  minimizeWindow: vi.fn(),
  reloadWebview: vi.fn(),
  toggleMaximizeWindow: vi.fn(),
  // Fix E (E4): dockStore -> panelWindows now imports this; false keeps the
  // panel-window manager inert in jsdom.
  tauriAvailable: () => false,
}));

function resetStore(): void {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  store.set({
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
    panelPickerOpen: false,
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
  });
  // Stage F: editor-menu enablement reads the active-editor registry — every
  // test starts from "no tab mounted" unless it registers one itself.
  resetActiveEditor();
  // M4 Stage F: grid-document gating starts from "no grid doc" too.
  resetGridStore();
}

function renderBar() {
  const view = render(<MenuBar />);
  const bar = view.container.querySelector<HTMLElement>(".nv-menubar")!;
  return { ...view, bar };
}

function sectionButton(bar: HTMLElement, label: string): HTMLButtonElement {
  const btn = [...bar.querySelectorAll<HTMLButtonElement>(".nv-menubar-item")].find(
    (b) => b.textContent === label,
  );
  if (!btn) throw new Error(`section button not found: ${label}`);
  return btn;
}

/** Index of the cursor-active menu item (data-active), or -1. */
function activeItemIndex(container: HTMLElement): number {
  const items = [...container.querySelectorAll<HTMLElement>(".nv-menu-item")];
  return items.findIndex((el) => el.hasAttribute("data-active"));
}

function menuItems(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(".nv-menu-item")];
}

/** Audit #142: dockStore is a module singleton — the opt-in panels opened by
 *  earlier tests leak into later ones. Close all three so checkmark
 *  expectations are deterministic. */
function closeOptInPanels(): void {
  for (const id of [PANEL_ID.history, PANEL_ID.snippets, PANEL_ID.queryLog]) {
    if (dockStore.getState().layout.panels[id]) dockClose(id);
  }
}

describe("MenuBar rendering", () => {
  beforeEach(resetStore);
  afterEach(cleanup);

  it("renders the six sections in order with i18n labels", () => {
    const { bar } = renderBar();
    expect(bar.getAttribute("role")).toBe("menubar");
    const labels = [...bar.querySelectorAll(".nv-menubar-item")].map((b) => b.textContent);
    expect(labels).toEqual([
      en.menu.file,
      en.menu.edit,
      en.menu.view,
      en.menu.tools,
      en.menu.window,
      en.menu.help,
    ]);
  });

  it("each dropdown anchors inside its own section wrapper (aligns to its label)", () => {
    const { bar, container } = renderBar();
    const sections = [...container.querySelectorAll(".nv-menu-section")];
    // One positioned wrapper per section, each containing its label button.
    expect(sections.length).toBe(6);
    for (const sec of sections) {
      expect(sec.querySelector(".nv-menubar-item")).not.toBeNull();
    }

    // The open dropdown is a child of ITS OWN section wrapper — so its left
    // edge aligns with that label, not the window edge.
    fireEvent.click(sectionButton(bar, en.menu.edit));
    const dropdown = container.querySelector(".nv-menu-dropdown")!;
    expect(container.querySelectorAll(".nv-menu-dropdown").length).toBe(1);
    expect(dropdown.parentElement?.classList.contains("nv-menu-section")).toBe(true);
    expect(dropdown.parentElement?.contains(sectionButton(bar, en.menu.edit))).toBe(true);
  });
});

describe("MenuBar mouse interaction", () => {
  beforeEach(resetStore);
  afterEach(cleanup);

  it("click opens a section; clicking it again closes it", () => {
    const { bar, container } = renderBar();
    const fileBtn = sectionButton(bar, en.menu.file);

    fireEvent.click(fileBtn);
    expect(fileBtn.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
    expect(menuItems(container).map((m) => m.querySelector(".nv-menu-label")?.textContent)).toEqual([
      en.menu.newConnection,
      en.menu.connectionManager,
      en.menu.newQuery,
      en.menu.openPanel,
      en.menu.openFile,
      en.menu.save,
      en.menu.saveFile,
      en.menu.exit,
    ]);

    fireEvent.click(fileBtn);
    expect(fileBtn.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it("clicking another section while one is open switches to it", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    fireEvent.click(sectionButton(bar, en.menu.tools));

    expect(sectionButton(bar, en.menu.tools).getAttribute("aria-expanded")).toBe("true");
    expect(sectionButton(bar, en.menu.file).getAttribute("aria-expanded")).toBe("false");
    expect(menuItems(container)[0].querySelector(".nv-menu-label")?.textContent).toBe(
      en.menu.commandPalette,
    );
    expect(activeItemIndex(container)).toBe(-1); // switching opens clean
  });

  it("hovering a section switches ONLY while a dropdown is open", () => {
    const { bar, container } = renderBar();

    // Nothing open: hovering must not open anything.
    fireEvent.mouseEnter(sectionButton(bar, en.menu.view));
    expect(container.querySelector('[role="menu"]')).toBeNull();

    // Open File, then hover Tools -> switches.
    fireEvent.click(sectionButton(bar, en.menu.file));
    fireEvent.mouseEnter(sectionButton(bar, en.menu.tools));
    expect(sectionButton(bar, en.menu.tools).getAttribute("aria-expanded")).toBe("true");
    expect(menuItems(container)[0].querySelector(".nv-menu-label")?.textContent).toBe(
      en.menu.commandPalette,
    );

    // Hovering the ALREADY-open section keeps it open (no flicker/close).
    fireEvent.mouseEnter(sectionButton(bar, en.menu.tools));
    expect(sectionButton(bar, en.menu.tools).getAttribute("aria-expanded")).toBe("true");
  });

  it("hover-switching between sections opens clean (no row highlighted)", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    expect(activeItemIndex(container)).toBe(-1); // mouse-open parks the cursor

    fireEvent.mouseEnter(sectionButton(bar, en.menu.tools));
    expect(sectionButton(bar, en.menu.tools).getAttribute("aria-expanded")).toBe("true");
    expect(activeItemIndex(container)).toBe(-1); // the switch also parks it
  });

  it("mousedown outside the bar closes the open dropdown", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    expect(container.querySelector('[role="menu"]')).not.toBeNull();

    fireEvent.mouseDown(document.body);
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it("mousedown inside the bar does not close via the outside handler", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    fireEvent.mouseDown(bar);
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
  });

  it("clicking a menu item runs it, closes the dropdown and refocuses the section", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    const newItem = menuItems(container)[0];
    expect(newItem.querySelector(".nv-menu-label")?.textContent).toBe(en.menu.newConnection);

    fireEvent.click(newItem);
    expect(store.getState().managerOpen).toBe(true); // openManager(null)
    expect(store.getState().editingId).toBeNull();
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(sectionButton(bar, en.menu.file));
  });

  // Audit #43: File > New query — selection-gated, creates a real workspace tab.
  it("New query creates a query tab for the selected connection", () => {
    resetWorkspace();
    store.set({ selectedConnectionId: "c1" });
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    const nq = menuItems(container).find(
      (el) => el.querySelector(".nv-menu-label")?.textContent === en.menu.newQuery,
    );
    expect(nq).toBeDefined();
    fireEvent.click(nq!);
    const tabs = Object.values(workspace.getState().tabs);
    expect(tabs.map((t) => t.connectionId)).toEqual(["c1"]);
    expect(tabs[0].kind).toBe("editor");
    expect((tabs[0] as { sqlText: string }).sqlText).toBe("");
  });

  // Audit #110: New query clears the selected tree node — NodeDetail covers
  // the tab strip, so without this the brand-new tab is invisible.
  it("New query clears a selected tree node so the tab strip is visible", () => {
    resetWorkspace();
    store.set({
      selectedConnectionId: "c1",
      selectedNode: { id: "table:x", kind: "table", label: "T", has_children: false, meta: {} },
    });
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    const nq = menuItems(container).find(
      (el) => el.querySelector(".nv-menu-label")?.textContent === en.menu.newQuery,
    );
    expect(nq).toBeDefined();
    fireEvent.click(nq!);
    expect(store.getState().selectedNode).toBeNull(); // selection cleared
    expect(Object.values(workspace.getState().tabs)).toHaveLength(1); // tab still created
  });

  // Dead-end fix: File > New query must RE-CREATE the built-in editor panel
  // when the user closed it — a bare dockActivate would throw "unknown panel
  // id" and the click would die with nothing on screen.
  it("New query re-creates a closed editor panel on screen", () => {
    resetWorkspace();
    store.set({ selectedConnectionId: "c1" });
    if (dockStore.getState().layout.panels[PANEL_ID.queryEditor]) {
      dockClose(PANEL_ID.queryEditor);
    }
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    const nq = menuItems(container).find(
      (el) => el.querySelector(".nv-menu-label")?.textContent === en.menu.newQuery,
    );
    expect(nq).toBeDefined();
    fireEvent.click(nq!);
    expect(findPanelOfType(dockStore.getState().layout, "queryEditor")).not.toBeNull();
    expect(Object.values(workspace.getState().tabs)).toHaveLength(1);
    // leave the shared dock singleton clean for the next tests
    dockClose(PANEL_ID.queryEditor);
  });

  // Audit #113: Alt+<letter> opens the matching top menu from anywhere.
  describe("Alt mnemonics (audit #113)", () => {
    it("Alt+F in the bar opens File with the cursor on the first runnable item", () => {
      const { bar, container } = renderBar();
      fireEvent.keyDown(bar, { key: "f", altKey: true });
      expect(sectionButton(bar, en.menu.file).getAttribute("aria-expanded")).toBe("true");
      expect(container.querySelector('[role="menu"]')).not.toBeNull();
      expect(activeItemIndex(container)).toBeGreaterThanOrEqual(0); // keyboard-open
    });

    it("Alt+V switches an open File to View", () => {
      const { bar, container } = renderBar();
      fireEvent.keyDown(bar, { key: "f", altKey: true });
      fireEvent.keyDown(bar, { key: "v", altKey: true });
      expect(sectionButton(bar, en.menu.view).getAttribute("aria-expanded")).toBe("true");
      expect(sectionButton(bar, en.menu.file).getAttribute("aria-expanded")).toBe("false");
      expect(container.querySelectorAll(".nv-menu-dropdown")).toHaveLength(1);
    });

    it("Alt+F on the already-open File closes it", () => {
      const { bar, container } = renderBar();
      fireEvent.keyDown(bar, { key: "f", altKey: true });
      expect(sectionButton(bar, en.menu.file).getAttribute("aria-expanded")).toBe("true");
      fireEvent.keyDown(bar, { key: "f", altKey: true });
      expect(sectionButton(bar, en.menu.file).getAttribute("aria-expanded")).toBe("false");
      expect(container.querySelector(".nv-menu-dropdown")).toBeNull();
    });

    it("Alt+T from outside the bar opens Tools and focuses its button", () => {
      const { bar, container } = renderBar();
      fireEvent.keyDown(document.body, { key: "t", altKey: true });
      expect(sectionButton(bar, en.menu.tools).getAttribute("aria-expanded")).toBe("true");
      expect(document.activeElement).toBe(sectionButton(bar, en.menu.tools));
      expect(container.querySelector('[role="menu"]')).not.toBeNull();
    });

    it("Ctrl+Alt+F (AltGr-style chord) is ignored", () => {
      const { bar, container } = renderBar();
      fireEvent.keyDown(bar, { key: "f", altKey: true, ctrlKey: true });
      expect(sectionButton(bar, en.menu.file).getAttribute("aria-expanded")).toBe("false");
      expect(container.querySelector('[role="menu"]')).toBeNull();
    });

    it("Alt+Q (no matching section) does nothing", () => {
      const { bar, container } = renderBar();
      fireEvent.keyDown(bar, { key: "q", altKey: true });
      expect(container.querySelector('[role="menu"]')).toBeNull();
      // the bare-Alt path still works afterwards
      fireEvent.keyDown(bar, { key: "Alt" });
      expect(document.activeElement).toBe(sectionButton(bar, en.menu.file));
    });

    // Audit #157: the window listener's deps omit openSection and
    // sectionForAltLetter — both only read `sections` (plus stable setters),
    // which the listed dep covers transitively. Pin that the mapping stays
    // live across a sections rebuild (editorActive dep).
    it("Alt+letter still maps after a sections rebuild", () => {
      const { bar } = renderBar();
      act(() => {
        setActiveEditor({} as editor.IStandaloneCodeEditor, "c1", "t1"); // editorActive dep → rebuild
      });
      try {
        fireEvent.keyDown(document.body, { key: "t", altKey: true });
        expect(sectionButton(bar, en.menu.tools).getAttribute("aria-expanded")).toBe("true");
      } finally {
        resetActiveEditor();
      }
    });
  });

  it("New query is disabled without a selection and clicking does nothing", () => {
    resetWorkspace();
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    const nq = menuItems(container).find(
      (el) => el.querySelector(".nv-menu-label")?.textContent === en.menu.newQuery,
    );
    expect(nq).toBeDefined();
    expect((nq as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(nq!); // disabled button swallows the click
    expect(Object.keys(workspace.getState().tabs)).toHaveLength(0);
  });
});

describe("MenuBar keyboard interaction", () => {
  beforeEach(resetStore);
  afterEach(cleanup);

  it("F10 and Alt focus the first section button", () => {
    const { bar } = renderBar();
    const fileBtn = sectionButton(bar, en.menu.file);

    fireEvent.keyDown(bar, { key: "F10" });
    expect(document.activeElement).toBe(fileBtn);

    // Blur, then Alt (no modifiers) re-focuses.
    (document.activeElement as HTMLElement)?.blur();
    fireEvent.keyDown(bar, { key: "Alt" });
    expect(document.activeElement).toBe(fileBtn);

    // Alt WITH ctrl/meta is a different shortcut (not menu focus).
    (document.activeElement as HTMLElement)?.blur();
    fireEvent.keyDown(bar, { key: "Alt", ctrlKey: true });
    expect(document.activeElement).not.toBe(fileBtn);
  });

  it("F10 while a dropdown is open closes it and refocuses the section", () => {
    const { bar, container } = renderBar();
    const fileBtn = sectionButton(bar, en.menu.file);
    fireEvent.click(fileBtn);
    expect(container.querySelector('[role="menu"]')).not.toBeNull();

    fireEvent.keyDown(bar, { key: "F10" });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(fileBtn);
  });

  it("arrow keys move focus between sections while the bar is closed (wrapping)", () => {
    const { bar } = renderBar();
    const fileBtn = sectionButton(bar, en.menu.file);
    const editBtn = sectionButton(bar, en.menu.edit);
    const helpBtn = sectionButton(bar, en.menu.help);

    fireEvent.focus(fileBtn); // sets focusId
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    expect(document.activeElement).toBe(editBtn);

    fireEvent.keyDown(bar, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(fileBtn);

    // Wrapping backwards from the first section lands on the last.
    fireEvent.focus(fileBtn);
    fireEvent.keyDown(bar, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(helpBtn);
  });

  it("the open list publishes the keyboard cursor via aria-activedescendant (audit #64)", () => {
    const { bar, container } = renderBar();
    // Mouse-open parks the cursor: no activedescendant published.
    fireEvent.click(sectionButton(bar, en.menu.file));
    const menu = container.querySelector('[role="menu"]')!;
    expect(menu.hasAttribute("aria-activedescendant")).toBe(false);

    // Keyboard cursor on the first runnable item → it is announced.
    fireEvent.keyDown(bar, { key: "ArrowDown" });
    expect(menu.getAttribute("aria-activedescendant")).toBe("nv-menuitem-file-0");
    const described = container.querySelector(`#${CSS.escape("nv-menuitem-file-0")}`);
    expect(described?.getAttribute("role")).toBe("menuitem");

    // Cursor moves → the announcement follows.
    fireEvent.keyDown(bar, { key: "ArrowDown" });
    expect(menu.getAttribute("aria-activedescendant")).toBe("nv-menuitem-file-1");
  });

  it("type-ahead jumps to the next item starting with the typed letter (audit #87)", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file)); // mouse-open: cursor parked
    // File: new(0) manager(1) newQuery(2) openPanel(3) open(4) save(5)
    // saveAs(6) exit(7); newQuery/open/save/saveAs are disabled without a
    // selection in this state.
    fireEvent.keyDown(bar, { key: "n" }); // "New connection…"
    expect(activeItemIndex(container)).toBe(0);
    fireEvent.keyDown(bar, { key: "c" }); // "Connection manager…"
    expect(activeItemIndex(container)).toBe(1);
    fireEvent.keyDown(bar, { key: "z" }); // no match → cursor untouched
    expect(activeItemIndex(container)).toBe(1);
  });

  it("type-ahead skips disabled items and wraps around (audit #87)", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    fireEvent.keyDown(bar, { key: "s" }); // "Save"/"Save file…" disabled → no match
    expect(activeItemIndex(container)).toBe(-1);
    fireEvent.keyDown(bar, { key: "e" }); // "Exit" (7)
    expect(activeItemIndex(container)).toBe(7);
    fireEvent.keyDown(bar, { key: "n" }); // wraps past the end → "New connection…" (0)
    expect(activeItemIndex(container)).toBe(0);
  });

  it("Home/End jump the cursor to the first/last runnable item (audit #88)", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    expect(activeItemIndex(container)).toBe(-1); // parked
    fireEvent.keyDown(bar, { key: "End" }); // last runnable: Exit
    expect(activeItemIndex(container)).toBe(7);
    fireEvent.keyDown(bar, { key: "Home" }); // first runnable: New connection…
    expect(activeItemIndex(container)).toBe(0);
  });

  it("Enter / ArrowDown / Space open the focused section (or the first one)", () => {
    const { bar, container } = renderBar();
    const viewBtn = sectionButton(bar, en.menu.view);

    fireEvent.focus(viewBtn);
    fireEvent.keyDown(bar, { key: "Enter" });
    expect(sectionButton(bar, en.menu.view).getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector('[role="menu"]')).not.toBeNull();

    cleanup();
    resetStore();
    const bar2 = renderBar().bar;
    fireEvent.keyDown(bar2, { key: "ArrowDown" }); // no focusId -> first section
    expect(sectionButton(bar2, en.menu.file).getAttribute("aria-expanded")).toBe("true");

    cleanup();
    resetStore();
    const bar3 = renderBar().bar;
    fireEvent.keyDown(bar3, { key: " " });
    expect(sectionButton(bar3, en.menu.file).getAttribute("aria-expanded")).toBe("true");
  });

  it("keyboard-open lands the cursor on the first runnable item", () => {
    const { bar, container } = renderBar();
    fireEvent.focus(sectionButton(bar, en.menu.view));
    fireEvent.keyDown(bar, { key: "Enter" });
    // View: the Connection list item (index 0) is runnable -> cursor on it.
    expect(activeItemIndex(container)).toBe(0);
  });

  it("mouse-open parks the cursor; up/down walk the items (skipping separators and disabled, wrapping)", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    // Mouse-opened menus open CLEAN: no row highlighted (cursor parked at -1).
    expect(activeItemIndex(container)).toBe(-1);

    // Rendered File items (separators are .nv-menu-sep, not .nv-menu-item):
    // new(0) manager(1) newQuery(2) openPanel(3) open(4) save(5) saveAs(6)
    // exit(7) — newQuery/open/save/saveAs are disabled without a selected
    // connection / mounted editor in this test state.
    fireEvent.keyDown(bar, { key: "ArrowDown" }); // parked -> first runnable
    expect(activeItemIndex(container)).toBe(0);

    fireEvent.keyDown(bar, { key: "ArrowDown" });
    expect(activeItemIndex(container)).toBe(1);

    fireEvent.keyDown(bar, { key: "ArrowDown" }); // steps over separator + disabled; openPanel is runnable
    expect(activeItemIndex(container)).toBe(3);

    fireEvent.keyDown(bar, { key: "ArrowUp" }); // back over them
    expect(activeItemIndex(container)).toBe(1);

    fireEvent.keyDown(bar, { key: "ArrowUp" });
    expect(activeItemIndex(container)).toBe(0);

    // Wrap: up from the first item lands on the last runnable.
    fireEvent.keyDown(bar, { key: "ArrowUp" });
    expect(activeItemIndex(container)).toBe(7);
  });

  it("ArrowUp from a parked cursor lands on the last runnable item", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    expect(activeItemIndex(container)).toBe(-1);

    fireEvent.keyDown(bar, { key: "ArrowUp" });
    expect(activeItemIndex(container)).toBe(7); // Exit is the last runnable
  });

  it("the cursor stays put when every other item is disabled (Tools, no selection)", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.tools));
    // Mouse-open parks the cursor; Tools: palette(0) enabled, runQuery(2) +
    // runAll(3) disabled without a tab, test(5) + delete(6) without selection.
    expect(activeItemIndex(container)).toBe(-1);

    fireEvent.keyDown(bar, { key: "ArrowDown" });
    expect(activeItemIndex(container)).toBe(0); // parked -> first runnable
    fireEvent.keyDown(bar, { key: "ArrowUp" });
    expect(activeItemIndex(container)).toBe(0); // nothing else runnable -> stays
  });

  it("left/right arrows switch sections while a dropdown is open", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.view));

    fireEvent.keyDown(bar, { key: "ArrowRight" });
    expect(sectionButton(bar, en.menu.tools).getAttribute("aria-expanded")).toBe("true");
    expect(menuItems(container)[0].querySelector(".nv-menu-label")?.textContent).toBe(
      en.menu.commandPalette,
    );

    fireEvent.keyDown(bar, { key: "ArrowLeft" });
    expect(sectionButton(bar, en.menu.view).getAttribute("aria-expanded")).toBe("true");
  });

  it("Enter and Space run the cursor item, close the menu and refocus the section", () => {
    const { bar, container } = renderBar();
    const editBtn = sectionButton(bar, en.menu.edit);
    fireEvent.click(editBtn);
    // Mouse-open parked the cursor; Enter falls back to the first runnable
    // item (Preferences — the only runnable one).
    fireEvent.keyDown(bar, { key: "Enter" });
    expect(store.getState().settingsOpen).toBe(true); // openSettings()
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(editBtn);

    cleanup();
    resetStore();
    const second = renderBar();
    fireEvent.click(sectionButton(second.bar, en.menu.file));
    fireEvent.keyDown(second.bar, { key: " " }); // Space runs file.new
    expect(store.getState().managerOpen).toBe(true);
    expect(second.container.querySelector('[role="menu"]')).toBeNull();
  });

  it("Escape closes the dropdown and refocuses the section button", () => {
    const { bar, container } = renderBar();
    const fileBtn = sectionButton(bar, en.menu.file);
    fireEvent.click(fileBtn);

    fireEvent.keyDown(bar, { key: "Escape" });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(fileBtn);
  });

  it("Escape while closed is a harmless no-op", () => {
    const { bar, container } = renderBar();
    expect(() => fireEvent.keyDown(bar, { key: "Escape" })).not.toThrow();
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it("unhandled keys do nothing", () => {
    const { bar, container } = renderBar();
    fireEvent.keyDown(bar, { key: "a" });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).not.toBe(sectionButton(bar, en.menu.file));
  });
});

describe("MenuBar global Alt/F10 (audit #42)", () => {
  beforeEach(resetStore);
  afterEach(cleanup);

  /** Focus an element OUTSIDE the bar (stands in for Monaco/tree/grid focus). */
  function focusOutside(): HTMLInputElement {
    const el = document.createElement("input");
    document.body.appendChild(el);
    el.focus();
    return el;
  }

  it("Alt from OUTSIDE the bar focuses the first section button", () => {
    const { bar } = renderBar();
    focusOutside();
    fireEvent.keyDown(window, { key: "Alt" });
    expect(document.activeElement).toBe(sectionButton(bar, en.menu.file));
  });

  it("F10 from outside the bar focuses the first section button", () => {
    const { bar } = renderBar();
    focusOutside();
    fireEvent.keyDown(window, { key: "F10" });
    expect(document.activeElement).toBe(sectionButton(bar, en.menu.file));
  });

  it("Alt with ctrl/meta (AltGr-style chord) is ignored", () => {
    const outside = focusOutside();
    fireEvent.keyDown(window, { key: "Alt", ctrlKey: true });
    expect(document.activeElement).toBe(outside);
    fireEvent.keyDown(window, { key: "Alt", metaKey: true });
    expect(document.activeElement).toBe(outside);
  });

  it("auto-repeat is ignored so held keys never steal focus back", () => {
    const outside = focusOutside();
    fireEvent.keyDown(window, { key: "Alt", repeat: true });
    expect(document.activeElement).toBe(outside);
  });

  it("keys originating inside the bar are left to the bar's own handler", () => {
    const { bar } = renderBar();
    const fileBtn = sectionButton(bar, en.menu.file);
    fileBtn.focus();
    // The global listener must skip (target inside the bar); the bar-level
    // Alt handling still runs and keeps focus on the first section.
    fireEvent.keyDown(fileBtn, { key: "Alt" });
    expect(document.activeElement).toBe(fileBtn);
  });

  it("unmounting removes the global listener (no focus steal afterwards)", () => {
    renderBar();
    cleanup();
    const outside = focusOutside();
    expect(() => fireEvent.keyDown(window, { key: "Alt" })).not.toThrow();
    expect(document.activeElement).toBe(outside);
  });
});

describe("MenuBar rendered content", () => {
  beforeEach(resetStore);
  afterEach(cleanup);

  it("runs the action wired by the model (File > Connection manager)", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    const items = menuItems(container);
    fireEvent.click(items[1]); // file.manager
    expect(store.getState().managerOpen).toBe(true);
  });

  it("renders platform-correct shortcut labels", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    const shortcuts = [...container.querySelectorAll(".nv-menu-shortcut")].map(
      (s) => s.textContent,
    );
    expect(shortcuts).toContain(modKey("N"));
  });

  it("Tools items are disabled without a selection and enabled with one", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.tools));
    const testBtn = menuItems(container).find(
      (m) => m.querySelector(".nv-menu-label")?.textContent === en.menu.testConnection,
    )!;
    const deleteBtn = menuItems(container).find(
      (m) => m.querySelector(".nv-menu-label")?.textContent === en.menu.deleteConnection,
    )!;
    expect((testBtn as HTMLButtonElement).disabled).toBe(true);
    expect((deleteBtn as HTMLButtonElement).disabled).toBe(true);

    cleanup();
    resetStore();
    store.set({ selectedConnectionId: "c1" });
    const view = renderBar();
    fireEvent.click(sectionButton(view.bar, en.menu.tools));
    const items = menuItems(view.container);
    const testBtn2 = items.find(
      (m) => m.querySelector(".nv-menu-label")?.textContent === en.menu.testConnection,
    )!;
    expect((testBtn2 as HTMLButtonElement).disabled).toBe(false);
  });

  // Audit #45: Tools > Delete connection asks natively before deleting.
  it("delete confirms with the connection name and deletes on accept", async () => {
    dialogConfirm.mockResolvedValue(true);
    store.set({
      connections: [{ id: "c1", name: "LiveDb", engine: "sqlserver", host: "h", port: 1433, database: "d", username: "u", password: null, integratedAuth: true } as never],
      selectedConnectionId: "c1",
    });
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.tools));
    const delBtn = menuItems(container).find(
      (m) => m.querySelector(".nv-menu-label")?.textContent === en.menu.deleteConnection,
    )!;
    fireEvent.click(delBtn);
    await waitFor(() => expect(dialogConfirm).toHaveBeenCalledTimes(1));
    expect(dialogConfirm.mock.calls[0][0]).toBe('Delete connection "LiveDb"?');
    await waitFor(() => expect(store.getState().connections).toHaveLength(0));
  });

  it("delete aborts when the confirm is dismissed", async () => {
    dialogConfirm.mockResolvedValue(false);
    store.set({
      connections: [{ id: "c1", name: "LiveDb", engine: "sqlserver", host: "h", port: 1433, database: "d", username: "u", password: null, integratedAuth: true } as never],
      selectedConnectionId: "c1",
    });
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.tools));
    const delBtn = menuItems(container).find(
      (m) => m.querySelector(".nv-menu-label")?.textContent === en.menu.deleteConnection,
    )!;
    fireEvent.click(delBtn);
    await waitFor(() => expect(dialogConfirm).toHaveBeenCalledTimes(1));
    // Flush pending microtasks, then assert the connection survived.
    await act(async () => {
      await Promise.resolve();
    });
    expect(store.getState().connections).toHaveLength(1);
  });

  it("delete on a dangling selection confirms with the plain label", async () => {
    dialogConfirm.mockResolvedValue(false);
    store.set({ selectedConnectionId: "ghost" }); // no matching connection row
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.tools));
    const delBtn = menuItems(container).find(
      (m) => m.querySelector(".nv-menu-label")?.textContent === en.menu.deleteConnection,
    )!;
    fireEvent.click(delBtn);
    await waitFor(() => expect(dialogConfirm).toHaveBeenCalledTimes(1));
    expect(dialogConfirm.mock.calls[0][0]).toBe(en.menu.deleteConnection);
  });

  // Audit #117: both awaits inside the confirm-open IIFE were bare — a dead
  // dialog plugin or a rejected delete was an unhandled rejection with zero
  // feedback. The confirm falls back to the native shim; the failure alerts.
  it("falls back to the native confirm when the dialog plugin fails", async () => {
    dialogConfirm.mockRejectedValue(new Error("plugin dead"));
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    store.set({
      connections: [{ id: "c1", name: "LiveDb", engine: "sqlserver", host: "h", port: 1433, database: "d", username: "u", password: null, integratedAuth: true } as never],
      selectedConnectionId: "c1",
    });
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.tools));
    const delBtn = menuItems(container).find(
      (m) => m.querySelector(".nv-menu-label")?.textContent === en.menu.deleteConnection,
    )!;
    fireEvent.click(delBtn);
    await waitFor(() => expect(store.getState().connections).toHaveLength(0));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0][0]).toBe('Delete connection "LiveDb"?');
    confirmSpy.mockRestore();
  });

  it("a dismissed native fallback aborts the delete", async () => {
    dialogConfirm.mockRejectedValue("boom");
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    store.set({
      connections: [{ id: "c1", name: "LiveDb", engine: "sqlserver", host: "h", port: 1433, database: "d", username: "u", password: null, integratedAuth: true } as never],
      selectedConnectionId: "c1",
    });
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.tools));
    const delBtn = menuItems(container).find(
      (m) => m.querySelector(".nv-menu-label")?.textContent === en.menu.deleteConnection,
    )!;
    fireEvent.click(delBtn);
    await act(async () => {
      await Promise.resolve();
    });
    expect(store.getState().connections).toHaveLength(1);
    confirmSpy.mockRestore();
  });

  it("alerts when the delete itself fails", async () => {
    dialogConfirm.mockResolvedValue(true);
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "connections_delete"
        ? Promise.reject(new Error("disk gone"))
        : Promise.resolve(undefined),
    );
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    store.set({
      connections: [{ id: "c1", name: "LiveDb", engine: "sqlserver", host: "h", port: 1433, database: "d", username: "u", password: null, integratedAuth: true } as never],
      selectedConnectionId: "c1",
    });
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.tools));
    const delBtn = menuItems(container).find(
      (m) => m.querySelector(".nv-menu-label")?.textContent === en.menu.deleteConnection,
    )!;
    fireEvent.click(delBtn);
    await waitFor(() => expect(alertSpy).toHaveBeenCalledTimes(1));
    expect(String(alertSpy.mock.calls[0][0])).toContain("disk gone");
    expect(store.getState().connections).toHaveLength(1); // delete rolled back
    alertSpy.mockRestore();
  });

  it("View > Connection list checkbox mirrors the effective collapse state", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.view));
    const sidebarItem = menuItems(container)[0];
    // Minimal defaults to collapsed -> the list checkbox is unchecked.
    expect(sidebarItem.getAttribute("aria-checked")).toBe("false");
    expect(sidebarItem.querySelector(".nv-menu-check")?.textContent).toBe("");

    cleanup();
    resetStore();
    // User expanded it via the per-mode override -> checked, with the mark.
    store.set({
      settings: { ...structuredClone(DEFAULT_SETTINGS), sidebarCollapsed: { minimal: false } },
    });
    const view = renderBar();
    fireEvent.click(sectionButton(view.bar, en.menu.view));
    const sidebarItem2 = menuItems(view.container)[0];
    expect(sidebarItem2.getAttribute("aria-checked")).toBe("true");
    expect(sidebarItem2.querySelector(".nv-menu-check")?.textContent).toBe("✓");
  });

  it("audit #131: View dock-panel items title their panels from the catalog", () => {
    const { bar, container } = renderBar();
    for (const label of [en.menu.queryHistory, en.menu.snippets, en.menu.queryLog]) {
      // Re-open the dropdown each time — clicking an item closes the menu.
      fireEvent.click(sectionButton(bar, en.menu.view));
      const item = menuItems(container).find(
        (m) => m.querySelector(".nv-menu-label")?.textContent === label,
      );
      expect(item).toBeTruthy();
      fireEvent.click(item!);
    }
    const panels = dockStore.getState().layout.panels;
    expect(panels[PANEL_ID.history]?.title).toBe(en.menu.queryHistory);
    expect(panels[PANEL_ID.snippets]?.title).toBe(en.menu.snippets);
    expect(panels[PANEL_ID.queryLog]?.title).toBe(en.menu.queryLog);
  });

  it("audit #142: dock-panel items carry a live checkmark for open panels", () => {
    closeOptInPanels();
    const { bar, container } = renderBar();
    // Open the View menu only when it is closed (clicking an item closes it).
    const openView = () => {
      const section = sectionButton(bar, en.menu.view);
      if (section.getAttribute("aria-expanded") !== "true") fireEvent.click(section);
    };
    const panelItem = (label: string) => {
      openView();
      const item = menuItems(container).find(
        (m) => m.querySelector(".nv-menu-label")?.textContent === label,
      );
      expect(item).toBeTruthy();
      return item!;
    };
    // Closed at start -> none of the three carries a mark.
    for (const label of [en.menu.queryHistory, en.menu.snippets, en.menu.queryLog]) {
      const item = panelItem(label);
      expect(item.getAttribute("aria-checked")).toBe("false");
      expect(item.querySelector(".nv-menu-check")?.textContent).toBe("");
    }
    // Opening Query History flips ONLY its own checkmark — the re-render is
    // driven by the dockStore subscription, not by a menu re-open.
    fireEvent.click(panelItem(en.menu.queryHistory));
    expect(dockStore.getState().layout.panels[PANEL_ID.history]).toBeTruthy();
    const reopened = panelItem(en.menu.queryHistory);
    expect(reopened.getAttribute("aria-checked")).toBe("true");
    expect(reopened.querySelector(".nv-menu-check")?.textContent).toBe("✓");
    // The other two stay unchecked.
    for (const label of [en.menu.snippets, en.menu.queryLog]) {
      expect(panelItem(label).getAttribute("aria-checked")).toBe("false");
    }
    closeOptInPanels();
  });

  it("only the active mode item is checked", () => {
    closeOptInPanels(); // #142: panel checkmarks would otherwise leak in.
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.view));
    const checked = menuItems(container)
      .filter((m) => m.getAttribute("aria-checked") === "true")
      .map((m) => m.querySelector(".nv-menu-label")?.textContent);
    expect(checked).toEqual([`${en.menu.switchMode}: Minimal`]);

    cleanup();
    resetStore();
    store.set({ settings: { ...structuredClone(DEFAULT_SETTINGS), mode: "advanced" } });
    const view = renderBar();
    fireEvent.click(sectionButton(view.bar, en.menu.view));
    const checked2 = menuItems(view.container)
      .filter((m) => m.getAttribute("aria-checked") === "true")
      .map((m) => m.querySelector(".nv-menu-label")?.textContent);
    // Advanced's layout default is sidebarCollapsed: false, so with no user
    // override the "Connection list" checkbox is checked too (DOM order:
    // the sidebar item comes first, then the mode items).
    expect(checked2).toEqual([en.menu.connectionList, `${en.menu.switchMode}: Advanced`]);
  });

  it("View > Connection list toggle runs toggleSidebarCollapsed", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.view));
    fireEvent.click(menuItems(container)[0]);
    expect(store.getState().settings.sidebarCollapsed["minimal"]).toBe(false);
    expect(invokeMock).toHaveBeenCalledWith(
      "settings_set",
      expect.objectContaining({
        key: "ui.settings",
      }),
    );
  });
});

describe("MenuBar window state (live Maximize/Restore label)", () => {
  beforeEach(resetStore);
  afterEach(() => {
    cleanup();
    vi.mocked(isWindowMaximized).mockResolvedValue(false);
  });

  it("fetches window state only when the Window menu opens", async () => {
    const { bar } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    expect(vi.mocked(isWindowMaximized)).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(sectionButton(bar, en.menu.window));
    });
    expect(vi.mocked(isWindowMaximized)).toHaveBeenCalledTimes(1);
  });

  it("shows Maximize when the window is not maximized", async () => {
    vi.mocked(isWindowMaximized).mockResolvedValue(false);
    const { bar, container } = renderBar();
    await act(async () => {
      fireEvent.click(sectionButton(bar, en.menu.window));
    });
    const labels = [...container.querySelectorAll(".nv-menu-label")].map((l) => l.textContent);
    expect(labels).toContain(en.menu.maximize);
    expect(labels).not.toContain(en.menu.restore);
  });

  it("flips to Restore when the window is maximized", async () => {
    vi.mocked(isWindowMaximized).mockResolvedValue(true);
    const { bar, container } = renderBar();
    await act(async () => {
      fireEvent.click(sectionButton(bar, en.menu.window));
    });
    const labels = [...container.querySelectorAll(".nv-menu-label")].map((l) => l.textContent);
    expect(labels).toContain(en.menu.restore);
    expect(labels).not.toContain(en.menu.maximize);
  });
});

describe("MenuBar editor enablement (M3 Stage F)", () => {
  beforeEach(resetStore);
  afterEach(cleanup);

  function itemByLabel(container: HTMLElement, label: string): HTMLButtonElement {
    const found = menuItems(container).find(
      (m) => m.querySelector(".nv-menu-label")?.textContent === label,
    );
    if (!found) throw new Error(`menu item not found: ${label}`);
    return found as HTMLButtonElement;
  }

  it("editor items render disabled while no query tab is mounted", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.edit));
    for (const item of menuItems(container)) {
      const label = item.querySelector(".nv-menu-label")?.textContent;
      if (label === en.menu.preferences) continue; // not editor-scoped
      expect((item as HTMLButtonElement).disabled).toBe(true);
    }

    fireEvent.click(sectionButton(bar, en.menu.tools));
    expect(itemByLabel(container, en.menu.runQuery).disabled).toBe(true);
    expect(itemByLabel(container, en.menu.runAll).disabled).toBe(true);
  });

  it("editor items enable once a tab is registered", () => {
    setActiveEditor({} as editor.IStandaloneCodeEditor, "c1", "t1");
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.edit));
    expect(itemByLabel(container, en.menu.undo).disabled).toBe(false);
    expect(itemByLabel(container, en.menu.formatDocument).disabled).toBe(false);

    fireEvent.click(sectionButton(bar, en.menu.tools));
    expect(itemByLabel(container, en.menu.runQuery).disabled).toBe(false);
    expect(itemByLabel(container, en.menu.runAll).disabled).toBe(false);
  });

  it("keyboard cursor skips disabled editor items (Tools, no tab)", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.tools)); // mouse-open: parked
    expect(activeItemIndex(container)).toBe(-1);
    fireEvent.keyDown(bar, { key: "ArrowDown" });
    // Palette is the only runnable item — runQuery/runAll/test/delete are off.
    expect(activeItemIndex(container)).toBe(0);
    expect(menuItems(container)[0].querySelector(".nv-menu-label")?.textContent).toBe(
      en.menu.commandPalette,
    );
  });

  it("Stage F shortcut labels render on the enabled items", () => {
    setActiveEditor({} as editor.IStandaloneCodeEditor, "c1", "t1");
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.tools));
    const shortcuts = [...container.querySelectorAll(".nv-menu-shortcut")].map((s) => s.textContent);
    // Platform-aware labels (win/linux "Ctrl+Enter", mac "⌘Enter").
    expect(shortcuts).toContain(modCombo(["ctrl", "enter"]));
    expect(shortcuts).toContain(modCombo(["ctrl", "alt", "enter"]));
  });

  // Audit #80: File > Save — editor-gated like Save file…, persists the tab.
  it("File > Save is disabled while no query tab is mounted", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    expect(itemByLabel(container, en.menu.save).disabled).toBe(true);
  });

  it("File > Save persists the active tab (audit #80)", async () => {
    resetWorkspace();
    const tab = newTab("c1");
    setActiveEditor({} as editor.IStandaloneCodeEditor, "c1", tab.id);
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.file));
    const save = itemByLabel(container, en.menu.save);
    expect(save.disabled).toBe(false);
    fireEvent.click(save);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("editor_tab_save", expect.anything()),
    );
  });
});

describe("MenuBar grid gating (M4 Stage F)", () => {
  beforeEach(resetStore);
  afterEach(cleanup);

  function gridItem(container: HTMLElement, label: string): HTMLButtonElement {
    const found = menuItems(container).find(
      (m) => m.querySelector(".nv-menu-label")?.textContent === label,
    );
    if (!found) throw new Error(`menu item not found: ${label}`);
    return found as HTMLButtonElement;
  }

  it("grid navigation items are disabled while no grid doc exists", () => {
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.view));
    expect(gridItem(container, en.menu.goToRow).disabled).toBe(true);
    expect(gridItem(container, en.menu.filterGrid).disabled).toBe(true);
  });

  it("grid items enable LIVE when a grid doc appears after mount", () => {
    // Regression: the sections memo must depend on the grid store — before
    // the fix, buildMenu never re-ran and the items stayed disabled forever.
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.view));
    expect(gridItem(container, en.menu.goToRow).disabled).toBe(true);

    act(() => {
      gridStore.set({ docs: { "c1\u0000table:db:dbo:t": {} as GridDoc } });
    });
    expect(gridItem(container, en.menu.goToRow).disabled).toBe(false);
    expect(gridItem(container, en.menu.filterGrid).disabled).toBe(false);
  });

  it("grid items disable LIVE when the last grid doc is removed", () => {
    act(() => {
      gridStore.set({ docs: { "c1\u0000table:db:dbo:t": {} as GridDoc } });
    });
    const { bar, container } = renderBar();
    fireEvent.click(sectionButton(bar, en.menu.view));
    expect(gridItem(container, en.menu.goToRow).disabled).toBe(false);

    act(() => {
      resetGridStore();
    });
    expect(gridItem(container, en.menu.goToRow).disabled).toBe(true);
    expect(gridItem(container, en.menu.filterGrid).disabled).toBe(true);
  });

  it("a command whose run() moves focus keeps that focus (no section steal)", () => {
    // Regression: runCommand used to refocus the section button unconditionally
    // after cmd.run() — stealing focus from the grid input that the
    // nv-grid-goto-row event focuses synchronously.
    const input = document.createElement("input");
    document.body.append(input);
    const onGoto = (): void => input.focus();
    window.addEventListener("nv-grid-goto-row", onGoto);
    try {
      act(() => {
        gridStore.set({ docs: { "c1\u0000table:db:dbo:t": {} as GridDoc } });
      });
      const { bar, container } = renderBar();
      fireEvent.click(sectionButton(bar, en.menu.view));
      fireEvent.click(gridItem(container, en.menu.goToRow));
      expect(document.activeElement).toBe(input);
      expect(container.querySelector('[role="menu"]')).toBeNull();
    } finally {
      window.removeEventListener("nv-grid-goto-row", onGoto);
      input.remove();
    }
  });
});

