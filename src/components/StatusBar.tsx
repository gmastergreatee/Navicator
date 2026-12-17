/**
 * Persistent status bar (Advanced mode + custom modes with
 * `layout.statusBar`). Shows the active mode, the selected connection and
 * readiness. M1 keeps it informational; query/session state arrives with
 * M2/M3.
 */

import { en as t } from "../i18n/en";
import { selectActiveMode, useApp } from "../state/store";

export default function StatusBar() {
  const state = useApp();
  const mode = selectActiveMode(state);
  const selected = state.connections.find((c) => c.id === state.selectedConnectionId);

  return (
    <footer className="nv-statusbar">
      <span className="nv-status-item">
        {t.status.mode}: <strong>{mode.name}</strong>
      </span>
      <span className="nv-status-item">
        {selected ? selected.name : t.status.noConnection}
      </span>
      <span className="nv-status-spacer" />
      <span className="nv-status-item">{t.status.ready}</span>
    </footer>
  );
}