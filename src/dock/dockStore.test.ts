/**
 * Dock store contract (src/dock/dockStore.ts) — the observable container
 * around the pure engine. Stage B guarantees:
 *
 * - initDockLayout builds the built-in arrangements 1:1 and derives custom
 *   modes from advanced (inspector flag) or normal; layout.sidebar false
 *   floats the connections panel.
 * - Every action delegates to the engine and marks the layout dirty;
 *   initDockLayout itself is clean (dirty=false).
 * - dockBack re-docks a floating panel into the first group found.
 * - toggleSidebarEdge flips the per-mode store override AND the dock slot;
 *   syncEdge is idempotent and a no-op while the panel floats.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import {
  dockActivate,
  dockActivateType,
  dockBack,
  dockClose,
  dockDock,
  dockDrop,
  dockEnsure,
  dockFloat,
  dockMirror,
  dockMoveFloat,
  dockResize,
  dockRetype,
  dockStore,
  flushDockSession,
  initDockLayout,
  restoreDockSession,
  saveArrangementToMode,
  syncEdge,
  toggleSidebarEdge,
  EDGE_OPEN_SIZE,
} from "./dockStore";
import { defaultLayout, PANEL_ID, serializeLayout, type DockLayout } from "./layout";
import { store } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";

const invokeMock = vi.hoisted(() => vi.fn());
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

function currentLayout(): DockLayout {
  return dockStore.getState().layout;
}

function sizeOfConnections(): number {
  const layout = currentLayout();
  const slot = layout.root;
  // Walk to the split holding connections and read its size.
  const walk = (node: typeof slot): number | null => {
    if (!node) return null;
    if (node.kind === "split") {
      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i];
        if (child.kind === "group" && child.panels.includes(PANEL_ID.connections)) {
          return node.sizes[i];
        }
        const hit = walk(child);
        if (hit !== null) return hit;
      }
    }
    return null;
  };
  return walk(slot) ?? -1;
}

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  store.set({
    settings: { ...structuredClone(DEFAULT_SETTINGS), mode: "normal" },
    customs: [],
    connections: [],
    selectedConnectionId: null,
  });
  initDockLayout("normal", { sidebar: true, inspector: false });
});

describe("initDockLayout", () => {
  it("builds the built-in arrangements 1:1 and marks them clean", () => {
    initDockLayout("minimal", { sidebar: true, inspector: false });
    expect(sizeOfConnections()).toBe(0);
    expect(dockStore.getState().dirty).toBe(false);

    initDockLayout("normal", { sidebar: true, inspector: false });
    expect(sizeOfConnections()).toBeCloseTo(0.24, 6);
    expect(currentLayout().panels[PANEL_ID.inspector]).toBeUndefined();

    initDockLayout("advanced", { sidebar: true, inspector: true });
    expect(currentLayout().panels[PANEL_ID.inspector]).toBeDefined();
  });

  it("custom modes derive from advanced when the inspector flag is set", () => {
    initDockLayout("cx", { sidebar: true, inspector: true });
    expect(currentLayout().panels[PANEL_ID.inspector]).toBeDefined();
  });

  it("custom modes without the inspector flag derive from normal", () => {
    initDockLayout("cx", { sidebar: true, inspector: false });
    expect(currentLayout().panels[PANEL_ID.inspector]).toBeUndefined();
    expect(sizeOfConnections()).toBeCloseTo(0.24, 6);
  });

  it("layout.sidebar false floats the connections panel", () => {
    initDockLayout("cx", { sidebar: false, inspector: false });
    expect(currentLayout().floating).toContain(PANEL_ID.connections);
    // The panel stays registered — floating never drops it.
    expect(currentLayout().panels[PANEL_ID.connections]).toBeDefined();
  });

  it("the store notifies subscribers on every layout change", () => {
    let calls = 0;
    const unsubscribe = dockStore.subscribe(() => {
      calls++;
    });
    dockActivate(PANEL_ID.tree);
    expect(calls).toBe(1);
    unsubscribe();
    dockActivate(PANEL_ID.queryEditor);
    expect(calls).toBe(1);
  });
});

describe("dock actions", () => {
  it("dockActivate/dockClose/dockFloat/dockDrop delegate and dirty the layout", () => {
    dockActivate(PANEL_ID.tree);
    expect(dockStore.getState().dirty).toBe(true);

    dockFloat(PANEL_ID.tree);
    expect(currentLayout().floating).toContain(PANEL_ID.tree);

    dockDock(PANEL_ID.tree, PANEL_ID.queryEditor, "center");
    expect(currentLayout().floating).not.toContain(PANEL_ID.tree);

    dockDrop(PANEL_ID.tree, PANEL_ID.queryEditor, "right");
    expect(currentLayout().panels[PANEL_ID.tree]).toBeDefined();

    dockClose(PANEL_ID.tree);
    expect(currentLayout().panels[PANEL_ID.tree]).toBeUndefined();
  });

  it("dockRetype updates the panel type and title", () => {
    dockRetype(PANEL_ID.queryEditor, "Query Log", "Query Log");
    expect(currentLayout().panels[PANEL_ID.queryEditor].type).toBe("Query Log");
  });

  it("dockMoveFloat moves a floating window and dirties the layout", () => {
    dockFloat(PANEL_ID.tree);
    dockMoveFloat(PANEL_ID.tree, { x: 90, y: 70, w: 640, h: 480 });
    expect(dockStore.getState().layout.floatBoxes?.[PANEL_ID.tree]).toEqual({
      x: 90,
      y: 70,
      w: 640,
      h: 480,
    });
    expect(dockStore.getState().dirty).toBe(true);
  });

  it("dockActivateType activates the panel of the given type (F-11)", () => {
    dockRetype(PANEL_ID.queryEditor, "queryLog", "Query Log"); // workspace hidden
    expect(dockActivateType("queryEditor")).toBe(false); // nothing renders it
    dockRetype(PANEL_ID.queryEditor, "queryEditor"); // restore
    dockActivate(PANEL_ID.tree); // another panel active
    expect(dockActivateType("queryEditor")).toBe(true);
    // The group holding the workspace panel now shows it.
    const walk = (node: DockLayout["root"]): void => {
      if (!node) return;
      if (node.kind === "split") return node.children.forEach(walk);
      if (node.panels.includes(PANEL_ID.queryEditor)) expect(node.active).toBe(PANEL_ID.queryEditor);
    };
    walk(currentLayout().root);
  });

  it("dockResize resizes the split slot", () => {
    dockResize("s:root", 0, 0.5);
    expect(sizeOfConnections()).toBeCloseTo(0.5, 6);
  });

  it("dockMirror splits beside the panel and registers the new panel", () => {
    dockMirror(PANEL_ID.queryEditor, "right", "main:mirror");
    const layout = currentLayout();
    expect(layout.panels["main:mirror"]).toBeDefined();
    expect(layout.floating).not.toContain("main:mirror");
  });

  it("dockBack re-docks a floating panel into the first group", () => {
    dockFloat(PANEL_ID.tree);
    expect(currentLayout().floating).toContain(PANEL_ID.tree);
    dockBack(PANEL_ID.tree);
    expect(currentLayout().floating).not.toContain(PANEL_ID.tree);
  });

  it("dockBack re-attaches a floating panel when the dock tree is empty (dead-end fix)", () => {
    dockFloat(PANEL_ID.connections);
    dockFloat(PANEL_ID.tree);
    dockFloat(PANEL_ID.queryEditor);
    expect(currentLayout().root).toBeNull();
    dockBack(PANEL_ID.tree);
    const layout = currentLayout();
    expect(layout.floating).not.toContain(PANEL_ID.tree);
    expect(layout.root).toMatchObject({ kind: "group", panels: [PANEL_ID.tree] });
    expect(layout.panels[PANEL_ID.tree]).toBeDefined();
  });

  it("a second dockBack merges into the group the first one created", () => {
    dockFloat(PANEL_ID.connections);
    dockFloat(PANEL_ID.tree);
    dockFloat(PANEL_ID.queryEditor);
    dockBack(PANEL_ID.tree);
    dockBack(PANEL_ID.queryEditor);
    const layout = currentLayout();
    expect(layout.root).toMatchObject({ kind: "group", panels: [PANEL_ID.tree, PANEL_ID.queryEditor] });
    expect(layout.floating).toEqual([PANEL_ID.connections]);
  });

  it("dockActivateType re-creates a closed built-in panel (dead-end fix)", () => {
    dockClose(PANEL_ID.queryEditor);
    expect(currentLayout().panels[PANEL_ID.queryEditor]).toBeUndefined();
    expect(dockActivateType("queryEditor")).toBe(true);
    const layout = currentLayout();
    expect(layout.panels[PANEL_ID.queryEditor]).toEqual({
      id: "main:queryEditor",
      type: "queryEditor",
      title: "Query Editor",
    });
    // The recreated panel is active in its group.
    const walk = (node: DockLayout["root"]): void => {
      if (!node) return;
      if (node.kind === "split") return node.children.forEach(walk);
      if (node.panels.includes(PANEL_ID.queryEditor)) expect(node.active).toBe(PANEL_ID.queryEditor);
    };
    walk(layout.root);
  });

  it("dockActivateType works from an empty dock tree", () => {
    dockClose(PANEL_ID.connections);
    dockClose(PANEL_ID.tree);
    dockClose(PANEL_ID.queryEditor);
    expect(currentLayout().root).toBeNull();
    expect(dockActivateType("queryEditor")).toBe(true);
    expect(currentLayout().root).toMatchObject({ kind: "group", panels: [PANEL_ID.queryEditor] });
  });

  it("dockActivateType returns false for types without a built-in panel id", () => {
    expect(dockActivateType("notAType")).toBe(false);
    expect(currentLayout().root).not.toBeNull(); // nothing created
  });

  it("M8: dockEnsure registers an opt-in panel and activates it", () => {
    dockEnsure("main:history", "history", "Query History");
    expect(dockStore.getState().dirty).toBe(true);
    expect(currentLayout().panels["main:history"]).toEqual({
      id: "main:history",
      type: "history",
      title: "Query History",
    });
    // The new panel is the active tab of the group it joined.
    const walk = (node: DockLayout["root"]): void => {
      if (!node) return;
      if (node.kind === "split") return node.children.forEach(walk);
      if (node.panels.includes("main:history")) expect(node.active).toBe("main:history");
    };
    walk(currentLayout().root);
  });

  it("M8: dockEnsure is idempotent — the layout reference stays unchanged", () => {
    dockEnsure("main:snippets", "snippets", "Snippets");
    const before = currentLayout();
    dockEnsure("main:snippets", "snippets", "Snippets");
    expect(currentLayout()).toBe(before); // engine no-op, same reference
  });
});

describe("edge toggle", () => {
  it("toggleSidebarEdge flips the store override and the dock slot together", () => {
    // Normal starts expanded; the store override is unset (false).
    expect(store.getState().settings.sidebarCollapsed).toEqual({});
    act(() => {
      toggleSidebarEdge();
    });
    expect(store.getState().settings.sidebarCollapsed).toEqual({ normal: true });
    expect(sizeOfConnections()).toBe(0);

    act(() => {
      toggleSidebarEdge();
    });
    expect(store.getState().settings.sidebarCollapsed).toEqual({ normal: false });
    expect(sizeOfConnections()).toBeCloseTo(EDGE_OPEN_SIZE, 6);
  });

  it("syncEdge is idempotent when the slot already matches", () => {
    syncEdge(false); // normal already expanded at 0.24
    const before = currentLayout();
    syncEdge(false);
    expect(currentLayout()).toBe(before); // no rebuild when nothing changes
  });

  // --- audit #144: custom sizes survive the boot sync -------------------------

  it("syncEdge keeps a custom expanded size instead of snapping to 0.24", () => {
    dockResize("s:root", 0, 0.36);
    const before = currentLayout();
    syncEdge(false); // the AppShell boot sync — must be a no-op when expanded
    expect(sizeOfConnections()).toBeCloseTo(0.36, 6);
    expect(currentLayout()).toBe(before); // no rebuild at all
  });

  it("syncEdge still collapses a custom-expanded slot to 0", () => {
    dockResize("s:root", 0, 0.36);
    syncEdge(true);
    expect(sizeOfConnections()).toBe(0);
  });

  it("the collapse→expand toggle still restores EDGE_OPEN_SIZE", () => {
    dockResize("s:root", 0, 0.36);
    syncEdge(true); // collapse
    syncEdge(false); // expand — documented toggle target, not the old custom size
    expect(sizeOfConnections()).toBeCloseTo(EDGE_OPEN_SIZE, 6);
  });

  it("boot: a persisted custom size survives restore + sync (regression)", () => {
    dockResize("s:root", 0, 0.3627);
    flushDockSession(); // what the debounced persist wrote at exit
    initDockLayout("normal", { sidebar: true, inspector: false }); // fresh boot build
    expect(restoreDockSession()).toBe(true);
    syncEdge(false); // AppShell boot sync — used to clobber 0.3627 back to 0.24
    expect(sizeOfConnections()).toBeCloseTo(0.3627, 6);
  });

  it("syncEdge is a no-op while the connections panel floats", () => {
    initDockLayout("cx", { sidebar: false, inspector: false });
    const before = currentLayout();
    syncEdge(true);
    expect(currentLayout()).toBe(before);
  });
});

describe("Stage F: arrangements + session restore", () => {
  /** The settings_set invoke calls, as [key, value] pairs. */
  function settingsWrites(): Array<[string, Record<string, unknown>]> {
    return invokeMock.mock.calls
      .filter((c) => c[0] === "settings_set")
      .map((c) => [c[1].key, c[1].value as Record<string, unknown>]);
  }

  it("a saved mode arrangement replaces the code default and stays clean", () => {
    const saved = defaultLayout("advanced"); // has the inspector panel
    store.set({
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        mode: "normal",
        modeArrangements: { normal: serializeLayout(saved) },
      },
    });
    initDockLayout("normal", { sidebar: true, inspector: false }); // flag says NO inspector
    expect(currentLayout().panels[PANEL_ID.inspector]).toBeDefined(); // saved wins
    expect(dockStore.getState().dirty).toBe(false);
  });

  it("a corrupt saved arrangement falls back to the derived default", () => {
    store.set({
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        mode: "normal",
        modeArrangements: { normal: "{not json" },
      },
    });
    expect(() => initDockLayout("normal", { sidebar: true, inspector: false })).not.toThrow();
    expect(sizeOfConnections()).toBeCloseTo(EDGE_OPEN_SIZE, 6); // normal default
    expect(dockStore.getState().dirty).toBe(false);
  });

  it("restoreDockSession restores the session exactly; false when absent", () => {
    expect(restoreDockSession()).toBe(false); // no session in the seeded defaults
    const session = defaultLayout("advanced");
    store.set({
      settings: { ...structuredClone(DEFAULT_SETTINGS), dockSession: serializeLayout(session) },
    });
    expect(restoreDockSession()).toBe(true);
    expect(currentLayout().panels[PANEL_ID.inspector]).toBeDefined();
    expect(dockStore.getState().dirty).toBe(false);
  });

  it("a corrupt session payload degrades to the current layout, never throws", () => {
    store.set({
      settings: { ...structuredClone(DEFAULT_SETTINGS), dockSession: "{{{" },
    });
    const before = currentLayout();
    expect(restoreDockSession()).toBe(true); // a session existed
    expect(currentLayout()).toBe(before); // engine fallback = unchanged
  });

  it("saveArrangementToMode persists the arrangement and clears dirty", async () => {
    dockFloat(PANEL_ID.tree);
    expect(dockStore.getState().dirty).toBe(true);
    await saveArrangementToMode("normal");
    expect(dockStore.getState().dirty).toBe(false);
    const writes = settingsWrites();
    expect(writes).toHaveLength(1);
    const saved = writes[0][1].modeArrangements as Record<string, string>;
    expect(saved.normal).toBe(serializeLayout(currentLayout()));
  });

  it("mutations schedule ONE debounced session persist for the final layout", () => {
    vi.useFakeTimers();
    try {
      dockFloat(PANEL_ID.tree);
      vi.advanceTimersByTime(300);
      dockFloat(PANEL_ID.queryEditor); // re-bounce inside the window
      expect(settingsWrites()).toHaveLength(0); // nothing persisted yet
      vi.advanceTimersByTime(800);
      const writes = settingsWrites();
      expect(writes).toHaveLength(1); // exactly one write
      expect(writes[0][1].dockSession).toBe(serializeLayout(currentLayout()));
    } finally {
      vi.useRealTimers();
    }
  });

  it("flushDockSession persists immediately and cancels the debounce", () => {
    vi.useFakeTimers();
    try {
      dockFloat(PANEL_ID.tree);
      flushDockSession();
      expect(settingsWrites()).toHaveLength(1); // flushed now
      vi.advanceTimersByTime(2000);
      expect(settingsWrites()).toHaveLength(1); // debounce was cancelled
    } finally {
      vi.useRealTimers();
    }
  });

  it("an unchanged persist is skipped (no redundant writes)", async () => {
    dockFloat(PANEL_ID.tree);
    flushDockSession();
    expect(settingsWrites()).toHaveLength(1);
    flushDockSession(); // same layout again — persistDockSession dedupes
    expect(settingsWrites()).toHaveLength(1);
  });
});
