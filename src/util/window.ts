/**
 * Tauri window controls for the Window menu and the borderless titlebar.
 * Every call degrades to a no-op both outside the Tauri shell (plain-browser
 * dev, jsdom tests) and on native failures inside it (e.g. the window was
 * destroyed between the click and the command), so menus never throw and
 * tests never need the native runtime.
 */
import { getCurrentWindow } from "@tauri-apps/api/window";

function tauriAvailable(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function windowOrNull(): ReturnType<typeof getCurrentWindow> | null {
  return tauriAvailable() ? getCurrentWindow() : null;
}

export async function minimizeWindow(): Promise<void> {
  try {
    await windowOrNull()?.minimize();
  } catch {
    // Native failure (window already gone) — nothing to do.
  }
}

export async function toggleMaximizeWindow(): Promise<void> {
  try {
    const w = windowOrNull();
    if (!w) return;
    if (await w.isMaximized()) await w.unmaximize();
    else await w.maximize();
  } catch {
    // Native failure — the next resize event re-syncs the UI.
  }
}

export async function closeWindow(): Promise<void> {
  try {
    await windowOrNull()?.close();
  } catch {
    // Native failure — nothing to do.
  }
}

/** Whether the window is currently maximized (drives the Maximize/Restore
 *  label). Defaults to false outside Tauri or on native failure. */
export async function isWindowMaximized(): Promise<boolean> {
  try {
    const w = windowOrNull();
    return w ? await w.isMaximized() : false;
  } catch {
    return false;
  }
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

/** Subscribe to window resize/maximize events; returns an unsubscribe
 *  function. Degrades to a no-op outside Tauri (returns a no-op unsubscriber)
 *  so the titlebar's live Maximize/Restore state never throws in tests. A
 *  failing subscribe promise is swallowed — the returned unsubscribe stays
 *  inert instead of rejecting. */
export function onWindowResized(cb: () => void): () => void {
  const w = windowOrNull();
  if (!w) return () => {};
  let unsubscribe: (() => void) | null = null;
  w.onResized(() => cb())
    .then((u) => {
      unsubscribe = u;
    })
    .catch(() => {
      // Subscribe failed — nothing to detach later.
    });
  return () => {
    // Idempotent: nulling first means a double cleanup detaches exactly once.
    if (unsubscribe) {
      const u = unsubscribe;
      unsubscribe = null;
      void u();
    }
  };
}