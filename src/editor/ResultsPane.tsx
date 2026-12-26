/**
 * Results pane (M3 Stage D): one Messages tab plus one tab per result set
 * ("Result 1", "Result 2", … — batch order, Navicat-style). The Messages tab
 * synthesizes SQL echoes + status lines from the run outcomes; each result
 * tab hosts the virtualized grid, a per-set CSV export (M7 Stage C: options
 * dialog → save dialog → api.resultExportCsv) and, for multi-set runs, an
 * "export all" action that writes one file per result set.
 */

import { useEffect, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import type { ConnectionSummary, CsvOptions } from "../api";
import { resultExportCsv } from "../api";
import { en as t } from "../i18n/en";
import { pluralCount } from "../i18n/plural";
import ExportDialog from "./ExportDialog";
import ResultGrid from "./ResultGrid";
import {
  buildMessages,
  clearResults,
  resultTabsFor,
  runStateFor,
  useRuns,
} from "./runs";

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Directory part of a native path (both separators tolerated). */
function dirOf(path: string): string {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return i < 0 ? "" : path.slice(0, i + 1);
}

/** True when the pane has anything to show (run in flight or finished). */
export function hasRunContent(connectionId: string): boolean {
  const st = runStateFor(connectionId);
  return st.running || st.outcomes.length > 0 || st.error !== null;
}

export default function ResultsPane({
  connection,
  heightPx,
}: {
  connection: ConnectionSummary;
  /** I-3: explicit pane height from the split handle; undefined = flex sizing. */
  heightPx?: number | null;
}) {
  useRuns(); // subscribe — re-render on every progress/outcome change
  const st = runStateFor(connection.id);
  const tabs = resultTabsFor(st.outcomes);
  const [active, setActive] = useState<string>("messages");
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  // Audit #122: true while runExport is in flight — the toolbar export
  // buttons disable so a double-click can't queue two exports.
  const [exporting, setExporting] = useState(false);
  // Non-null while the export options dialog is open: which result ids to
  // export (one = single-set export, many = export all) + the save dialog's
  // suggested file name.
  const [exportQueue, setExportQueue] = useState<{
    resultIds: string[];
    defaultName: string;
  } | null>(null);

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

  /** Options dialog confirmed → save dialog → export each queued result set.
   *  A single export keeps the chosen path verbatim; export-all derives
   *  `result-N.csv` siblings in the chosen file's directory. */
  const runExport = async (
    queue: string[],
    opts: CsvOptions,
    defaultName: string,
  ): Promise<void> => {
    setExportStatus(null);
    setExporting(true);
    try {
      let path: string | null;
      try {
        path = await save({ defaultPath: defaultName });
      } catch (e) {
        setExportStatus(errText(e));
        return;
      }
      if (path === null) return; // dialog cancelled

      const targets =
        queue.length === 1
          ? queue.map((resultId) => ({ resultId, path }))
          : queue.map((resultId, i) => ({ resultId, path: `${dirOf(path)}result-${i + 1}.csv` }));

      let rows = 0;
      try {
        for (const { resultId, path: p } of targets) {
          rows += await resultExportCsv(resultId, p, opts);
        }
      } catch (e) {
        setExportStatus(errText(e));
        return;
      }
      setExportStatus(
        // Fix #2 pluralization; audit #65 wording through the catalog.
        targets.length === 1
          ? t.editor.exportedRows(pluralCount(rows, "row"))
          : t.editor.exportAllDone(
              pluralCount(targets.length, "result set"),
              pluralCount(rows, "row"),
            ),
      );
    } finally {
      setExporting(false);
    }
  };

  const messages = buildMessages(st.outcomes);

  // Audit #77: ARIA tablist keyboard pattern — ArrowLeft/Right activate the
  // neighbour tab and move focus to it (wrap at both ends).
  const tabKeys = ["messages", ...tabs.map((x) => x.key)];
  const onTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, key: string): void => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    if (tabKeys.length < 2) return;
    const idx = tabKeys.indexOf(key);
    const dir = e.key === "ArrowRight" ? 1 : -1;
    const next = tabKeys[(idx + dir + tabKeys.length) % tabKeys.length];
    setActive(next);
    e.currentTarget.parentElement
      ?.querySelector<HTMLElement>(`[data-tab-key="${next}"]`)
      ?.focus();
  };

  return (
    <div
      className="nv-results-pane"
      style={heightPx != null ? { height: heightPx, flex: "0 0 auto" } : undefined}
    >
      <div className="nv-results-tabs" role="tablist" aria-label={t.editor.results}>
        <button
          type="button"
          role="tab"
          aria-selected={active === "messages"}
          data-tab-key="messages"
          className={`nv-results-tab${active === "messages" ? " active" : ""}`}
          onClick={() => setActive("messages")}
          onKeyDown={(e) => onTabKeyDown(e, "messages")}
        >
          {t.editor.messagesTab}
        </button>
        {tabs.map((tab) => (
          <button
            key={tab.key}
            type="button"
            role="tab"
            aria-selected={active === tab.key}
            data-tab-key={tab.key}
            className={`nv-results-tab${active === tab.key ? " active" : ""}`}
            onClick={() => setActive(tab.key)}
            onKeyDown={(e) => onTabKeyDown(e, tab.key)}
          >
            {`${t.editor.resultTab} ${tab.number}`}
          </button>
        ))}
        {/* Fix #33: wipe the finished run's results back to a clean pane. */}
        {!st.running && hasRunContent(connection.id) && (
          <button
            type="button"
            className="nv-results-clear"
            onClick={() => clearResults(connection.id)}
          >
            {t.editor.clearResults}
          </button>
        )}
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
                    disabled={exporting}
                    onClick={() =>
                      setExportQueue({
                        resultIds: [tab.resultId],
                        defaultName: `result-${tab.number}.csv`,
                      })
                    }
                  >
                    {t.editor.exportCsv}
                  </button>
                  {tabs.length > 1 && (
                    <button
                      type="button"
                      className="nv-export-btn"
                      disabled={exporting}
                      onClick={() =>
                        setExportQueue({
                          resultIds: tabs.map((x) => x.resultId),
                          defaultName: "result-1.csv",
                        })
                      }
                    >
                      {t.editor.exportAll}
                    </button>
                  )}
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

      {exportQueue !== null && (
        <ExportDialog
          onCancel={() => setExportQueue(null)}
          onSubmit={(opts) => {
            const queue = exportQueue;
            setExportQueue(null);
            void runExport(queue.resultIds, opts, queue.defaultName);
          }}
        />
      )}
    </div>
  );
}
