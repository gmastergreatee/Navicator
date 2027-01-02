/**
 * Registry-gated action contract (src/editor/actions.ts): every exported action
 * is a silent no-op while the registry is empty, so menu/palette/shortcut
 * callers never need to guard. With an instance registered: smart run prefers
 * a non-empty selection (collapsed cursors dropped, fragments joined with the
 * model EOL, order preserved) and otherwise sends the caret line as
 * statementLine — null when the position is unavailable; run all always sends
 * the full text with no statement line; save/close target the registered tab;
 * format wrappers pick their scope; edit wrappers hand the instance to
 * editCommands. Database context comes from the store's connection config and
 * is null for unknown connections (server default).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { editor } from "monaco-editor";

const runScriptMock = vi.hoisted(() => vi.fn());
vi.mock("./runs", () => ({ runScript: (...a: unknown[]) => runScriptMock(...a) }));

// R2.9: the persisted capture toggle — default off, overridable per test.
const getCaptureMock = vi.hoisted(() => vi.fn());
vi.mock("./captureToggle", () => ({
  getCaptureStatistics: (...a: unknown[]) => getCaptureMock(...a),
}));

const saveNowMock = vi.hoisted(() => vi.fn());
const closeTabMock = vi.hoisted(() => vi.fn());
const saveDocMock = vi.hoisted(() => vi.fn());
vi.mock("./gridStore", () => ({ saveDoc: (...a: unknown[]) => saveDocMock(...a) }));

interface FakeTab {
  id: string;
  kind: "editor" | "grid";
  dirty: boolean;
  connectionId: string;
  nodeId: string;
}
const workspaceTabs = vi.hoisted(() => ({ current: {} as Record<string, FakeTab> }));
const workspaceActive = vi.hoisted(() => ({ current: {} as Record<string, string | null> }));
vi.mock("./workspace", () => ({
  saveNow: (...a: unknown[]) => saveNowMock(...a),
  closeTab: (...a: unknown[]) => closeTabMock(...a),
  isGridTab: (t: { kind?: string }) => t.kind === "grid",
  workspace: {
    getState: () => ({ tabs: workspaceTabs.current, activeByConnection: workspaceActive.current }),
  },
}));

const editMocks = vi.hoisted(() => ({
  undoEdit: vi.fn(),
  redoEdit: vi.fn(),
  cutSelection: vi.fn(),
  copySelection: vi.fn(),
  pasteFromClipboard: vi.fn(),
  selectAllInEditor: vi.fn(),
  openFind: vi.fn(),
  toggleComment: vi.fn(),
}));
vi.mock("./editCommands", () => ({
  undoEdit: (...a: unknown[]) => editMocks.undoEdit(...a),
  redoEdit: (...a: unknown[]) => editMocks.redoEdit(...a),
  cutSelection: (...a: unknown[]) => editMocks.cutSelection(...a),
  copySelection: (...a: unknown[]) => editMocks.copySelection(...a),
  pasteFromClipboard: (...a: unknown[]) => editMocks.pasteFromClipboard(...a),
  selectAllInEditor: (...a: unknown[]) => editMocks.selectAllInEditor(...a),
  openFind: (...a: unknown[]) => editMocks.openFind(...a),
  toggleComment: (...a: unknown[]) => editMocks.toggleComment(...a),
}));

const formatInstanceMock = vi.hoisted(() => vi.fn());
vi.mock("./formatScope", () => ({ formatInstance: (...a: unknown[]) => formatInstanceMock(...a) }));

import { store } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import type { ConnectionSummary } from "../api";
import { resetActiveEditor, setActiveEditor } from "./activeEditor";
import {
  closeActiveTab,
  copyActive,
  cutActive,
  findActive,
  formatDocument,
  formatSelection,
  pasteActive,
  redoActive,
  runAll,
  runQuery,
  saveActiveTab,
  selectAllActive,
  toggleCommentActive,
  undoActive,
} from "./actions";

interface Sel {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

const sel = (sl: number, sc: number, el: number, ec: number): Sel => ({
  startLineNumber: sl,
  startColumn: sc,
  endLineNumber: el,
  endColumn: ec,
});

const CONNECTION: ConnectionSummary = {
  id: "c1",
  name: "Dev",
  engine: "mssql",
  host: "localhost",
  port: null,
  database: "mydb",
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
    database: "mydb",
    auth: { mode: "windows" },
    tls: { encrypt: true, trust_cert: true, ca_file: null },
    transport: { kind: "tcp" },
    query_timeout_secs: null,
    application_name: "Navicator",
  },
};

/** Fake instance surface that actions.ts actually touches. */
function fakeInstance(opts: {
  model?: {
    getValue(): string;
    getEOL(): string;
    getValueInRange(s: Sel): string;
  } | null;
  selections?: Sel[] | null;
  position?: { lineNumber: number; column: number } | null;
}): editor.IStandaloneCodeEditor {
  return {
    getModel: () => opts.model ?? null,
    getSelections: () => opts.selections ?? [],
    getPosition: () => opts.position ?? null,
    executeEdits: vi.fn(() => true),
    setSelection: vi.fn(),
    getAction: () => null,
  } as unknown as editor.IStandaloneCodeEditor;
}

function modelOf(text: string, eol = "\n") {
  return {
    getValue: () => text,
    getEOL: () => eol,
    getValueInRange: (s: Sel) => text.split(/\r\n|\r|\n/)[s.startLineNumber - 1] ?? "",
  };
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
    selectedConnectionId: "c1",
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
    sessionsOpen: { c1: true },
    selectedNode: null,
    nodeDdl: {},
    nodeDdlLoading: {},
    nodeDdlError: {},
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getCaptureMock.mockReturnValue(false); // R2.9: capture off unless a test opts in
  resetActiveEditor();
  resetStore();
  workspaceTabs.current = {};
  workspaceActive.current = {};
});

describe("empty registry — every action is a silent no-op", () => {
  it("run/save/close/format/edit actions neither throw nor call anything", () => {
    expect(() => runQuery()).not.toThrow();
    expect(() => runAll()).not.toThrow();
    expect(() => saveActiveTab()).not.toThrow();
    expect(() => closeActiveTab()).not.toThrow();
    expect(() => formatSelection()).not.toThrow();
    expect(() => formatDocument()).not.toThrow();
    expect(() => undoActive()).not.toThrow();
    expect(() => redoActive()).not.toThrow();
    expect(() => cutActive()).not.toThrow();
    expect(() => copyActive()).not.toThrow();
    expect(() => pasteActive()).not.toThrow();
    expect(() => selectAllActive()).not.toThrow();
    expect(() => findActive()).not.toThrow();
    expect(() => toggleCommentActive()).not.toThrow();

    expect(runScriptMock).not.toHaveBeenCalled();
    expect(saveNowMock).not.toHaveBeenCalled();
    expect(closeTabMock).not.toHaveBeenCalled();
    expect(formatInstanceMock).not.toHaveBeenCalled();
    for (const fn of Object.values(editMocks)) expect(fn).not.toHaveBeenCalled();
  });
});

describe("runQuery — selection path", () => {
  it("runs exactly the selected text with the connection database, no statement line", () => {
    const instance = fakeInstance({
      model: modelOf("alpha\nbeta"),
      selections: [sel(2, 1, 2, 5)],
      position: { lineNumber: 9, column: 1 }, // ignored when a selection exists
    });
    setActiveEditor(instance, "c1", "t1");

    runQuery();

    expect(runScriptMock).toHaveBeenCalledTimes(1);
    expect(runScriptMock.mock.calls[0]).toEqual(["c1", "beta", "mydb", null, false]);
    // Exactly 5 positional args: selection path sends no statementLine, and
    // the capture flag comes from the persisted toggle (off by default here).
    expect(runScriptMock.mock.calls[0]).toHaveLength(5);
  });

  it("drops collapsed cursors and joins fragments with the model EOL in order", () => {
    const instance = fakeInstance({
      model: modelOf("alpha\nbeta\ngamma", "\r\n"),
      selections: [sel(2, 1, 2, 5), sel(1, 3, 1, 3), sel(3, 1, 3, 6)],
    });
    setActiveEditor(instance, "c1", "t1");

    runQuery();

    // Order preserved (no sorting here): line 2 fragment, then line 3 fragment.
    expect(runScriptMock.mock.calls[0]).toEqual(["c1", "beta\r\ngamma", "mydb", null, false]);
  });

  it("a null selections list falls through to the caret path", () => {
    const instance = fakeInstance({
      model: modelOf("SELECT 1"),
      selections: null,
      position: { lineNumber: 4, column: 2 },
    });
    setActiveEditor(instance, "c1", "t1");

    runQuery();

    expect(runScriptMock.mock.calls[0]).toEqual(["c1", "SELECT 1", "mydb", 4, false]);
  });

  it("passes null database for a connection missing from the store", () => {
    const instance = fakeInstance({ model: modelOf("SELECT 2"), position: { lineNumber: 1, column: 1 } });
    setActiveEditor(instance, "ghost", "t9");

    runQuery();

    expect(runScriptMock.mock.calls[0]).toEqual(["ghost", "SELECT 2", null, 1, false]);
  });
});

describe("runQuery — caret path (statement-at-caret)", () => {
  it("sends the full text plus the caret line as statementLine", () => {
    const instance = fakeInstance({
      model: modelOf("SELECT 1\nGO\nSELECT 2"),
      selections: [],
      position: { lineNumber: 3, column: 5 },
    });
    setActiveEditor(instance, "c1", "t1");

    runQuery();

    expect(runScriptMock.mock.calls[0]).toEqual(["c1", "SELECT 1\nGO\nSELECT 2", "mydb", 3, false]);
  });

  it("collapsed-only selections still count as no selection (caret path)", () => {
    const instance = fakeInstance({
      model: modelOf("SELECT 1"),
      selections: [sel(2, 3, 2, 3)],
      position: { lineNumber: 2, column: 3 },
    });
    setActiveEditor(instance, "c1", "t1");

    runQuery();

    expect(runScriptMock.mock.calls[0]).toEqual(["c1", "SELECT 1", "mydb", 2, false]);
  });

  it("sends statementLine null when the position is unavailable", () => {
    const instance = fakeInstance({ model: modelOf("SELECT 1"), selections: [], position: null });
    setActiveEditor(instance, "c1", "t1");

    runQuery();

    expect(runScriptMock.mock.calls[0]).toEqual(["c1", "SELECT 1", "mydb", null, false]);
  });

  it("does nothing without a model even with selections or a position", () => {
    const instance = fakeInstance({
      model: null,
      selections: [sel(1, 1, 1, 4)],
      position: { lineNumber: 1, column: 1 },
    });
    setActiveEditor(instance, "c1", "t1");

    runQuery();

    expect(runScriptMock).not.toHaveBeenCalled();
  });
});

describe("runAll", () => {
  it("runs the full text with no statement line", () => {
    const instance = fakeInstance({
      model: modelOf("SELECT 1\nGO\nSELECT 2"),
      selections: [sel(1, 1, 1, 8)], // an active selection does not narrow run-all
      position: { lineNumber: 3, column: 1 },
    });
    setActiveEditor(instance, "c1", "t1");

    runAll();

    expect(runScriptMock.mock.calls[0]).toEqual(["c1", "SELECT 1\nGO\nSELECT 2", "mydb", null, false]);
    expect(runScriptMock.mock.calls[0]).toHaveLength(5);
  });

  it("does nothing without a model", () => {
    setActiveEditor(fakeInstance({ model: null }), "c1", "t1");
    runAll();
    expect(runScriptMock).not.toHaveBeenCalled();
  });
});

describe("capture toggle (R2.9)", () => {
  it("forwards the persisted flag as the last runScript argument", () => {
    getCaptureMock.mockReturnValue(true);
    const instance = fakeInstance({
      model: modelOf("SELECT 1"),
      selections: [],
      position: { lineNumber: 1, column: 1 },
    });
    setActiveEditor(instance, "c1", "t1");

    runQuery();

    expect(runScriptMock.mock.calls[0]).toEqual(["c1", "SELECT 1", "mydb", 1, true]);
  });

  it("runAll forwards the flag too", () => {
    getCaptureMock.mockReturnValue(true);
    setActiveEditor(fakeInstance({ model: modelOf("SELECT 1") }), "c1", "t1");

    runAll();

    expect(runScriptMock.mock.calls[0]).toEqual(["c1", "SELECT 1", "mydb", null, true]);
  });
});

describe("saveActiveTab / closeActiveTab", () => {
  it("target the registered tab id", () => {
    workspaceTabs.current = {
      t7: { id: "t7", kind: "editor", dirty: false, connectionId: "c1", nodeId: "" },
    };
    workspaceActive.current = { c1: "t7" };
    setActiveEditor(fakeInstance({ model: null }), "c1", "t7");

    saveActiveTab();
    closeActiveTab();

    expect(saveNowMock).toHaveBeenCalledTimes(1);
    expect(saveNowMock.mock.calls[0]).toEqual(["t7"]);
    expect(closeTabMock).toHaveBeenCalledTimes(1);
    expect(closeTabMock.mock.calls[0]).toEqual(["t7"]);
  });

  it("the registry wins over the workspace fallback even when they disagree", () => {
    workspaceTabs.current = {
      t7: { id: "t7", kind: "editor", dirty: false, connectionId: "c1", nodeId: "" },
      g1: { id: "g1", kind: "grid", dirty: false, connectionId: "c1", nodeId: "n1" },
    };
    workspaceActive.current = { c1: "g1" };
    setActiveEditor(fakeInstance({ model: null }), "c1", "t7");

    closeActiveTab();

    expect(closeTabMock).toHaveBeenCalledTimes(1);
    expect(closeTabMock.mock.calls[0]).toEqual(["t7"]);
  });

  it("a registry entry with no workspace tab falls back to the workspace", () => {
    workspaceTabs.current = {
      g1: { id: "g1", kind: "grid", dirty: false, connectionId: "c1", nodeId: "n1" },
    };
    workspaceActive.current = { c1: "g1" };
    setActiveEditor(fakeInstance({ model: null }), "c1", "ghost");

    closeActiveTab();

    expect(closeTabMock).toHaveBeenCalledTimes(1);
    expect(closeTabMock.mock.calls[0]).toEqual(["g1"]);
  });

  it("a dirty tab asks the workspace (event) instead of closing", () => {
    workspaceTabs.current = {
      t8: { id: "t8", kind: "editor", dirty: true, connectionId: "c1", nodeId: "" },
    };
    workspaceActive.current = { c1: "t8" };
    setActiveEditor(fakeInstance({ model: null }), "c1", "t8");
    const seen: Array<{ detail?: unknown }> = [];
    vi.stubGlobal("window", {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: (e: CustomEvent) => {
        seen.push(e as unknown as { detail?: unknown });
        return true;
      },
    });
    try {
      closeActiveTab();
    } finally {
      vi.unstubAllGlobals();
      workspaceTabs.current = {};
      workspaceActive.current = {};
    }
    expect(closeTabMock).not.toHaveBeenCalled();
    expect(seen).toHaveLength(1);
    expect(seen[0].detail).toEqual({ tabId: "t8" });
  });
});

describe("grid-tab fallback — no Monaco instance mounted (audit #104/#148/#152)", () => {
  /** The registry only holds Monaco instances, so a grid tab must resolve
   *  through workspace.activeByConnection or Ctrl+W/Ctrl+S stay dead on it. */
  const gridTab = (id: string, conn: string, node: string): FakeTab => ({
    id,
    kind: "grid",
    dirty: false,
    connectionId: conn,
    nodeId: node,
  });

  it("closeActiveTab closes the active grid tab with an empty registry", () => {
    workspaceTabs.current = { g1: gridTab("g1", "c1", "n1") };
    workspaceActive.current = { c1: "g1" };

    closeActiveTab();

    expect(closeTabMock).toHaveBeenCalledTimes(1);
    expect(closeTabMock.mock.calls[0]).toEqual(["g1"]);
    expect(saveDocMock).not.toHaveBeenCalled();
  });

  it("saveActiveTab commits the grid buffer through saveDoc, never saveNow", () => {
    workspaceTabs.current = { g1: gridTab("g1", "c1", "n1") };
    workspaceActive.current = { c1: "g1" };

    saveActiveTab();

    expect(saveDocMock).toHaveBeenCalledTimes(1);
    expect(saveDocMock.mock.calls[0]).toEqual(["c1", "n1", false]);
    expect(saveNowMock).not.toHaveBeenCalled();
    expect(closeTabMock).not.toHaveBeenCalled();
  });

  it("undoActive on a grid tab dispatches nv-grid-undo, never touches Monaco", () => {
    workspaceTabs.current = { g1: gridTab("g1", "c1", "n1") };
    workspaceActive.current = { c1: "g1" };
    const seen: Array<{ type: string }> = [];
    vi.stubGlobal("window", {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: (e: Event) => {
        seen.push(e as unknown as { type: string });
        return true;
      },
    });
    try {
      undoActive();
    } finally {
      vi.unstubAllGlobals();
      workspaceTabs.current = {};
      workspaceActive.current = {};
    }
    expect(seen.map((e) => e.type)).toEqual(["nv-grid-undo"]);
    expect(editMocks.undoEdit).not.toHaveBeenCalled();
  });

  it("undoActive on an editor tab keeps the Monaco undo path", () => {
    workspaceTabs.current = {
      e1: { id: "e1", kind: "editor", dirty: false, connectionId: "c1", nodeId: "" },
    };
    workspaceActive.current = { c1: "e1" };
    setActiveEditor(fakeInstance({ model: null }), "c1", "e1");

    undoActive();

    expect(editMocks.undoEdit).toHaveBeenCalledTimes(1);
    workspaceTabs.current = {};
    workspaceActive.current = {};
  });

  it("pasteActive on a grid tab dispatches nv-grid-paste, never touches Monaco", () => {
    workspaceTabs.current = { g1: gridTab("g1", "c1", "n1") };
    workspaceActive.current = { c1: "g1" };
    const seen: Array<{ type: string }> = [];
    vi.stubGlobal("window", {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: (e: Event) => {
        seen.push(e as unknown as { type: string });
        return true;
      },
    });
    try {
      pasteActive();
    } finally {
      vi.unstubAllGlobals();
      workspaceTabs.current = {};
      workspaceActive.current = {};
    }
    expect(seen.map((e) => e.type)).toEqual(["nv-grid-paste"]);
    expect(editMocks.pasteFromClipboard).not.toHaveBeenCalled();
  });

  it("pasteActive on an editor tab keeps the Monaco paste path", () => {
    workspaceTabs.current = {
      e1: { id: "e1", kind: "editor", dirty: false, connectionId: "c1", nodeId: "" },
    };
    workspaceActive.current = { c1: "e1" };
    setActiveEditor(fakeInstance({ model: null }), "c1", "e1");

    pasteActive();

    expect(editMocks.pasteFromClipboard).toHaveBeenCalledTimes(1);
    workspaceTabs.current = {};
    workspaceActive.current = {};
  });

  it("an editor tab reached through the fallback keeps the Monaco save path", () => {
    workspaceTabs.current = {
      e1: { id: "e1", kind: "editor", dirty: false, connectionId: "c1", nodeId: "" },
    };
    workspaceActive.current = { c1: "e1" };

    saveActiveTab();
    closeActiveTab();

    expect(saveNowMock).toHaveBeenCalledWith("e1");
    expect(closeTabMock).toHaveBeenCalledWith("e1");
    expect(saveDocMock).not.toHaveBeenCalled();
  });

  it("the selected connection wins over another connection's active tab", () => {
    workspaceTabs.current = {
      a1: gridTab("a1", "cA", "nA"),
      b1: gridTab("b1", "cB", "nB"),
    };
    workspaceActive.current = { cA: "a1", cB: "b1" };

    store.set({ selectedConnectionId: "cB" });
    closeActiveTab();
    expect(closeTabMock.mock.calls[0]).toEqual(["b1"]);

    store.set({ selectedConnectionId: "cA" });
    closeActiveTab();
    expect(closeTabMock.mock.calls[1]).toEqual(["a1"]);
  });

  it("still a silent no-op with an empty registry AND empty workspace", () => {
    expect(() => saveActiveTab()).not.toThrow();
    expect(() => closeActiveTab()).not.toThrow();
    expect(saveNowMock).not.toHaveBeenCalled();
    expect(closeTabMock).not.toHaveBeenCalled();
    expect(saveDocMock).not.toHaveBeenCalled();
  });

  it("a selected connection with no active tab falls through to any active tab", () => {
    workspaceTabs.current = { a1: gridTab("a1", "cA", "nA") };
    workspaceActive.current = { c1: null, cA: "a1" };

    saveActiveTab();

    expect(saveDocMock).toHaveBeenCalledTimes(1);
    expect(saveDocMock.mock.calls[0]).toEqual(["cA", "nA", false]);
  });
});

describe("format wrappers", () => {
  it("selection and document pick their scope on the registered instance", () => {
    const instance = fakeInstance({ model: modelOf("select a") });
    setActiveEditor(instance, "c1", "t1");

    formatSelection();
    formatDocument();

    expect(formatInstanceMock).toHaveBeenCalledTimes(2);
    expect(formatInstanceMock.mock.calls[0]).toEqual([instance, "selection"]);
    expect(formatInstanceMock.mock.calls[1]).toEqual([instance, "document"]);
  });
});

describe("edit wrappers hand the registered instance to editCommands", () => {
  it("each wrapper routes to its function with the same instance", () => {
    const instance = fakeInstance({ model: modelOf("x") });
    setActiveEditor(instance, "c1", "t1");

    undoActive();
    redoActive();
    cutActive();
    copyActive();
    pasteActive();
    selectAllActive();
    findActive();
    toggleCommentActive();

    expect(editMocks.undoEdit).toHaveBeenCalledWith(instance);
    expect(editMocks.redoEdit).toHaveBeenCalledWith(instance);
    expect(editMocks.cutSelection).toHaveBeenCalledWith(instance);
    expect(editMocks.copySelection).toHaveBeenCalledWith(instance);
    expect(editMocks.pasteFromClipboard).toHaveBeenCalledWith(instance);
    expect(editMocks.selectAllInEditor).toHaveBeenCalledWith(instance);
    expect(editMocks.openFind).toHaveBeenCalledWith(instance);
    expect(editMocks.toggleComment).toHaveBeenCalledWith(instance);
  });
});
