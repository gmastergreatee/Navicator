/**
 * Workspace view for a selected connection (M1 scope): identity, stored
 * metadata, and the test/reconnect action. Live sessions, the object tree
 * and the SQL editor arrive in M2/M3 — this panel is deliberately honest
 * about what exists.
 */

import { useState } from "react";
import type { ConnectionSummary } from "../api";
import { en as t } from "../i18n/en";
import { openManager, testConnection, useApp } from "../state/store";
import { Icon } from "./icons";

export default function ConnectionDetail({ connection }: { connection: ConnectionSummary }) {
  const [busy, setBusy] = useState(false);
  const { testResults } = useApp();
  const result = testResults[connection.id];

  async function runTest() {
    setBusy(true);
    try {
      await testConnection(connection.id);
    } catch {
      // Result text is stored in the global store and rendered below.
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="nv-detail">
      <div className="nv-detail-head">
        <span
          className="nv-conn-dot lg"
          style={{ background: connection.color ?? "var(--nv-text-faint)" }}
        />
        <h2>{connection.name}</h2>
        <button
          className="nv-icon-btn"
          onClick={() => openManager(connection.id)}
          title={t.connections.edit}
          aria-label={t.connections.edit}
        >
          <Icon name="pencil" />
        </button>
      </div>

      <dl className="nv-detail-grid">
        <dt>{t.form.engine}</dt>
        <dd>{connection.engine}</dd>
        <dt>{t.form.host}</dt>
        <dd>
          {connection.host ?? "—"}
          {connection.port ? `:${connection.port}` : ""}
        </dd>
        <dt>{t.form.database}</dt>
        <dd>{connection.database ?? "—"}</dd>
        <dt>{t.form.auth}</dt>
        <dd>{connection.auth_mode === "windows" ? t.form.authWindows : t.form.authSql}</dd>
        <dt>{t.form.tls}</dt>
        <dd>{connection.tls ? "on" : "off"}</dd>
        <dt>{t.connections.lastTest}</dt>
        <dd>
          {connection.has_password ? t.connections.hasPassword : t.connections.noPassword}
        </dd>
      </dl>

      {connection.note && <p className="nv-muted">{connection.note}</p>}

      <div className="nv-detail-actions">
        <button className="nv-btn primary" onClick={() => void runTest()} disabled={busy}>
          <Icon name="play" /> {busy ? t.connections.testing : t.connections.test}
        </button>
      </div>

      {typeof result === "object" && (
        <div className="nv-conn-result ok">
          <Icon name="check" /> {result.server_version} · {result.latency_ms}ms
        </div>
      )}
      {typeof result === "string" && (
        <div className="nv-conn-result err">
          <Icon name="alert" /> {result}
        </div>
      )}
    </div>
  );
}