/**
 * Fix E — chrome for a floated-panel OS window.
 *
 * A floated dock panel becomes a real WebviewWindow (src/dock/panelWindows.ts)
 * that loads this same bundle with `?nv-panel=<id>`; main.tsx routes that query
 * here instead of the full app shell. This component is the window's ENTIRE
 * app: a slim borderless titlebar (drag region + Dock/Close) and the panel's
 * content rendered by the SHARED panelContent registry — the exact same
 * component tree the main window's dock renders for this panel id, so both
 * windows stay visually identical.
 *
 * Boot: loadAll() pulls settings/theme/connections from the backend like the
 * main window does (every window is a full JS context); replication (E3) then
 * mirrors live selection/workspace/grid state from the main window. The
 * flush-and-close handshake (util/window onCloseRequested) flushes this
 * window's tabs before destroy — same exit path as the main window.
 *
 * Dock/Close announce their intent over `nv:panel-exit` (the main window runs
 * dockBack/dockClose) and then destroy THIS window. destroy bypasses
 * CloseRequested, so the main window's own close handshake never double-fires;
 * an OS-level close (Alt+F4 / titlebar X) instead flows through the backend's
 * deferred nv-flush-and-close, which this host answers with flush + destroy.
 */

import { useEffect } from "react";
import { en as t } from "../i18n/en";
import { loadAll, startSystemWatch, useApp } from "../state/store";
import { flushDockSession, useDockStore } from "../dock/dockStore";
import { flushAll } from "../editor/workspace";
import { startPanelReplication } from "../dock/replicate";
import { renderPanelContent } from "./panelContent";
import { Icon } from "./icons";
import { onCloseRequested } from "../util/window";
import { emit } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";

export default function PanelWindowHost({ panelId }: { panelId: string }) {
  const state = useApp();
  const { layout } = useDockStore();
  const title = layout.panels[panelId]?.title ?? panelId;

  // Boot: theme + connection list (backend commands need no ACL beyond core),
  // OS dark-mode watch (keeps the panel window's theme in lockstep with the
  // main window), and the flush-and-close handshake (flush this window's tabs,
  // then destroy — the backend defers CloseRequested until this runs).
  useEffect(() => {
    void loadAll();
    startSystemWatch();
    // Fix E (E3): receive every store from the main window, push local edits
    // back, and answer the boot sync (no-op outside Tauri — jsdom tests).
    const stopReplication = startPanelReplication(panelId);
    const stopClose = onCloseRequested(async () => {
      flushDockSession();
      await flushAll();
    });
    return () => {
      stopReplication();
      stopClose();
    };
  }, [panelId]);

  /** Dock/Close button: flush, announce the intent to the main window, then
   *  destroy this window (destroy bypasses CloseRequested — no double flush). */
  const exit = async (action: "dock" | "close"): Promise<void> => {
    flushDockSession();
    await flushAll();
    try {
      await emit("nv:panel-exit", { panelId, action });
      await getCurrentWebviewWindow().destroy();
    } catch {
      // Emit/destroy failure (window already gone) — nothing to do.
    }
  };

  if (!state.loaded) {
    return (
      <div className="nv-boot">
        <Icon name="compass" size={32} />
        <span>{t.app.name}</span>
      </div>
    );
  }

  return (
    <div className="nv-app nv-panel-window">
      {/* Borderless like the main window: the drag overlay sits BEHIND the
          title text and caption buttons (same pattern as AppShell). */}
      <header className="nv-titlebar">
        <div className="nv-titlebar-drag" data-tauri-drag-region aria-hidden="true" />
        <span className="nv-panel-window-title">{title}</span>
        <div className="nv-titlebar-actions">
          <button
            type="button"
            className="nv-icon-btn nv-titlebar-btn"
            onClick={() => void exit("dock")}
            title={t.dock.dockBack}
            aria-label={t.dock.dockBack}
          >
            <Icon name="restore" />
          </button>
          <button
            type="button"
            className="nv-icon-btn nv-titlebar-btn close"
            onClick={() => void exit("close")}
            title={t.dock.close}
            aria-label={t.dock.close}
          >
            <Icon name="x" />
          </button>
        </div>
      </header>
      {/* The panel content — byte-for-byte the shared registry the main
          window's dock renders for this id. .nv-panel-body gives it the same
          flex sizing the docked host gives it. */}
      <div className="nv-panel nv-panel-window-panel">
        <div className="nv-panel-body">{renderPanelContent(panelId)}</div>
      </div>
    </div>
  );
}