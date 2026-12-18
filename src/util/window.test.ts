/**
 * Window controls (src/util/window.ts): every call must degrade to a no-op
 * outside the Tauri shell (plain browser dev, jsdom tests) so menus never
 * throw where the native runtime is absent. This runs in plain node — no
 * `window` at all — the most hostile environment the helpers must survive.
 */

import { describe, expect, it } from "vitest";
import {
  closeWindow,
  isWindowMaximized,
  minimizeWindow,
  reloadWebview,
  toggleMaximizeWindow,
} from "./window";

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