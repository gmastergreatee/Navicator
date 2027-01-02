/**
 * Tauri window controls for the Window menu and the borderless titlebar.
 * Every call degrades to a no-op both outside the Tauri shell (plain-browser
 * dev, jsdom tests) and on native failures inside it (e.g. the window was
 * destroyed between the click and the command), so menus never throw and
 * tests never need the native runtime.
 */
import { getCurrentWindow } from "@tauri-apps/api/window";
import { PhysicalPosition } from "@tauri-apps/api/dpi";

/** True inside the Tauri shell (the runtime injects __TAURI_INTERNALS__).
 *  Exported for the dock layer: every window op degrades to a no-op outside
 *  Tauri (plain-browser dev, jsdom tests). */
export function tauriAvailable(): boolean {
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

/** Subscribe to the backend's "flush and close" request (audit #10). Tauri's
 *  close path does not reliably fire beforeunload, so the backend defers
 *  CloseRequested and emits this event; the handler must flush pending
 *  persists and then destroy the window (destroy bypasses
 *  CloseRequested, so there is no loop). Degrades to a no-op outside Tauri.
 *  A second request while the first is still flushing is ignored. */
export function onCloseRequested(handler: () => Promise<void> | void): () => void {
  const w = windowOrNull();
  if (!w) return () => {};
  let unsubscribe: (() => void) | null = null;
  let fired = false;
  w.listen("nv-flush-and-close", async () => {
    if (fired) return;
    fired = true;
    try {
      await handler();
    } finally {
      try {
        await w.destroy();
      } catch {
        // Window already gone — nothing to do.
      }
    }
  })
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

/** Subscribe to window resize/maximize events; returns an unsubscribe
 *  function. Degrades to a no-op outside Tauri (returns a no-op unsubscriber)
 *  so the titlebar's live Maximize/Restore state never throws in tests. A
 *  failing subscribe promise is swallowed — the returned unsubscribe stays
 *  inert instead of rejecting. */
/** Manual borderless titlebar drag. tao 0.38's native caption drag
 *  (drag_window → PostMessageW WM_NCLBUTTONDOWN/HTCAPTION + ReleaseCapture)
 *  does not engage for this undecorated window — a real OS drag leaves the
 *  rect unchanged (tauri#1470). So we drive the move ourselves: the caller
 *  passes the mousedown MouseEvent from the drag region (button 0, detail 1
 *  only; detail 2 double-click is left to tauri's injected drag.js, which
 *  toggles maximize). We record the window's outer position and the screen
 *  point, then translate the window by the pixel delta on each mousemove.
 *  screenX/screenY are CSS pixels while setPosition wants physical device
 *  pixels, so deltas are scaled by devicePixelRatio. Listeners self-clean on
 *  mouseup; degrades to a no-op outside Tauri. */
export function startTitlebarDrag(e: MouseEvent): void {
  const w = windowOrNull();
  if (!w) return;
  const startX = e.screenX;
  const startY = e.screenY;
  void w.outerPosition().then((base) => {
    const dpr = window.devicePixelRatio || 1;
    const baseX = base.x;
    const baseY = base.y;
    const move = (ev: MouseEvent) => {
      const dx = (ev.screenX - startX) * dpr;
      const dy = (ev.screenY - startY) * dpr;
      void w.setPosition(new PhysicalPosition(baseX + dx, baseY + dy));
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  });
}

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
