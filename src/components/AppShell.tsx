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
 * The menu bar and the status bar render in EVERY mode (product decision:
 * both are thin, informational chrome that never hides). Custom modes reuse
 * this same structure via their layout flags (they may hide the sidebar).
 */

import { en as t } from "../i18n/en";
import {
  closeAbout,
  closeManager,
  closePalette,
  closeSettings,
  openManager,
  openPalette,
  openSettings,
  selectActiveMode,
  selectConnection,
  selectSidebarCollapsed,
  toggleSidebarCollapsed,
  useApp,
} from "../state/store";
import { modShortcut } from "../util/platform";
import { Icon } from "./icons";
import MenuBar from "./MenuBar";
import Sidebar from "./Sidebar";
import StatusBar from "./StatusBar";
import Welcome from "./Welcome";
import ConnectionDetail from "./ConnectionDetail";
import ConnectionManager from "./ConnectionManager";
import CommandPalette from "./CommandPalette";
import SettingsPanel from "./SettingsPanel";
import AboutDialog from "./AboutDialog";

export default function AppShell() {
  const state = useApp();
  const mode = selectActiveMode(state);
  const collapsed = selectSidebarCollapsed(state);
  const selected =
    state.connections.find((c) => c.id === state.selectedConnectionId) ?? null;

  return (
    <div className="nv-app">
      <header className="nv-titlebar">
        <button className="nv-brand" onClick={openPalette} title={`${t.app.name} — ${modShortcut}`}>
          <Icon name="compass" size={18} />
          <span className="nv-brand-name">{t.app.name}</span>
        </button>

        <div className="nv-titlebar-actions">
          <button
            className="nv-icon-btn"
            onClick={openPalette}
            title={t.palette.placeholder}
            aria-label={t.palette.placeholder}
          >
            <Icon name="search" />
          </button>
          <button
            className="nv-icon-btn"
            onClick={() => openManager(null)}
            title={t.connections.title}
            aria-label={t.connections.title}
          >
            <Icon name="database" />
          </button>
          <button
            className="nv-icon-btn"
            onClick={openSettings}
            title={t.settings.title}
            aria-label={t.settings.title}
          >
            <Icon name="settings" />
          </button>
        </div>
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
          {selected ? <ConnectionDetail connection={selected} /> : <Welcome />}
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