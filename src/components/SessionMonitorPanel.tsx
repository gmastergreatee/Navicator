// @vitest-environment jsdom
/**
 * Active session monitor panel (roadmap R2.8, issue #18).
 *
 * Server-wide sp_whoisactive-style list: every user session with its request
 * metrics (blocker, wait type/time, CPU, reads, writes) from
 * `sys.dm_exec_sessions` LEFT JOIN `sys.dm_exec_requests` — sleeping sessions
 * included (request metrics null). Per-row Kill runs `KILL <id>`; the backend
 * owns the SQL shape (src-tauri/src/sessions.rs).
 *
 * No database picker: the DMVs are server-scoped. The filter input narrows the
 * loaded rows client-side (login/host/program/database/status/session id/wait
 * type, case-insensitive) and the "Blocked only" toggle keeps only sessions
 * with a blocker — same filters as the backend helpers.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import * as api from "../api";
import type { SessionRow } from "../api";
import { en as t } from "../i18n/en";

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests) — mirror src-tauri sessions.rs filters
// ---------------------------------------------------------------------------

/** Case-insensitive substring filter across identity-ish columns. Empty
 *  query keeps all rows. */
export function filterRows(rows: SessionRow[], query: string): SessionRow[] {
  const q = query.trim().toLowerCase();
  if (q === "") return rows;
  return rows.filter((r) =>
    r.login_name.toLowerCase().includes(q) ||
    r.host_name.toLowerCase().includes(q) ||
    r.program_name.toLowerCase().includes(q) ||
    r.database.toLowerCase().includes(q) ||
    r.status.toLowerCase().includes(q) ||
    String(r.session_id).includes(q) ||
    (r.wait_type ?? "").toLowerCase().includes(q),
  );
}

/** Keep only sessions that are actually blocked (a blocker is set). */
export function blockedOnly(rows: SessionRow[]): SessionRow[] {
  return rows.filter((r) => r.blocker !== null);
}

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

function fmt(n: number | null): string {
  return n === null ? "—" : n.toLocaleString("en-US");
}

// ---------------------------------------------------------------------------

export interface SessionMonitorPanelProps {
  /** Connection whose session serves the DMV reads. */
  connId: string;
}

export default function SessionMonitorPanel({ connId }: SessionMonitorPanelProps) {
  const [rows, setRows] = useState<SessionRow[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [blocked, setBlocked] = useState(false);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  // Audit #125 discipline: a slow stale response (user hit refresh twice)
  // must never overwrite a newer load.
  const genRef = useRef(0);

  const load = useCallback(async () => {
    const gen = ++genRef.current;
    setLoading(true);
    setError(null);
    try {
      const list = await api.sessionsList(connId);
      if (gen !== genRef.current) return;
      setRows(list);
    } catch (e) {
      if (gen !== genRef.current) return;
      setError(errText(e));
    } finally {
      if (gen === genRef.current && mounted.current) setLoading(false);
    }
  }, [connId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const kill = async (r: SessionRow) => {
    // KILL is destructive — confirm first (delete-connection convention).
    if (!window.confirm(`${t.sessions.kill} ${r.session_id}?`)) return;
    try {
      await api.sessionsKill(connId, r.session_id);
      await load();
    } catch (e) {
      if (mounted.current) setError(errText(e));
    }
  };

  const visible =
    rows === null ? null : blocked ? blockedOnly(filterRows(rows, filter)) : filterRows(rows, filter);

  return (
    <div className="nv-st" data-testid="session-monitor-panel">
      <div className="nv-st-bar">
        <input
          type="search"
          aria-label={t.sessions.filter}
          placeholder={t.sessions.filterPlaceholder}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <label className="nv-st-check">
          <input
            type="checkbox"
            checked={blocked}
            onChange={(e) => setBlocked(e.target.checked)}
          />
          {t.sessions.blockingOnly}
        </label>
        <button type="button" className="nv-st-btn" onClick={() => void load()}>
          {t.sessions.refresh}
        </button>
      </div>
      {error !== null && <div className="nv-st-error">{error}</div>}
      {loading && <div className="nv-st-loading">{t.tree.loading}</div>}

      {visible !== null && visible.length > 0 ? (
        <table className="nv-st-table">
          <thead>
            <tr>
              <th>{t.sessions.session}</th>
              <th>{t.sessions.login}</th>
              <th>{t.sessions.host}</th>
              <th>{t.sessions.program}</th>
              <th>{t.sessions.database}</th>
              <th>{t.sessions.status}</th>
              <th>{t.sessions.blocker}</th>
              <th>{t.sessions.wait}</th>
              <th>{t.sessions.cpu}</th>
              <th>{t.sessions.reads}</th>
              <th>{t.sessions.writes}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {visible.map((r) => (
              <tr key={r.session_id}>
                <td>{r.session_id}</td>
                <td>{r.login_name}</td>
                <td>{r.host_name}</td>
                <td>{r.program_name}</td>
                <td>{r.database}</td>
                <td>{r.status}</td>
                <td>{r.blocker ?? "—"}</td>
                <td title={r.wait_type !== null && r.wait_time_ms !== null ? `${r.wait_type} (${fmt(r.wait_time_ms)} ms)` : r.wait_type ?? ""}>
                  {r.wait_type ?? "—"}
                </td>
                <td>{fmt(r.cpu_ms)}</td>
                <td>{fmt(r.logical_reads)}</td>
                <td>{fmt(r.writes)}</td>
                <td className="nv-st-actions">
                  <button type="button" className="nv-st-btn" onClick={() => void kill(r)}>
                    {t.sessions.kill}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <div className="nv-st-empty">{t.sessions.noSessions}</div>
      )}
    </div>
  );
}
