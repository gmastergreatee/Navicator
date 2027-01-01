/**
 * Navicator app root: boots the store (settings + connections + modes),
 * starts the OS color-scheme watcher, and wires global keyboard shortcuts
 * (Ctrl+K / Ctrl+P palette, Ctrl+N new connection, Ctrl+O / Ctrl+Shift+S
 * file open/save, Ctrl+W close tab, Ctrl+S save tab, Ctrl+R reload,
 * Ctrl+, preferences; Escape closes the topmost overlay only (audit #101).
 * Layout itself lives in AppShell and is driven by the active UI mode.
 */

import { useEffect } from "react";
import "./App.css";
import {
  loadAll,
  closeAbout,
  closePanelPicker,
  openManager,
  openPalette,
  openSettings,
  reconnectIfLost,
  requestCloseManager,
  requestClosePalette,
  requestCloseSettings,
  requestCloseImport,
  requestCloseWelcome,
  selectNode,
  startSystemWatch,
  store,
  useApp,
} from "./state/store";
import { openSqlFile, saveSqlFile } from "./editor/fileActions";
import { closeActiveTab, saveActiveTab } from "./editor/actions";
import { selectTab, selectTabInPanel, tabsFor, workspace } from "./editor/workspace";
import { cycleTabId } from "./editor/tabCycle";
import { reloadWebview } from "./util/window";
import { startHostReplication } from "./dock/replicate";
import { startPanelWindowBridge } from "./dock/panelWindows";
import { snippetSave } from "./api";
import { bookmarkStore } from "./editor/bookmarkStore";
import { seedTemplates } from "./components/templates";
import AppShell from "./components/AppShell";
import { Icon } from "./components/icons";
import { en as t } from "./i18n/en";

/** The dock panel element that currently owns focus (Fix H: the Ctrl+Tab
 * cycle scopes to it). Walks up from document.activeElement to the nearest
 * `.nv-panel[data-panel-id]`; null when focus sits outside any panel
 * (menu bar, status bar, dock tab strip, overlays) — the caller then falls
 * back to the connection-level selection. */
function focusedPanelElement(): HTMLElement | null {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement)) return null;
  return el.closest<HTMLElement>(".nv-panel[data-panel-id]");
}

export default function App() {
  const state = useApp();

  useEffect(() => {
    startSystemWatch();
    void loadAll();
    // R1.3: seed the built-in template catalog into the snippets store
    // (idempotent upserts on deterministic ids — best-effort, never throws).
    void seedTemplates(snippetSave);
    // R1.7: load persisted query bookmarks (corrupt documents load as empty).
    void bookmarkStore.load();
    // Fix E (E3/E4): keep every floated panel window's stores in sync with
    // this window, and translate their Dock/Close announcements into
    // dockBack/dockClose (idempotent — StrictMode double-mount safe; no-op
    // in jsdom).
    const stopReplication = startHostReplication();
    const stopBridge = startPanelWindowBridge();
    return () => {
      stopReplication();
      stopBridge();
    };
  }, []);

  // #169: when the window becomes visible again (un-minimized, alt-tab back),
  // probe the pooled sessions and re-bootstrap any that died while hidden.
  useEffect(() => {
    function onVisibility() {
      if (document.visibilityState === "visible") void reconnectIfLost();
    }
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);

  // Capture phase on window: Monaco swallows Ctrl+K/P (chord prefix, quick
  // command) inside its own keybinding service before a bubble-phase listener
  // ever sees them, so the palette shortcuts must fire BEFORE the editor.
  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        e.stopPropagation();
        openPalette();
        return;
      }
      // M3 Stage F: Ctrl+P is the global palette shortcut too (editor-scoped
      // commands never claim it, so this fires regardless of focus).
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p") {
        e.preventDefault();
        e.stopPropagation();
        openPalette();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        e.stopPropagation();
        openManager(null);
        return;
      }
      // SSMS parity — File > Open / Save file (.sql round-trip). Neither key
      // is claimed by Monaco or any overlay input, so the capture-phase
      // window handler fires regardless of focus.
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "o") {
        e.preventDefault();
        e.stopPropagation();
        void openSqlFile(store.getState().selectedConnectionId);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        e.stopPropagation();
        void saveSqlFile();
        return;
      }
      // GUI fix #16: View > Reload advertises Ctrl+R but nothing bound it —
      // inside Monaco the key was swallowed, outside it hit the webview's
      // default reload. Bind it here so the menu's promise holds everywhere.
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "r") {
        e.preventDefault();
        e.stopPropagation();
        reloadWebview();
        return;
      }
      // GUI fix #17: Edit > Preferences advertises Ctrl+, — bind it too.
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === ",") {
        e.preventDefault();
        e.stopPropagation();
        openSettings();
        return;
      }
      // GUI fix #39: Ctrl+Tab / Ctrl+Shift+Tab cycles editor tabs in tab-bar
      // order (wrap-around). Monaco does not claim Tab chords, so the capture
      // phase sees them everywhere. Fix H extension: when focus sits inside a
      // dock panel, the cycle is SCOPED to that panel — its own per-panel
      // selection advances and the other editor panels keep their tabs (the
      // reported bug: cycling changed the active tab in ALL query-editor
      // panels). Without a focused panel it falls back to the connection-level
      // selection, exactly as before.
      if ((e.ctrlKey || e.metaKey) && e.key === "Tab") {
        const ws = workspace.getState();
        const panelEl = focusedPanelElement();
        const panelId = panelEl?.getAttribute("data-panel-id") ?? null;
        const panelSel = panelId !== null ? (ws.activeByPanel[panelId] ?? null) : null;
        const panelTab = panelSel !== null ? ws.tabs[panelSel] : undefined;
        // The focused panel's own connection wins when it has a selection of
        // its own; otherwise the global selection drives the cycle.
        const connId = panelTab !== undefined ? panelTab.connectionId : store.getState().selectedConnectionId;
        if (connId !== null) {
          const nextId = cycleTabId(tabsFor(connId), panelTab !== undefined ? panelSel : ws.activeByConnection[connId] ?? null, e.shiftKey);
          if (nextId !== null) {
            e.preventDefault();
            e.stopPropagation();
            if (panelId !== null) selectTabInPanel(panelId, nextId);
            else selectTab(nextId);
          }
        }
        return;
      }
      // Audit #105: the Ctrl+W / Ctrl+S chords target the editor tab and are
      // meaningless while a modal overlay owns the keyboard — Manager,
      // Settings, About, Import, Palette. Overlays already in their exit
      // phase do NOT guard: they are fading, not consuming input (same
      // rule as the Escape handler above). The event falls through
      // un-prevented so the dialog's own inputs can see it.
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        (e.key.toLowerCase() === "w" || e.key.toLowerCase() === "s")
      ) {
        const s = store.getState();
        const modalUp =
          (s.managerOpen && !s.managerClosing) ||
          (s.paletteOpen && !s.paletteClosing) ||
          (s.settingsOpen && !s.settingsClosing) ||
          s.aboutOpen ||
          s.welcomeOpen ||
          (s.importOpen &&
            !s.importClosing &&
            s.connections.some((c) => c.id === s.selectedConnectionId));
        if (modalUp) return;
      }
      // Audit #47: Ctrl+W closes the ACTIVE editor tab from anywhere —
      // previously the binding only existed inside Monaco, so the shortcut
      // silently did nothing when focus sat on the tree/grid/palette. Dirty
      // tabs route through the same inline-confirm event as the close button.
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "w") {
        e.preventDefault();
        e.stopPropagation();
        closeActiveTab();
        return;
      }
      // Audit #51: Ctrl+S saves the active tab from anywhere — previously the
      // binding existed only inside Monaco. Save-As (Ctrl+Shift+S) is matched
      // above, so the Shift guard here keeps the two chords distinct.
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        e.stopPropagation();
        saveActiveTab();
        return;
      }
      if (e.key === "Escape") {
        // Audit #101: close ONLY the topmost overlay. Every overlay shares
        // the .nv-overlay scrim z-index, so the visual stacking order is the
        // AppShell DOM order: Panel picker > Import > About > Settings >
        // Palette > Manager > Welcome (the startup dialog sits at the bottom
        // of the stack — Manager/Settings opened from it close first).
        // Overlays already in their exit phase are skipped — they are fading,
        // not the visible topmost (a double-tap unwinds two levels). The
        // requestCloseX helpers stay self-guarded; About and the panel picker
        // have no exit phase.
        const s = store.getState();
        const importMounted =
          s.importOpen &&
          !s.importClosing &&
          s.connections.some((c) => c.id === s.selectedConnectionId);
        if (s.panelPickerOpen) closePanelPicker();
        else if (importMounted) requestCloseImport();
        else if (s.aboutOpen) closeAbout();
        else if (s.settingsOpen && !s.settingsClosing) requestCloseSettings();
        else if (s.paletteOpen && !s.paletteClosing) requestClosePalette();
        else if (s.managerOpen && !s.managerClosing) requestCloseManager();
        else if (s.welcomeOpen && !s.welcomeClosing) requestCloseWelcome();
        // Audit #150: last resort — with no overlay open, Escape dismisses the
        // node detail pane (which covers the entire workspace) back to tabs.
        else if (s.selectedNode !== null) selectNode(null);
      }
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, []);

  if (!state.loaded) {
    return (
      <div className="nv-boot">
        <Icon name="compass" size={32} />
        <span>{t.app.name}</span>
      </div>
    );
  }

  return <AppShell />;
}
