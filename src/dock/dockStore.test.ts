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
  dockBack,
  dockClose,
  dockDock,
  dockDrop,
  dockFloat,
  dockMirror,
  dockResize,
  dockRetype,
  dockStore,
  initDockLayout,
  syncEdge,
  toggleSidebarEdge,
  EDGE_OPEN_SIZE,
} from "./dockStore";
import { PANEL_ID, type DockLayout } from "./layout";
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

  it("syncEdge is a no-op while the connections panel floats", () => {
    initDockLayout("cx", { sidebar: false, inspector: false });
    const before = currentLayout();
    syncEdge(true);
    expect(currentLayout()).toBe(before);
  });
});
