/**
 * Navicator app root: boots the store (settings + connections + modes),
 * starts the OS color-scheme watcher, and wires global keyboard shortcuts
 * (Ctrl+K / Ctrl+P palette, Ctrl+N new connection; Escape closes overlays).
 * Layout itself lives in AppShell and is driven by the active UI mode.
 */

import { useEffect } from "react";
import "./App.css";
import {
  loadAll,
  closeAbout,
  openManager,
  openPalette,
  requestCloseManager,
  requestClosePalette,
  requestCloseSettings,
  requestCloseImport,
  startSystemWatch,
  useApp,
} from "./state/store";
import AppShell from "./components/AppShell";
import { Icon } from "./components/icons";
import { en as t } from "./i18n/en";

export default function App() {
  const state = useApp();

  useEffect(() => {
    startSystemWatch();
    void loadAll();
  }, []);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        openPalette();
        return;
      }
      // M3 Stage F: Ctrl+P is the global palette shortcut too (editor-scoped
      // commands never claim it, so this fires regardless of focus).
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "p") {
        e.preventDefault();
        openPalette();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        openManager(null);
        return;
      }
      if (e.key === "Escape") {
        // Ask every open overlay to close through its own exit animation
        // (store-driven closing phase, see components/overlay-motion.ts).
        // Closed overlays: requestCloseX guards itself — no-op. The About
        // dialog has no exit phase (M1) — it closes immediately.
        requestCloseManager();
        requestClosePalette();
        requestCloseSettings();
        requestCloseImport();
        closeAbout();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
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
