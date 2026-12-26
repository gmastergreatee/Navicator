/**
 * Sidebar: the connection list, shown in every built-in mode (connecting
 * must never depend on the active mode). Custom modes may hide it via
 * `layout.sidebar`. Selection drives the workspace; per-row actions are
 * test / edit / delete (delete asks for confirmation inline — no modal
 * storms).
 */

import { useMemo, useState, type MouseEvent } from "react";
import { en as t } from "../i18n/en";
import {
  deleteConnection,
  openManager,
  refreshConnection,
  reorderConnections,
  selectConnection,
  testConnection,
  useApp,
} from "../state/store";
import { withShortcut } from "../util/platform";
import ContextMenu from "./ContextMenu";
import { moveId } from "./connectionOrder";
import { Icon } from "./icons";
import Tree from "./Tree";

/** Fix #12: an open right-click context menu on a connection row. */
interface ConnCtx {
  x: number;
  y: number;
  id: string;
}

/** Audit #135: the error-text coercion shared by the app's inline errors. */
function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

export default function Sidebar() {
  const state = useApp();
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  // Fix #12: right-click context menu state (one row at a time).
  const [ctx, setCtx] = useState<ConnCtx | null>(null);
  // GUI fix #40: HTML5 drag reorder of the connection rows.
  const [dragId, setDragId] = useState<string | null>(null);
  // Fix #58: quick filter box — narrows the visible rows by name (case-
  // insensitive substring); the drag/drop machinery keeps working on the
  // filtered list because rows key on connection id, not position.
  const [filter, setFilter] = useState("");
  // Audit #135: a failed delete keeps its row and shows the error below it.
  const [deleteError, setDeleteError] = useState<{ id: string; msg: string } | null>(null);
  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (q === "") return state.connections;
    return state.connections.filter((c) => c.name.toLowerCase().includes(q));
  }, [filter, state.connections]);

  function applyDrag(targetId: string): void {
    const source = dragId;
    setDragId(null);
    if (source === null || source === targetId) return;
    commitMove(source, targetId);
  }

  /** Persist one reorder step; failure reverts inside the store action. */
  function commitMove(sourceId: string, targetId: string | null): void {
    const current = state.connections.map((c) => c.id);
    const next = moveId(current, sourceId, targetId);
    if (next.join("\u0000") === current.join("\u0000")) return;
    // Failures revert inside the store action (testResults stay untouched).
    void reorderConnections(next).catch(() => undefined);
  }

  // Fix #73: keyboard alternative to drag reorder — Alt+ArrowUp/Down moves
  // the row the event was fired on one position in the FULL list (the filter
  // only narrows what is visible; positions always refer to the real order).
  // At the first/last row, or with a single connection, it is a no-op.
  // (moveId inserts BEFORE the target: an up-move targets the previous row,
  // a down-move targets the row two below — or appends when at the bottom.)
  const moveBy = (id: string, delta: number): void => {
    const ids = state.connections.map((c) => c.id);
    const idx = ids.indexOf(id);
    if (idx === -1) return;
    if (delta < 0 && idx === 0) return;
    if (delta > 0 && idx === ids.length - 1) return;
    const target = delta > 0 ? (ids[idx + 2] ?? null) : ids[idx - 1];
    commitMove(id, target);
  };

  const openCtx = (e: MouseEvent<HTMLLIElement>): void => {
    const id = (e.currentTarget as HTMLLIElement).dataset.connId;
    if (id === undefined) return;
    e.preventDefault();
    selectConnection(id);
    setCtx({ x: e.clientX, y: e.clientY, id });
  };

  async function runTest(id: string) {
    setBusyId(id);
    try {
      await testConnection(id);
    } catch {
      // Failure is recorded in testResults and rendered below the row.
    } finally {
      setBusyId(null);
    }
  }

  async function runDelete(id: string) {
    // Audit #135: delete failures used to be swallowed silently — the error
    // now renders under the row (same visual as a failed test) and clears
    // on the next delete attempt.
    setDeleteError(null);
    try {
      await deleteConnection(id);
    } catch (e) {
      setDeleteError({ id, msg: errText(e) });
    }
    setConfirmingId(null);
  }

  return (
    <div className="nv-sidebar-inner">
      <div className="nv-sidebar-head">
        <span className="nv-sidebar-title">{t.connections.title}</span>
        <button
          className="nv-icon-btn"
          onClick={() => openManager(null)}
          title={t.connections.add}
          aria-label={t.connections.add}
        >
          <Icon name="plus" />
        </button>
      </div>

      {state.connections.length === 0 && (
        <p className="nv-sidebar-empty">{withShortcut(t.connections.empty)}</p>
      )}

      {state.connections.length > 0 && (
        <input
          className="nv-conn-filter"
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={t.connections.filter}
          aria-label={t.connections.filter}
        />
      )}

      {filter.trim() !== "" && visible.length === 0 && (
        <p className="nv-sidebar-empty">{t.connections.noMatches}</p>
      )}

      <ul className={dragId !== null ? "nv-conn-list nv-dragging" : "nv-conn-list"}>
        {visible.map((c) => {
          const selectedRow = c.id === state.selectedConnectionId;
          const result = state.testResults[c.id];
          return (
            <li
              key={c.id}
              data-conn-id={c.id}
              className={
                (selectedRow ? "nv-conn-row selected" : "nv-conn-row") +
                (dragId === c.id ? " dragging" : "")
              }
              draggable
              onDragStart={(e) => {
                if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                setDragId(c.id);
              }}
              onDragOver={(e) => {
                if (dragId !== null) {
                  e.preventDefault();
                  if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                }
              }}
              onDrop={(e) => {
                if (dragId === null) return;
                e.preventDefault();
                applyDrag(c.id);
              }}
              onDragEnd={() => setDragId(null)}
              onContextMenu={openCtx}
              onKeyDown={(e) => {
                if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
                e.preventDefault();
                moveBy(c.id, e.key === "ArrowUp" ? -1 : 1);
              }}
            >
              <button
                className="nv-conn-main"
                onClick={() => selectConnection(c.id)}
                title={c.note ?? undefined}
              >
                <span className="nv-conn-dot" style={{ background: c.color ?? "var(--nv-text-faint)" }} />
                <span className="nv-conn-text">
                  <span className="nv-conn-name">{c.name}</span>
                  <span className="nv-conn-sub">
                    {c.host ?? ""}
                    {c.database ? ` / ${c.database}` : ""}
                  </span>
                </span>
              </button>

              <div className="nv-conn-actions">
                <button
                  className="nv-icon-btn"
                  onClick={() => void refreshConnection(c.id)}
                  title={t.tree.refreshConnection}
                  aria-label={t.tree.refreshConnection}
                >
                  <Icon name="refresh" />
                </button>
                <button
                  className="nv-icon-btn"
                  onClick={() => void runTest(c.id)}
                  disabled={busyId === c.id}
                  title={t.connections.test}
                  aria-label={t.connections.test}
                >
                  <Icon name={busyId === c.id ? "layers" : "play"} />
                </button>
                <button
                  className="nv-icon-btn"
                  onClick={() => openManager(c.id)}
                  title={t.connections.edit}
                  aria-label={t.connections.edit}
                >
                  <Icon name="pencil" />
                </button>
                <button
                  className="nv-icon-btn danger"
                  onClick={() => setConfirmingId(confirmingId === c.id ? null : c.id)}
                  title={t.connections.delete}
                  aria-label={t.connections.delete}
                >
                  <Icon name="trash" />
                </button>
              </div>

              {typeof result === "object" && (
                <div className="nv-conn-result ok">
                  <Icon name="check" size={12} /> {result.server_version.split("\n")[0]} ·{" "}
                  {result.latency_ms}ms
                </div>
              )}
              {typeof result === "string" && (
                <div className="nv-conn-result err">
                  <Icon name="alert" size={12} /> {result}
                </div>
              )}

              {confirmingId === c.id && (
                <div className="nv-confirm">
                  <span>{t.connections.deleteConfirm}</span>
                  <div className="nv-confirm-actions">
                    <button className="nv-btn danger sm" onClick={() => void runDelete(c.id)}>
                      {t.connections.delete}
                    </button>
                    <button className="nv-btn sm" onClick={() => setConfirmingId(null)}>
                      {t.settings.close}
                    </button>
                  </div>
                </div>
              )}

              {deleteError !== null && deleteError.id === c.id && (
                <div className="nv-conn-result err">
                  <Icon name="alert" size={12} /> {deleteError.msg}
                </div>
              )}

              {/* M2: the schema tree renders under the SELECTED connection
                  row only (one tree at a time; selection drives everything).
                  Selecting a connection auto-opens the pooled session and
                  loads the root (store.selectConnection -> bootstrap). */}
              {selectedRow && <Tree connId={c.id} />}
            </li>
          );
        })}
      </ul>
      {ctx !== null && (
        // Fix #12/#22: shared clamped menu shell (scrim + Escape + edge clamp).
        <ContextMenu x={ctx.x} y={ctx.y} onClose={() => setCtx(null)}>
            <button
              type="button"
              className="nv-ctx-item"
              role="menuitem"
              onClick={() => {
                setCtx(null);
                selectConnection(ctx.id);
              }}
            >
              {t.connections.connect}
            </button>
            <button
              type="button"
              className="nv-ctx-item"
              role="menuitem"
              onClick={() => {
                setCtx(null);
                void refreshConnection(ctx.id);
              }}
            >
              {t.tree.refreshConnection}
            </button>
            <button
              type="button"
              className="nv-ctx-item"
              role="menuitem"
              disabled={busyId === ctx.id}
              onClick={() => {
                setCtx(null);
                void runTest(ctx.id);
              }}
            >
              {busyId === ctx.id ? t.connections.testing : t.connections.test}
            </button>
            <button
              type="button"
              className="nv-ctx-item"
              role="menuitem"
              onClick={() => {
                setCtx(null);
                openManager(ctx.id);
              }}
            >
              {t.connections.edit}
            </button>
            <button
              type="button"
              className="nv-ctx-item"
              role="menuitem"
              onClick={() => {
                setCtx(null);
                setConfirmingId(ctx.id);
              }}
            >
              {t.connections.delete}
            </button>
        </ContextMenu>
      )}
    </div>
  );
}
