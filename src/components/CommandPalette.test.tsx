// @vitest-environment jsdom
/**
 * Command palette contract (src/components/CommandPalette.tsx), M3 Stage F:
 * manager/settings entries are ALWAYS present; the 7 editor commands join the
 * list only while a query tab is mounted (registry-gated via useActiveEditor,
 * so registering after mount re-renders the list). Clicking any entry runs its
 * action and requests close (paletteClosing stays open for the exit animation).
 * Fuzzy filtering narrows entries; an unmatched query shows the empty state.
 */

import { fireEvent, render } from "@testing-library/react";
import { act } from "react";
import type { editor } from "monaco-editor";
import { beforeEach, describe, expect, it, vi } from "vitest";

const actionMocks = vi.hoisted(() => ({
  runQuery: vi.fn(),
  runAll: vi.fn(),
  saveActiveTab: vi.fn(),
  restoreBookmark: vi.fn(),
  closeActiveTab: vi.fn(),
  toggleCommentActive: vi.fn(),
  formatSelection: vi.fn(),
  formatDocument: vi.fn(),
}));
vi.mock("../editor/actions", () => ({
  runQuery: (...a: unknown[]) => actionMocks.runQuery(...a),
  runAll: (...a: unknown[]) => actionMocks.runAll(...a),
  saveActiveTab: (...a: unknown[]) => actionMocks.saveActiveTab(...a),
  restoreBookmark: (...a: unknown[]) => actionMocks.restoreBookmark(...a),
  closeActiveTab: (...a: unknown[]) => actionMocks.closeActiveTab(...a),
  toggleCommentActive: (...a: unknown[]) => actionMocks.toggleCommentActive(...a),
  formatSelection: (...a: unknown[]) => actionMocks.formatSelection(...a),
  formatDocument: (...a: unknown[]) => actionMocks.formatDocument(...a),
}));
// dockActivate schedules a debounced session persist (invoke); stub the
// Tauri bridge so it never reaches the real (absent) __TAURI_INTERNALS__.
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import CommandPalette from "./CommandPalette";
import { store } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import { resetActiveEditor, setActiveEditor } from "../editor/activeEditor";
import { gridStore, resetGridStore } from "../editor/gridStore";
import type { GridDoc } from "../editor/gridStore";
import { resetWorkspace, workspace } from "../editor/workspace";
import { bookmarkStore } from "../editor/bookmarkStore";
import { dockClose, dockStore } from "../dock/dockStore";
import { PANEL_ID, type DockNode } from "../dock/layout";
import { en as t } from "../i18n/en";
import type { ConnectionSummary } from "../api";

const EDITOR_LABELS = [
  t.palette.runQuery,
  t.palette.runAll,
  t.palette.saveTab,
  t.palette.closeTab,
  t.palette.toggleComment,
  t.palette.formatSelection,
  t.palette.formatDocument,
  t.palette.saveBookmark,
];

const CONNECTION: ConnectionSummary = {
  id: "conn1",
  name: "Local",
  engine: "mssql",
  host: "localhost",
  port: null,
  database: null,
  user: null,
  auth_mode: "windows",
  tls: true,
  color: null,
  note: null,
  has_password: false,
  group_id: null,
  created_at: 0,
  updated_at: 0,
  config: {
    engine: "mssql",
    version: 1,
    host: "localhost",
    port: null,
    instance: null,
    database: null,
    auth: { mode: "windows" },
    tls: { encrypt: true, trust_cert: true, ca_file: null },
    transport: { kind: "tcp" },
    query_timeout_secs: null,
    application_name: "Navicator",
  },
};

/** Seed every AppState field so tests never inherit each other's state. */
function resetStore(): void {
  store.set({
    loaded: true,
    loadError: null,
    connections: [CONNECTION],
    engines: [],
    customs: [],
    settings: structuredClone(DEFAULT_SETTINGS),
    prefersDark: true,
    managerOpen: false,
    editingId: null,
    selectedConnectionId: "conn1",
    paletteOpen: true, // requestClose* no-ops unless the palette is open
    settingsOpen: false,
    aboutOpen: false,
    panelPickerOpen: false,
    managerClosing: false,
    paletteClosing: false,
    settingsClosing: false,
    testResults: {},
    busy: false,
    trees: {},
    sessionsOpen: { conn1: true },
    selectedNode: null,
    nodeDdl: {},
    nodeDdlLoading: {},
    nodeDdlError: {},
  });
}

function mount(onClose = vi.fn()) {
  return render(<CommandPalette onClose={onClose} />);
}

/** The palette's action buttons (the search input is not one). */
function itemButtons(view: ReturnType<typeof render>): HTMLElement[] {
  return Array.from(view.container.querySelectorAll("button.nv-palette-item"));
}

function findByLabel(view: ReturnType<typeof render>, label: string): HTMLElement {
  const btn = itemButtons(view).find((b) => b.textContent === label);
  if (!btn) throw new Error(`no palette entry with label ${JSON.stringify(label)}`);
  return btn;
}

/** The panel ids currently visible in any dock group (after dockActivate). */
function activePanelIds(): string[] {
  const out: string[] = [];
  const walk = (node: DockNode | null): void => {
    if (node === null) return;
    if (node.kind === "group") out.push(node.active);
    else for (const child of node.children) walk(child);
  };
  walk(dockStore.getState().layout.root);
  return out;
}

const fakeInstance = {} as editor.IStandaloneCodeEditor;

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.removeItem("nv.palette.recents");
  resetActiveEditor();
  resetGridStore();
  resetWorkspace();
  bookmarkStore.reset();
  resetStore();
});

describe("registry gating of editor commands (M3 Stage F)", () => {
  it("manager and settings are always present, editor commands absent with an empty registry", () => {
    const view = mount();
    expect(findByLabel(view, t.palette.openManager)).toBeDefined();
    expect(findByLabel(view, t.palette.openSettings)).toBeDefined();
    for (const label of EDITOR_LABELS) {
      const texts = itemButtons(view).map((b) => b.textContent);
      expect(texts).not.toContain(label);
    }
  });

  it("registering an editor adds all editor commands with their exact labels", () => {
    setActiveEditor(fakeInstance, "conn1", "tab1");
    const view = mount();
    for (const label of EDITOR_LABELS) {
      expect(findByLabel(view, label)).toBeDefined();
    }
  });

  it("registering AFTER mount re-renders the list in (useActiveEditor subscription)", () => {
    const view = mount();
    expect(itemButtons(view).map((b) => b.textContent)).not.toContain(t.palette.runQuery);

    act(() => {
      setActiveEditor(fakeInstance, "conn1", "tab1");
    });
    for (const label of EDITOR_LABELS) {
      expect(findByLabel(view, label)).toBeDefined();
    }
  });
});

describe("R1.7 bookmark entries", () => {
  const BM = { id: "bm-1", name: "My Query", sqlText: "SELECT 42", connectionId: "conn1", createdAt: 1 };

  it("no restore entries while the store is empty", () => {
    const view = mount();
    for (const b of itemButtons(view)) {
      expect(b.textContent).not.toContain(t.palette.bookmarkRestorePrefix);
    }
  });

  it("one restore entry per bookmark; clicking runs restoreBookmark with it", () => {
    bookmarkStore.replaceAll([BM]);
    const view = mount();
    const btn = findByLabel(view, `${t.palette.bookmarkRestorePrefix}My Query`);
    fireEvent.click(btn);
    expect(actionMocks.restoreBookmark).toHaveBeenCalledWith(BM);
  });

  it("the save entry dispatches the workspace prompt event (editor-gated)", () => {
    const spy = vi.spyOn(window, "dispatchEvent");
    const view = mount();
    expect(itemButtons(view).map((b) => b.textContent)).not.toContain(t.palette.saveBookmark);
    act(() => {
      setActiveEditor(fakeInstance, "conn1", "tab1");
    });
    fireEvent.click(findByLabel(view, t.palette.saveBookmark));
    expect(spy.mock.calls.some((c) => (c[0] as Event)?.type === "nv-save-bookmark")).toBe(true);
    spy.mockRestore();
  });
});

describe("dock-panel commands (audit #131)", () => {
  it("each command creates its panel with the catalog title", () => {
    const view = mount();
    for (const label of [
      t.palette.queryHistory,
      t.palette.snippets,
      t.palette.queryLog,
      t.palette.executionPlan,
      t.palette.queryStore,
      t.palette.indexes,
      t.palette.stats,
      t.palette.tuning,
      t.palette.sessions,
      t.palette.objectDetails,
    ]) {
      fireEvent.click(findByLabel(view, label));
    }
    const panels = dockStore.getState().layout.panels;
    expect(panels[PANEL_ID.history]?.title).toBe(t.menu.queryHistory);
    expect(panels[PANEL_ID.snippets]?.title).toBe(t.menu.snippets);
    expect(panels[PANEL_ID.queryLog]?.title).toBe(t.menu.queryLog);
    expect(panels[PANEL_ID.planViewer]?.title).toBe(t.menu.executionPlan);
    expect(panels[PANEL_ID.queryStore]?.title).toBe(t.menu.queryStore);
    expect(panels[PANEL_ID.indexes]?.title).toBe(t.menu.indexes);
    expect(panels[PANEL_ID.stats]?.title).toBe(t.menu.stats);
    expect(panels[PANEL_ID.tuning]?.title).toBe(t.menu.tuning);
    expect(panels[PANEL_ID.sessions]?.title).toBe(t.menu.sessions);
    expect(panels[PANEL_ID.objectDetails]?.title).toBe(t.menu.objectDetails);
  });
});

describe("New query command", () => {
  it("creates a tab on the selected connection, activates the editor panel and requests close", () => {
    const view = mount();

    fireEvent.click(findByLabel(view, t.palette.newQuery));

    const ws = workspace.getState();
    const ids = Object.keys(ws.tabs);
    expect(ids).toHaveLength(1);
    expect(ws.tabs[ids[0]].connectionId).toBe("conn1");
    expect(ws.activeByConnection["conn1"]).toBe(ids[0]);
    expect(activePanelIds()).toContain(PANEL_ID.queryEditor);
    // requestClosePalette: exit phase starts, palette stays mounted.
    expect(store.getState().paletteClosing).toBe(true);
    expect(store.getState().paletteOpen).toBe(true);
  });

  it("is hidden when no connection is selected", () => {
    store.set({ selectedConnectionId: null });
    const view = mount();
    expect(itemButtons(view).map((b) => b.textContent)).not.toContain(t.palette.newQuery);
  });

  // Audit #110: clears the selected tree node — NodeDetail covers the tab
  // strip, so without this the brand-new tab is invisible.
  it("clears the selected tree node so the new tab is visible", () => {
    store.set({
      selectedNode: { id: "table:x", kind: "table", label: "T", has_children: false, meta: {} },
    });
    const view = mount();
    fireEvent.click(findByLabel(view, t.palette.newQuery));
    expect(store.getState().selectedNode).toBeNull(); // selection cleared
    expect(Object.keys(workspace.getState().tabs)).toHaveLength(1); // tab still created
  });

  // Dead-end fix: the palette entry must RE-CREATE the closed built-in editor
  // panel too (dockActivateType path) — never a bare dockActivate that throws.
  it("re-creates a closed editor panel on screen", () => {
    if (dockStore.getState().layout.panels[PANEL_ID.queryEditor]) {
      dockClose(PANEL_ID.queryEditor);
    }
    const view = mount();
    fireEvent.click(findByLabel(view, t.palette.newQuery));
    expect(dockStore.getState().layout.panels[PANEL_ID.queryEditor]).toBeDefined();
    expect(activePanelIds()).toContain(PANEL_ID.queryEditor);
    expect(Object.keys(workspace.getState().tabs)).toHaveLength(1);
  });
});

describe("click behaviour", () => {
  it("the palette dialog is labelled and modal (audit #76)", () => {
    const view = mount();
    const dialog = view.container.querySelector(".nv-palette") as HTMLElement;
    expect(dialog.getAttribute("role")).toBe("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-label")).toBe(t.palette.title);
  });

  it("running an editor entry invokes its action and requests close", () => {
    setActiveEditor(fakeInstance, "conn1", "tab1");
    const view = mount();

    fireEvent.click(findByLabel(view, t.palette.runQuery));

    expect(actionMocks.runQuery).toHaveBeenCalledTimes(1);
    // requestClosePalette: exit phase starts, palette stays mounted.
    expect(store.getState().paletteClosing).toBe(true);
    expect(store.getState().paletteOpen).toBe(true);
  });

  it("save routes to saveActiveTab and still requests close", () => {
    setActiveEditor(fakeInstance, "conn1", "tab1");
    const view = mount();

    fireEvent.click(findByLabel(view, t.palette.saveTab));

    expect(actionMocks.saveActiveTab).toHaveBeenCalledTimes(1);
    expect(store.getState().paletteClosing).toBe(true);
  });

  it("a non-editor entry (Open settings) opens the dialog and requests close", () => {
    const view = mount();

    fireEvent.click(findByLabel(view, t.palette.openSettings));

    expect(store.getState().settingsOpen).toBe(true);
    expect(store.getState().paletteClosing).toBe(true);
  });
});

describe("keyboard operation", () => {
  it("Enter runs the highlighted item (default highlight = first command)", () => {
    const view = mount();
    const input = view.container.querySelector<HTMLInputElement>(".nv-palette-input input")!;

    fireEvent.keyDown(input, { key: "Enter" });

    // First entry is Open connection manager → openManager(null).
    expect(store.getState().managerOpen).toBe(true);
    expect(store.getState().paletteClosing).toBe(true);
  });

  // Audit #52: Home/End jump to the first/last result.
  it("fix #52: End highlights the last entry, Home returns to the first", () => {
    const view = mount();
    const input = view.container.querySelector<HTMLInputElement>(".nv-palette-input input")!;
    const buttons = itemButtons(view);
    expect(buttons.length).toBeGreaterThan(1);

    fireEvent.keyDown(input, { key: "End" });
    expect(view.container.querySelector('[data-palette-index="' + (buttons.length - 1) + '"]')
      ?.className).toContain("active");

    fireEvent.keyDown(input, { key: "Home" });
    expect(view.container.querySelector('[data-palette-index="0"]')?.className).toContain("active");
  });

  it("fix #52: End on an empty result set is a harmless no-op", () => {
    const view = mount();
    const input = view.container.querySelector<HTMLInputElement>(".nv-palette-input input")!;
    fireEvent.change(input, { target: { value: "zzzqx" } });
    expect(itemButtons(view)).toHaveLength(0);

    expect(() => fireEvent.keyDown(input, { key: "End" })).not.toThrow();
    expect(() => fireEvent.keyDown(input, { key: "Home" })).not.toThrow();
    expect(itemButtons(view)).toHaveLength(0);
  });
});

describe("listbox semantics (audit #72)", () => {
  it("the results are a listbox of options with groups and one selection", () => {
    const view = mount();
    const listbox = view.container.querySelector(".nv-palette-results")!;
    expect(listbox.getAttribute("role")).toBe("listbox");
    expect(listbox.getAttribute("aria-label")).toBe(t.palette.resultsList);

    const groups = [...view.container.querySelectorAll(".nv-palette-section")];
    expect(groups.length).toBeGreaterThan(0);
    expect(groups.every((g) => g.getAttribute("role") === "group")).toBe(true);

    const options = [...view.container.querySelectorAll<HTMLElement>(".nv-palette-item")];
    expect(options.length).toBeGreaterThan(1);
    expect(options.every((o) => o.getAttribute("role") === "option")).toBe(true);
    expect(options.filter((o) => o.getAttribute("aria-selected") === "true")).toHaveLength(1);
    // The selected option is the highlighted one.
    const selected = options.find((o) => o.getAttribute("aria-selected") === "true")!;
    expect(selected.className).toContain("active");
  });

  it("aria-activedescendant tracks the highlighted option", () => {
    const view = mount();
    const input = view.container.querySelector<HTMLInputElement>(".nv-palette-input input")!;
    expect(input.getAttribute("aria-activedescendant")).toBe("nv-palette-opt-0");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe("nv-palette-opt-1");
    const opt1 = view.container.querySelector("#nv-palette-opt-1")!;
    expect(opt1.getAttribute("aria-selected")).toBe("true");
  });

  // Audit #158: the cursor reset moved from a [query] effect into onChange.
  it("typing resets the cursor to the first option", () => {
    const view = mount();
    const input = view.container.querySelector<HTMLInputElement>(".nv-palette-input input")!;
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(input.getAttribute("aria-activedescendant")).toBe("nv-palette-opt-1");
    fireEvent.change(input, { target: { value: "e" } });
    expect(input.getAttribute("aria-activedescendant")).toBe("nv-palette-opt-0");
  });

  it("an empty result set publishes no activedescendant", () => {
    const view = mount();
    const input = view.container.querySelector<HTMLInputElement>(".nv-palette-input input")!;
    fireEvent.change(input, { target: { value: "zzzqx" } });
    expect(itemButtons(view)).toHaveLength(0);
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);
  });
});

describe("focus trap + restore (audit #82/#83)", () => {
  it("Tab on the last option wraps focus to the search input", () => {
    const view = mount();
    const options = itemButtons(view);
    (options[options.length - 1] as HTMLElement).focus();
    fireEvent.keyDown(view.container.querySelector(".palette-overlay")!, { key: "Tab" });
    expect(document.activeElement).toBe(view.container.querySelector(".nv-palette-input input"));
  });

  it("a focus that escaped the palette is pulled back in", () => {
    const view = mount();
    (document.body as HTMLElement).focus();
    fireEvent.keyDown(view.container.querySelector(".palette-overlay")!, { key: "Tab", shiftKey: true });
    const options = itemButtons(view);
    expect(document.activeElement).toBe(options[options.length - 1]);
  });

  it("unmounting restores focus to the trigger element", () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    const view = mount();
    view.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});

describe("fuzzy filtering", () => {
  it("narrows to fuzzy matches only ('paper' selects the Paper theme alone)", () => {
    const view = mount();
    const input = view.container.querySelector<HTMLInputElement>(".nv-palette-input input")!;

    fireEvent.change(input, { target: { value: "paper" } });

    const buttons = itemButtons(view);
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toContain("Paper");
    expect(view.container.querySelector(".nv-palette-empty")).toBeNull();
  });

  it("an unmatched query shows the empty state and no rows", () => {
    const view = mount();
    const input = view.container.querySelector<HTMLInputElement>(".nv-palette-input input")!;

    fireEvent.change(input, { target: { value: "zzzqx" } });

    expect(itemButtons(view)).toHaveLength(0);
    expect(view.container.querySelector(".nv-palette-empty")?.textContent).toBe(t.palette.noResults);
  });
});

describe("I-4: recents section and fuzzy highlight", () => {
  it("running an entry puts it in a Recent section on the next open", () => {
    const first = mount();
    fireEvent.click(findByLabel(first, t.palette.openSettings));

    // Re-open with clean storage-derived recents: the running entry leads.
    localStorage.setItem("nv.palette.recents", JSON.stringify(["cmd-settings"]));
    const second = mount();
    const titles = Array.from(
      second.container.querySelectorAll(".nv-palette-section-title"),
    ).map((e) => e.textContent);
    expect(titles[0]).toBe(t.palette.recent);

    const recentBtn = second.container
      .querySelector(".nv-palette-section")!
      .querySelector("button.nv-palette-item")!;
    expect(recentBtn.textContent).toBe(t.palette.openSettings);
    // The entry appears exactly once (excluded from the main list).
    const count = itemButtons(second).filter((b) => b.textContent === t.palette.openSettings).length;
    expect(count).toBe(1);
  });

  it("a recent key with no matching item is skipped", () => {
    localStorage.setItem("nv.palette.recents", JSON.stringify(["cmd-gone", "cmd-settings"]));
    const view = mount();
    const titles = Array.from(
      view.container.querySelectorAll(".nv-palette-section-title"),
    ).map((e) => e.textContent);
    expect(titles[0]).toBe(t.palette.recent);
    const recentBtn = view.container
      .querySelector(".nv-palette-section")!
      .querySelector("button.nv-palette-item")!;
    expect(recentBtn.textContent).toBe(t.palette.openSettings);
  });

  it("recents are hidden while searching; matches are highlighted", () => {
    localStorage.setItem("nv.palette.recents", JSON.stringify(["cmd-settings"]));
    const view = mount();
    const input = view.container.querySelector<HTMLInputElement>(".nv-palette-input input")!;

    fireEvent.change(input, { target: { value: "paper" } });

    const titles = Array.from(
      view.container.querySelectorAll(".nv-palette-section-title"),
    ).map((e) => e.textContent);
    expect(titles).not.toContain(t.palette.recent);

    const btn = itemButtons(view)[0];
    expect(btn.textContent).toContain("Paper"); // textContent unchanged by marks
    const hit = btn.querySelector(".nv-palette-hit");
    expect(hit).not.toBeNull();
    expect(hit!.textContent.length).toBeGreaterThan(0);
    expect(hit!.textContent.toLowerCase()).toContain("p");
  });

  it("empty query renders no highlight marks", () => {
    const view = mount();
    expect(view.container.querySelectorAll(".nv-palette-hit")).toHaveLength(0);
  });
});

describe("grid navigation entries (M4 Stage F)", () => {
  /** hasGridDoc() counts doc keys — a stub doc is enough for the gate. */
  function addStubGridDoc(): void {
    gridStore.set({ docs: { stub: {} as GridDoc } });
  }

  it("absent while no grid doc exists", () => {
    const view = mount();
    const texts = itemButtons(view).map((b) => b.textContent);
    expect(texts).not.toContain(t.palette.goToRow);
    expect(texts).not.toContain(t.palette.filterGrid);
  });

  it("both entries appear while a grid doc exists", () => {
    addStubGridDoc();
    const view = mount();
    expect(findByLabel(view, t.palette.goToRow)).toBeDefined();
    expect(findByLabel(view, t.palette.filterGrid)).toBeDefined();
  });

  it("running an entry dispatches its window event and requests close", () => {
    addStubGridDoc();
    const view = mount();
    const dispatched: string[] = [];
    const spy = vi
      .spyOn(window, "dispatchEvent")
      .mockImplementation((ev) => {
        dispatched.push((ev as CustomEvent).type);
        return true;
      });

    fireEvent.click(findByLabel(view, t.palette.goToRow));
    expect(dispatched).toContain("nv-grid-goto-row");
    expect(store.getState().paletteClosing).toBe(true);

    dispatched.length = 0;
    fireEvent.click(findByLabel(view, t.palette.filterGrid));
    expect(dispatched).toContain("nv-grid-filter");

    spy.mockRestore();
  });
});
