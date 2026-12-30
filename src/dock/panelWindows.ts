/**
 * Fix E (E4) — floated-panel OS windows.
 *
 * Every panel in `layout.floating` gets a REAL WebviewWindow (Tauri v2) running
 * the same bundle in `?nv-panel=<id>` mode (src/components/PanelWindowHost).
 * This module is the window manager, called from the ONE hook point
 * dockStore.setLayout:
 *
 * - syncPanelWindows(layout) reconciles: opens a window for each newly floated
 *   panel, destroys the window of each panel that stopped floating. It NEVER
 *   repositions an existing window — the OS owns position after the user drags
 *   it; onMoved/onResized feed dockMoveFloat, which persists the new box.
 * - Placement of a NEW window: the monitor with the most free space (never
 *   assume dual monitors — monitors are enumerated live, physical → logical via
 *   each monitor's scaleFactor). The window is clamped inside its monitor and
 *   to the engine's FLOAT_MIN size.
 * - Close/dock-back: this window subscribes to each panel window's
 *   onCloseRequested (Alt+F4 / titlebar X) → dockBack, so layout and windows
 *   stay consistent; the backend defers the close until the panel window's own
 *   flush handshake completes (lib.rs emits nv-flush-and-close to that window's
 *   label only — the main window never intercepts a panel's close).
 * - nv:panel-exit (the Dock/Close buttons in PanelWindowHost) → dockBack /
 *   dockClose via startPanelWindowBridge().
 * - Degrades to a no-op outside the Tauri shell (jsdom tests, plain-browser
 *   dev) — the in-window floating overlay keeps working there.
 */

import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { availableMonitors, getCurrentWindow } from "@tauri-apps/api/window";
import { PhysicalPosition, PhysicalSize } from "@tauri-apps/api/dpi";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  FLOAT_MIN_W,
  FLOAT_MIN_H,
  FLOAT_DEFAULT_W,
  FLOAT_DEFAULT_H,
  type DockLayout,
  type FloatBox,
} from "./layout";
import { panelWindowLabel } from "./panelLabel";
import { tauriAvailable } from "../util/window";

/** The callbacks this module needs from dockStore, registered by dockStore
 *  itself (setPanelHost) so the dockStore ↔ panelWindows import stays one-way:
 *  dockStore imports this module; this module imports nothing from it. */
export interface PanelHost {
  getLayout: () => DockLayout;
  moveFloat: (panelId: string, box: FloatBox) => void;
  dockBack: (panelId: string) => void;
  dockClose: (panelId: string) => void;
}

let host: PanelHost | null = null;
export function setPanelHost(h: PanelHost): void {
  host = h;
}

/** A live panel window we created + the detached listeners we attached. */
interface PanelHandle {
  win: WebviewWindow;
  /** Last known geometry (logical px, global screen coords) — the box we
   *  persist on move/resize. Seeded from the placement at creation. */
  box: FloatBox;
  unsubs: (() => void)[];
}
const handles = new Map<string, PanelHandle>();

/** True when THIS window is a floated-panel window (?nv-panel=<id>) — panel
 *  windows never manage windows (their layout arrives by replication). */
export function isPanelWindow(): boolean {
  // Defensive: tests stub `window` with only __TAURI_INTERNALS__ (no location).
  const search = typeof window !== "undefined" ? window.location?.search : undefined;
  return new URLSearchParams(search ?? "").get("nv-panel") !== null;
}

/** Reconcile windows with the layout. Fire-and-forget; serialized so two
 *  layouts landing back-to-back each reconcile against their own snapshot
 *  without racing each other's create/destroy. */
export function syncPanelWindows(layout: DockLayout): void {
  if (!tauriAvailable() || !host) return;
  if (isPanelWindow()) return;
  syncTail = syncTail
    .then(() => reconcile(layout))
    .catch(() => {
      // A reconcile failure must not stall the queue.
    });
}

let syncTail: Promise<void> = Promise.resolve();

async function reconcile(layout: DockLayout): Promise<void> {
  const floating = new Set(layout.floating);
  // 1. Close windows whose panel stopped floating (docked back / closed).
  for (const [panelId, handle] of handles) {
    if (floating.has(panelId)) continue;
    handles.delete(panelId);
    void handle.win.destroy().catch(() => {
      // Already destroyed (self-exit path) — nothing to do.
    });
  }
  // 2. Open a window for each newly floated panel.
  for (const panelId of layout.floating) {
    if (handles.has(panelId)) continue;
    try {
      await openPanelWindow(panelId, layout);
    } catch {
      // Creation failed (label clash, runtime gone) — the next layout change
      // retries; a failed window is not a leaked one.
    }
  }
}

/** Open one panel window: place it on the monitor with the most free space,
 *  clamp to that monitor, then attach geometry + close listeners. */
async function openPanelWindow(panelId: string, layout: DockLayout): Promise<void> {
  const title = layout.panels[panelId]?.title ?? panelId;
  const placement = await bestMonitorPlacement();
  const win = new WebviewWindow(panelWindowLabel(panelId), {
    url: `index.html?nv-panel=${encodeURIComponent(panelId)}`,
    title,
    x: placement.x,
    y: placement.y,
    width: placement.w,
    height: placement.h,
    decorations: false,
    resizable: true,
  });
  const handle: PanelHandle = {
    win,
    box: { x: placement.x, y: placement.y, w: placement.w, h: placement.h },
    unsubs: [],
  };
  handles.set(panelId, handle);

  // Geometry sync: the OS owns the window once it exists. A native drag or
  // resize updates the layout's float box (persisted, restored on next float).
  const onMoved = async (ev: { payload: { x: number; y: number } }) => {
    const scale = await win.scaleFactor().catch(() => 1);
    const logical = new PhysicalPosition(ev.payload.x, ev.payload.y).toLogical(scale);
    handle.box = {
      x: Math.round(logical.x),
      y: Math.round(logical.y),
      w: handle.box.w,
      h: handle.box.h,
    };
    host?.moveFloat(panelId, handle.box);
  };
  const onResized = async (ev: { payload: { width: number; height: number } }) => {
    const scale = await win.scaleFactor().catch(() => 1);
    const logical = new PhysicalSize(ev.payload.width, ev.payload.height).toLogical(scale);
    handle.box = {
      x: handle.box.x,
      y: handle.box.y,
      w: Math.max(FLOAT_MIN_W, Math.round(logical.width)),
      h: Math.max(FLOAT_MIN_H, Math.round(logical.height)),
    };
    host?.moveFloat(panelId, handle.box);
  };
  attach(win.onMoved(onMoved), handle);
  attach(win.onResized(onResized), handle);
  // OS-level close (Alt+F4 / titlebar X): the panel docks back into the main
  // window, exactly like the in-window Dock button. The backend defers the
  // close until the panel window flushes; this fires immediately so the
  // layout (and its persist) records the dock-back.
  attach(win.onCloseRequested(() => host?.dockBack(panelId)), handle);
}

/** Attach one listener promise to a handle (detached = auto-clean on destroy). */
function attach(promise: Promise<UnlistenFn>, handle: PanelHandle): void {
  promise
    .then((unlisten) => {
      handle.unsubs.push(unlisten);
    })
    .catch(() => {
      // Listener attach failed — the window still works; geometry/close
      // sync simply degrades for this one event source.
    });
}

// --- placement ---------------------------------------------------------------

interface MonitorRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The monitor with the most free space (logical px). "Free" = the monitor's
 *  area minus the area this app already covers (the main window + the panel
 *  windows we track), so stacked panels spread across monitors and land
 *  beside (not under) existing windows. Single-monitor setups: the monitor
 *  with the least of our own windows on it. */
async function bestMonitorPlacement(): Promise<FloatBox> {
  const monitors = await availableMonitors().catch(() => []);
  const rects: MonitorRect[] = [];
  rects.push(await rectOf(getCurrentWindow()));
  for (const handle of handles.values()) rects.push(await rectOf(handle.win));
  if (monitors.length === 0) {
    // No monitor info (never expected inside Tauri): sane default on primary.
    return { x: 120, y: 80, w: FLOAT_DEFAULT_W, h: FLOAT_DEFAULT_H };
  }
  let best: { rect: MonitorRect; free: number } | null = null;
  for (const m of monitors) {
    const pos = m.position.toLogical(m.scaleFactor);
    const size = m.size.toLogical(m.scaleFactor);
    const rect: MonitorRect = { x: pos.x, y: pos.y, w: size.width, h: size.height };
    let used = 0;
    for (const r of rects) used += overlapArea(r, rect);
    const free = rect.w * rect.h - used;
    if (!best || free > best.free) best = { rect, free };
  }
  const rect = best!.rect;
  // Center the window inside the chosen monitor, clamped to FLOAT_MIN and to
  // the monitor minus a small margin (Windows keeps a few px for the shadow).
  const w = clamp(FLOAT_DEFAULT_W, FLOAT_MIN_W, Math.max(FLOAT_MIN_W, rect.w - 16));
  const h = clamp(FLOAT_DEFAULT_H, FLOAT_MIN_H, Math.max(FLOAT_MIN_H, rect.h - 16));
  return {
    x: rect.x + Math.max(0, Math.round((rect.w - w) / 2)),
    y: rect.y + Math.max(0, Math.round((rect.h - h) / 2)),
    w,
    h,
  };
}

/** The window's current rect in logical px (its client area). */
async function rectOf(win: {
  outerPosition(): Promise<{ x: number; y: number }>;
  outerSize(): Promise<{ width: number; height: number }>;
  scaleFactor(): Promise<number>;
}): Promise<MonitorRect> {
  try {
    const scale = await win.scaleFactor();
    const pos = await win.outerPosition();
    const size = await win.outerSize();
    const p = new PhysicalPosition(pos.x, pos.y).toLogical(scale);
    const s = new PhysicalSize(size.width, size.height).toLogical(scale);
    return { x: p.x, y: p.y, w: s.width, h: s.height };
  } catch {
    return { x: 0, y: 0, w: 0, h: 0 };
  }
}

function overlapArea(a: MonitorRect, b: MonitorRect): number {
  const x = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
  const y = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  return x * y;
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(Math.max(v, min), max);
}

// --- nv:panel-exit bridge (main window boot) ---------------------------------

/** Start listening for the panel windows' Dock/Close announcements and
 *  translate them into dockBack/dockClose. Idempotent; no-op outside Tauri.
 *  Returns a cleanup function. */
export function startPanelWindowBridge(): () => void {
  if (!tauriAvailable() || !host) return () => {};
  const unsubs: UnlistenFn[] = [];
  listen("nv:panel-exit", (ev) => {
    const { panelId, action } = ev.payload as { panelId: string; action: "dock" | "close" };
    if (action === "close") host?.dockClose(panelId);
    else host?.dockBack(panelId);
  })
    .then((u) => {
      unsubs.push(u);
    })
    .catch(() => {
      // Subscribe failed — the bridge stays inert.
    });
  return () => {
    for (const u of unsubs) void u();
    unsubs.length = 0;
  };
}
