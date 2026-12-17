/**
 * The application shell. Layout is driven entirely by the active UI mode
 * (docs/ui-design.md, "UI modes"):
 *
 * - Minimal: no sidebar, no status bar; the command palette is the primary
 *   navigation surface. A slim titlebar keeps brand + palette affordances.
 * - Advanced: titlebar + sidebar (connections) + workspace + status bar.
 *
 * Custom modes reuse this same two-branch structure via their layout flags.
 */

import { en as t } from "../i18n/en";
import {
  closeManager,
  closePalette,
  closeSettings,
  openManager,
  openPalette,
  openSettings,
  selectActiveMode,
  selectConnection,
  useApp,
} from "../state/store";
import { modShortcut } from "../util/platform";
import { Icon } from "./icons";
import Sidebar from "./Sidebar";
import StatusBar from "./StatusBar";
import Welcome from "./Welcome";
import ConnectionDetail from "./ConnectionDetail";
import ConnectionManager from "./ConnectionManager";
import CommandPalette from "./CommandPalette";
import SettingsPanel from "./SettingsPanel";

export default function AppShell() {
  const state = useApp();
  const mode = selectActiveMode(state);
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

      <div className="nv-body">
        {mode.layout.sidebar && (
          <aside className="nv-sidebar">
            <Sidebar />
          </aside>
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

      {mode.layout.statusBar && <StatusBar />}

      {/* Overlays mount only while open. Escape is handled globally in
          App.tsx (single handler, no per-component listeners). */}
      {state.managerOpen && <ConnectionManager onClose={closeManager} />}
      {state.paletteOpen && <CommandPalette onClose={closePalette} />}
      {state.settingsOpen && <SettingsPanel onClose={closeSettings} />}
    </div>
  );
}