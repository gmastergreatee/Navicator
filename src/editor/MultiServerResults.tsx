/**
 * Multi-server results strip (R3.4 #24): one tab per server in the multi-run
 * set; the active server's results render through the existing ResultsPane,
 * which reads that server's runs slot — per-server results for free. A close
 * button dismisses the strip (results stay in the runs store).
 */

import type { ConnectionSummary } from "../api";
import { en as t } from "../i18n/en";
import { Icon } from "../components/icons";
import ResultsPane from "./ResultsPane";
import { cancelMultiServer, closeMultiServer, selectMultiServer, useMultiServer } from "./multi";

export interface MultiServerResultsProps {
  /** The app's connection list; ids not present are skipped. */
  connections: ConnectionSummary[];
  heightPx: number | null;
}

export default function MultiServerResults({ connections, heightPx }: MultiServerResultsProps) {
  const state = useMultiServer();
  const active = state.active;
  if (active === null) return null;

  const servers = active.connectionIds
    .map((id) => connections.find((c) => c.id === id))
    .filter((c): c is ConnectionSummary => c !== undefined);
  const activeServer =
    servers.find((c) => c.id === active.activeServerId) ?? servers[0] ?? null;

  return (
    <div className="nv-multi-results">
      <div className="nv-multi-tabs" role="tablist" aria-label={t.editor.multiServerTitle}>
        {servers.map((c) => (
          <button
            key={c.id}
            type="button"
            role="tab"
            aria-selected={c.id === activeServer?.id}
            className={`nv-multi-tab${c.id === activeServer?.id ? " active" : ""}`}
            onClick={() => selectMultiServer(c.id)}
          >
            {c.name}
          </button>
        ))}
        {active.running && (
          <button
            type="button"
            className="nv-icon-btn nv-multi-cancel"
            title={t.editor.multiServerCancelAll}
            aria-label={t.editor.multiServerCancelAll}
            onClick={() => cancelMultiServer()}
          >
            <Icon name="square" />
          </button>
        )}
        <button
          type="button"
          className="nv-icon-btn nv-multi-close"
          title={t.editor.multiServerClose}
          aria-label={t.editor.multiServerClose}
          onClick={closeMultiServer}
        >
          <Icon name="x" />
        </button>
      </div>
      {activeServer !== null && <ResultsPane connection={activeServer} heightPx={heightPx} />}
    </div>
  );
}