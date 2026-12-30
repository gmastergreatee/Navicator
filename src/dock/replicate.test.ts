/**
 * Fix E (E3) — cross-window replication contract (src/dock/replicate.ts).
 *
 * Guarantees tested here:
 * - encodeValue/decodeValue round-trip Maps, Sets, nested records and arrays
 *   (gridStore's docs hold all of them) and strip undefined.
 * - The host window emits every store change with `from: null`; panel windows
 *   emit with their own id and NEVER push dockStore back (main → panel only).
 * - Remote events apply through replaceAll under the applyingRemote guard —
 *   no echo back onto the wire.
 * - Boot handshake: the panel announces `nv:panel-boot`; the main window
 *   answers with `nv:sync-all` targeted at `panel-<sanitizedId>`; the panel
 *   applies every store from it.
 * - Degrades to a no-op outside the Tauri shell (no listeners, no emits).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// Tauri event wire — record every listener so tests can "emit" from the other
// window and assert what the code under test sends.
const listeners = vi.hoisted(() => [] as { name: string; handler: (ev: { payload: unknown }) => void }[]);
const emitMock = vi.hoisted(() => vi.fn());
const emitToMock = vi.hoisted(() => vi.fn());
const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/event", () => ({
  emit: emitMock,
  emitTo: emitToMock,
  listen: vi.fn((name: string, handler: (ev: { payload: unknown }) => void) => {
    listeners.push({ name, handler });
    return Promise.resolve(() => {});
  }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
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

import { decodeValue, encodeValue, startHostReplication, startPanelReplication } from "./replicate";
import { store } from "../state/store";
import { workspace, type SqlTabState } from "../editor/workspace";
import { runs } from "../editor/runs";
import { gridStore } from "../editor/gridStore";
import { dockStore } from "./dockStore";
import { defaultLayout } from "./layout";

const EMPTY_WORKSPACE = { tabs: {}, activeByConnection: {}, activeByPanel: {}, loading: {}, loadError: {} };

function emitCalls(name: string): unknown[][] {
  return emitMock.mock.calls.filter((c) => c[0] === name).map((c) => c[1]);
}

beforeEach(() => {
  vi.unstubAllGlobals();
  vi.useFakeTimers();
  listeners.length = 0;
  emitMock.mockClear();
  emitToMock.mockClear();
  // Fresh, empty store states — tests assert on their own mutations only.
  store.set({ managerOpen: false });
  workspace.replaceAll(EMPTY_WORKSPACE);
  runs.replaceAll({ byConnection: {} });
  gridStore.replaceAll({ docs: {} });
  dockStore.setLayout(defaultLayout("normal"));
});

describe("encodeValue / decodeValue", () => {
  it("round-trips Maps, Sets, nested records and arrays; strips undefined", () => {
    const doc = {
      pages: new Map([[0, [["a", 1]]]]),
      edits: new Map([["t", new Map([[0, { original: 1, stack: ["2"] }]])]]),
      insertStacks: new Map<string, unknown[]>(),
      deleted: new Set(["t", "u"]),
      inserts: [{ 0: "x" }],
      undefinedField: undefined,
      nested: { deep: new Map([["k", new Set(["v"])]]), arr: [1, "two"] },
    };
    const decoded = decodeValue(encodeValue(doc)) as typeof doc;
    expect(decoded.pages).toBeInstanceOf(Map);
    expect(decoded.pages.get(0)).toEqual([["a", 1]]);
    expect(decoded.edits.get("t")?.get(0)).toEqual({ original: 1, stack: ["2"] });
    expect(decoded.deleted).toBeInstanceOf(Set);
    expect([...decoded.deleted]).toEqual(["t", "u"]);
    expect(decoded.insertStacks).toBeInstanceOf(Map);
    expect(decoded.inserts).toEqual([{ 0: "x" }]);
    expect("undefinedField" in decoded).toBe(false);
    expect(decoded.nested.deep.get("k")).toBeInstanceOf(Set);
    expect(decoded.nested.arr).toEqual([1, "two"]);
  });

  it("handles empty containers and scalar-only payloads", () => {
    expect(decodeValue(encodeValue(new Map()))).toEqual(new Map());
    expect(decodeValue(encodeValue(new Set()))).toEqual(new Set());
    expect(decodeValue(encodeValue(null))).toBe(null);
    expect(decodeValue(encodeValue(42))).toBe(42);
    expect(decodeValue(encodeValue("x"))).toBe("x");
  });
});

describe("host replication (main window)", () => {
  it("emits every store change with from:null; dockStore included", () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const stop = startHostReplication();
    store.set({ managerOpen: true });
    expect(emitCalls("nv:store:store")).toHaveLength(1);
    expect(emitCalls("nv:store:store")[0]).toMatchObject({ from: null, state: { managerOpen: true } });
    dockStore.setLayout(defaultLayout("advanced"));
    expect(emitCalls("nv:store:dock")).toHaveLength(1);
    stop();
  });

  it("applies panel-originated events under the echo guard", () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const stop = startHostReplication();
    const wsListener = listeners.find((l) => l.name === "nv:store:workspace");
    expect(wsListener).toBeDefined();
    const remoteState = {
      tabs: {
        t1: {
          id: "t1",
          kind: "editor",
          connectionId: "c1",
          name: "Q",
          sqlText: "SELECT 1",
          dirty: true,
          saving: false,
          saveError: null,
          persistedId: null,
          version: 1,
          cursor: null,
          selection: null,
          scrollTop: null,
          filePath: null,
        },
      },
      activeByConnection: {},
      activeByPanel: {},
      loading: {},
      loadError: {},
    };
    wsListener?.handler({ payload: { from: "main:tree", state: encodeValue(remoteState) } });
    const tab = workspace.getState().tabs.t1 as SqlTabState;
    expect(tab.sqlText).toBe("SELECT 1");
    expect(tab.dirty).toBe(true);
    // The applied state must NOT echo back onto the wire (guard held).
    expect(emitMock).not.toHaveBeenCalled();
    stop();
  });

  it("ignores its own echo events (from:null)", () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const stop = startHostReplication();
    const wsListener = listeners.find((l) => l.name === "nv:store:workspace");
    wsListener?.handler({ payload: { from: null, state: encodeValue(EMPTY_WORKSPACE) } });
    expect(emitMock).not.toHaveBeenCalled();
    stop();
  });
});

describe("panel replication", () => {
  it("pushes edits with its panel id but never dockStore back", () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const stop = startPanelReplication("main:tree");
    emitMock.mockClear(); // drop the boot announcement
    workspace.set({ loading: { c1: true } });
    expect(emitCalls("nv:store:workspace")).toHaveLength(1);
    expect(emitCalls("nv:store:workspace")[0]).toMatchObject({ from: "main:tree" });
    dockStore.setLayout(defaultLayout("advanced"));
    expect(emitCalls("nv:store:dock")).toHaveLength(0); // one-way: main → panel
    stop();
  });

  it("applies every store from nv:sync-all", () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const stop = startPanelReplication("main:tree");
    emitMock.mockClear();
    const syncListener = listeners.find((l) => l.name === "nv:sync-all");
    expect(syncListener).toBeDefined();
    syncListener?.handler({
      payload: {
        states: encodeValue({
          store: { ...store.getState(), managerOpen: true },
          workspace: { ...EMPTY_WORKSPACE, loadError: { c1: "boom" } },
          runs: runs.getState(),
          grid: gridStore.getState(),
          dock: dockStore.getState(),
        }),
      },
    });
    expect(store.getState().managerOpen).toBe(true);
    expect(workspace.getState().loadError.c1).toBe("boom");
    // The applied state must NOT echo back onto the wire (guard held).
    expect(emitMock).not.toHaveBeenCalled();
    stop();
  });
});

describe("boot handshake", () => {
  it("panel announces nv:panel-boot; main replies nv:sync-all to its label", () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    const stopHost = startHostReplication();
    const stopPanel = startPanelReplication("main:tree");
    expect(emitCalls("nv:panel-boot")).toEqual([{ panelId: "main:tree" }]);
    const bootListener = listeners.find((l) => l.name === "nv:panel-boot");
    expect(bootListener).toBeDefined();
    bootListener?.handler({ payload: { panelId: "main:tree" } });
    expect(emitToMock).toHaveBeenCalledWith(
      "panel-main_tree", // colon sanitized to underscore
      "nv:sync-all",
      expect.objectContaining({ states: expect.objectContaining({ store: expect.anything(), dock: expect.anything() }) }),
    );
    stopHost();
    stopPanel();
  });
});

describe("no-op outside Tauri", () => {
  it("degrades silently (no listeners, no emits) without __TAURI_INTERNALS__", () => {
    const stopHost = startHostReplication();
    const stopPanel = startPanelReplication("main:tree");
    expect(listeners).toHaveLength(0);
    expect(emitMock).not.toHaveBeenCalled();
    stopHost();
    stopPanel();
  });
});
