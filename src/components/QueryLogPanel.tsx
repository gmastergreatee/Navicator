// @vitest-environment jsdom
/**
 * Query Log panel (M8 Stage C).
 *
 * Lists the process-wide query log — EVERY statement this app has sent
 * this session (editor runs, grid open/save, and internal browse/DDL/completion
 * traffic) — newest first, with size-capped result snapshots. The backend owns
 * filtering (category, search) and the ring-buffer cap; this component
 * re-queries when a search is submitted (Enter), a filter changes, or the
 * user hits refresh. Typing alone does not hit the log.
 *
 * Per-row actions:
 * - re-run → a NEW unsaved editor tab on that entry's connection with the
 *   statement loaded (same flow as the history panel's re-run: select the
 *   connection, surface the editor panel — fix #168);
 * - copy → statement text to the clipboard;
 * - clear all → two-step inline confirm (no browser dialog inside Tauri).
 *
 * Toolbar export (fix #29): saves the currently visible rows as RFC4180 CSV
 * through the native Save dialog + backend write path — the same plumbing as
 * File > Save file, so it works on Windows and Linux alike.
 *
 * The connection filter is client-side: the wire command filters category and
 * search only, and the entry count is capped, so narrowing here never misses
 * entries the server would have returned.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { en as t } from "../i18n/en";
import { pluralCount } from "../i18n/plural";
import { queryLogClear, queryLogList, writeTextFile } from "../api";
import type { QueryLogEntry } from "../api";
import { copyText } from "../util/clipboard";
import { rowToCsv } from "../util/rowCopy";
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

/** Cell value for display: null renders as SQL NULL. */
function cellText(v: string | number | null): string {
  return v === null ? "NULL" : String(v);
}

/** Audit #78: translated status label (unknown statuses fall through raw). */
function statusLabel(status: string): string {
  if (status === "ok") return t.queryLog.statusOk;
  if (status === "error") return t.queryLog.statusError;
  if (status === "cancelled") return t.queryLog.statusCancelled;
  return status;
}

export default function QueryLogPanel() {
  const state = useApp();
  const [rows, setRows] = useState<QueryLogEntry[]>([]);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("");
  const [connectionId, setConnectionId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  // Fix #29: export state — the native Save dialog result and the post-export
  // notice ("Exported N entries."). A failed write lands in `error`.
  const [exporting, setExporting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // Re-query token: bump only when the user submits a search (Enter), changes
  // a filter, or asks for a refresh — typing never hits the log per keystroke.
  const [queryTick, setQueryTick] = useState(0);
  const mounted = useRef(true);
  // Audit #132: the copy result used to be dropped — on success the row's
  // copy button flashes ✓ ("Copied") for 1.5 s; the timer never leaks.
  const [copiedSeq, setCopiedSeq] = useState<number | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  async function copyRowSql(r: QueryLogEntry): Promise<void> {
    const ok = await copyText(r.sql);
    if (!ok) return;
    setCopiedSeq(r.seq);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedSeq(null), 1500);
  }

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const list = await queryLogList({
        category: category.trim() || null,
        search: search.trim() || null,
        limit: 200,
      });
      if (mounted.current) {
        setRows(list);
        setError(null);
      }
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  }, [category, search]);

  useEffect(() => {
    // Audit #162: async IPC refresh — every setState runs in an await
    // continuation (guarded by mounted.current); the effect is a legitimate
    // external-system sync keyed on the user's submit/refresh tick. The rule
    // flags the async call site conservatively.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void refresh();
  }, [queryTick]); // eslint-disable-line react-hooks/exhaustive-deps

  // Client-side connection narrowing (the wire command has no such filter).
  const visible = connectionId ? rows.filter((r) => r.connection_id === connectionId) : rows;

  const onClear = useCallback(async () => {
    try {
      await queryLogClear();
      setRows([]);
      setConfirmClear(false);
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  }, []);

  /** Load the statement into a fresh editor tab on its connection.
   *  Fix #168: select the entry's connection and surface the editor panel —
   *  identical to the history panel's rerun and the palette/menu entry
   *  points, so the tab is never opened into a workspace that renders it
   *  nowhere. A deleted connection keeps the current selection. */
  const onRerun = useCallback(
    (entry: QueryLogEntry) => {
      if (state.connections.some((c) => c.id === entry.connection_id)) {
        selectConnection(entry.connection_id);
      }
      const tab = newTab(entry.connection_id);
      setText(tab.id, entry.sql);
      dockActivateType("queryEditor");
    },
    [state.connections],
  );

  /** Fix #29: save the visible rows as CSV via the native Save dialog. */
  const onExport = useCallback(async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const path = await save({
        defaultPath: "query-log.csv",
        filters: [{ name: "CSV", extensions: ["csv"] }],
      });
      if (path === null) return; // dialog cancelled — nothing written
      const header = ["seq", "category", "connection_id", "database", "status", "duration_ms", "sql"];
      const csv = [
        header.join(","),
        ...visible.map((r) =>
          rowToCsv([r.seq, r.category, r.connection_id, r.database, r.status, r.duration_ms, r.sql]),
        ),
      ].join("\r\n");
      await writeTextFile(path, `${csv}\r\n`);
      setNotice(t.queryLog.exportDone(visible.length));
      setError(null);
    } catch (e) {
      if (mounted.current) setError(errText(e));
    } finally {
      if (mounted.current) setExporting(false);
    }
  }, [visible, exporting]);

  return (
    <div className="nv-querylog">
      <div className="nv-querylog-toolbar">
        <input
          type="search"
          aria-label={t.queryLog.search}
          placeholder={t.queryLog.search}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") setQueryTick((n) => n + 1);
          }}
        />
        <select
          aria-label={t.queryLog.allCategories}
          value={category}
          onChange={(e) => {
            setCategory(e.target.value);
            setQueryTick((n) => n + 1);
          }}
        >
          <option value="">{t.queryLog.allCategories}</option>
          <option value="editor">{t.queryLog.catEditor}</option>
          <option value="grid">{t.queryLog.catGrid}</option>
          <option value="internal">{t.queryLog.catInternal}</option>
        </select>
        <select
          aria-label={t.queryLog.allConnections}
          value={connectionId}
          onChange={(e) => setConnectionId(e.target.value)}
        >
          <option value="">{t.queryLog.allConnections}</option>
          {state.connections.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="nv-btn sm"
          title={t.queryLog.refresh}
          aria-label={t.queryLog.refresh}
          onClick={() => setQueryTick((n) => n + 1)}
        >
          ⟳
        </button>
        <button
          type="button"
          className="nv-btn sm"
          disabled={exporting}
          onClick={() => void onExport()}
        >
          {t.queryLog.export}
        </button>
        {confirmClear ? (
          <span className="nv-querylog-confirm">
            <button type="button" className="nv-btn danger sm" onClick={() => void onClear()}>
              {t.queryLog.clearConfirm}
            </button>
            <button type="button" className="nv-btn sm" onClick={() => setConfirmClear(false)}>
              {t.queryLog.keep}
            </button>
          </span>
        ) : (
          <button type="button" className="nv-btn sm" onClick={() => setConfirmClear(true)}>
            {t.queryLog.clear}
          </button>
        )}
      </div>
      <p className="nv-hint nv-querylog-memory">{t.queryLog.persistedNote}</p>
      {notice !== null && <p className="nv-hint nv-querylog-notice">{notice}</p>}
      {error !== null && <p className="nv-form-error">{error}</p>}
      <ul className="nv-querylog-list">
        {visible.map((r) => (
          <li key={r.seq} className={`nv-querylog-row nv-querylog-${r.status}`}>
            <div className="nv-querylog-main">
              <span className="nv-history-sql" title={r.sql}>
                {r.sql}
              </span>
              <span className="nv-history-meta">
                {/* Audit #94: when the statement ran (query log records at_ms). */}
                {fmtTimestamp(r.at_ms)} ·{" "}
                <span className={`nv-querylog-cat nv-querylog-cat-${r.category}`}>{r.category}</span>
                {r.database ? ` ${r.database}` : ""} · {fmtDuration(r.duration_ms)} ·{" "}
                {r.snapshot ? pluralCount(r.snapshot.total_rows, "row") : statusLabel(r.status)}
                {r.error ? ` · ${r.error}` : ""}
              </span>
            </div>
            <div className="nv-querylog-actions">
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
                title={copiedSeq === r.seq ? t.status.copied : t.history.copy}
                aria-label={copiedSeq === r.seq ? t.status.copied : t.history.copy}
                onClick={() => void copyRowSql(r)}
              >
                {copiedSeq === r.seq ? "✓" : "⧉"}
              </button>
            </div>
            {r.snapshot !== null && (
              <details className="nv-querylog-snapshot">
                <summary>
                  {t.queryLog.snapshot}
                  {r.snapshot.truncated ? ` (${t.queryLog.truncated})` : ""}
                </summary>
                <table className="nv-querylog-table">
                  <thead>
                    <tr>
                      {r.snapshot.columns.map((c) => (
                        <th key={c.name}>{c.name}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {r.snapshot.rows.map((row, i) => (
                      <tr key={i}>
                        {row.map((v, j) => (
                          <td key={j}>{cellText(v)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {r.snapshot.total_rows > r.snapshot.rows.length && (
                  <p className="nv-muted">
                    {t.queryLog.snapshotShown(r.snapshot.total_rows, r.snapshot.rows.length)}
                  </p>
                )}
              </details>
            )}
          </li>
        ))}
        {visible.length === 0 && <li className="nv-muted nv-querylog-empty">{t.queryLog.empty}</li>}
      </ul>
    </div>
  );
}
