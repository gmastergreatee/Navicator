/**
 * Tauri window controls for the Window menu. Every call degrades to a no-op
 * outside the Tauri shell (plain-browser dev, jsdom tests) so menus never
 * throw and tests never need the native runtime.
 */
import { getCurrentWindow } from "@tauri-apps/api/window";

function tauriAvailable(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function windowOrNull(): ReturnType<typeof getCurrentWindow> | null {
  return tauriAvailable() ? getCurrentWindow() : null;
}

export async function minimizeWindow(): Promise<void> {
  await windowOrNull()?.minimize();
}

export async function toggleMaximizeWindow(): Promise<void> {
  const w = windowOrNull();
  if (!w) return;
  if (await w.isMaximized()) await w.unmaximize();
  else await w.maximize();
}

export async function closeWindow(): Promise<void> {
  await windowOrNull()?.close();
}

/** Whether the window is currently maximized (drives the Maximize/Restore
 *  menu label). Defaults to false outside Tauri. */
export async function isWindowMaximized(): Promise<boolean> {
  const w = windowOrNull();
  return w ? await w.isMaximized() : false;
}

/** Reload the webview (View menu). jsdom does not implement navigation —
 *  swallow the "not implemented" there. */
export function reloadWebview(): void {
  try {
    window.location.reload();
  } catch {
    // jsdom: navigation not implemented; nothing to reload in tests.
  }
}