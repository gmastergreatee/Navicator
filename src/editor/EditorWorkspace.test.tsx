// @vitest-environment jsdom
/**
 * Editor workspace contract (src/editor/EditorWorkspace.tsx): persisted tabs
 * render with the most recent one active; empty state offers creation; the
 * tab-bar "+" button names sequentially and activates; clicking a tab switches
 * the editor text (keyed remount); close deletes persisted rows, drops
 * unsaved ones silently, and hands off the active tab; typing shows the dirty
 * dot and autosaves the typed text after the debounce; load errors surface;
 * persisted cursor/selection/scroll are restored and new view state is
 * recorded into the next autosave; dirty tabs flush on unmount.
 *
 * Tauri invoke is mocked (every api function funnels through it); monaco-editor
 * is fully mocked with a fake that captures every listener wireView registers.
 *
 * M3 Stage F adds the registry-hub contract: onReady registers the live
 * instance (connection + tab ids), binds exactly the five editor-scoped
 * shortcuts, smart-run routes selection/caret through actions to editor_run,
 * tab switching re-registers under the identity guard, and unmount clears.
 *
 * M4 Stage C adds grid-tab hosting: an active grid tab renders CrudGrid (not
 * Monaco), carries a per-kind tab icon, disables Run, and hides the results
 * pane; switching back to an editor tab restores both.
 */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { editor } from "monaco-editor";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const listenMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/event", () => ({
  listen: (...a: unknown[]) => listenMock(...a),
}));

// Audit #93: the batch-close confirm (menu-bar destructive-action pattern).
// Rest args keep the vi.mock spread + mock.calls indexing type-safe (tsc).
const confirmMock = vi.hoisted(() => vi.fn(async (..._a: unknown[]) => true));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  confirm: (...a: unknown[]) => confirmMock(...a),
}));

const { mockCreate } = vi.hoisted(() => ({ mockCreate: vi.fn() }));
vi.mock("monaco-editor", () => ({
  editor: {
    create: (...a: unknown[]) => mockCreate(...a),
    defineTheme: vi.fn(),
    setTheme: vi.fn(),
    setModelMarkers: vi.fn(),
  },
  MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
  languages: {
    register: vi.fn(),
    setMonarchTokensProvider: vi.fn(),
    registerCompletionItemProvider: vi.fn(),
    registerSignatureHelpProvider: vi.fn(),
  },
}));
vi.mock("./monaco-setup", () => ({
  configureMonacoWorkers: vi.fn(),
  resetMonacoWorkers: vi.fn(),
}));
vi.mock("../theme/engine", () => ({
  DEFAULT_FONTS: { ui: "system-ui", editor: "monospace", editorSize: 13, lineHeight: 1.5 },
  applyTokens: vi.fn(),
  applyDensity: vi.fn(),
  applyFonts: vi.fn(),
  applyMotion: vi.fn(),
  systemPrefersDark: () => true,
  watchSystemDark: () => () => undefined,
  currentVariant: (pref: string) => (pref === "light" ? "light" : "dark"),
}));

import EditorWorkspace from "./EditorWorkspace";
import { getActiveEditor, resetActiveEditor, setActiveEditor } from "./activeEditor";
import {
  KB_CLIENT_STATS,
  KB_CLOSE_TAB,
  KB_ESTIMATE_PLAN,
  KB_FORMAT_DOCUMENT,
  KB_INCLUDE_PLAN,
  KB_RUN_ALL,
  KB_SAVE,
  KB_SMART_RUN,
  KB_SMART_RUN_F5,
} from "./shortcuts";
import { resetRuns } from "./runs";
import { resetClientStats } from "./clientStatsStore";
import { bookmarkStore } from "./bookmarkStore";
import { isEditorTab, openGridTab, resetWorkspace, selectTab, workspace } from "./workspace";
import * as wsMod from "./workspace";
import { resetGridStore } from "./gridStore";
import { store } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import { en as t } from "../i18n/en";
import type { ClientStats, ConnectionSummary, EditorTab, GridOpenResult, ResultPage, RunOutcome } from "../api";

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

/** Fake monaco instance: everything SqlEditor + wireView touch, plus the
 *  Stage F surface (addCommand/getModel/getSelections/getPosition/...) that
 *  shortcuts.ts and actions.ts exercise. */
interface FakeSel {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

interface FakeTextModel {
  getValue(): string;
  getEOL(): string;
  getValueInRange(s: FakeSel): string;
}

interface FakeEditor {
  getValue(): string;
  setValue(v: string): void;
  onDidChangeModelContent(fn: () => void): { dispose(): void };
  setPosition(pos: unknown): void;
  setSelection(sel: unknown): void;
  setScrollTop(top: number): void;
  onDidChangeCursorPosition(fn: (e: unknown) => void): { dispose(): void };
  onDidChangeCursorSelection(fn: (e: unknown) => void): { dispose(): void };
  onDidFocusEditorWidget(fn: () => void): { dispose(): void };
  onDidScrollChange(fn: (e: unknown) => void): { dispose(): void };
  addCommand(kb: number, handler: () => void): string | null;
  getModel(): FakeTextModel | null;
  getSelections(): FakeSel[] | null;
  getPosition(): { lineNumber: number; column: number } | null;
  executeEdits(edits: unknown[]): boolean;
  getAction(id: string): { run(): void } | null;
  dispose(): void;
}

let fakeValue = "";
let contentListener: (() => void) | null = null;
let cursorListener: ((e: unknown) => void) | null = null;
let selectionListener: ((e: unknown) => void) | null = null;
let focusListener: (() => void) | null = null;
let scrollListener: ((e: unknown) => void) | null = null;
// Stage F fake surface (reset per test in beforeEach).
let addCommandCalls: Array<{ kb: number; handler: () => void }> = [];
let fakeModel: FakeTextModel | null = null;
let fakeSelections: FakeSel[] | null = [];
let fakePosition: { lineNumber: number; column: number } | null = null;

function makeFake(): FakeEditor {
  return {
    getValue: () => fakeValue,
    setValue: vi.fn((v: string) => {
      fakeValue = v;
    }),
    onDidChangeModelContent: vi.fn((fn: () => void) => {
      contentListener = fn;
      return { dispose: () => undefined };
    }),
    setPosition: vi.fn(),
    setSelection: vi.fn(),
    setScrollTop: vi.fn(),
    onDidChangeCursorPosition: vi.fn((fn: (e: unknown) => void) => {
      cursorListener = fn;
      return { dispose: () => undefined };
    }),
    onDidChangeCursorSelection: vi.fn((fn: (e: unknown) => void) => {
      selectionListener = fn;
      return { dispose: () => undefined };
    }),
    onDidFocusEditorWidget: vi.fn((fn: () => void) => {
      focusListener = fn;
      return { dispose: () => undefined };
    }),
    onDidScrollChange: vi.fn((fn: (e: unknown) => void) => {
      scrollListener = fn;
      return { dispose: () => undefined };
    }),
    addCommand: vi.fn((kb: number, handler: () => void) => {
      addCommandCalls.push({ kb, handler });
      return `cmd-${addCommandCalls.length}`;
    }),
    getModel: vi.fn(() => fakeModel),
    getSelections: vi.fn(() => fakeSelections),
    getPosition: vi.fn(() => fakePosition),
    executeEdits: vi.fn(() => true),
    getAction: vi.fn(() => null),
    dispose: vi.fn(),
  };
}

// --- backend stub state ------------------------------------------------------

let tabRows: EditorTab[] = [];
let deletedIds: string[] = [];
let genCounter = 0;
let listError: Error | null = null;
// Run-command stubs (M3 Stage D): editor_run can resolve immediately, hold a
// gate promise, or reject; query_page serves ResultGrid's first-page fetch.
let runGate: Promise<RunOutcome> | null = null;
let runResponse: RunOutcome | null = null;
let runError: Error | null = null;
let pageResponse: ResultPage | null = null;
let statsResponse: ClientStats | null = null;
// Grid-document stub (M4 Stage C): table_open serves CrudGrid's first fetch.
let gridOpenResponse: GridOpenResult | null = null;
let handlers: Array<(ev: { payload: Record<string, unknown> }) => void> = [];

function row(overrides: Partial<EditorTab> = {}): EditorTab {
  return {
    id: "row-1",
    connection_id: "conn1",
    name: "Query 1",
    sql_text: "SELECT 1",
    cursor: { line: 1, col: 1 },
    selection: null,
    scroll_top: null,
    created_at: 100,
    updated_at: 100,
    ...overrides,
  };
}

/** The args shapes the fake invoke switch reads (no `any` — audit item). */
interface FakeInvokeArgs {
  request?: {
    id?: string | null;
    connection_id?: string;
    name?: string;
    sql_text?: string;
    cursor?: { line: number; col: number } | null;
    selection?: unknown;
    scroll_top?: number | null;
  };
  id?: string;
  offset?: number;
  limit?: number;
  key?: string;
  value?: unknown;
}

/** In-memory settings backing store for settings_get/settings_set (R1.7). */
let settingsMap: Record<string, unknown> = {};

function installInvoke(): void {
  invokeMock.mockImplementation(async (cmd: string, args: FakeInvokeArgs = {}) => {
    switch (cmd) {
      case "settings_get":
        return settingsMap[args.key ?? ""] ?? null;
      case "settings_set":
        settingsMap[args.key ?? ""] = args.value;
        return undefined;
      case "editor_tabs_list":
        if (listError !== null) throw listError;
        return tabRows;
      case "editor_tab_save": {
        const req = args.request ?? {};
        return {
          id: req.id ?? `gen-${++genCounter}`,
          connection_id: req.connection_id,
          name: req.name,
          sql_text: req.sql_text,
          cursor: req.cursor ?? { line: 0, col: 0 },
          selection: req.selection ?? null,
          scroll_top: req.scroll_top ?? null,
          created_at: 1,
          updated_at: 2,
        };
      }
      case "editor_tab_delete":
        deletedIds.push(args.id ?? "");
        return undefined;
      case "editor_run":
        if (runError !== null) throw runError;
        if (runGate !== null) return runGate;
        return runResponse ?? { outcomes: [], connection_discarded: false };
      case "editor_cancel":
        return undefined;
      case "query_page":
        return pageResponse ?? {
          columns: [],
          rows: [],
          offset: args.offset,
          limit: args.limit,
          total_rows: 0,
        };
      case "client_statistics":
        return (
          statsResponse ?? {
            messages: ["Table 't'. Scan count 1, logical reads 3, physical reads 0."],
            io: [],
            times: [],
          }
        );
      case "table_open":
        return gridOpenResponse ?? {
          meta: { columns: [], key_columns: [], read_only_reason: null },
          page: { columns: [], rows: [], total_rows: 0, warning: null },
        };
      default:
        throw new Error(`unexpected command: ${cmd}`);
    }
  });
}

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
    sessionsOpen: { conn1: true },
    selectedNode: null,
    nodeDdl: {},
    nodeDdlLoading: {},
    nodeDdlError: {},
  });
}

beforeEach(() => {
  fakeValue = "";
  contentListener = null;
  cursorListener = null;
  selectionListener = null;
  focusListener = null;
  scrollListener = null;
  addCommandCalls = [];
  fakeModel = null;
  fakeSelections = [];
  fakePosition = null;
  tabRows = [];
  deletedIds = [];
  genCounter = 0;
  listError = null;
  runGate = null;
  runResponse = null;
  runError = null;
  statsResponse = null;
  pageResponse = null;
  gridOpenResponse = null;
  settingsMap = {};
  bookmarkStore.reset();
  handlers = [];
  listenMock.mockReset();
  listenMock.mockImplementation(
    async (_name: string, cb: (ev: { payload: Record<string, unknown> }) => void) => {
      handlers.push(cb);
      return vi.fn();
    },
  );
  mockCreate.mockReset();
  mockCreate.mockImplementation(() => makeFake());
  confirmMock.mockReset();
  confirmMock.mockResolvedValue(true);
  installInvoke();
  resetWorkspace();
  resetRuns();
  resetClientStats();
  resetGridStore();
  resetActiveEditor();
  resetStore();
});

afterEach(() => {
  cleanup();
});

/** Flush microtasks/timers inside act() so async store updates settle. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

/** Mount and wait for the initial tabs load to have been issued. */
async function mount(panelId?: string) {
  const view = render(<EditorWorkspace connection={CONNECTION} panelId={panelId} />);
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("editor_tabs_list", { connectionId: "conn1" }),
  );
  await flush();
  return view;
}

function calls(cmd: string): FakeInvokeArgs[] {
  return invokeMock.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1] as FakeInvokeArgs);
}

/** Click a tab-menu item by its label (R1.7 inserted an entry, so indices shift). */
function clickMenuItem(container: HTMLElement, label: string): void {
  const item = Array.from(container.querySelectorAll(".nv-ctx-item")).find(
    (b) => b.textContent === label,
  );
  expect(item).not.toBeUndefined();
  fireEvent.click(item!);
}

describe("rendering persisted tabs", () => {
  it("renders all rows and activates the most recent one", async () => {
    tabRows = [row({ id: "a", name: "Query A", sql_text: "SELECT A" }), row({ id: "b", name: "Query B", sql_text: "SELECT B" })];
    const view = await mount();
    const tabs = view.container.querySelectorAll(".nv-editor-tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[0].textContent).toContain("Query A");
    expect(tabs[1].classList.contains("active")).toBe(true);
    // The active tab's text seeds the editor instance.
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect(mockCreate.mock.calls[0][1].value).toBe("SELECT B");
  });

  it("shows the empty state and creates a first query from it", async () => {
    const view = await mount();
    expect(view.container.textContent).toContain(t.editor.emptyTitle);
    expect(view.container.textContent).toContain(t.editor.emptyHint);
    fireEvent.click(view.container.querySelector(".nv-editor-empty button")!);
    await flush();
    const tabs = view.container.querySelectorAll(".nv-editor-tab");
    expect(tabs).toHaveLength(1);
    expect(tabs[0].textContent).toContain("Query 1");
    expect(tabs[0].classList.contains("active")).toBe(true);
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect(mockCreate.mock.calls[0][1].value).toBe("");
  });

  it("surfaces a load error", async () => {
    listError = new Error("db down");
    const view = await mount();
    expect(view.container.textContent).toContain("db down");
  });
});

describe("tab bar interactions", () => {
  it('"+" names sequentially and activates the new tab', async () => {
    tabRows = [row({ id: "a", name: "Query 1" })];
    const view = await mount();
    fireEvent.click(view.container.querySelector(".nv-new-tab-btn")!);
    await flush();
    const tabs = view.container.querySelectorAll(".nv-editor-tab");
    expect(tabs).toHaveLength(2);
    expect(tabs[1].textContent).toContain("Query 2");
    expect(tabs[1].classList.contains("active")).toBe(true);
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
    expect(mockCreate.mock.calls[1][1].value).toBe("");
  });

  it("clicking a tab switches the editor to that text", async () => {
    tabRows = [row({ id: "a", name: "Query A", sql_text: "SELECT A" }), row({ id: "b", name: "Query B", sql_text: "SELECT B" })];
    const view = await mount();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    fireEvent.click(view.container.querySelectorAll(".nv-editor-tab")[0]);
    await flush();
    // Keyed remount: a fresh instance is created with the other tab's text.
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
    expect(mockCreate.mock.calls[1][1].value).toBe("SELECT A");
  });

  it("close deletes the persisted row and hands off to the last remaining tab", async () => {
    tabRows = [row({ id: "a", name: "Query A", sql_text: "SELECT A" }), row({ id: "b", name: "Query B", sql_text: "SELECT B" })];
    const view = await mount();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    fireEvent.click(view.container.querySelectorAll(".nv-tab-close")[1]); // close b (active)
    await flush();
    expect(deletedIds).toEqual(["b"]);
    expect(view.container.querySelectorAll(".nv-editor-tab")).toHaveLength(1);
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
    expect(mockCreate.mock.calls[1][1].value).toBe("SELECT A");

    fireEvent.click(view.container.querySelector(".nv-tab-close")!); // close a
    await flush();
    expect(deletedIds).toEqual(["b", "a"]);
    expect(view.container.querySelectorAll(".nv-editor-tab")).toHaveLength(0);
  });

  it("close of an unsaved tab drops it without deleting anything", async () => {
    const view = await mount();
    fireEvent.click(view.container.querySelector(".nv-new-tab-btn")!);
    await flush();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    fireEvent.click(view.container.querySelector(".nv-tab-close")!);
    await flush();
    expect(deletedIds).toEqual([]);
    expect(view.container.querySelectorAll(".nv-editor-tab")).toHaveLength(0);
    expect(view.container.textContent).toContain(t.editor.emptyTitle);
  });
});

describe("tab bar: rename, drag-reorder, middle-click, context menu (#25/#31/#32/#36)", () => {
  beforeEach(() => {
    localStorage.clear();
    tabRows = [
      row({ id: "a", name: "Query A", sql_text: "SELECT A" }),
      row({ id: "b", name: "Query B", sql_text: "SELECT B" }),
    ];
  });

  function tabsOf(view: ReturnType<typeof render>): HTMLElement[] {
    return Array.from(view.container.querySelectorAll(".nv-editor-tab"));
  }

  it("fix #25: double-click renames inline; Enter commits", async () => {
    const view = await mount();
    fireEvent.doubleClick(tabsOf(view)[0].querySelector(".nv-tab-name")!);
    const input = view.container.querySelector(".nv-tab-rename") as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.change(input, { target: { value: "  Renamed  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(tabsOf(view)[0].textContent).toContain("Renamed");
    await waitFor(() =>
      expect(calls("editor_tab_save").some((c) => c.request?.name === "Renamed")).toBe(true),
    );
  });

  it("fix #25: Escape cancels the rename; empty text keeps the old name", async () => {
    const view = await mount();
    fireEvent.doubleClick(tabsOf(view)[0].querySelector(".nv-tab-name")!);
    let input = view.container.querySelector(".nv-tab-rename") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "ignored" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(view.container.querySelector(".nv-tab-rename")).toBeNull();
    expect(tabsOf(view)[0].textContent).toContain("Query A");
    // Second attempt: committing empty text keeps the previous name.
    fireEvent.doubleClick(tabsOf(view)[0].querySelector(".nv-tab-name")!);
    input = view.container.querySelector(".nv-tab-rename") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(tabsOf(view)[0].textContent).toContain("Query A");
  });

  // Audit #44: F2 on a focused tab starts the rename.
  it("fix #44: F2 on the focused tab starts rename; Enter commits", async () => {
    const view = await mount();
    const tabs = tabsOf(view);
    const selected = tabs.findIndex((t) => t.getAttribute("aria-selected") === "true");
    expect(selected).toBeGreaterThanOrEqual(0);
    expect(tabs[selected].tabIndex).toBe(0); // roving: selected tab is the stop
    expect(tabs[selected === 0 ? 1 : 0].tabIndex).toBe(-1);
    tabs[selected].focus();
    fireEvent.keyDown(tabs[selected], { key: "F2" });
    const input = view.container.querySelector(".nv-tab-rename") as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.change(input, { target: { value: "F2 renamed" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(tabsOf(view)[selected].textContent).toContain("F2 renamed");
  });

  it("fix #44: F2 during an active rename is harmless (stays in rename mode)", async () => {
    const view = await mount();
    const tab = tabsOf(view).find((t) => t.getAttribute("aria-selected") === "true")!;
    tab.focus();
    fireEvent.keyDown(tab, { key: "F2" });
    fireEvent.keyDown(tab, { key: "F2" }); // bubbles from the rename input
    expect(view.container.querySelectorAll(".nv-tab-rename")).toHaveLength(1);
  });

  it("fix #44: roving tabIndex follows the selection", async () => {
    const view = await mount();
    const other = tabsOf(view).find((t) => t.getAttribute("aria-selected") !== "true")!;
    fireEvent.click(other);
    expect(other.tabIndex).toBe(0);
    expect(tabsOf(view).find((t) => t !== other)!.tabIndex).toBe(-1);
  });

  // Audit #49: ArrowLeft/Right navigate the tablist and activate neighbours.
  it("fix #49: ArrowRight activates the next tab and moves focus", async () => {
    const view = await mount();
    const tabs = tabsOf(view);
    const sel = tabs.findIndex((t) => t.getAttribute("aria-selected") === "true");
    const next = (sel + 1) % tabs.length;
    fireEvent.keyDown(tabs[sel], { key: "ArrowRight" });
    expect(tabs[next].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[next]);
    expect(tabs[next].tabIndex).toBe(0); // roving stop follows selection
  });

  it("fix #49: ArrowLeft wraps from the first tab to the last", async () => {
    const view = await mount();
    const tabs = tabsOf(view);
    const sel = tabs.findIndex((t) => t.getAttribute("aria-selected") === "true");
    const prev = (sel - 1 + tabs.length) % tabs.length;
    fireEvent.keyDown(tabs[sel], { key: "ArrowLeft" });
    expect(tabs[prev].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs[prev]);
  });

  it("fix #49: arrow keys are a no-op with a single tab", async () => {
    tabRows = [row({ id: "solo", name: "Query Solo" })];
    const view = await mount();
    const tab = tabsOf(view)[0];
    expect(() => fireEvent.keyDown(tab, { key: "ArrowRight" })).not.toThrow();
    expect(tab.getAttribute("aria-selected")).toBe("true");
  });

  it("fix #31: dragging a tab onto another reorders and persists the order", async () => {
    const view = await mount();
    const [ta, tb] = tabsOf(view);
    // Drop B before A — A is already before B, so the visible move is B→front.
    fireEvent.dragStart(tb);
    fireEvent.dragOver(ta);
    expect(ta.classList.contains("nv-tab-drag-over")).toBe(true);
    fireEvent.drop(ta);
    const reordered = tabsOf(view);
    expect(reordered[0].textContent).toContain("Query B");
    expect(reordered[1].textContent).toContain("Query A");
    expect(JSON.parse(localStorage.getItem("nv.editor.tabOrder") ?? "[]")).toEqual(["b", "a"]);
  });

  it("fix #31: drop on self is a no-op; a persisted order is honored on mount", async () => {
    localStorage.setItem("nv.editor.tabOrder", JSON.stringify(["b", "a"]));
    const view = await mount();
    const [first] = tabsOf(view);
    expect(first.textContent).toContain("Query B");
    fireEvent.dragStart(first);
    fireEvent.drop(first);
    expect(tabsOf(view)[0].textContent).toContain("Query B");
    expect(JSON.parse(localStorage.getItem("nv.editor.tabOrder") ?? "[]")).toEqual(["b", "a"]);
  });

  /** jsdom's fireEvent has no auxClick; React listens for the DOM event. */
  function middleClick(el: HTMLElement): void {
    fireEvent(el, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
  }

  it("fix #32: middle-click closes a clean tab immediately", async () => {
    const view = await mount();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    middleClick(tabsOf(view)[1]);
    await flush();
    expect(deletedIds).toEqual(["b"]);
    expect(tabsOf(view)).toHaveLength(1);
  });

  it("fix #32: middle-click on a dirty tab arms the inline confirm", async () => {
    const view = await mount();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    // Make the active tab dirty through the store, then middle-click it.
    act(() => {
      workspace.patchTab("b", { dirty: true });
    });
    middleClick(tabsOf(view).find((el) => el.textContent?.includes("Query B"))!);
    expect(deletedIds).toEqual([]);
    expect(view.container.querySelector(".nv-tab-confirm")).not.toBeNull();
  });

  it("fix #36: right-click opens the tab menu; Rename starts inline editing", async () => {
    const view = await mount();
    fireEvent.contextMenu(tabsOf(view)[0]);
    const menu = view.container.querySelector(".nv-ctx-menu");
    expect(menu).not.toBeNull();
    const items = Array.from(menu!.querySelectorAll(".nv-ctx-item"));
    expect(items.map((b) => b.textContent)).toEqual([
      t.editor.renameTab,
      t.editor.saveBookmark,
      t.editor.closeTab,
      t.editor.closeAllTabs,
    ]);
    fireEvent.click(items[0]);
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
    expect(view.container.querySelector(".nv-tab-rename")).not.toBeNull();
  });

  it("fix #36: menu Close routes a clean tab through closeTab; backdrop dismisses", async () => {
    const view = await mount();
    fireEvent.contextMenu(tabsOf(view)[1]);
    clickMenuItem(view.container, t.editor.closeTab);
    await flush();
    expect(deletedIds).toEqual(["b"]);
    expect(tabsOf(view)).toHaveLength(1);

    fireEvent.contextMenu(tabsOf(view)[0]);
    expect(view.container.querySelector(".nv-ctx-menu")).not.toBeNull();
    fireEvent.click(view.container.querySelector(".nv-ctx-backdrop") as HTMLElement);
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
  });
});

describe("R1.7 query bookmarks", () => {
  beforeEach(() => {
    tabRows = [row({ id: "a", name: "Query A", sql_text: "SELECT A" })];
  });

  function tabsOf(view: ReturnType<typeof render>): HTMLElement[] {
    return Array.from(view.container.querySelectorAll(".nv-editor-tab"));
  }

  /** Open the tab menu and click the bookmark entry. */
  function openBookmarkPrompt(view: ReturnType<typeof render>): HTMLInputElement {
    fireEvent.contextMenu(tabsOf(view)[0]);
    const menu = view.container.querySelector(".nv-ctx-menu")!;
    const item = Array.from(menu.querySelectorAll(".nv-ctx-item")).find(
      (b) => b.textContent === t.editor.saveBookmark,
    );
    expect(item).not.toBeUndefined();
    fireEvent.click(item!);
    return view.container.querySelector(".nv-bookmark-input") as HTMLInputElement;
  }

  it("saves the active tab's text and connection under the prompted name", async () => {
    const view = await mount();
    const input = openBookmarkPrompt(view);
    fireEvent.change(input, { target: { value: "  My Bookmark  " } });
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(view.container.querySelector(".nv-bookmark-input")).toBeNull();
    expect(bookmarkStore.getState()).toHaveLength(1);
    expect(bookmarkStore.getState()[0]).toMatchObject({
      name: "My Bookmark",
      sqlText: "SELECT A",
      connectionId: "conn1",
    });
    // Persisted through settings_set under the documented key.
    expect(settingsMap["query.bookmarks"]).toHaveLength(1);
  });

  it("empty name: Save stays disabled and Enter commits nothing", async () => {
    const view = await mount();
    const input = openBookmarkPrompt(view);
    const saveBtn = view.container.querySelector(".nv-bookmark-actions .nv-btn.primary") as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(view.container.querySelector(".nv-bookmark-input")).toBeNull();
    expect(bookmarkStore.getState()).toEqual([]);
  });

  it("Escape cancels the prompt without saving", async () => {
    const view = await mount();
    const input = openBookmarkPrompt(view);
    fireEvent.change(input, { target: { value: "ignored" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(view.container.querySelector(".nv-bookmark-input")).toBeNull();
    expect(bookmarkStore.getState()).toEqual([]);
  });

  it("the palette's save event opens the prompt for the active tab", async () => {
    const view = await mount();
    act(() => {
      window.dispatchEvent(new CustomEvent("nv-save-bookmark"));
    });
    const input = view.container.querySelector(".nv-bookmark-input") as HTMLInputElement;
    expect(input).not.toBeNull();
    fireEvent.change(input, { target: { value: "ViaPalette" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(bookmarkStore.getState().map((b) => b.name)).toEqual(["ViaPalette"]);
  });
});

describe("close all tabs (audit #93)", () => {
  function tabsOf(view: ReturnType<typeof render>): HTMLElement[] {
    return Array.from(view.container.querySelectorAll(".nv-editor-tab"));
  }

  it("closes every tab without asking when none are dirty", async () => {
    tabRows = [row({ id: "a", name: "Query A", sql_text: "SELECT A" }), row({ id: "b", name: "Query B", sql_text: "SELECT B" })];
    const view = await mount();
    fireEvent.contextMenu(tabsOf(view)[0]);
    clickMenuItem(view.container, t.editor.closeAllTabs);
    await flush();
    expect(confirmMock).not.toHaveBeenCalled();
    expect(deletedIds).toEqual(["a", "b"]);
    expect(tabsOf(view)).toHaveLength(0);
  });

  it("confirms once for a batch with dirty tabs and closes all on Yes", async () => {
    tabRows = [row({ id: "a" }), row({ id: "b" })];
    const view = await mount();
    act(() => {
      workspace.patchTab("a", { dirty: true });
      workspace.patchTab("b", { dirty: true });
    });
    fireEvent.contextMenu(tabsOf(view)[0]);
    clickMenuItem(view.container, t.editor.closeAllTabs);
    await flush();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(String(confirmMock.mock.calls[0][0])).toContain("2 unsaved");
    await flush();
    expect(tabsOf(view)).toHaveLength(0);
  });

  it("keeps every tab when the batch confirm is declined", async () => {
    tabRows = [row({ id: "a" }), row({ id: "b" })];
    const view = await mount();
    act(() => {
      workspace.patchTab("a", { dirty: true });
    });
    confirmMock.mockResolvedValue(false);
    fireEvent.contextMenu(tabsOf(view)[0]);
    clickMenuItem(view.container, t.editor.closeAllTabs);
    await flush();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(tabsOf(view)).toHaveLength(2);
    expect(deletedIds).toEqual([]);
  });

  it("the single-dirty case uses the one-tab wording", async () => {
    tabRows = [row({ id: "a" }), row({ id: "b" })];
    const view = await mount();
    act(() => {
      workspace.patchTab("b", { dirty: true });
    });
    confirmMock.mockResolvedValue(false);
    fireEvent.contextMenu(tabsOf(view)[0]);
    clickMenuItem(view.container, t.editor.closeAllTabs);
    await flush();
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(String(confirmMock.mock.calls[0][0])).toBe(t.editor.closeAllConfirmOne);
    expect(tabsOf(view)).toHaveLength(2);
  });

  it("audit #134: a failed confirm surfaces the error inline and keeps every tab", async () => {
    tabRows = [row({ id: "a" }), row({ id: "b" })];
    const view = await mount();
    act(() => {
      workspace.patchTab("a", { dirty: true });
      workspace.patchTab("b", { dirty: true });
    });
    confirmMock.mockRejectedValueOnce(new Error("dialog boom"));
    fireEvent.contextMenu(tabsOf(view)[0]);
    clickMenuItem(view.container, t.editor.closeAllTabs);
    await flush();
    expect(tabsOf(view)).toHaveLength(2);
    expect(deletedIds).toEqual([]);
    expect(view.container.textContent).toContain("dialog boom");
  });

  it("audit #134: one failing close does not abort the batch", async () => {
    tabRows = [row({ id: "a" }), row({ id: "b" })];
    const view = await mount();
    const spy = vi
      .spyOn(wsMod, "closeTab")
      .mockRejectedValueOnce(new Error("tab a stuck"))
      .mockResolvedValue(undefined);
    try {
      fireEvent.contextMenu(tabsOf(view)[0]);
      clickMenuItem(view.container, t.editor.closeAllTabs);
      await flush();
      // Both tabs were attempted — the failure did not stop the loop — and
      // the first failure is the one surfaced.
      expect(spy).toHaveBeenCalledTimes(2);
      expect(view.container.textContent).toContain("tab a stuck");
      expect(view.container.textContent).not.toContain("tab b");
    } finally {
      spy.mockRestore();
    }
  });

  it("audit #134: a later successful close-all clears the previous batch error", async () => {
    tabRows = [row({ id: "a" }), row({ id: "b" })];
    const view = await mount();
    act(() => {
      workspace.patchTab("a", { dirty: true });
    });
    confirmMock.mockRejectedValueOnce(new Error("dialog boom"));
    fireEvent.contextMenu(tabsOf(view)[0]);
    clickMenuItem(view.container, t.editor.closeAllTabs);
    await flush();
    expect(view.container.textContent).toContain("dialog boom");
    // Second attempt: confirm resolves, everything closes, stale error gone.
    fireEvent.contextMenu(tabsOf(view)[0]);
    clickMenuItem(view.container, t.editor.closeAllTabs);
    await flush();
    expect(tabsOf(view)).toHaveLength(0);
    expect(view.container.textContent).not.toContain("dialog boom");
  });
});

describe("typing, dirty state and autosave", () => {
  it("shows the unsaved dot and persists typed text after the debounce", async () => {
    const view = await mount(); // empty workspace: no editor until a tab exists
    fireEvent.click(view.container.querySelector(".nv-new-tab-btn")!);
    await flush();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));

    fakeValue = "SELECT 9";
    act(() => {
      contentListener?.();
    });
    expect(view.container.querySelector(".nv-unsaved-dot")).not.toBeNull();

    await waitFor(
      () => expect(calls("editor_tab_save")).toHaveLength(1),
      { timeout: 2000 },
    );
    const req = calls("editor_tab_save")[0].request!;
    expect(req.id).toBeNull(); // first save: backend assigns the uuid
    expect(req.sql_text).toBe("SELECT 9");

    // After a clean save the dirty dot clears.
    await waitFor(
      () => expect(view.container.querySelector(".nv-unsaved-dot")).toBeNull(),
      { timeout: 2000 },
    );
  });

  it("flushes dirty tabs on unmount so they restore exactly", async () => {
    const view = await mount(); // empty workspace: no editor until a tab exists
    fireEvent.click(view.container.querySelector(".nv-new-tab-btn")!);
    await flush();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));

    fakeValue = "SELECT FLUSH";
    act(() => {
      contentListener?.();
    });
    cleanup(); // unmount: effect cleanup runs flushAll (no debounce wait)
    await waitFor(() => expect(calls("editor_tab_save")).toHaveLength(1), { timeout: 2000 });
    expect(calls("editor_tab_save")[0].request!.sql_text).toBe("SELECT FLUSH");
  });
});

describe("view state persistence", () => {
  it("restores cursor, selection and scroll, and records new ones", async () => {
    tabRows = [
      row({
        id: "a",
        sql_text: "SELECT 1",
        cursor: { line: 2, col: 3 },
        selection: { start_line: 1, start_col: 1, end_line: 1, end_col: 6 },
        scroll_top: 40,
      }),
    ];
    const view = await mount();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    const fake = mockCreate.mock.results[0].value as FakeEditor;

    // wireView replays the persisted state onto the instance.
    expect(fake.setPosition).toHaveBeenCalledWith({ lineNumber: 2, column: 3 });
    expect(fake.setSelection).toHaveBeenCalledWith({
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 1,
      endColumn: 6,
    });
    expect(fake.setScrollTop).toHaveBeenCalledWith(40);

    // New cursor/selection/scroll moves are recorded and carried by the
    // next autosave; view state alone never marks the tab dirty.
    act(() => {
      cursorListener?.({ position: { lineNumber: 5, column: 7 } });
      selectionListener?.({
        selection: { startLineNumber: 2, startColumn: 1, endLineNumber: 3, endColumn: 4 },
      });
      scrollListener?.({ scrollTop: 120 });
    });
    await waitFor(() => expect(calls("editor_tab_save")).toHaveLength(1), { timeout: 2000 });
    const req = calls("editor_tab_save")[0].request!;
    expect(req.cursor).toEqual({ line: 5, col: 7 });
    expect(req.selection).toEqual({
      start_line: 2,
      start_col: 1,
      end_line: 3,
      end_col: 4,
    });
    expect(req.scroll_top).toBe(120);
    expect(view.container.querySelector(".nv-unsaved-dot")).toBeNull();
  });

  // #192 follow-up: dock tabs/mirrors must keep their OWN view state. The
  // shared tab record is one row for the whole connection, so each panel's
  // last view is overlaid per panel id and wins on restore.
  it("keeps per-panel view state across dock tab switches", async () => {
    tabRows = [row({ id: "a", sql_text: "SELECT 1", selection: null, scroll_top: null })];
    await mount("p1");
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    act(() => {
      scrollListener?.({ scrollTop: 120 });
    });
    // A second panel records a different scroll — the shared record is now 300.
    await mount("p2");
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
    act(() => {
      scrollListener?.({ scrollTop: 300 });
    });
    // Remounting p1 restores ITS own view (120), not the shared 300.
    cleanup();
    await mount("p1");
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(3));
    expect((mockCreate.mock.results[2].value as FakeEditor).setScrollTop).toHaveBeenLastCalledWith(
      120,
    );
  });

  it("ignores the overlay for panels without a panelId (legacy behavior)", async () => {
    // The persisted record is 300; a legacy (panel-less) mount must restore
    // that shared value — the per-panel overlay must not shadow it.
    tabRows = [row({ id: "a", sql_text: "SELECT 1", scroll_top: 300 })];
    await mount();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect((mockCreate.mock.results[0].value as FakeEditor).setScrollTop).toHaveBeenCalledWith(300);
  });

  // Perf pass §3/§5: scroll ticks must not patch the shared tab record once
  // per event — Monaco fires several scroll events per smooth-scroll frame.
  it("coalesces scroll view-state writes into one frame (perf pass §5)", async () => {
    tabRows = [row({ id: "a", sql_text: "SELECT 1", scroll_top: null })];
    await mount("p1");
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    const spy = vi.spyOn(workspace, "patchTab");
    act(() => {
      scrollListener?.({ scrollTop: 111 });
      scrollListener?.({ scrollTop: 222 });
      scrollListener?.({ scrollTop: 0 }); // adversarial: 0 is a real position
    });
    // Nothing patches synchronously: all ticks collapsed into one pending frame.
    expect(spy).not.toHaveBeenCalled();
    await waitFor(() => expect(spy).toHaveBeenCalled());
    const scrollPatches = spy.mock.calls.filter(([, patch]) => patch.scrollTop !== undefined);
    expect(scrollPatches).toHaveLength(1);
    expect(scrollPatches[0][1]).toEqual({ scrollTop: 0 }); // latest-wins
    spy.mockRestore();
  });

  it("restores each workspace tab's own view when switching tabs inside one panel", async () => {
    // Adversarial: a panel-scoped-only overlay would leak tab b's scroll onto
    // tab a. The overlay key must be (panel, tab), so tab a gets its own
    // (empty) view and tab b restores 250.
    tabRows = [
      row({ id: "a", sql_text: "SELECT A", scroll_top: null }),
      row({ id: "b", sql_text: "SELECT B", scroll_top: null }),
    ];
    await mount("p1"); // active tab = "b" (most recent)
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    act(() => {
      scrollListener?.({ scrollTop: 250 });
    });
    const ids = Object.values(workspace.getState().tabs).map((tab) => tab.id);
    act(() => {
      selectTab(ids[0]); // switch to "a"
    });
    await flush();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
    expect(
      (mockCreate.mock.results[1].value as FakeEditor).setScrollTop,
    ).not.toHaveBeenCalledWith(250);
    act(() => {
      selectTab(ids[1]); // switch back to "b"
    });
    await flush();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(3));
    expect((mockCreate.mock.results[2].value as FakeEditor).setScrollTop).toHaveBeenLastCalledWith(
      250,
    );
  });

  it("falls back to the shared tab record for a panel with no overlay entry", async () => {
    tabRows = [row({ id: "a", sql_text: "SELECT 1", scroll_top: 40 })];
    await mount("pFresh");
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    expect((mockCreate.mock.results[0].value as FakeEditor).setScrollTop).toHaveBeenCalledWith(40);
  });
});

describe("per-panel tab selection (fix H)", () => {
  it("two panels on one connection keep independent selections", async () => {
    tabRows = [row({ id: "a", name: "Query A" }), row({ id: "b", name: "Query B" })];
    const p1 = await mount("p1");
    const p2 = await mount("p2");
    // Both panels claim the most recent tab (b) as their own on mount.
    expect(workspace.getState().activeByPanel["p1"]).toBe("b");
    expect(workspace.getState().activeByPanel["p2"]).toBe("b");

    // Click "Query A" in p2 only.
    const tabA = Array.from(p2.container.querySelectorAll<HTMLElement>(".nv-editor-tab")).find(
      (el) => el.textContent?.includes("Query A"),
    )!;
    fireEvent.click(tabA);
    await flush();

    expect(p2.container.querySelector(".nv-editor-tab.active")?.textContent).toContain("Query A");
    // p1 is untouched — the old mirror behaviour would have dragged it to A.
    expect(p1.container.querySelector(".nv-editor-tab.active")?.textContent).toContain("Query B");
  });

  it("an external activation surfaces in every panel (claim re-runs)", async () => {
    tabRows = [row({ id: "a", name: "Query A" })];
    const p1 = await mount("p1");
    const p2 = await mount("p2");
    act(() => {
      wsMod.newTab("conn1"); // external open (tree double-click / palette path)
    });
    await flush();
    // The overrides were cleared by the external activation and both panels
    // re-claimed the new tab — it surfaces everywhere, like the old mirror.
    expect(p1.container.querySelector(".nv-editor-tab.active")?.textContent).toContain("Query 1");
    expect(p2.container.querySelector(".nv-editor-tab.active")?.textContent).toContain("Query 1");
    const st = workspace.getState();
    expect(st.activeByPanel["p1"]).toBe(st.activeByPanel["p2"]);
    expect(st.activeByPanel["p1"]).toBe(st.activeByConnection["conn1"]);
  });

  it("a dead per-panel entry falls back to the connection active tab", async () => {
    tabRows = [row({ id: "a", name: "Query A" }), row({ id: "b", name: "Query B" })];
    const p1 = await mount("p1");
    await flush();
    // Simulate a stale override pointing at a closed tab id.
    act(() => {
      workspace.set({ activeByPanel: { ...workspace.getState().activeByPanel, p1: "gone" } });
    });
    await flush();
    expect(p1.container.querySelector(".nv-editor-tab.active")?.textContent).toContain("Query B");
  });
});

describe("run controls (M3 Stage D)", () => {
  /** Mount, create a fresh tab and type `sql` into it. */
  async function typedView(sql: string) {
    const view = await mount();
    fireEvent.click(view.container.querySelector(".nv-new-tab-btn")!);
    await flush();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    fakeValue = sql;
    act(() => {
      contentListener?.();
    });
    await flush();
    return view;
  }

  it("disables Run until the active tab has SQL, then runs it", async () => {
    const view = await mount();
    fireEvent.click(view.container.querySelector(".nv-new-tab-btn")!);
    await flush();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));

    const runBtn = view.container.querySelector(".nv-run-btn") as HTMLButtonElement;
    expect(runBtn.disabled).toBe(true);

    fakeValue = "SELECT 1";
    act(() => {
      contentListener?.();
    });
    await flush();
    expect(runBtn.disabled).toBe(false);

    fireEvent.click(runBtn);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("editor_run", {
        connectionId: "conn1",
        sql: "SELECT 1",
        database: null,
        statementLine: null, // Stage F: run-all path never narrows by line
        captureStatistics: false, // R2.9: capture toggle defaults off
      }),
    );
    // An outcome-less run leaves the results pane hidden.
    await flush();
    expect(view.container.querySelector(".nv-results-pane")).toBeNull();
  });

  it("keeps Run disabled for whitespace-only SQL", async () => {
    const view = await typedView("  \n\t ");
    // trim() gates canRun: blank text is not runnable.
    expect((view.container.querySelector(".nv-run-btn") as HTMLButtonElement).disabled).toBe(true);
  });

  it("shows live progress, ignores other connections, and cancels", async () => {
    let release!: (o: RunOutcome) => void;
    runGate = new Promise<RunOutcome>((res) => {
      release = res;
    });
    const view = await typedView("WAITFOR DELAY '0:0:30'");

    fireEvent.click(view.container.querySelector(".nv-run-btn") as HTMLButtonElement);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        "editor_run",
        expect.objectContaining({ sql: "WAITFOR DELAY '0:0:30'" }),
      ),
    );

    // Run is replaced by the progress readout + Cancel.
    expect(view.container.querySelector(".nv-run-btn")).toBeNull();
    const cancelBtn = view.container.querySelector(".nv-cancel-btn") as HTMLButtonElement;
    expect(cancelBtn).not.toBeNull();
    expect(view.container.querySelector(".nv-run-progress")?.textContent).toContain("Running…");

    // A progress event for this connection updates the readout.
    handlers[0]({
      payload: {
        connection_id: "conn1",
        run_id: "run-9",
        batch_index: 0,
        batch_count: 2,
        elapsed_ms: 123,
      },
    });
    await flush();
    expect(view.container.querySelector(".nv-run-progress")?.textContent).toContain(
      "Running batch 1 of 2",
    );
    expect(view.container.querySelector(".nv-run-progress")?.textContent).toContain("123 ms");

    fireEvent.click(cancelBtn);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("editor_cancel", { runId: "run-9" }),
    );

    // Events for other connections must not touch this readout.
    handlers[0]({
      payload: { connection_id: "other", run_id: "x", batch_index: 1, batch_count: 1, elapsed_ms: 5 },
    });
    await flush();
    expect(view.container.querySelector(".nv-run-progress")?.textContent).toContain(
      "Running batch 1 of 2",
    );

    // Completion: a cancelled outcome + discarded session surface in Messages.
    release({
      outcomes: [
        {
          index: 0,
          sql: "WAITFOR DELAY '0:0:30'",
          status: "cancelled",
          error: null,
          duration_ms: 30000,
          row_count: 0,
          result_ids: [],
          message: null,
          stats: null,
        },
      ],
      connection_discarded: true,
    });
    await flush();
    expect(view.container.querySelector(".nv-results-pane")).not.toBeNull();
    expect(view.container.textContent).toContain("Cancelled");
    expect(view.container.textContent).toContain("Connection discarded");
  });

  it("shows per-statement result tabs and synthesized messages", async () => {
    runResponse = {
      outcomes: [
        { index: 0, sql: "SELECT 1", status: "ok", error: null, duration_ms: 64, row_count: 1, result_ids: ["r1"], message: null, stats: null },
        { index: 1, sql: "SELECT 2", status: "ok", error: null, duration_ms: 30, row_count: 1, result_ids: ["r2"], message: null, stats: null },
      ],
      connection_discarded: false,
    };
    pageResponse = {
      columns: [{ name: "x", type_tag: "Intn" }],
      rows: [[7]],
      offset: 0,
      limit: 500,
      total_rows: 1,
    };
    const view = await typedView("SELECT 1\nGO\nSELECT 2");

    fireEvent.click(view.container.querySelector(".nv-run-btn") as HTMLButtonElement);
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith(
        "editor_run",
        expect.objectContaining({ sql: "SELECT 1\nGO\nSELECT 2" }),
      ),
    );
    await flush();

    // The results pane appears; Result 1 is auto-selected (Navicat behavior).
    expect(view.container.querySelector(".nv-results-pane")).not.toBeNull();
    const tabTexts = [...view.container.querySelectorAll(".nv-results-tab")].map((b) => b.textContent);
    expect(tabTexts).toContain("Messages");
    expect(tabTexts.filter((x) => x === "Result 1" || x === "Result 2")).toHaveLength(2);

    await waitFor(() => expect(view.container.querySelector(".nv-result-grid")).not.toBeNull());
    await flush();
    // The grid fetched the first page of r1 and rendered its column header
    // (the first header cell is the fix #37 row-number gutter).
    expect(invokeMock).toHaveBeenCalledWith("query_page", { resultId: "r1", offset: 0, limit: 500 });
    expect(
      view.container.querySelector(".nv-grid-th:not(.nv-grid-th-gutter)")?.textContent,
    ).toContain("x");

    // Messages holds the synthesized per-batch lines.
    const messagesBtn = [...view.container.querySelectorAll(".nv-results-tab")].find(
      (b) => b.textContent === "Messages",
    ) as HTMLButtonElement;
    fireEvent.click(messagesBtn);
    await flush();
    expect(view.container.textContent).toContain("OK — 1 row(s), 64 ms");
    expect(view.container.textContent).toContain("OK — 1 row(s), 30 ms");
  });

  it("I-3: the split handle resizes, persists and resets the results pane", async () => {
    localStorage.clear();
    runResponse = {
      outcomes: [
        { index: 0, sql: "SELECT 1", status: "ok", error: null, duration_ms: 5, row_count: 1, result_ids: ["r1"], message: null, stats: null },
      ],
      connection_discarded: false,
    };
    pageResponse = {
      columns: [{ name: "x", type_tag: "Intn" }],
      rows: [[7]],
      offset: 0,
      limit: 500,
      total_rows: 1,
    };
    const view = await typedView("SELECT 1");
    fireEvent.click(view.container.querySelector(".nv-run-btn") as HTMLButtonElement);
    await waitFor(() => expect(view.container.querySelector(".nv-results-pane")).not.toBeNull());
    await flush();

    const handle = view.container.querySelector(".nv-split-handle") as HTMLElement;
    expect(handle).not.toBeNull();
    const pane = view.container.querySelector(".nv-results-pane") as HTMLElement;
    expect(pane.style.height).toBe(""); // natural sizing until first resize

    // ArrowDown shrinks; jsdom measures the pane at 0, so the clamp floor
    // (MIN_SPLIT_H = 120) anchors the first resize.
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(pane.style.height).toBe("120px");
    expect(localStorage.getItem("nv.editor.resultsH")).toBe("120");

    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(pane.style.height).toBe("128px");

    // Reset returns to natural (flex) sizing and clears the persisted entry.
    fireEvent.doubleClick(handle);
    expect(pane.style.height).toBe("");
    expect(localStorage.getItem("nv.editor.resultsH")).toBeNull();
  });

  it("I-3 follow-up: a measurable workspace clamps the pane so it cannot overflow", async () => {
    localStorage.clear();
    runResponse = {
      outcomes: [
        { index: 0, sql: "SELECT 1", status: "ok", error: null, duration_ms: 5, row_count: 1, result_ids: ["r1"], message: null, stats: null },
      ],
      connection_discarded: false,
    };
    pageResponse = {
      columns: [{ name: "x", type_tag: "Intn" }],
      rows: [[7]],
      offset: 0,
      limit: 500,
      total_rows: 1,
    };
    const view = await typedView("SELECT 1");
    fireEvent.click(view.container.querySelector(".nv-run-btn") as HTMLButtonElement);
    await waitFor(() => expect(view.container.querySelector(".nv-results-pane")).not.toBeNull());
    await flush();

    const workspace = view.container.querySelector(".nv-editor-workspace") as HTMLElement;
    const handle = view.container.querySelector(".nv-split-handle") as HTMLElement;
    const pane = view.container.querySelector(".nv-results-pane") as HTMLElement;
    // Real windows measure the workspace; jsdom reports 0 (clamp disabled).
    Object.defineProperty(workspace, "clientHeight", { value: 700, configurable: true });

    // Growing the pane far past the workspace must stop at 700 - 88 = 612.
    for (let i = 0; i < 80; i++) fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(pane.style.height).toBe("612px");
    expect(localStorage.getItem("nv.editor.resultsH")).toBe("612");

    // And shrinking back down still works from the clamp.
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(pane.style.height).toBe("604px");
  });

  it("I-3: a persisted split height is applied when results appear", async () => {
    localStorage.setItem("nv.editor.resultsH", "300");
    runResponse = {
      outcomes: [
        { index: 0, sql: "SELECT 1", status: "ok", error: null, duration_ms: 5, row_count: 1, result_ids: ["r1"], message: null, stats: null },
      ],
      connection_discarded: false,
    };
    pageResponse = {
      columns: [{ name: "x", type_tag: "Intn" }],
      rows: [[7]],
      offset: 0,
      limit: 500,
      total_rows: 1,
    };
    const view = await typedView("SELECT 1");
    fireEvent.click(view.container.querySelector(".nv-run-btn") as HTMLButtonElement);
    await waitFor(() => expect(view.container.querySelector(".nv-results-pane")).not.toBeNull());
    expect((view.container.querySelector(".nv-results-pane") as HTMLElement).style.height).toBe(
      "300px",
    );
  });

  it("surfaces a run-level error in Messages", async () => {
    runError = new Error("use statement failed");
    const view = await typedView("USE missing\nGO\nSELECT 1");
    fireEvent.click(view.container.querySelector(".nv-run-btn") as HTMLButtonElement);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("editor_run", expect.anything()));
    await flush();
    expect(view.container.querySelector(".nv-results-pane")).not.toBeNull();
    expect(view.container.textContent).toContain("use statement failed");
  });
});

describe("active-editor registry hub (M3 Stage F)", () => {
  /** Mount with one persisted tab and wait until its editor is ready. */
  async function mountedWith(sql = "SELECT 1") {
    tabRows = [row({ sql_text: sql })];
    fakeValue = sql;
    const view = await mount();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    await flush();
    return view;
  }

  it("registers the live instance with its connection and tab ids", async () => {
    await mountedWith();
    const reg = getActiveEditor();
    expect(reg).not.toBeNull();
    expect(reg!.instance).toBe(mockCreate.mock.results[0].value);
    expect(reg!.connectionId).toBe("conn1");
    expect(reg!.tabId).toBe(workspace.getState().activeByConnection["conn1"]);
  });

  it("editor focus re-registers the instance (mirrors own view states)", async () => {
    await mountedWith();
    const fake = mockCreate.mock.results[0].value as FakeEditor;
    expect(fake.onDidFocusEditorWidget).toHaveBeenCalledTimes(1);
    // Simulate the mirror bug: another panel's editor registered itself last.
    setActiveEditor({} as editor.IStandaloneCodeEditor, "other", "other-tab");
    act(() => {
      focusListener?.();
    });
    const reg = getActiveEditor();
    expect(reg!.instance).toBe(fake);
    expect(reg!.connectionId).toBe("conn1");
  });

  it("binds exactly the nine editor-scoped shortcuts with verified numerics", async () => {
    await mountedWith();
    const fake = mockCreate.mock.results[0].value as FakeEditor;
    expect(fake.addCommand).toHaveBeenCalledTimes(9);
    expect(addCommandCalls.map((c) => c.kb)).toEqual([2051, 63, 2563, 2097, 2101, 3108, 2091, 2090, 2616]);
    // The KB constants themselves are pinned against monaco 0.58 key codes.
    // R1.5: Ctrl+M (2091) and Ctrl+L (2090) are free of Monaco defaults.
    expect([
      KB_SMART_RUN,
      KB_SMART_RUN_F5,
      KB_RUN_ALL,
      KB_SAVE,
      KB_CLOSE_TAB,
      KB_FORMAT_DOCUMENT,
      KB_INCLUDE_PLAN,
      KB_ESTIMATE_PLAN,
      KB_CLIENT_STATS,
    ]).toEqual([2051, 63, 2563, 2097, 2101, 3108, 2091, 2090, 2616]);
  });

  it("client statistics alone open the results pane (stats subscription, R1.6)", async () => {
    const view = await mountedWith();
    act(() => {
      addCommandCalls[8].handler(); // KB_CLIENT_STATS (2616)
    });
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("client_statistics", expect.anything()));
    await flush();
    // Regression: EditorWorkspace must subscribe to the stats store — the
    // hasRunContent gate (runs+plans+stats) only re-renders a subscriber, and
    // without the subscription the pane stays hidden after a stats-only run.
    expect(view.container.querySelector(".nv-results-pane")).not.toBeNull();
    expect(view.container.textContent).toContain("Scan count");
  });

  it("Ctrl+Enter with a caret runs statement-at-caret (statementLine sent)", async () => {
    fakeModel = { getValue: () => fakeValue, getEOL: () => "\n", getValueInRange: () => "" };
    fakeSelections = []; // no selection → caret path
    fakePosition = { lineNumber: 4, column: 3 };
    await mountedWith("SELECT 1\nGO\nSELECT 2");

    act(() => {
      addCommandCalls[0].handler(); // KB_SMART_RUN
    });

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("editor_run", {
        connectionId: "conn1",
        sql: "SELECT 1\nGO\nSELECT 2",
        database: null,
        statementLine: 4,
        captureStatistics: false, // R2.9: toggle defaults off
      }),
    );
  });

  it("Ctrl+Enter with a selection runs exactly the selected text", async () => {
    fakeModel = {
      getValue: () => fakeValue,
      getEOL: () => "\n",
      getValueInRange: (s) =>
        (fakeValue.split("\n")[s.startLineNumber - 1] ?? "").slice(s.startColumn - 1, s.endColumn - 1),
    };
    fakeSelections = [{ startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 5 }];
    fakePosition = { lineNumber: 9, column: 1 }; // ignored when a selection exists
    await mountedWith("alpha\nbeta");

    act(() => {
      addCommandCalls[0].handler();
    });

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("editor_run", {
        connectionId: "conn1",
        sql: "beta",
        database: null,
        statementLine: null, // the selection path never narrows by line
        captureStatistics: false, // R2.9: toggle defaults off
      }),
    );
  });

  it("F5 runs exactly like Ctrl+Enter (SSMS execute alias)", async () => {
    fakeModel = {
      getValue: () => fakeValue,
      getEOL: () => "\n",
      getValueInRange: (s) =>
        (fakeValue.split("\n")[s.startLineNumber - 1] ?? "").slice(s.startColumn - 1, s.endColumn - 1),
    };
    fakeSelections = [{ startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 5 }];
    fakePosition = { lineNumber: 9, column: 1 };
    await mountedWith("alpha\nbeta");

    act(() => {
      addCommandCalls[1].handler(); // KB_SMART_RUN_F5
    });

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("editor_run", {
        connectionId: "conn1",
        sql: "beta",
        database: null,
        statementLine: null,
        captureStatistics: false, // R2.9: toggle defaults off
      }),
    );
  });

  it("Ctrl+Alt+Enter runs everything regardless of selection or caret", async () => {
    fakeModel = { getValue: () => fakeValue, getEOL: () => "\n", getValueInRange: () => "" };
    fakeSelections = [{ startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 4 }];
    await mountedWith("SELECT 1\nGO\nSELECT 2");

    act(() => {
      addCommandCalls[2].handler(); // KB_RUN_ALL
    });

    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("editor_run", {
        connectionId: "conn1",
        sql: "SELECT 1\nGO\nSELECT 2",
        database: null,
        statementLine: null,
        captureStatistics: false, // R2.9: toggle defaults off
      }),
    );
  });

  it("switching tabs re-registers the new instance (stale cleanup cannot wipe it)", async () => {
    tabRows = [
      row({ id: "a", name: "Query A", sql_text: "SELECT A" }),
      row({ id: "b", name: "Query B", sql_text: "SELECT B" }),
    ];
    fakeValue = "SELECT B";
    const view = await mount();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    await flush();
    expect(getActiveEditor()!.instance).toBe(mockCreate.mock.results[0].value);

    fireEvent.click(view.container.querySelectorAll(".nv-editor-tab")[0]); // switch to a
    await flush();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
    await flush();

    const reg = getActiveEditor();
    expect(reg).not.toBeNull();
    expect(reg!.instance).toBe(mockCreate.mock.results[1].value);
    expect(reg!.tabId).toBe("a");
  });

  it("unmount clears the registry", async () => {
    await mountedWith();
    expect(getActiveEditor()).not.toBeNull();
    cleanup();
    expect(getActiveEditor()).toBeNull();
  });
});

describe("grid tab hosting (M4 Stage C)", () => {
  /** Open a grid tab for conn1 before mounting — the same store call the Tree
   *  double-click makes; loadTabs' merge keeps it across the mount. */
  function seedGridTab(): void {
    openGridTab("conn1", "table:db_test:dbo:Users", "Users");
  }

  it("an active grid tab renders the CRUD grid, not Monaco", async () => {
    seedGridTab();
    const view = await mount();

    // CrudGrid opened its document on mount (first page, browse pool).
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("table_open", {
        id: "conn1",
        node: "table:db_test:dbo:Users",
        offset: 0,
        limit: 500,
      }),
    );
    expect(view.container.querySelector(".nv-crud-toolbar")).not.toBeNull();

    // No editor tab is active — Monaco never comes up.
    expect(mockCreate).not.toHaveBeenCalled();
    // Run stays disabled on a grid tab (no SQL text to run).
    const runBtn = view.container.querySelector(".nv-run-btn") as HTMLButtonElement;
    expect(runBtn.disabled).toBe(true);
  });

  it("a loaded grid document renders its header and rows", async () => {
    gridOpenResponse = {
      meta: {
        columns: [
          { name: "id", type_tag: "Int", nullable: false, identity: true, computed: false, default: null },
          { name: "name", type_tag: "Nvarchar", nullable: true, identity: false, computed: false, default: null },
        ],
        key_columns: [0],
        read_only_reason: null,
      },
      page: {
        columns: [
          { name: "id", type_tag: "Int" },
          { name: "name", type_tag: "Nvarchar" },
        ],
        rows: [[1, "alice"]],
        total_rows: 1,
        warning: null,
      },
    };
    seedGridTab();
    const view = await mount();

    await waitFor(() => expect(view.container.querySelector(".nv-grid-th")).not.toBeNull());
    expect(view.container.textContent).toContain("alice");
    expect(view.container.textContent).toContain("id");
  });

  // --- audit #112: grid edits surface as the tab unsaved dot ---------------
  function gridResponse(): GridOpenResult {
    return {
      meta: {
        columns: [
          { name: "id", type_tag: "Int", nullable: false, identity: true, computed: false, default: null },
          { name: "name", type_tag: "Nvarchar", nullable: true, identity: false, computed: false, default: null },
        ],
        key_columns: [0],
        read_only_reason: null,
      },
      page: {
        columns: [
          { name: "id", type_tag: "Int" },
          { name: "name", type_tag: "Nvarchar" },
        ],
        rows: [[1, "alice"]],
        total_rows: 1,
        warning: null,
      },
    };
  }

  it("Add row lights the unsaved dot, routes close through the dirty confirm", async () => {
    gridOpenResponse = gridResponse();
    seedGridTab();
    const view = await mount();

    await waitFor(() => expect(view.container.querySelector(".nv-grid-th")).not.toBeNull());
    const gridTab = () =>
      [...view.container.querySelectorAll(".nv-editor-tab")].find((el) =>
        el.textContent?.includes("Users"),
      )!;
    expect(gridTab().querySelector(".nv-unsaved-dot")).toBeNull(); // clean on open

    // Real click on Add row (the only editable-gated toolbar button).
    const addBtn = [...view.container.querySelectorAll("button")].find(
      (b) => b.textContent === t.grid.addRow,
    )!;
    expect(addBtn.disabled).toBe(false);
    fireEvent.click(addBtn);

    // The one-way gridStore→tab sync lights the dot.
    await waitFor(() => expect(gridTab().querySelector(".nv-unsaved-dot")).not.toBeNull());

    // Dirty tab → inline close confirm instead of an immediate close.
    fireEvent.click(gridTab().querySelector(".nv-tab-close")!);
    await waitFor(() => expect(gridTab().querySelector(".nv-tab-confirm")).not.toBeNull());
    const keepBtn = [...view.container.querySelectorAll(".nv-tab-confirm button")].find(
      (b) => b.textContent === t.editor.closeKeep,
    )!;
    fireEvent.click(keepBtn);
    await flush();
    expect(gridTab().querySelector(".nv-tab-confirm")).toBeNull();
    expect(view.container.querySelectorAll(".nv-editor-tab")).toHaveLength(1); // still open
    expect(gridTab().querySelector(".nv-unsaved-dot")).not.toBeNull(); // still dirty
  });

  it("a clean grid tab closes with no confirm", async () => {
    gridOpenResponse = gridResponse();
    seedGridTab();
    const view = await mount();

    await waitFor(() => expect(view.container.querySelector(".nv-grid-th")).not.toBeNull());
    expect(view.container.querySelectorAll(".nv-editor-tab")).toHaveLength(1);
    fireEvent.click(view.container.querySelector(".nv-editor-tab .nv-tab-close")!);
    await flush();
    expect(view.container.querySelectorAll(".nv-editor-tab")).toHaveLength(0);
  });

  it("the sync effect churns nothing while state is already consistent", async () => {
    gridOpenResponse = gridResponse();
    seedGridTab();
    const view = await mount();
    await waitFor(() => expect(view.container.querySelector(".nv-grid-th")).not.toBeNull());

    let calls = 0;
    const unsub = workspace.subscribe(() => {
      calls += 1;
    });
    await flush(); // any post-load renders settle
    expect(calls).toBe(0); // consistent flags never re-patch (no loop)
    unsub();
  });

  it("tab icons follow the tab kind", async () => {
    tabRows = [row({ id: "a", name: "Query A" })];
    seedGridTab();
    openGridTab("conn1", "view:db_test:dbo:v_users", "v_users");
    const view = await mount();

    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("table_open", expect.anything()));
    const icons = [...view.container.querySelectorAll(".nv-tab-icon svg")].map((s) =>
      s.getAttribute("data-icon"),
    );
    expect(icons).toContain("table"); // grid tab — table glyph from the node id
    expect(icons).toContain("view"); // grid tab — view glyph from the node id
    expect(icons).toContain("code"); // editor tab
  });

  it("the results pane hides while a grid tab is active and returns on switch back", async () => {
    runResponse = {
      outcomes: [
        {
          index: 0,
          sql: "SELECT 1",
          status: "ok",
          error: null,
          duration_ms: 5,
          row_count: 1,
          result_ids: ["r1"],
          message: null,
          stats: null,
        },
      ],
      connection_discarded: false,
    };
    pageResponse = {
      columns: [{ name: "x", type_tag: "Intn" }],
      rows: [[7]],
      offset: 0,
      limit: 500,
      total_rows: 1,
    };
    const view = await mount();
    fireEvent.click(view.container.querySelector(".nv-new-tab-btn")!);
    await flush();
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    fakeValue = "SELECT 1";
    act(() => {
      contentListener?.();
    });
    await flush();

    fireEvent.click(view.container.querySelector(".nv-run-btn") as HTMLButtonElement);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("editor_run", expect.anything()));
    await flush();
    expect(view.container.querySelector(".nv-results-pane")).not.toBeNull();

    // Open a grid tab (Tree double-click path) — it becomes active.
    seedGridTab();
    await flush();
    expect(view.container.querySelector(".nv-crud-toolbar")).not.toBeNull();
    expect(view.container.querySelector(".nv-results-pane")).toBeNull();

    // Switch back to the editor tab — results return, grid goes away.
    const editorId = Object.values(workspace.getState().tabs).find(isEditorTab)?.id;
    expect(editorId).toBeDefined();
    act(() => {
      selectTab(editorId!);
    });
    await flush();
    expect(view.container.querySelector(".nv-results-pane")).not.toBeNull();
    expect(view.container.querySelector(".nv-crud-toolbar")).toBeNull();
  });
});
