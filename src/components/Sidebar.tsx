/**
 * Sidebar: the connection list, shown in every built-in mode (connecting
 * must never depend on the active mode). Custom modes may hide it via
 * `layout.sidebar`. Selection drives the workspace; per-row actions are
 * test / edit / delete (delete asks for confirmation inline — no modal
 * storms).
 */

import { useState } from "react";
import { en as t } from "../i18n/en";
import {
  deleteConnection,
  openManager,
  refreshConnection,
  selectConnection,
  testConnection,
  useApp,
} from "../state/store";
import { withShortcut } from "../util/platform";
import { Icon } from "./icons";
import Tree from "./Tree";

export default function Sidebar() {
  const state = useApp();
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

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
    try {
      await deleteConnection(id);
    } catch {
      // Keep the row; the error surfaces via the store on next load.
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

      <ul className="nv-conn-list">
        {state.connections.map((c) => {
          const selectedRow = c.id === state.selectedConnectionId;
          const result = state.testResults[c.id];
          return (
            <li key={c.id} className={selectedRow ? "nv-conn-row selected" : "nv-conn-row"}>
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

              {/* M2: the schema tree renders under the SELECTED connection
                  row only (one tree at a time; selection drives everything).
                  Selecting a connection auto-opens the pooled session and
                  loads the root (store.selectConnection -> bootstrap). */}
              {selectedRow && <Tree connId={c.id} />}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
