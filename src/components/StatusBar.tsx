/**
 * Persistent status bar — visible in every mode (product decision). Shows
 * the active mode, the selected connection and readiness; since M3 Stage F it
 * also carries the last finished run's summary for the selected connection
 * (batches · rows · total time). Hidden while a run is still in flight or
 * when nothing has run yet — the editor's own progress readout covers that.
 */

import { en as t } from "../i18n/en";
import { selectActiveMode, useApp } from "../state/store";
import { formatDuration, runStateFor, summarizeRun, useRuns } from "../editor/runs";

export default function StatusBar() {
  const state = useApp();
  // Subscribe so the summary updates when runs finish (Stage F readout).
  useRuns();
  const mode = selectActiveMode(state);
  const selected = state.connections.find((c) => c.id === state.selectedConnectionId);
  const rs = selected ? runStateFor(selected.id) : null;
  const summary = rs !== null ? summarizeRun(rs) : null;

  return (
    <footer className="nv-statusbar">
      <span className="nv-status-item">
        {t.status.mode}: <strong>{mode.name}</strong>
      </span>
      <span className="nv-status-item">
        {selected ? selected.name : t.status.noConnection}
      </span>
      {summary !== null && (
        <span className="nv-status-item" data-testid="status-run-summary">
          {t.status.runSummary
            .replace("{batches}", String(summary.batches))
            .replace("{rows}", String(summary.rowCount))
            .replace("{time}", formatDuration(summary.totalMs))}
        </span>
      )}
      <span className="nv-status-spacer" />
      <span className="nv-status-item">{t.status.ready}</span>
    </footer>
  );
}
