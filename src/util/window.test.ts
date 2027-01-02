/**
 * Window controls (src/util/window.ts): every call must degrade to a no-op
 * outside the Tauri shell (plain browser dev, jsdom tests) — this file runs
 * in plain node, the most hostile environment the helpers must survive. With
 * the Tauri runtime stubbed in, native failures must degrade to resolved
 * no-ops too, and the maximize toggle must branch on the live state.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  closeWindow,
  isWindowMaximized,
  minimizeWindow,
  onCloseRequested,
  onWindowResized,
  reloadWebview,
  startTitlebarDrag,
  toggleMaximizeWindow,
} from "./window";

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: vi.fn(),
}));

describe("window controls without the Tauri runtime", () => {
  it("minimize / toggleMaximize / close resolve without throwing", async () => {
    await expect(minimizeWindow()).resolves.toBeUndefined();
    await expect(toggleMaximizeWindow()).resolves.toBeUndefined();
    await expect(closeWindow()).resolves.toBeUndefined();
  });

  it("isWindowMaximized defaults to false outside Tauri", async () => {
    await expect(isWindowMaximized()).resolves.toBe(false);
  });

  it("reloadWebview swallows the missing navigation", () => {
    expect(() => reloadWebview()).not.toThrow();
  });

  it("repeated no-op calls stay stable (no leaked state)", async () => {
    for (let i = 0; i < 3; i++) {
      await minimizeWindow();
      await closeWindow();
    }
    await expect(isWindowMaximized()).resolves.toBe(false);
  });
});

describe("window controls with the Tauri runtime present", () => {
  /** Pretend the native runtime exists and hand out a fake window object. */
  function stubTauri(win: Record<string, unknown>): void {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    vi.mocked(getCurrentWindow).mockReturnValue(win as never);
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(getCurrentWindow).mockReset();
  });

  it("failing native calls degrade to resolved no-ops", async () => {
    stubTauri({
      minimize: () => Promise.reject(new Error("gone")),
      isMaximized: () => Promise.reject(new Error("gone")),
      maximize: () => Promise.reject(new Error("gone")),
      unmaximize: () => Promise.reject(new Error("gone")),
      close: () => Promise.reject(new Error("gone")),
      onResized: () => Promise.reject(new Error("gone")),
    });
    await expect(minimizeWindow()).resolves.toBeUndefined();
    await expect(toggleMaximizeWindow()).resolves.toBeUndefined();
    await expect(closeWindow()).resolves.toBeUndefined();
    await expect(isWindowMaximized()).resolves.toBe(false);
  });

  it("toggleMaximizeWindow maximizes when normal and unmaximizes when maximized", async () => {
    const maximize = vi.fn(async () => {});
    const unmaximize = vi.fn(async () => {});
    const isMaximized = vi.fn(async () => false);
    stubTauri({ maximize, unmaximize, isMaximized });

    await toggleMaximizeWindow();
    expect(maximize).toHaveBeenCalledTimes(1);
    expect(unmaximize).not.toHaveBeenCalled();

    isMaximized.mockResolvedValue(true);
    await toggleMaximizeWindow();
    expect(unmaximize).toHaveBeenCalledTimes(1);
    expect(maximize).toHaveBeenCalledTimes(1);
  });

  it("onWindowResized subscribes once and its unsubscribe detaches exactly once", async () => {
    const detach = vi.fn();
    const onResized = vi.fn(async () => detach);
    stubTauri({ onResized });

    const unsubscribe = onWindowResized(() => {});
    await vi.waitFor(() => expect(onResized).toHaveBeenCalledTimes(1));
    unsubscribe();
    expect(detach).toHaveBeenCalledTimes(1);
    // Unsubscribing twice is harmless.
    unsubscribe();
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it("a failing subscribe promise is swallowed and the unsubscribe stays inert", async () => {
    const onResized = vi.fn(() => Promise.reject(new Error("no event channel")));
    stubTauri({ onResized });

    const unsubscribe = onWindowResized(() => {});
    await vi.waitFor(() => expect(onResized).toHaveBeenCalledTimes(1));
    expect(() => unsubscribe()).not.toThrow();
  });

  describe("onCloseRequested", () => {
    it("flushes then destroys, in that order", async () => {
      const order: string[] = [];
      const destroy = vi.fn(async () => {
        order.push("destroy");
      });
      let fire: (() => Promise<void>) | null = null;
      const listen = vi.fn(
        async (_ev: string, handler: () => Promise<void>) => {
          fire = handler;
          return () => {};
        },
      );
      stubTauri({ listen, destroy });

      const off = onCloseRequested(async () => {
        order.push("flush");
      });
      await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(1));
      expect(listen).toHaveBeenCalledWith("nv-flush-and-close", expect.any(Function));
      await fire!();
      expect(order).toEqual(["flush", "destroy"]);
      off();
    });

    it("ignores a second request while the first is still flushing", async () => {
      const handler = vi.fn(async () => {});
      const destroy = vi.fn(async () => {});
      const fires: Array<() => Promise<void>> = [];
      stubTauri({
        listen: async (_ev: string, h: () => Promise<void>) => {
          fires.push(h);
          return () => {};
        },
        destroy,
      });

      const off = onCloseRequested(handler);
      await vi.waitFor(() => expect(fires).toHaveLength(1));
      await fires[0]();
      await fires[0](); // duplicate close request — must not flush twice
      expect(handler).toHaveBeenCalledTimes(1);
      expect(destroy).toHaveBeenCalledTimes(1);
      off();
    });

    it("destroys even when the flush handler rejects", async () => {
      const destroy = vi.fn(async () => {});
      let fire: (() => Promise<void>) | null = null;
      stubTauri({
        listen: async (_ev: string, handler: () => Promise<void>) => {
          fire = handler;
          return () => {};
        },
        destroy,
      });

      const off = onCloseRequested(async () => {
        throw new Error("flush failed");
      });
      await vi.waitFor(() => expect(fire).not.toBeNull());
      await expect(fire!()).rejects.toThrow("flush failed");
      expect(destroy).toHaveBeenCalledTimes(1);
      off();
    });

    it("stays inert when the subscribe itself fails", async () => {
      stubTauri({ listen: () => Promise.reject(new Error("no event channel")) });
      const off = onCloseRequested(() => {});
      await vi.waitFor(() => expect(getCurrentWindow).toHaveBeenCalled());
      expect(() => off()).not.toThrow();
    });

    it("is a no-op outside Tauri", () => {
      const handler = vi.fn();
      const off = onCloseRequested(handler);
      expect(() => off()).not.toThrow();
      expect(handler).not.toHaveBeenCalled();
    });
  });
});

describe("startTitlebarDrag (manual borderless titlebar drag)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(getCurrentWindow).mockReset();
  });

  it("is a no-op outside Tauri", () => {
    const e = { screenX: 100, screenY: 50 } as MouseEvent;
    expect(() => startTitlebarDrag(e)).not.toThrow();
  });

  it("translates the window by the screen delta scaled by devicePixelRatio", async () => {
    const setPosition = vi.fn(async (_p: { x: number; y: number }) => {});
    const outerPosition = vi.fn(async () => ({ x: 400, y: 100 }));
    vi.mocked(getCurrentWindow).mockReturnValue({ outerPosition, setPosition } as never);

    const listeners: Record<string, EventListener> = {};
    vi.stubGlobal("window", {
      __TAURI_INTERNALS__: {},
      devicePixelRatio: 2,
      addEventListener: (name: string, fn: EventListener) => {
        listeners[name] = fn;
      },
      removeEventListener: (name: string) => {
        delete listeners[name];
      },
    });

    startTitlebarDrag({ screenX: 100, screenY: 50 } as MouseEvent);
    await vi.waitFor(() => expect(outerPosition).toHaveBeenCalledTimes(1));

    // Drag 30px right / 10px down in screen space; setPosition wants physical
    // pixels, so the delta is scaled by devicePixelRatio (2).
    listeners.mousemove!({ screenX: 130, screenY: 60 } as MouseEvent);
    expect(setPosition).toHaveBeenCalledTimes(1);
    const arg = setPosition.mock.calls[0][0];
    expect(arg.x).toBe(400 + 30 * 2);
    expect(arg.y).toBe(100 + 10 * 2);
  });

  it("mousemove is measured from the mousedown origin, not incrementally", async () => {
    const setPosition = vi.fn(async (_p: { x: number; y: number }) => {});
    const outerPosition = vi.fn(async () => ({ x: 0, y: 0 }));
    vi.mocked(getCurrentWindow).mockReturnValue({ outerPosition, setPosition } as never);

    const listeners: Record<string, EventListener> = {};
    vi.stubGlobal("window", {
      __TAURI_INTERNALS__: {},
      devicePixelRatio: 1,
      addEventListener: (name: string, fn: EventListener) => {
        listeners[name] = fn;
      },
      removeEventListener: (name: string) => {
        delete listeners[name];
      },
    });

    startTitlebarDrag({ screenX: 200, screenY: 200 } as MouseEvent);
    await vi.waitFor(() => expect(outerPosition).toHaveBeenCalledTimes(1));

    listeners.mousemove!({ screenX: 250, screenY: 210 } as MouseEvent);
    listeners.mousemove!({ screenX: 260, screenY: 220 } as MouseEvent);
    // Both moves are absolute from the origin: second = (60, 20), not cumulative.
    expect(setPosition).toHaveBeenCalledTimes(2);
    expect(setPosition.mock.calls[1][0]).toMatchObject({ x: 60, y: 20 });
  });

  it("mouseup detaches the move handler so dragging stops", async () => {
    const setPosition = vi.fn(async (_p: { x: number; y: number }) => {});
    const outerPosition = vi.fn(async () => ({ x: 0, y: 0 }));
    vi.mocked(getCurrentWindow).mockReturnValue({ outerPosition, setPosition } as never);

    const listeners: Record<string, EventListener> = {};
    vi.stubGlobal("window", {
      __TAURI_INTERNALS__: {},
      devicePixelRatio: 1,
      addEventListener: (name: string, fn: EventListener) => {
        listeners[name] = fn;
      },
      removeEventListener: (name: string) => {
        delete listeners[name];
      },
    });

    startTitlebarDrag({ screenX: 0, screenY: 0 } as MouseEvent);
    await vi.waitFor(() => expect(outerPosition).toHaveBeenCalledTimes(1));
    expect(listeners.mousemove).toBeDefined();
    expect(listeners.mouseup).toBeDefined();

    listeners.mouseup!({} as MouseEvent);
    expect(listeners.mousemove).toBeUndefined();
    expect(listeners.mouseup).toBeUndefined();
  });
});

/**
 * Tauri v2 ACL regression (#139): Window→Close window calls w.destroy() from
 * the flush-and-close handler, and destroy was silently "not allowed by ACL"
 * because core:window:allow-destroy was missing — the window never closed.
 * The jsdom tests above can't catch that (destroy is stubbed), so pin the
 * capability file itself: every mutating window command the helpers invoke
 * must be granted for the main window.
 */
describe("capabilities/default.json grants every window command", () => {
  const capPath = fileURLToPath(new URL("../../src-tauri/capabilities/default.json", import.meta.url));
  const cap = JSON.parse(readFileSync(capPath, "utf8")) as {
    windows: string[];
    permissions: string[];
  };

  it("grants close/destroy/minimize/maximize/unmaximize/start-dragging", () => {
    for (const cmd of [
      "core:window:allow-close",
      "core:window:allow-destroy",
      "core:window:allow-minimize",
      "core:window:allow-maximize",
      "core:window:allow-unmaximize",
      "core:window:allow-start-dragging",
    ]) {
      expect(cap.permissions).toContain(cmd);
    }
  });

  it("targets the main window", () => {
    expect(cap.windows).toContain("main");
  });
});
