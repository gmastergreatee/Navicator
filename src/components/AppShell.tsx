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

import { type ReactNode, useEffect, useRef, useState } from "react";
import { en as t } from "../i18n/en";
import {
  closeAbout,
  closeManager,
  closePalette,
  closePanelPicker,
  closeSettings,
  closeImport,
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
import Sidebar from "./Sidebar";
import StatusBar from "./StatusBar";
import Welcome from "./Welcome";
import Tree from "./Tree";
import EditorWorkspace from "../editor/EditorWorkspace";
import NodeDetail from "./NodeDetail";
import DiagramPanel from "./DiagramPanel";
import HistoryPanel from "./HistoryPanel";
import SnippetsPanel from "./SnippetsPanel";
import QueryLogPanel from "./QueryLogPanel";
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
import { findPanelSlot, PANEL_ID } from "../dock/layout";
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

/** Database segment of a tree node id (`db:<db>`, `schema:<db>:<s>`,
 *  `table:<db>:<s>:<t>`), percent-decoded the way the engine encodes it
 *  (`%3A` first, then `%25`); null when the node carries no database.
 *  Exported for tests — the diagram panel's default-db preference. */
export function dbOfNode(node: { id: string } | null): string | null {
  if (node === null) return null;
  const cut = node.id.indexOf(":");
  if (cut < 0) return null;
  const kind = node.id.slice(0, cut);
  if (kind !== "db" && kind !== "schema" && kind !== "table") return null;
  const seg = node.id.slice(cut + 1).split(":")[0] ?? "";
  const decoded = seg.replace("%3A", ":").replace("%25", "%");
  return decoded === "" ? null : decoded;
}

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

  // The edge toggle exists only while the connections panel is docked —
  // custom modes with layout.sidebar false float it (no toggle, no sidebar).
  const sidebarDocked = findPanelSlot(layout, PANEL_ID.connections) !== null;

  // Panel content registry (M5 Stage B; Stage D made it TYPE-driven). The
  // type dropdown converts a panel in place, so content follows the panel's
  // CURRENT type, not its id — built-in panels carry their base type by
  // default, so the pre-dock semantics are preserved exactly: the connections
  // panel renders the Sidebar; the tree panel renders the schema Tree for the
  // selected connection; the queryEditor panel shows the node property pane
  // when a tree node is selected, else the SQL editor for the selected
  // connection, else the welcome screen. Composite types render as their
  // first base type (the mirror composite itself lands in Stage E/F).
  const renderPanel = (panelId: string): ReactNode => {
    const type = layout.panels[panelId]?.type ?? panelId;
    switch (type.split(",")[0].trim()) {
      case "connections":
        return <Sidebar />;
      case "tree":
        return selected ? (
          <Tree connId={selected.id} />
        ) : (
          <div className="nv-dock-hint">{t.dock.empty}</div>
        );
      case "queryEditor":
        return state.selectedNode !== null && selected ? (
          <NodeDetail connection={selected} node={state.selectedNode} />
        ) : selected ? (
          <EditorWorkspace connection={selected} />
        ) : (
          <Welcome />
        );
      case "inspector":
        return state.selectedNode !== null && selected ? (
          <NodeDetail connection={selected} node={state.selectedNode} />
        ) : (
          <div className="nv-dock-hint">{t.dock.empty}</div>
        );
      case "diagram":
        // M6 Stage B: the ER diagram panel — DB picker inside the panel.
        // Default database: the selected tree node's database (the user's
        // current context), then the connection default; a default-less
        // connection used to open on the alphabetical first database
        // (often master: "No tables in this database").
        return selected ? (
          <DiagramPanel
            connId={selected.id}
            defaultDatabase={dbOfNode(state.selectedNode) ?? selected.database}
          />
        ) : (
          <div className="nv-dock-hint">{t.dock.empty}</div>
        );
      case "history":
        // M8 Stage B: opt-in panel (dockEnsure) — works with no connection.
        return <HistoryPanel />;
      case "snippets":
        return <SnippetsPanel />;
      case "queryLog":
        // M8 Stage C: in-memory query log — works with no connection.
        return <QueryLogPanel />;
      default:
        return <div className="nv-dock-hint">{t.dock.empty}</div>;
    }
  };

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
        {/* VS-style auto-hide strip: rendered ONLY while the sidebar is
            collapsed (GUI fix #41 labels it vertically). The collapse itself
            is triggered from the panel header icon, so nothing floats over
            the workspace edge while expanded. */}
        {sidebarDocked && collapsed && (
          <button
            className="nv-edge-toggle nv-edge-collapsed"
            onClick={() => toggleSidebarEdge()}
            title={t.sidebar.expand}
            aria-label={t.sidebar.expand}
            aria-expanded={false}
            aria-controls="nv-connection-list"
          >
            <Icon name="chevronRight" />
            <span className="nv-edge-label">{t.connections.title}</span>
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
      {state.panelPickerOpen && <PanelPicker onClose={closePanelPicker} />}
      {state.importOpen && selected && <ImportWizard connection={selected} onClose={closeImport} />}
    </div>
  );
}
