/**
 * Sidebar: the connection list, shown in every built-in mode (connecting
 * must never depend on the active mode). Custom modes may hide it via
 * `layout.sidebar`. Selection drives the workspace; per-row actions are
 * test / edit / delete (delete asks for confirmation inline — no modal
 * storms). R3.1 (#21): connections render under collapsible server-group
 * sections (plus an "Ungrouped" section); dragging a row onto a group
 * header (or onto a row inside another group) assigns it to that group.
 */

import { useMemo, useRef, useState, type MouseEvent, type ReactElement } from "react";
import { en as t } from "../i18n/en";
import {
  assignConnection,
  batchConnectGroup,
  deleteConnection,
  openManager,
  refreshConnection,
  reorderConnections,
  selectConnection,
  testConnection,
  useApp,
} from "../state/store";
import type { ConnectionSummary } from "../api";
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
  // R3.1 (#21): collapsed server-group sections (session-only state — the
  // roadmap keeps collapse state out of the persisted config).
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(new Set());
  // Audit #140: roving focus for the connection list — arrow keys move
  // focus between rows (same pattern as Tree.tsx). The selected row (or the
  // first row when nothing selected) owns tabIndex 0 so Tab lands here and
  // the list is never left with zero tabbable rows.
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const focusRow = (id: string): void => {
    rowRefs.current.get(id)?.focus();
  };
  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (q === "") return state.connections;
    return state.connections.filter((c) => c.name.toLowerCase().includes(q));
  }, [filter, state.connections]);

  // R3.1 (#21): group sections. With no groups defined the list renders flat
  // (exactly as before this feature); otherwise each group gets a header with
  // its member count and a batch-connect button, and the leftovers render
  // under "Ungrouped". A member whose group_id no longer exists (deleted
  // group, stale reload) falls back to the Ungrouped section.
  const sections = useMemo(() => {
    if (state.groups.length === 0) return null;
    const members = new Map<string, ConnectionSummary[]>();
    for (const g of state.groups) members.set(g.id, []);
    const ungrouped: ConnectionSummary[] = [];
    for (const c of visible) {
      const list = c.group_id !== null ? members.get(c.group_id) : undefined;
      if (list !== undefined) list.push(c);
      else ungrouped.push(c);
    }
    return {
      groups: state.groups.map((group) => ({ group, members: members.get(group.id) ?? [] })),
      ungrouped,
    };
  }, [state.groups, visible]);

  function applyDrag(targetId: string): void {
    const source = dragId;
    setDragId(null);
    if (source === null || source === targetId) return;
    commitMove(source, targetId);
    // R3.1 (#21): dropping a row onto a row inside another group also moves
    // the dragged connection into that group (assignConnection is a no-op
    // when it already sits there).
    const sourceConn = state.connections.find((c) => c.id === source);
    const targetConn = state.connections.find((c) => c.id === targetId);
    if (
      sourceConn !== undefined &&
      targetConn !== undefined &&
      sourceConn.group_id !== targetConn.group_id
    ) {
      void assignConnection(source, targetConn.group_id).catch(() => undefined);
    }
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

  /** R3.1 (#21): assign a dragged connection to a group (header drops). */
  const assignToGroup = (id: string, groupId: string | null): void => {
    void assignConnection(id, groupId).catch(() => undefined);
  };

  /** R3.1 (#21): toggle a group section's collapsed state. */
  const toggleGroup = (id: string): void => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // R3.1 (#21): the connection row, shared by the flat list and the group
  // sections (identical markup/behaviour — sections only add headers).
  const renderRow = (c: ConnectionSummary): ReactElement => {
    const selectedRow = c.id === state.selectedConnectionId;
    const result = state.testResults[c.id];
    // Audit #140: roving tabIndex — the selected row owns it; when
    // nothing selected (or the selection is filtered out) the first
    // visible row does.
    const rovingRow =
      state.selectedConnectionId !== null &&
      visible.some((v) => v.id === state.selectedConnectionId)
        ? state.selectedConnectionId
        : (visible[0]?.id ?? null);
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
          if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
            e.preventDefault();
            moveBy(c.id, e.key === "ArrowUp" ? -1 : 1);
            return;
          }
          // Audit #140: plain arrows move focus between rows; at the
          // ends of the VISIBLE list it is a no-op (the filter narrows
          // what arrows walk through).
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const idx = visible.indexOf(c);
            const next = e.key === "ArrowDown" ? visible[idx + 1] : visible[idx - 1];
            if (next !== undefined) focusRow(next.id);
          }
        }}
      >
        <button
          ref={(el) => {
            if (el) rowRefs.current.set(c.id, el);
            else rowRefs.current.delete(c.id);
          }}
          className="nv-conn-main"
          tabIndex={rovingRow === c.id ? 0 : -1}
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
  };

  // R3.1 (#21): the context menu targets the row it was opened on.
  const ctxConn =
    ctx !== null ? state.connections.find((c) => c.id === ctx.id) : undefined;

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

      {sections !== null ? (
        <ul className={dragId !== null ? "nv-conn-list nv-dragging" : "nv-conn-list"}>
          {sections.groups.map(({ group, members }) => {
            const collapsed = collapsedGroups.has(group.id);
            return (
              <li key={group.id} className="nv-group-section" data-group-id={group.id}>
                <div
                  className="nv-group-head"
                  onDragOver={(e) => {
                    if (dragId !== null) {
                      e.preventDefault();
                      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                    }
                  }}
                  onDrop={(e) => {
                    if (dragId === null) return;
                    e.preventDefault();
                    assignToGroup(dragId, group.id);
                    setDragId(null);
                  }}
                >
                  <button
                    className="nv-icon-btn"
                    aria-expanded={!collapsed}
                    title={collapsed ? t.tree.expand : t.tree.collapse}
                    aria-label={collapsed ? t.tree.expand : t.tree.collapse}
                    onClick={() => toggleGroup(group.id)}
                  >
                    <Icon name={collapsed ? "chevronRight" : "minus"} size={12} />
                  </button>
                  <Icon name="folder" size={14} />
                  <span className="nv-group-name">{group.name}</span>
                  <span className="nv-group-count">{members.length}</span>
                  <button
                    className="nv-icon-btn nv-group-batch"
                    disabled={state.busy || members.length === 0}
                    title={t.connections.batchConnect}
                    aria-label={t.connections.batchConnect}
                    onClick={() => {
                      void batchConnectGroup(group.id).catch(() => undefined);
                    }}
                  >
                    <Icon name="play" size={12} />
                  </button>
                </div>
                {!collapsed && (
                  <ul className="nv-conn-list nv-conn-list-group">
                    {members.map(renderRow)}
                  </ul>
                )}
              </li>
            );
          })}
          {sections.ungrouped.length > 0 && (
            <li className="nv-group-section" data-group-id="">
              <div
                className="nv-group-head"
                onDragOver={(e) => {
                  if (dragId !== null) {
                    e.preventDefault();
                    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                  }
                }}
                onDrop={(e) => {
                  if (dragId === null) return;
                  e.preventDefault();
                  assignToGroup(dragId, null);
                  setDragId(null);
                }}
              >
                <Icon name="folder" size={14} />
                <span className="nv-group-name">{t.connections.ungrouped}</span>
                <span className="nv-group-count">{sections.ungrouped.length}</span>
              </div>
              <ul className="nv-conn-list nv-conn-list-group">
                {sections.ungrouped.map(renderRow)}
              </ul>
            </li>
          )}
        </ul>
      ) : (
        <ul className={dragId !== null ? "nv-conn-list nv-dragging" : "nv-conn-list"}>
          {visible.map(renderRow)}
        </ul>
      )}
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
            {/* R3.1 (#21): flat "move to group" items (ContextMenu is a flat
                button shell); the current group is omitted, and a grouped
                connection also gets "No group" to leave its group. */}
            {state.groups
              .filter((g) => g.id !== ctxConn?.group_id)
              .map((g) => (
                <button
                  key={g.id}
                  type="button"
                  className="nv-ctx-item"
                  role="menuitem"
                  onClick={() => {
                    setCtx(null);
                    assignToGroup(ctx.id, g.id);
                  }}
                >
                  {t.connections.moveToGroup(g.name)}
                </button>
              ))}
            {ctxConn !== undefined && ctxConn.group_id !== null && (
              <button
                type="button"
                className="nv-ctx-item"
                role="menuitem"
                onClick={() => {
                  setCtx(null);
                  assignToGroup(ctx.id, null);
                }}
              >
                {t.connections.noGroupItem}
              </button>
            )}
        </ContextMenu>
      )}
    </div>
  );
}
