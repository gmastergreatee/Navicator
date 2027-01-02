/**
 * Multi-server query dialog (R3.4 #24): a checkbox list of saved connections —
 * the current one pre-checked — plus Run/Cancel. Run is disabled with zero
 * selections. Esc and overlay-click cancel, matching the app's other modals.
 */

import { useState } from "react";
import type { ConnectionSummary } from "../api";
import { en as t } from "../i18n/en";

export interface MultiServerDialogProps {
  connections: ConnectionSummary[];
  /** The connection whose editor tab supplied the script; pre-checked. */
  currentConnectionId: string;
  onCancel: () => void;
  onRun: (ids: string[]) => void;
}

export default function MultiServerDialog({
  connections,
  currentConnectionId,
  onCancel,
  onRun,
}: MultiServerDialogProps) {
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set([currentConnectionId]),
  );

  const toggle = (id: string): void => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  return (
    <div
      className="nv-overlay nv-modal-overlay"
      role="dialog"
      aria-modal="true"
      aria-label={t.editor.multiServerTitle}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onCancel();
        }
      }}
    >
      <div className="nv-modal-card nv-multi-card">
        <h3>{t.editor.multiServerTitle}</h3>
        <p className="nv-multi-hint">{t.editor.multiServerHint}</p>
        <ul className="nv-multi-list">
          {connections.map((c) => (
            <li key={c.id}>
              <label className="nv-multi-row">
                <input
                  type="checkbox"
                  checked={selected.has(c.id)}
                  onChange={() => toggle(c.id)}
                  aria-label={c.name}
                />
                <span className="nv-multi-name">{c.name}</span>
                <span className="nv-multi-engine">{c.engine}</span>
              </label>
            </li>
          ))}
        </ul>
        <div className="nv-multi-actions">
          <button
            type="button"
            className="nv-btn primary"
            disabled={selected.size === 0}
            onClick={() => onRun([...selected])}
          >
            {t.editor.multiServerRun}
          </button>
          <button type="button" className="nv-btn" onClick={onCancel}>
            {t.editor.multiServerCancel}
          </button>
        </div>
      </div>
    </div>
  );
}