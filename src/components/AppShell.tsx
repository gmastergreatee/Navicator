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

import { useEffect, useRef, useState } from "react";
import { en as t } from "../i18n/en";
import {
  closeAbout,
  closeManager,
  closePalette,
  closePanelPicker,
  closeSettings,
  closeImport,
  closeWelcome,
  openPalette,
  selectActiveMode,
  selectConnection,
  selectSidebarCollapsed,
  store,
  useApp,
} from "../state/store";
import {
  closeWindow,
  isWindowMaximized,
  minimizeWindow,
  onCloseRequested,
  onWindowResized,
  toggleMaximizeWindow,
} from "../util/window";
import { Icon } from "./icons";
import MenuBar from "./MenuBar";
import StatusBar from "./StatusBar";
import WelcomeDialog from "./Welcome";
import { renderPanelContent } from "./panelContent";
import ConnectionManager from "./ConnectionManager";
import CommandPalette from "./CommandPalette";
import SettingsPanel from "./SettingsPanel";
import AboutDialog from "./AboutDialog";
import PanelPicker from "./PanelPicker";
import ImportWizard from "../editor/ImportWizard";
import DockRenderer from "../dock/DockRenderer";
import {
  dockActivateType,
  flushDockSession,
  initDockLayout,
  restoreDockSession,
  syncEdge,
  toggleSidebarEdge,
  useDockStore,
} from "../dock/dockStore";
import { PANEL_ID } from "../dock/layout";
import { flushAll, newTab } from "../editor/workspace";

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

/** Re-exported for tests (AppShell.test.tsx imports dbOfNode from here) —
 *  the single definition lives in panelContent.tsx (shared with panel windows). */
export { dbOfNode } from "./panelContent";

export default function AppShell() {
  const state = useApp();
  const mode = selectActiveMode(state);
  const collapsed = selectSidebarCollapsed(state);
  const { layout } = useDockStore();
  const selected =
    state.connections.find((c) => c.id === state.selectedConnectionId) ?? null;

  // M5 Stage F: boot restores the LAST-used arrangement exactly (session —
  // mode-based or custom, saved or unsaved); only when no session exists does
  // the mode default build. Every later mode switch rebuilds (saved
  // arrangements included, via initDockLayout). The effect flushes inside the
  // render's act() boundary, so observers see the final layout synchronously.
  // `bootedFor` remembers WHICH mode the boot ran for: a StrictMode re-run
  // (same modeId, ref preserved across the simulated remount) must be a
  // no-op — otherwise the second run takes the switch branch and rebuilds the
  // mode default over the restored session (the clobber bug).
  const modeId = mode.id;
  const bootedFor = useRef<string | null>(null);
  useEffect(() => {
    if (bootedFor.current === modeId) return;
    const first = bootedFor.current === null;
    bootedFor.current = modeId;
    const restored = first && restoreDockSession();
    if (!restored) initDockLayout(modeId, mode.layout);
    syncEdge(selectSidebarCollapsed(store.getState()));
    // Audit #155: mode.layout is the CONTENT of the mode keyed by modeId —
    // built-in layouts are module constants; custom layouts re-materialize
    // with fresh identity on every allModes() call, so listing them would
    // re-run this effect on every render (harmless: the bootedFor guard
    // no-ops same-mode re-runs, but noise). modeId is the reactive input;
    // a same-id payload edit must NOT rebuild the dock.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modeId]);

  // Exit safety net (audit #10): the Tauri close path defers CloseRequested
  // until this handler flushes the dock session AND the editor tab autosaves,
  // then destroys. beforeunload stays as the fallback for plain-browser dev.
  useEffect(() => {
    const flush = () => flushDockSession();
    window.addEventListener("beforeunload", flush);
    const off = onCloseRequested(async () => {
      flush();
      await flushAll();
    });
    return () => {
      window.removeEventListener("beforeunload", flush);
      off();
    };
  }, []);



  // Panel content registry (M5 Stage B; Stage D made it TYPE-driven). The
  // factory now lives in the SHARED panelContent.tsx — Fix E: floated-panel
  // OS windows render the exact same content in their own webview, so there
  // must be one definition, not two. renderPanelContent reads live store
  // state at call time; AppShell re-renders via useApp(), so the DockRenderer
  // always receives fresh panels.
  const renderPanel = renderPanelContent;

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
        {/* GUI fix #192: the "Collapse Connections List" edge strip is REMOVED
            for now — collapsing happens from the panel header icon and the
            View > Connections List menu item; there is no floating strip. */}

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
          <DockRenderer
            layout={layout}
            renderPanel={renderPanel}
            getLegacyId={(id) => (id === PANEL_ID.connections ? "nv-connection-list" : undefined)}
            isCollapsed={(id) => (id === PANEL_ID.connections ? collapsed : undefined)}
            panelClassName={(id) => (id === PANEL_ID.connections ? "nv-sidebar" : undefined)}
            collapsible={(id) => id === PANEL_ID.connections}
            onCollapse={() => toggleSidebarEdge()}
            onEmptyNewQuery={
              selected
                ? () => {
                    selectConnection(selected.id);
                    newTab(selected.id);
                    dockActivateType("queryEditor");
                  }
                : undefined
            }
            onEmptyReset={() => initDockLayout(mode.id, mode.layout)}
          />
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
      {state.welcomeOpen && <WelcomeDialog onClose={closeWelcome} />}
      {state.panelPickerOpen && <PanelPicker onClose={closePanelPicker} />}
      {state.importOpen && selected && <ImportWizard connection={selected} onClose={closeImport} />}
    </div>
  );
}
