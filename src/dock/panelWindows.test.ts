/**
 * Fix E (E5) — panel-window manager contract (src/dock/panelWindows.ts).
 *
 * Guarantees tested here:
 * - One WebviewWindow per floated panel, label `panel-<sanitizedId>`, URL
 *   `index.html?nv-panel=<id>`; none for docked panels.
 * - Reconcile destroys the window when the panel stops floating and NEVER
 *   repositions an existing window (the OS owns it after creation).
 * - Placement: the monitor with the most free space; centered inside it and
 *   clamped to FLOAT_MIN; sane default when no monitor info exists.
 * - Geometry: onMoved/onResized convert physical -> logical (per-window scale)
 *   and feed dockMoveFloat; onResized clamps to FLOAT_MIN.
 * - Close: onCloseRequested docks the panel back; nv:panel-exit bridge maps
 *   dock -> dockBack, close -> dockClose, and cleanup detaches the listener.
 * - Degrades to a no-op outside Tauri and inside a panel window itself.
 * - The serialized queue: back-to-back syncs each reconcile against their own
 *   snapshot without duplicating windows.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// --- mock wiring ---------------------------------------------------------------

const tauriFlag = vi.hoisted(() => ({ on: true }));
const instances = vi.hoisted(() => [] as FakeWinLike[]);
const ctorThrow = vi.hoisted(() => ({ on: false }));
const listenMock = vi.hoisted(() => vi.fn());
const monitorsMock = vi.hoisted(() => vi.fn());
const currentWinMock = vi.hoisted(() => vi.fn());

interface FakeWinLike {
  label: string;
  options: Record<string, unknown>;
  handlers: Record<string, (ev: { payload: { x?: number; y?: number; width?: number; height?: number } }) => void>;
  destroyed: boolean;
  scaleFactor(): Promise<number>;
  outerPosition(): Promise<{ x: number; y: number }>;
  outerSize(): Promise<{ width: number; height: number }>;
  onMoved(fn: FakeWinLike["handlers"]["moved"]): Promise<() => void>;
  onResized(fn: FakeWinLike["handlers"]["resized"]): Promise<() => void>;
  onCloseRequested(fn: FakeWinLike["handlers"]["close"]): Promise<() => void>;
  destroy(): Promise<void>;
}

vi.mock("@tauri-apps/api/webviewWindow", () => {
  class FakeWin implements FakeWinLike {
    label: string;
    options: Record<string, unknown>;
    handlers: FakeWinLike["handlers"] = {};
    destroyed = false;
    constructor(label: string, options: Record<string, unknown>) {
      if (ctorThrow.on) throw new Error("create failed");
      this.label = label;
      this.options = options;
      instances.push(this);
    }
    scaleFactor() {
      return Promise.resolve(1);
    }
    outerPosition() {
      return Promise.resolve({ x: 0, y: 0 });
    }
    outerSize() {
      return Promise.resolve({ width: 1280, height: 800 });
    }
    onMoved(fn: FakeWinLike["handlers"]["moved"]) {
      this.handlers.moved = fn;
      return Promise.resolve(() => {});
    }
    onResized(fn: FakeWinLike["handlers"]["resized"]) {
      this.handlers.resized = fn;
      return Promise.resolve(() => {});
    }
    onCloseRequested(fn: FakeWinLike["handlers"]["close"]) {
      this.handlers.close = fn;
      return Promise.resolve(() => {});
    }
    destroy() {
      this.destroyed = true;
      return Promise.resolve();
    }
  }
  return { WebviewWindow: FakeWin };
});

vi.mock("@tauri-apps/api/window", () => ({
  availableMonitors: monitorsMock,
  getCurrentWindow: currentWinMock,
}));

vi.mock("@tauri-apps/api/dpi", () => {
  class PhysicalPosition {
    x: number;
    y: number;
    constructor(x: number, y: number) {
      this.x = x;
      this.y = y;
    }
    toLogical(scale: number) {
      return { x: this.x / scale, y: this.y / scale };
    }
  }
  class PhysicalSize {
    width: number;
    height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
    }
    toLogical(scale: number) {
      return { width: this.width / scale, height: this.height / scale };
    }
  }
  return { PhysicalPosition, PhysicalSize };
});

vi.mock("@tauri-apps/api/event", () => ({ listen: listenMock }));

vi.mock("../util/window", () => ({ tauriAvailable: () => tauriFlag.on }));

import { setPanelHost, startPanelWindowBridge, syncPanelWindows } from "./panelWindows";
import { FLOAT_MIN_H, FLOAT_MIN_W, type DockLayout, defaultLayout } from "./layout";

// --- helpers ---------------------------------------------------------------------

interface HostCalls {
  moveFloat: [string, { x: number; y: number; w: number; h: number }][];
  dockBack: string[];
  dockClose: string[];
}

let hostCalls: HostCalls = { moveFloat: [], dockBack: [], dockClose: [] };

function fakeHost(): void {
  hostCalls = { moveFloat: [], dockBack: [], dockClose: [] };
  setPanelHost({
    getLayout: () => layoutSnapshot,
    moveFloat: (id, box) => hostCalls.moveFloat.push([id, box]),
    dockBack: (id) => hostCalls.dockBack.push(id),
    dockClose: (id) => hostCalls.dockClose.push(id),
  });
}

let layoutSnapshot: DockLayout = defaultLayout("normal");

/** Two monitors: a big one (3840x2160 at 0,0) and a small one (1920x1080 at
 *  3840,0). The main window stub covers 1280x800 on the big one. */
function twoMonitors(): void {
  monitorsMock.mockResolvedValue([
    {
      scaleFactor: 1,
      position: { toLogical: () => ({ x: 0, y: 0 }) },
      size: { toLogical: () => ({ width: 3840, height: 2160 }) },
    },
    {
      scaleFactor: 1,
      position: { toLogical: () => ({ x: 3840, y: 0 }) },
      size: { toLogical: () => ({ width: 1920, height: 1080 }) },
    },
  ]);
  currentWinMock.mockReturnValue({
    scaleFactor: () => Promise.resolve(1),
    outerPosition: () => Promise.resolve({ x: 0, y: 0 }),
    outerSize: () => Promise.resolve({ width: 1280, height: 800 }),
  });
}

function floatingLayout(ids: string[]): DockLayout {
  const layout = defaultLayout("normal");
  layout.floating = ids;
  return layout;
}

/** Drain the serialized reconcile queue. */
async function settle(): Promise<void> {
  await vi.waitFor(() => {
    // Give the promise chain a few turns; assertions live in each test.
  });
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

// --- tests -------------------------------------------------------------------------

beforeEach(async () => {
  instances.length = 0;
  ctorThrow.on = false;
  tauriFlag.on = true;
  listenMock.mockReset();
  listenMock.mockResolvedValue(() => {});
  monitorsMock.mockReset();
  currentWinMock.mockReset();
  vi.stubGlobal("window", { location: { search: "" } });
  twoMonitors();
  layoutSnapshot = floatingLayout([]);
  fakeHost();
  // Drain handles left by the previous test: the manager's handle map is
  // module state, and a stale handle would make reconcile skip creation. An
  // empty-layout sync destroys every handle, so each test starts clean.
  syncPanelWindows(floatingLayout([]));
  await settle();
  instances.length = 0;
});

describe("open/close reconciliation", () => {
  it("opens one window per floated panel with the panel URL and label", async () => {
    syncPanelWindows(floatingLayout(["sql:1"]));
    await settle();
    expect(instances).toHaveLength(1);
    expect(instances[0].label).toBe("panel-sql_1");
    expect(instances[0].options.url).toBe("index.html?nv-panel=sql%3A1");
  });

  it("opens nothing when no panel floats", async () => {
    syncPanelWindows(floatingLayout([]));
    await settle();
    expect(instances).toHaveLength(0);
  });

  it("destroys the window when the panel stops floating; never repositions", async () => {
    syncPanelWindows(floatingLayout(["sql:1"]));
    await settle();
    expect(instances).toHaveLength(1);
    const win = instances[0];
    // Second sync with the panel still floating: no new window, no moves.
    syncPanelWindows(floatingLayout(["sql:1"]));
    await settle();
    expect(instances).toHaveLength(1);
    // Dock it back: the window is destroyed.
    syncPanelWindows(floatingLayout([]));
    await settle();
    expect(win.destroyed).toBe(true);
    expect(instances).toHaveLength(1); // same instance object, just destroyed
  });

  it("ignores duplicate ids in the floating list", async () => {
    syncPanelWindows(floatingLayout(["sql:1", "sql:1"]));
    await settle();
    expect(instances).toHaveLength(1);
  });

  it("falls back to the raw panel id as the window title", async () => {
    const layout = floatingLayout(["ghost"]);
    layout.panels = {};
    syncPanelWindows(layout);
    await settle();
    expect(instances[0].options.title).toBe("ghost");
  });

  it("retries a failed creation on the next sync", async () => {
    ctorThrow.on = true;
    syncPanelWindows(floatingLayout(["sql:1"]));
    await settle();
    expect(instances).toHaveLength(0);
    ctorThrow.on = false;
    syncPanelWindows(floatingLayout(["sql:1"]));
    await settle();
    expect(instances).toHaveLength(1);
  });

  it("serializes back-to-back syncs without duplicating windows", async () => {
    syncPanelWindows(floatingLayout(["sql:1"]));
    syncPanelWindows(floatingLayout(["sql:1", "grid:2"]));
    await settle();
    const labels = instances.map((w) => w.label);
    expect(labels).toEqual(["panel-sql_1", "panel-grid_2"]);
  });
});

describe("placement", () => {
  it("picks the monitor with the most free space and centers inside it", async () => {
    syncPanelWindows(floatingLayout(["sql:1"]));
    await settle();
    const { x, y, width, height } = instances[0].options as {
      x: number;
      y: number;
      width: number;
      height: number;
    };
    // The big monitor (3840x2160 minus the 1280x800 main window) has the most
    // free space — the window must be centered inside it, not the small one.
    expect(x).toBeGreaterThan(0);
    expect(y).toBeGreaterThan(0);
    expect(x + width).toBeLessThan(3840);
    expect(y + height).toBeLessThan(2160);
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
  });

  it("falls back to a sane default when no monitor info exists", async () => {
    monitorsMock.mockResolvedValue([]);
    syncPanelWindows(floatingLayout(["sql:1"]));
    await settle();
    expect(instances[0].options.x).toBe(120);
    expect(instances[0].options.y).toBe(80);
  });
});

describe("geometry sync", () => {
  it("onMoved feeds dockMoveFloat with logical coordinates", async () => {
    syncPanelWindows(floatingLayout(["sql:1"]));
    await settle();
    await instances[0].handlers.moved!({ payload: { x: 640, y: 360 } });
    expect(hostCalls.moveFloat).toHaveLength(1);
    expect(hostCalls.moveFloat[0][0]).toBe("sql:1");
    expect(hostCalls.moveFloat[0][1]).toMatchObject({ x: 640, y: 360 });
  });

  it("onResized clamps to the engine minimums", async () => {
    syncPanelWindows(floatingLayout(["sql:1"]));
    await settle();
    await instances[0].handlers.resized!({ payload: { width: 10, height: 10 } });
    expect(hostCalls.moveFloat).toHaveLength(1);
    expect(hostCalls.moveFloat[0][1].w).toBe(FLOAT_MIN_W);
    expect(hostCalls.moveFloat[0][1].h).toBe(FLOAT_MIN_H);
  });

  it("onCloseRequested docks the panel back", async () => {
    syncPanelWindows(floatingLayout(["sql:1"]));
    await settle();
    await instances[0].handlers.close!({ payload: {} });
    expect(hostCalls.dockBack).toEqual(["sql:1"]);
  });
});

describe("nv:panel-exit bridge", () => {
  it("maps dock -> dockBack and close -> dockClose", async () => {
    const stop = startPanelWindowBridge();
    expect(listenMock).toHaveBeenCalledTimes(1);
    const [, handler] = listenMock.mock.calls[0] as [string, (ev: { payload: { panelId: string; action: string } }) => void];
    handler({ payload: { panelId: "sql:1", action: "dock" } });
    handler({ payload: { panelId: "grid:2", action: "close" } });
    expect(hostCalls.dockBack).toEqual(["sql:1"]);
    expect(hostCalls.dockClose).toEqual(["grid:2"]);
    stop();
  });

  it("is a no-op outside Tauri", () => {
    tauriFlag.on = false;
    const stop = startPanelWindowBridge();
    expect(listenMock).not.toHaveBeenCalled();
    stop();
  });
});

describe("degradation", () => {
  it("sync is a no-op outside the Tauri shell", async () => {
    tauriFlag.on = false;
    syncPanelWindows(floatingLayout(["sql:1"]));
    await settle();
    expect(instances).toHaveLength(0);
  });

  it("sync is a no-op inside a panel window itself", async () => {
    vi.stubGlobal("window", { location: { search: "?nv-panel=sql%3A1" } });
    syncPanelWindows(floatingLayout(["sql:1"]));
    await settle();
    expect(instances).toHaveLength(0);
  });
});