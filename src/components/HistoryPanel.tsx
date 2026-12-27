// @vitest-environment jsdom
/**
 * Query History panel (M8 Stage B).
 *
 * Lists recent runs from the local SQLite history, newest first. Pure
 * presentation over `api.historyList` — the backend owns filtering, LIKE
 * escaping and the row cap; this component re-queries when a search term is
 * submitted (Enter) or the connection filter changes, and renders what comes
 * back. Typing alone does not hit SQLite.
 *
 * Per-row actions:
 * - re-run → a NEW unsaved editor tab on that record's connection with the
 *   SQL loaded (workspace.newTab + setText); the connection is selected and
 *   the editor panel surfaced (fix #168 — the user presses Run themselves).
 * - copy → SQL to the clipboard (same helper as the tree's copy actions).
 * - delete → removes the row; list stays consistent without a refetch.
 * - clear all → two-step inline confirm (no browser dialog inside Tauri).
 *
 * Privacy: when `history.enabled` is off nothing new is recorded, so the
 * panel says so above the (stale) list instead of pretending it is live.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { en as t } from "../i18n/en";
// Fix #30: proper English count on the history meta line ("1 row" / "3 rows").
import { pluralCount } from "../i18n/plural";
import { historyClear, historyDelete, historyList } from "../api";
import type { HistoryRecord } from "../api";
import { copyText } from "../util/clipboard";
import { fmtTimestamp } from "../util/time";
import { newTab, setText } from "../editor/workspace";
import { dockActivateType } from "../dock/dockStore";
import { selectConnection, useApp } from "../state/store";

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

/** Audit #95: translated status label (unknown statuses fall through raw). */
function statusLabel(status: string): string {
  if (status === "ok") return t.history.statusOk;
  if (status === "error") return t.history.statusError;
  if (status === "cancelled") return t.history.statusCancelled;
  return status;
}

export default function HistoryPanel() {
  const state = useApp();
  const historyEnabled = state.settings.historyEnabled;
  const [rows, setRows] = useState<HistoryRecord[]>([]);
  const [search, setSearch] = useState("");
  const [connectionId, setConnectionId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  // Audit #89: single-row delete is two-step like clear-all — the first click
  // arms that one row (danger/armed), the second deletes it. Arming another
  // row moves the arm; any list refresh disarms.
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  // Re-query token: bump only when the user submits a search (Enter) or
  // changes the connection filter — typing never hits SQLite per keystroke.
  const [queryTick, setQueryTick] = useState(0);
  const mounted = useRef(true);
  // Audit #132: the copy result used to be dropped — on success the row's
  // copy button flashes ✓ ("Copied") for 1.5 s; the timer never leaks.
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  async function copyRowSql(r: HistoryRecord): Promise<void> {
    const ok = await copyText(r.sql);
    if (!ok) return;
    setCopiedId(r.id);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedId(null), 1500);
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const list = await historyList({
        connectionId: connectionId.trim() || null,
        search: search.trim() || null,
        limit: 500,
      });
      if (mounted.current) {
        setRows(list);
        setError(null);
        setConfirmDeleteId(null);
      }
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  }, [connectionId, search]);

  useEffect(() => {
    // Audit #161: async IPC refresh — every setState runs in an await
    // continuation (guarded by mounted.current); the effect is a legitimate
    // external-system sync keyed on the user's submit/refresh tick. The rule
    // flags the async call site conservatively.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [queryTick]); // eslint-disable-line react-hooks/exhaustive-deps

  const onDelete = useCallback(
    async (id: number) => {
      if (confirmDeleteId !== id) {
        setConfirmDeleteId(id);
        return;
      }
      setConfirmDeleteId(null);
      try {
        await historyDelete(id);
        setRows((r) => r.filter((row) => row.id !== id));
      } catch (e) {
        if (mounted.current) setError(errText(e));
      }
    },
    [confirmDeleteId],
  );

  const onClearAll = useCallback(async () => {
    try {
      await historyClear(null);
      setRows([]);
      setConfirmClear(false);
      setConfirmDeleteId(null);
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  }, []);

  /** Load the recorded SQL into a fresh editor tab on its connection.
   *  Fix #168: surface the tab exactly like the palette/menu/tab-strip entry
   *  points — select the record's connection (which also clears a tree node
   *  that would cover the tab strip) and re-create/activate the editor panel,
   *  so a rerun from this panel never opens into a workspace that renders it
   *  nowhere. A record whose connection was deleted keeps the current
   *  selection; its tab still exists on the dangling id. */
  const onRerun = useCallback(
    (rec: HistoryRecord) => {
      if (state.connections.some((c) => c.id === rec.connection_id)) {
        selectConnection(rec.connection_id);
      }
      const tab = newTab(rec.connection_id);
      setText(tab.id, rec.sql);
      dockActivateType("queryEditor");
    },
    [state.connections],
  );

  return (
    <div className="nv-history">
      <div className="nv-history-toolbar">
        <input
          type="search"
          aria-label={t.history.search}
          placeholder={t.history.search}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") setQueryTick((n) => n + 1);
          }}
        />
        <select
          aria-label={t.history.title}
          value={connectionId}
          onChange={(e) => {
            setConnectionId(e.target.value);
            setQueryTick((n) => n + 1);
          }}
        >
          <option value="">{t.history.allConnections}</option>
          {state.connections.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        {confirmClear ? (
          <span className="nv-history-confirm">
            <button type="button" className="nv-btn danger sm" onClick={() => void onClearAll()}>
              {t.history.clearConfirm}
            </button>
            <button type="button" className="nv-btn sm" onClick={() => setConfirmClear(false)}>
              {t.history.keep}
            </button>
          </span>
        ) : (
          <button type="button" className="nv-btn sm" onClick={() => setConfirmClear(true)}>
            {t.history.clearAll}
          </button>
        )}
      </div>
      {!historyEnabled && <p className="nv-hint nv-history-privacy">{t.history.privacyOff}</p>}
      {error !== null && <p className="nv-form-error">{error}</p>}
      <ul className="nv-history-list">
        {rows.map((r) => (
          <li key={r.id} className={`nv-history-row nv-history-${r.status}`}>
            <div className="nv-history-main" title={r.sql}>
              <span className="nv-history-sql">{r.sql}</span>
              <span className="nv-history-meta">
                {/* Audit #94: when the statement ran (history stores unix seconds). */}
                {fmtTimestamp(r.started_at * 1000)} · {r.database ?? ""} ·{" "}
                {fmtDuration(r.duration_ms)} ·{" "}
                {pluralCount(r.row_count, "row")} · {statusLabel(r.status)}
              </span>
            </div>
            <div className="nv-history-actions">
              <button
                type="button"
                className="nv-icon-btn"
                title={t.history.rerun}
                aria-label={t.history.rerun}
                onClick={() => onRerun(r)}
              >
                ⟳
              </button>
              <button
                type="button"
                className="nv-icon-btn"
                title={copiedId === r.id ? t.status.copied : t.history.copy}
                aria-label={copiedId === r.id ? t.status.copied : t.history.copy}
                onClick={() => void copyRowSql(r)}
              >
                {copiedId === r.id ? "✓" : "⧉"}
              </button>
              <button
                type="button"
                className={`nv-icon-btn${confirmDeleteId === r.id ? " danger armed" : ""}`}
                title={confirmDeleteId === r.id ? t.history.deleteConfirm : t.history.delete}
                aria-label={
                  confirmDeleteId === r.id ? t.history.deleteConfirm : t.history.delete
                }
                onClick={() => void onDelete(r.id)}
              >
                ✕
              </button>
            </div>
          </li>
        ))}
        {rows.length === 0 && <li className="nv-muted nv-history-empty">{t.history.empty}</li>}
      </ul>
    </div>
  );
}
