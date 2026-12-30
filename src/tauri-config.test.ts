/**
 * Regression guard for the Windows drag-and-drop fix (#193): Tauri v2 enables
 * its native OLE drag-drop handler by default, which REPLACES WebView2's
 * handler — HTML5 dragover/drop then never reach the page (dragstart/dragend
 * still fire, drops silently no-op). The dock re-docking, tab reorder, and
 * sidebar drag all rely on HTML5 DnD, so every window must set
 * `dragDropEnabled: false`. Tauri docs: "Disabling it is required to use
 * HTML5 drag and drop on the frontend on Windows" (tauri-apps/tauri#15138).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

interface WindowConfig {
  label?: string;
  dragDropEnabled?: boolean;
}
interface TauriConfig {
  app: { windows: WindowConfig[] };
}

const conf: TauriConfig = JSON.parse(
  readFileSync(resolve(__dirname, "../src-tauri/tauri.conf.json"), "utf8"),
);

describe("tauri.conf.json windows", () => {
  it("has at least one window", () => {
    expect(conf.app.windows.length).toBeGreaterThan(0);
  });

  it("disables the native drag-drop handler so HTML5 DnD works on Windows", () => {
    for (const w of conf.app.windows) {
      expect(w.dragDropEnabled, `window ${w.label ?? "?"}`).toBe(false);
    }
  });
});