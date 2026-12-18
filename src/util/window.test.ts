/**
 * Window controls (src/util/window.ts): every call must degrade to a no-op
 * outside the Tauri shell (plain browser dev, jsdom tests) — this file runs
 * in plain node, the most hostile environment the helpers must survive. With
 * the Tauri runtime stubbed in, native failures must degrade to resolved
 * no-ops too, and the maximize toggle must branch on the live state.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  closeWindow,
  isWindowMaximized,
  minimizeWindow,
  onWindowResized,
  reloadWebview,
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
});