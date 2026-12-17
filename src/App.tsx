/**
 * Navicator app root: boots the store (settings + connections + modes),
 * starts the OS color-scheme watcher, and wires global keyboard shortcuts
 * (Ctrl+K palette; Escape closes overlays). Layout itself lives in
 * AppShell and is driven by the active UI mode.
 */

import { useEffect } from "react";
import "./App.css";
import {
  closeManager,
  closePalette,
  closeSettings,
  loadAll,
  openPalette,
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
      if (e.key === "Escape") {
        closePalette();
        closeSettings();
        closeManager();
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