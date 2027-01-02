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
import { queryPage, resultExportAppData, resultExportCsv } from "../api";
import { en as t } from "../i18n/en";
import { pluralCount } from "../i18n/plural";
import ExportDialog from "./ExportDialog";
import ResultGrid from "./ResultGrid";
import { getOutputMode, setOutputMode, type OutputMode } from "./outputMode";
import { getCaptureStatistics, setCaptureStatistics } from "./captureToggle";
import { formatResultText, TEXT_ROW_CAP } from "./textOutput";
import {
  buildMessages,
  clearResults,
  resultTabsFor,
  runStateFor,
  useRuns,
} from "./runs";
import { clearClientStats, clientStatsFor, useClientStats } from "./clientStatsStore";
import { useApp } from "../state/store";

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Directory part of a native path (both separators tolerated). */
function dirOf(path: string): string {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return i < 0 ? "" : path.slice(0, i + 1);
}

/** True when the pane has anything to show (run in flight or finished,
 *  R1.6 client statistics, or either pane's error state). */
export function hasRunContent(connectionId: string): boolean {
  const st = runStateFor(connectionId);
  const cs = clientStatsFor(connectionId);
  return (
    st.running ||
    st.outcomes.length > 0 ||
    st.error !== null ||
    cs.stats !== null ||
    cs.error !== null
  );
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
  useClientStats(); // subscribe — R1.6 client statistics land in Messages
  const app = useApp();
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
  // R1.4: SSMS-style output target (grid | text | file), per connection.
  // R1.8: a connection that never chose one explicitly follows the
  // app-level default (Settings > Results > default output mode).
  const [mode, setMode] = useState<OutputMode>(() =>
    getOutputMode(connection.id, app.settings.results.defaultOutputMode),
  );
  // Text-mode lines and file-mode export notes appended to Messages.
  const [textLines, setTextLines] = useState<string[]>([]);
  const [fileNotes, setFileNotes] = useState<string[]>([]);

  const switchMode = (next: OutputMode): void => {
    setMode(next);
    setOutputMode(connection.id, next);
  };
  // R2.9: capture SET STATISTICS IO/TIME on the next run (per connection,
  // persisted like the output mode).
  const [capture, setCapture] = useState(() => getCaptureStatistics(connection.id));
  const toggleCapture = (): void => {
    const next = !capture;
    setCapture(next);
    setCaptureStatistics(connection.id, next);
  };

  // R1.4: on every completed run (or output-mode change over a finished run),
  // materialize the selected mode: text mode renders aligned rows into
  // Messages; file mode writes each result set to app data and logs paths.
  // Each mode clears the other's buffer (SSMS replaces the output on switch);
  // the generation:mode key makes this fire once per (run, mode) pair and
  // never while a run is in flight.
  const lastAuto = useRef("");
  useEffect(() => {
    if (st.running) return;
    const key = `${st.generation}:${mode}`;
    if (lastAuto.current === key) return;
    lastAuto.current = key;
    if (mode === "grid") {
      setTextLines([]);
      setFileNotes([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      if (mode === "text") {
        const out: string[] = [];
        try {
          let truncated = false;
          for (const tab of tabs) {
            const page = await queryPage(tab.resultId, 0, TEXT_ROW_CAP);
            const formatted = formatResultText(page.columns, page.rows);
            truncated = truncated || formatted.truncated;
            out.push(
              `-- ${t.editor.resultTab} ${tab.number} (${page.total_rows} rows)`,
              ...formatted.lines,
            );
          }
          if (truncated) out.push(t.editor.textOutputTruncated);
        } catch (e) {
          out.push(t.editor.textOutputFailed(errText(e)));
        }
        if (!cancelled) {
          setTextLines(out);
          setFileNotes([]);
          setActive("messages");
        }
        return;
      }
      const notes: string[] = [];
      for (const tab of tabs) {
        try {
          const res = await resultExportAppData(tab.resultId, tab.number);
          notes.push(t.editor.fileExportedTo(res.path, pluralCount(res.rows, "row")));
        } catch (e) {
          notes.push(t.editor.fileExportFailed(errText(e)));
        }
      }
      if (!cancelled) {
        setFileNotes(notes);
        setTextLines([]);
        setActive("messages");
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [st.generation, st.running, mode, tabs.length]);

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
  // R1.6: Ctrl+Alt+Z output — SSMS prints client statistics in the Messages
  // pane, so the raw captured lines render here verbatim (plus the backend
  // error when the request itself failed).
  const cs = clientStatsFor(connection.id);
  const statLines = cs.stats?.messages ?? [];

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
            onClick={() => {
              clearResults(connection.id);
              clearClientStats(connection.id);
              setTextLines([]);
              setFileNotes([]);
            }}
          >
            {t.editor.clearResults}
          </button>
        )}
        {/* R1.4: SSMS-style output target toggle (Results to Grid/Text/File). */}
        <div className="nv-output-toggle" role="group" aria-label={t.editor.outputMode}>
          {(["grid", "text", "file"] as const).map((m) => (
            <button
              key={m}
              type="button"
              className={`nv-output-mode-btn${mode === m ? " active" : ""}`}
              aria-pressed={mode === m}
              onClick={() => switchMode(m)}
            >
              {m === "grid" ? t.editor.outputGrid : m === "text" ? t.editor.outputText : t.editor.outputFile}
            </button>
          ))}
        </div>
        {/* R2.9: capture SET STATISTICS IO/TIME for executed batches. */}
        <button
          type="button"
          className={`nv-capture-toggle${capture ? " active" : ""}`}
          aria-pressed={capture}
          title={t.editor.captureStatsHint}
          onClick={toggleCapture}
        >
          {t.editor.captureStats}
        </button>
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
            {messages.length === 0 &&
            textLines.length === 0 &&
            fileNotes.length === 0 &&
            statLines.length === 0 &&
            cs.error === null &&
            !st.running &&
            st.error === null ? (
              <div className="nv-msg-note">{t.editor.noMessages}</div>
            ) : null}
            {messages.map((line, i) => (
              <div key={i} className={`nv-msg-line ${line.kind}`}>
                {line.text}
              </div>
            ))}
            {/* R1.6: client statistics lines (Ctrl+Alt+Z). */}
            {cs.error !== null && (
              <div className="nv-msg-line error">{cs.error}</div>
            )}
            {statLines.map((line, i) => (
              <div key={`cs-${i}`} className="nv-msg-line info">
                {line}
              </div>
            ))}
            {/* R1.4: text-mode rows and file-mode export notes. */}
            {textLines.map((line, i) => (
              <div key={`text-${i}`} className="nv-msg-line nv-msg-text">
                {line}
              </div>
            ))}
            {fileNotes.map((note, i) => (
              <div key={`file-${i}`} className="nv-msg-line info">
                {note}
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
