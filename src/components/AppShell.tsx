/**
 * The application shell. Layout is driven entirely by the active UI mode
 * (docs/ui-design.md, "UI modes"):
 *
 * - Minimal: connection list (starts collapsed, Blender-style edge toggle)
 *   + the persistent status bar; the command palette is the primary
 *   navigation for everything else.
 * - Normal: Navicat-style default view — sidebar + status bar, calm content.
 * - Advanced: full tooling — sidebar, status bar, inspector, editor
 *   toolbar, side panels, welcome cheat sheet.
 *
 * Chrome: the window is BORDERLESS (tauri.conf.json `decorations: false`) —
 * the custom titlebar below is the ONLY titlebar: a Tauri drag region
 * (double-click toggles maximize) carrying the brand (opens the command
 * palette) and the Windows/Linux caption-button cluster (minimize /
 * maximize-restore / close). Do not re-add native decorations.
 *
 * The menu bar and the status bar render in EVERY mode (product decision:
 * both are thin, informational chrome that never hides). Custom modes reuse
 * this same structure via their layout flags (they may hide the sidebar).
 */

import { useEffect, useState } from "react";
import { en as t } from "../i18n/en";
import {
  closeAbout,
  closeManager,
  closePalette,
  closeSettings,
  openPalette,
  selectActiveMode,
  selectConnection,
  selectSidebarCollapsed,
  toggleSidebarCollapsed,
  useApp,
} from "../state/store";
import {
  closeWindow,
  isWindowMaximized,
  minimizeWindow,
  onWindowResized,
  toggleMaximizeWindow,
} from "../util/window";
import { Icon } from "./icons";
import MenuBar from "./MenuBar";
import Sidebar from "./Sidebar";
import StatusBar from "./StatusBar";
import Welcome from "./Welcome";
import ConnectionDetail from "./ConnectionDetail";
import NodeDetail from "./NodeDetail";
import ConnectionManager from "./ConnectionManager";
import CommandPalette from "./CommandPalette";
import SettingsPanel from "./SettingsPanel";
import AboutDialog from "./AboutDialog";

/** Caption-button cluster for the borderless titlebar (Windows/Linux
 *  convention: right-aligned, flush, full-height; close hover fills danger).
 *  The maximize label/icon flips live off window resize events. */
function WindowControls() {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    let alive = true;
    const sync = () => {
      void isWindowMaximized().then((m) => {
        if (alive) setMaximized(m);
      });
    };
    sync();
    const unsubscribe = onWindowResized(sync);
    return () => {
      alive = false;
      unsubscribe();
    };
  }, []);

  return (
    <div className="nv-titlebar-actions">
      <button
        type="button"
        className="nv-icon-btn nv-titlebar-btn"
        onClick={() => void minimizeWindow()}
        title={t.menu.minimize}
        aria-label={t.menu.minimize}
      >
        <Icon name="minus" />
      </button>
      <button
        type="button"
        className="nv-icon-btn nv-titlebar-btn"
        onClick={() => void toggleMaximizeWindow()}
        title={maximized ? t.menu.restore : t.menu.maximize}
        aria-label={maximized ? t.menu.restore : t.menu.maximize}
      >
        <Icon name={maximized ? "restore" : "square"} />
      </button>
      <button
        type="button"
        className="nv-icon-btn nv-titlebar-btn close"
        onClick={() => void closeWindow()}
        title={t.menu.closeWindow}
        aria-label={t.menu.closeWindow}
      >
        <Icon name="x" />
      </button>
    </div>
  );
}

export default function AppShell() {
  const state = useApp();
  const mode = selectActiveMode(state);
  const collapsed = selectSidebarCollapsed(state);
  const selected =
    state.connections.find((c) => c.id === state.selectedConnectionId) ?? null;

  return (
    <div className="nv-app">
      {/* Borderless window: this is the ONLY titlebar. The drag region is a
          dedicated overlay div BEHIND the controls — the official pattern from
          v2.tauri.app (window-customization), never an attribute on the
          header. Verified against tauri 2.13.1's drag.js: it starts the native
          window drag on mousedown over the region (double-click maximizes via
          internal_toggle_maximize, allowed by core:window:default) and skips
          clickable elements, so a dedicated overlay keeps every brand/caption
          button's own click intact. NOTE: the drag itself needs
          core:window:allow-start-dragging in capabilities/default.json —
          mutating window commands are NOT part of core:window:default. */}
      <header className="nv-titlebar">
        <div className="nv-titlebar-drag" data-tauri-drag-region aria-hidden="true" />
        <button
          type="button"
          className="nv-brand"
          onClick={openPalette}
          title={t.menu.commandPalette}
          aria-label={t.menu.commandPalette}
        >
          <Icon name="compass" />
          <span>Navicator</span>
        </button>
        <WindowControls />
      </header>

      <MenuBar />

      <div className="nv-body" data-sidebar-collapsed={collapsed ? "" : undefined}>
        {mode.layout.sidebar && (
          <aside className="nv-sidebar" id="nv-connection-list" data-collapsed={collapsed ? "" : undefined}>
            <Sidebar />
          </aside>
        )}

        {mode.layout.sidebar && (
          <button
            className="nv-edge-toggle"
            onClick={() => void toggleSidebarCollapsed()}
            title={collapsed ? t.sidebar.expand : t.sidebar.collapse}
            aria-label={collapsed ? t.sidebar.expand : t.sidebar.collapse}
            aria-expanded={!collapsed}
            aria-controls="nv-connection-list"
          >
            <Icon name={collapsed ? "chevronRight" : "chevronLeft"} />
          </button>
        )}

        <main
          className="nv-workspace"
          onClick={(e) => {
            // Clicking empty workspace space clears the selection.
            if (e.target === e.currentTarget) selectConnection(null);
          }}
        >
          {state.loadError && (
            <div className="nv-load-error">
              <Icon name="alert" /> {state.loadError}
            </div>
          )}
          {/* M2: a selected tree node replaces the connection detail with
              its wire-driven property pane. selectedNode is always cleared
              on connection switch/delete (store actions), but the guard is
              kept explicit: node detail only renders while a connection is
              selected too. */}
          {state.selectedNode !== null && selected ? (
            <NodeDetail connection={selected} node={state.selectedNode} />
          ) : selected ? (
            <ConnectionDetail connection={selected} />
          ) : (
            <Welcome />
          )}
        </main>
      </div>

      {/* Always visible in every mode — see header comment. */}
      <StatusBar />

      {/* Overlays mount only while open. Escape is handled globally in
          App.tsx (single handler, no per-component listeners). */}
      {state.managerOpen && <ConnectionManager onClose={closeManager} />}
      {state.paletteOpen && <CommandPalette onClose={closePalette} />}
      {state.settingsOpen && <SettingsPanel onClose={closeSettings} />}
      {state.aboutOpen && <AboutDialog onClose={closeAbout} />}
    </div>
  );
}