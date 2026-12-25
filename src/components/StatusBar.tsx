/**
 * Persistent status bar — visible in every mode (product decision). Shows
 * the active mode, the selected connection and readiness; since M3 Stage F it
 * also carries the last finished run's summary for the selected connection
 * (batches · rows · total time). Hidden while a run is still in flight or
 * when nothing has run yet — the editor's own progress readout covers that.
 *
 * I-6: the connection entry is a click-to-copy button (T-SQL-style
 * connection string) with a brief "Copied" confirmation, and the run summary
 * carries a per-batch breakdown tooltip.
 */

import { useEffect, useRef, useState } from "react";
import { en as t } from "../i18n/en";
import { pluralCount } from "../i18n/plural";
import { selectActiveMode, useApp } from "../state/store";
import { batchDetailLines, formatDuration, runStateFor, summarizeRun, useRuns } from "../editor/runs";
import { connectionString } from "../util/connstring";
import { copyText } from "../util/clipboard";

export default function StatusBar() {
  const state = useApp();
  // Subscribe so the summary updates when runs finish (Stage F readout).
  useRuns();
  const mode = selectActiveMode(state);
  const selected = state.connections.find((c) => c.id === state.selectedConnectionId);
  const rs = selected ? runStateFor(selected.id) : null;
  const summary = rs !== null ? summarizeRun(rs) : null;
  const tooltip = rs !== null ? batchDetailLines(rs).join("\n") : "";

  // "Copied" confirmation flashes for 1.5 s; timers never leak across mounts.
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  async function copyConnection(): Promise<void> {
    if (selected === undefined) return;
    const ok = await copyText(connectionString(selected));
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1500);
  }

  return (
    <footer className="nv-statusbar">
      <span className="nv-status-item">
        {t.status.mode}: <strong>{mode.name}</strong>
      </span>
      {selected !== undefined ? (
        <button
          type="button"
          className="nv-status-item nv-status-conn"
          title={t.status.copyConnectionString}
          onClick={() => void copyConnection()}
        >
          {copied ? t.status.copied : selected.name}
        </button>
      ) : (
        <span className="nv-status-item">{t.status.noConnection}</span>
      )}
      {summary !== null && (
        <span className="nv-status-item" data-testid="status-run-summary" title={tooltip}>
          {/* Fix #2: proper English pluralization ("1 batch · 3 batches"). */}
          {pluralCount(summary.batches, "batch")} · {pluralCount(summary.rowCount, "row")} ·{" "}
          {formatDuration(summary.totalMs)}
        </span>
      )}
      <span className="nv-status-spacer" />
      <span className="nv-status-item">{t.status.ready}</span>
      {/* Audit #53: polite live region — announces the copy confirmation and
          connection changes to screen readers (visually hidden). */}
      <span className="nv-sr-only" role="status" aria-live="polite">
        {copied
          ? t.status.copied
          : selected !== undefined
            ? selected.name
            : t.status.noConnection}
      </span>
    </footer>
  );
}
