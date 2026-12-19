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
 */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const { mockCreate } = vi.hoisted(() => ({ mockCreate: vi.fn() }));
vi.mock("monaco-editor", () => ({
  editor: {
    create: (...a: unknown[]) => mockCreate(...a),
    defineTheme: vi.fn(),
    setTheme: vi.fn(),
  },
  languages: { register: vi.fn(), setMonarchTokensProvider: vi.fn() },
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
import { resetWorkspace } from "./workspace";
import { store } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import { en as t } from "../i18n/en";
import type { ConnectionSummary, EditorTab } from "../api";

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

/** Fake monaco instance: everything SqlEditor + wireView touch. */
interface FakeEditor {
  getValue(): string;
  setValue(v: string): void;
  onDidChangeModelContent(fn: () => void): { dispose(): void };
  setPosition(pos: unknown): void;
  setSelection(sel: unknown): void;
  setScrollTop(top: number): void;
  onDidChangeCursorPosition(fn: (e: unknown) => void): { dispose(): void };
  onDidChangeCursorSelection(fn: (e: unknown) => void): { dispose(): void };
  onDidScrollChange(fn: (e: unknown) => void): { dispose(): void };
  dispose(): void;
}

let fakeValue = "";
let contentListener: (() => void) | null = null;
let cursorListener: ((e: any) => void) | null = null;
let selectionListener: ((e: any) => void) | null = null;
let scrollListener: ((e: any) => void) | null = null;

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
    onDidScrollChange: vi.fn((fn: (e: unknown) => void) => {
      scrollListener = fn;
      return { dispose: () => undefined };
    }),
    dispose: vi.fn(),
  };
}

// --- backend stub state ------------------------------------------------------

let tabRows: EditorTab[] = [];
let deletedIds: string[] = [];
let genCounter = 0;
let listError: Error | null = null;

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

function installInvoke(): void {
  invokeMock.mockImplementation(async (cmd: string, args: Record<string, any> = {}) => {
    switch (cmd) {
      case "editor_tabs_list":
        if (listError !== null) throw listError;
        return tabRows;
      case "editor_tab_save": {
        const req = args.request;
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
        deletedIds.push(args.id);
        return undefined;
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
  scrollListener = null;
  tabRows = [];
  deletedIds = [];
  genCounter = 0;
  listError = null;
  mockCreate.mockReset();
  mockCreate.mockImplementation(() => makeFake());
  installInvoke();
  resetWorkspace();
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
async function mount() {
  const view = render(<EditorWorkspace connection={CONNECTION} />);
  await waitFor(() =>
    expect(invokeMock).toHaveBeenCalledWith("editor_tabs_list", { connectionId: "conn1" }),
  );
  await flush();
  return view;
}

function calls(cmd: string): Array<Record<string, any>> {
  return invokeMock.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1]);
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
    const req = calls("editor_tab_save")[0].request;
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
    expect(calls("editor_tab_save")[0].request.sql_text).toBe("SELECT FLUSH");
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
    const req = calls("editor_tab_save")[0].request;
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
});