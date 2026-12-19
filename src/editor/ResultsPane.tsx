/**
 * Results pane (M3 Stage D): one Messages tab plus one tab per result set
 * ("Result 1", "Result 2", … — batch order, Navicat-style). The Messages tab
 * synthesizes SQL echoes + status lines from the run outcomes; each result
 * tab hosts the virtualized grid and a CSV export button that goes through
 * the native save dialog (tauri-plugin-dialog) into api.resultExportCsv.
 */

import { useEffect, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import type { ConnectionSummary } from "../api";
import { resultExportCsv } from "../api";
import { en as t } from "../i18n/en";
import ResultGrid from "./ResultGrid";
import {
  buildMessages,
  resultTabsFor,
  runStateFor,
  useRuns,
} from "./runs";

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** True when the pane has anything to show (run in flight or finished). */
export function hasRunContent(connectionId: string): boolean {
  const st = runStateFor(connectionId);
  return st.running || st.outcomes.length > 0 || st.error !== null;
}

export default function ResultsPane({ connection }: { connection: ConnectionSummary }) {
  useRuns(); // subscribe — re-render on every progress/outcome change
  const st = runStateFor(connection.id);
  const tabs = resultTabsFor(st.outcomes);
  const [active, setActive] = useState<string>("messages");
  const [exportStatus, setExportStatus] = useState<string | null>(null);

  // Navicat selects the first result tab when a run finishes; with no result
  // sets it stays on Messages. Fires once per COMPLETED generation — the
  // generation counter does not move between run start and completion, so
  // keying off `running` transitions is what makes this reliable.
  const lastDone = useRef(-1);
  useEffect(() => {
    if (st.running) return;
    if (lastDone.current === st.generation) return;
    lastDone.current = st.generation;
    setActive(tabs.length > 0 ? tabs[0].key : "messages");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [st.generation, st.running, tabs.length]);

  const exportCsv = async (resultId: string, number: number): Promise<void> => {
    setExportStatus(null);
    let path: string | null;
    try {
      path = await save({ defaultPath: `result-${number}.csv` });
    } catch (e) {
      setExportStatus(errText(e));
      return;
    }
    if (path === null) return; // dialog cancelled
    try {
      const rows = await resultExportCsv(resultId, path);
      setExportStatus(t.editor.exportedRows.replace("{n}", String(rows)));
    } catch (e) {
      setExportStatus(errText(e));
    }
  };

  const messages = buildMessages(st.outcomes);

  return (
    <div className="nv-results-pane">
      <div className="nv-results-tabs" role="tablist" aria-label={t.editor.results}>
        <button
          type="button"
          role="tab"
          aria-selected={active === "messages"}
          className={`nv-results-tab${active === "messages" ? " active" : ""}`}
          onClick={() => setActive("messages")}
        >
          {t.editor.messagesTab}
        </button>
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={active === tab.key}
            className={`nv-results-tab${active === tab.key ? " active" : ""}`}
            onClick={() => setActive(tab.key)}
          >
            {`${t.editor.resultTab} ${tab.number}`}
          </button>
        ))}
      </div>

      <div className="nv-results-body">
        {active === "messages" ? (
          <div className="nv-messages" role="log">
            {st.running && (
              <div className="nv-msg-line info">{t.editor.running}</div>
            )}
            {st.error !== null && (
              <div className="nv-msg-line error">{st.error}</div>
            )}
            {st.connectionDiscarded && (
              <div className="nv-msg-line info">{t.editor.discarded}</div>
            )}
            {messages.length === 0 && !st.running && st.error === null ? (
              <div className="nv-msg-note">{t.editor.noMessages}</div>
            ) : null}
            {messages.map((line, i) => (
              <div key={i} className={`nv-msg-line ${line.kind}`}>
                {line.text}
              </div>
            ))}
          </div>
        ) : (
          (() => {
            const tab = tabs.find((x) => x.key === active);
            if (tab === undefined) return null;
            return (
              <>
                <div className="nv-result-toolbar">
                  <span className="nv-result-meta">
                    {t.editor.resultTab} {tab.number}
                  </span>
                  <button
                    type="button"
                    className="nv-export-btn"
                    onClick={() => void exportCsv(tab.resultId, tab.number)}
                  >
                    {t.editor.exportCsv}
                  </button>
                  {exportStatus !== null && (
                    <span className="nv-export-status">{exportStatus}</span>
                  )}
                </div>
                <ResultGrid resultId={tab.resultId} />
              </>
            );
          })()
        )}
      </div>
    </div>
  );
}
