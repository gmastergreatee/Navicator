/**
 * CSV import wizard (M7 Stage D). A three-step overlay (File → Mapping →
 * Run) launched from Tools → Import CSV (connection-gated) or the palette:
 *
 * 1. File — pick the CSV, configure options (delimiter sniff/auto, encoding,
 *    quote, NULL representation, header rows), see the 50-row preview.
 * 2. Mapping — map every CSV column onto a table column (auto-mapped
 *    case-insensitively by header name); unmapped columns are skipped.
 * 3. Run — execute the import with a live progress readout ("import-progress"
 *    filtered by connection id, same generation pattern as runs.ts) + cancel
 *    (a rejection means "already done"), then the final report.
 *
 * Options survive across openings within the session (module-level memory,
 * Navicat behavior, mirroring ExportDialog) but never persist to disk.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import {
  browseCatalog,
  defaultImportOptions,
  importCancel,
  importExecute,
  importPreview,
  type ConnectionSummary,
  type ImportColumnMap,
  type ImportOptions,
  type ImportPreview,
  type ImportProgress,
  type ImportReport,
  type TreeNode,
} from "../api";
import { en as t } from "../i18n/en";
import { pluralCount } from "../i18n/plural";
import { useApp, requestCloseImport } from "../state/store";
import { useEnterMotion, useOverlayClose } from "../components/overlay-motion";
import { openGridTab } from "./workspace";
import { trapTab, useRestoreFocus } from "../util/focus";

/** Last-used options (session memory). Defaults on first use. */
let lastOptions: ImportOptions = defaultImportOptions();

/** Test-only escape hatch: restore RFC-default import options between tests. */
export function __resetLastOptions(): void {
  lastOptions = defaultImportOptions();
}

type Step = "file" | "mapping" | "run";

interface TableColumn {
  name: string;
  type: string;
  /** `false` only when the engine reported NOT NULL; `true` when unknown. */
  notNullable: boolean;
  identity: boolean;
  computed: boolean;
  /** Engine reported a DEFAULT clause (any non-null default expression). */
  hasDefault: boolean;
}

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}

/** "{n} rows" style template fill — the app has no i18n interpolation lib. */
function fill(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? ""));
}

/** Database segment of a catalog node id (`db:<name>`, `schema:<db>:<schema>`,
 *  `table:<db>:<schema>:<name>`), or null for anything else. */
function dbFromNodeId(id: string): string | null {
  const parts = id.split(":");
  if (parts[0] !== "db" && parts[0] !== "schema" && parts[0] !== "table") return null;
  return parts[1] ?? null;
}

interface ImportWizardProps {
  connection: ConnectionSummary;
  onClose: () => void;
}

export default function ImportWizard({ connection, onClose }: ImportWizardProps) {
  const state = useApp();
  const { onAnimationEnd } = useOverlayClose(state.importClosing, onClose);
  const partyEnter = useEnterMotion();

  const [step, setStep] = useState<Step>("file");
  // --- step 1: target table + file -------------------------------------------
  const [tables, setTables] = useState<TreeNode[] | null>(null);
  const [tablesError, setTablesError] = useState<string | null>(null);
  const [targetId, setTargetId] = useState<string | null>(
    state.selectedNode?.kind === "table" ? state.selectedNode.id : null,
  );
  const [path, setPath] = useState<string | null>(null);
  const [opts, setOpts] = useState<ImportOptions>({ ...lastOptions });
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // Audit #123: file-dialog failure text (file step).
  const [pickError, setPickError] = useState<string | null>(null);
  // --- step 2: mapping (csv index -> table column name; absent = skip) -------
  const [columns, setColumns] = useState<TableColumn[]>([]);
  const [mapping, setMapping] = useState<Record<number, string>>({});
  // --- step 3: run ------------------------------------------------------------
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [report, setReport] = useState<ImportReport | null>(null);

  const importIdRef = useRef<string | null>(null);
  const unlistenRef = useRef<UnlistenFn | null>(null);
  // Stale-response guard: every async flow bumps the generation; only the
  // newest generation may write state (same pattern as runs.ts).
  const genRef = useRef(0);

  // Audit #82: focus returns to the wizard's trigger on close.
  const cardRef = useRef<HTMLDivElement>(null);
  useRestoreFocus();

  // Enumerate user tables: root -> database -> schema -> tables. The backend
  // applies the system-object filter per schema, so one pass per candidate
  // database suffices. Candidates are ordered by relevance: the schema-tree
  // selection's database (the user's current context), then the connection
  // default, then everything else alphabetically. The first candidate that
  // yields any user table wins — a connection without a default used to fall
  // straight to the first database (often master: zero user tables) and show
  // an empty, unretryable list.
  const loadTables = useCallback(async () => {
    setTablesError(null);
    try {
      const dbs = await browseCatalog(connection.id, "", false);
      const selDb = state.selectedNode ? dbFromNodeId(state.selectedNode.id) : null;
      const preferred = (label: string | null | undefined) =>
        label != null && label !== "" ? dbs.filter((d) => d.label === label) : [];
      const ordered = [
        ...preferred(selDb),
        ...preferred(connection.database).filter((d) => d.label !== selDb),
        ...dbs.filter((d) => d.label !== selDb && d.label !== connection.database),
      ];
      for (const dbNode of ordered) {
        const schemas = await browseCatalog(connection.id, dbNode.id, false);
        const out: TreeNode[] = [];
        for (const s of schemas) {
          const objs = await browseCatalog(connection.id, s.id, false);
          out.push(...objs.filter((o) => o.kind === "table"));
        }
        if (out.length > 0) {
          setTables(out);
          return;
        }
      }
      setTables([]);
    } catch (e) {
      setTablesError(errText(e));
    }
  }, [connection.id, connection.database, state.selectedNode]);

  useEffect(() => {
    // Audit #165: async IPC load — every setState runs in an await
    // continuation (loadTables guards internally); a legitimate external-store
    // sync keyed on the connection/selection identity.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadTables();
  }, [loadTables]);

  // Target table columns (for the mapping dropdown + auto-map).
  // Audit #165: the synchronous clear-on-target-change moved to the render-time
  // adjust-state pattern (#159 style — previous-value compare via STATE) so a
  // retarget clears the stale column list in the same render, with no cascading
  // render; the async fetch keeps the cancelled-guard effect below.
  const [colTarget, setColTarget] = useState<string | null>(targetId);
  if (targetId !== colTarget) {
    setColTarget(targetId);
    if (targetId === null) setColumns([]);
  }
  useEffect(() => {
    if (targetId === null) return;
    let cancelled = false;
    browseCatalog(connection.id, targetId, false)
      .then((nodes) => {
        if (cancelled) return;
        setColumns(
          nodes
            .filter((n) => n.kind === "column")
            .map((n) => ({
              name: n.label,
              type: typeof n.meta.type === "string" ? n.meta.type : "",
              // Only a definitive `false` counts as NOT NULL: engines that
              // omit the meta keys leave the column un-warned.
              notNullable: n.meta.nullable === false,
              identity: n.meta.identity === true,
              computed: n.meta.computed === true,
              hasDefault: n.meta.default !== null && n.meta.default !== undefined,
            })),
        );
      })
      .catch(() => {
        if (!cancelled) setColumns([]);
      });
    return () => {
      cancelled = true;
    };
  }, [targetId, connection.id]);

  /** Case-insensitive header -> table column auto-map. Applied whenever BOTH
   *  the preview and the target columns are available (either can arrive
   *  first: file pick vs. table selection order varies). Audit #165: moved to
   *  the render-time adjust-state pattern (#159 style — previous-value compare
   *  via STATE on both inputs) so the map applies in the same render the
   *  second input arrives, with no cascading render. */
  const [mapKey, setMapKey] = useState<{ p: ImportPreview | null; c: TableColumn[] }>({
    p: preview,
    c: columns,
  });
  if (mapKey.p !== preview || mapKey.c !== columns) {
    setMapKey({ p: preview, c: columns });
    if (preview !== null && columns.length > 0) {
      const byLower = new Map(columns.map((c) => [c.name.toLowerCase(), c.name]));
      const next: Record<number, string> = {};
      for (const col of preview.columns) {
        const target = byLower.get(col.name.trim().toLowerCase());
        if (target !== undefined) next[col.index] = target;
      }
      setMapping(next);
    }
  }

  const runPreview = useCallback(
    async (p: string, o: ImportOptions) => {
      const gen = ++genRef.current;
      setPreviewError(null);
      try {
        const pv = await importPreview(p, o);
        if (gen !== genRef.current) return;
        setPreview(pv);
      } catch (e) {
        if (gen !== genRef.current) return;
        setPreview(null);
        setPreviewError(errText(e));
      }
    },
    [],
  );

  const pickFile = useCallback(async () => {
    // Audit #123: the file dialog can fail (plugin error) — surface the
    // failure in the file step instead of leaving an unhandled rejection.
    let picked: string | null;
    try {
      picked = await open({
        multiple: false,
        filters: [{ name: "CSV", extensions: ["csv", "tsv", "txt"] }],
      });
    } catch (e) {
      setPickError(errText(e));
      return;
    }
    if (typeof picked !== "string") return;
    setPickError(null);
    setPath(picked);
    await runPreview(picked, opts);
  }, [opts, runPreview]);

  const setOpt = <K extends keyof ImportOptions>(key: K, value: ImportOptions[K]): void => {
    const next = { ...opts, [key]: value };
    setOpts(next);
    if (path !== null) void runPreview(path, next);
  };

  // --- run --------------------------------------------------------------------
  const runImport = useCallback(async () => {
    if (path === null || targetId === null) return;
    const mappingArr: ImportColumnMap[] = Object.entries(mapping).map(([k, v]) => ({
      csv_index: Number(k),
      column: v,
    }));
    const gen = ++genRef.current;
    setRunning(true);
    setRunError(null);
    setProgress(null);
    importIdRef.current = null;
    let unlisten: UnlistenFn | null = null;
    try {
      unlisten = await listen<ImportProgress>("import-progress", (ev) => {
        const p = ev.payload;
        if (p.connection_id !== connection.id || gen !== genRef.current) return;
        importIdRef.current ??= p.import_id;
        setProgress(p);
      });
    } catch {
      // Event channel unavailable — only the live progress readout degrades.
    }
    unlistenRef.current = unlisten;
    try {
      lastOptions = { ...opts };
      const rep = await importExecute(connection.id, targetId, path, opts, mappingArr);
      if (gen !== genRef.current) return;
      setReport(rep);
    } catch (e) {
      if (gen !== genRef.current) return;
      setRunError(errText(e));
    } finally {
      if (unlisten !== null) unlisten();
      unlistenRef.current = null;
      if (gen === genRef.current) setRunning(false);
    }
  }, [connection.id, mapping, opts, path, targetId]);

  /** Signal the in-flight import to cancel; a rejection = already done. */
  const cancelImport = useCallback(() => {
    const id = importIdRef.current;
    if (id === null) return;
    void importCancel(id).catch(() => {
      // Finished between the check and the call — nothing to do.
    });
  }, []);

  // Unmount: invalidate every in-flight flow, drop the listener, cancel the
  // import so closing the wizard mid-run does not leave a ghost inserting.
  useEffect(
    () => () => {
      genRef.current++;
      unlistenRef.current?.();
      const id = importIdRef.current;
      if (id !== null) void importCancel(id).catch(() => {});
    },
    [],
  );

  const targetNode = tables?.find((x) => x.id === targetId) ?? null;

  const openTable = useCallback(() => {
    if (targetId === null) return;
    openGridTab(connection.id, targetId, targetNode?.label ?? targetId);
    onClose();
  }, [connection.id, onClose, targetId, targetNode]);

  const mappedCount = Object.keys(mapping).length;
  /** Table columns the import never feeds AND that the engine will reject a
   *  missing value on: NOT NULL, not identity/computed, no DEFAULT. Every
   *  unmapped one fails each batch — surfaced before the run so the user can
   *  fix the mapping instead of discovering it in the error list. */
  const unmappedNotNull = useMemo(() => {
    const mapped = new Set(Object.values(mapping));
    return columns
      .filter((c) => c.notNullable && !c.identity && !c.computed && !c.hasDefault && !mapped.has(c.name))
      .map((c) => c.name);
  }, [columns, mapping]);
  const firstInsert = useMemo(() => {
    if (preview === null || preview.rows.length === 0 || mappedCount === 0) return null;
    const row = preview.rows[0];
    const parts = Object.entries(mapping).map(
      ([idx, col]) => `${col}=${JSON.stringify(row[Number(idx)] ?? null)}`,
    );
    return parts.join(", ");
  }, [preview, mapping, mappedCount]);

  const stepIndex = step === "file" ? 0 : step === "mapping" ? 1 : 2;

  return (
    <div
      className="nv-overlay import-overlay"
      data-closing={state.importClosing ? "" : undefined}
      onAnimationEnd={onAnimationEnd}
      onKeyDown={(e) => trapTab(e, cardRef.current)}
      role="dialog"
      aria-modal="true"
      aria-label={t.import.title}
      onClick={requestCloseImport}
    >
      <div
        ref={cardRef}
        className="nv-modal-card wide import-wizard-card"
        data-enter={partyEnter ? "party" : undefined}
        onClick={(e) => e.stopPropagation()}
      >
        <h2 className="import-wizard-title">{t.import.title}</h2>
        <ol className="import-steps" aria-label={t.import.title}>
          {([t.import.stepFile, t.import.stepMapping, t.import.stepRun] as const).map(
            (label, i) => (
              <li
                key={label}
                data-active={i === stepIndex ? "" : undefined}
                data-done={i < stepIndex ? "" : undefined}
                // Audit #84: screen readers need the current step announced —
                // data-* attributes are invisible to the a11y tree.
                aria-current={i === stepIndex ? "step" : undefined}
              >
                {label}
              </li>
            ),
          )}
        </ol>

        {/* Audit #138: one scrollable body region between the pinned header
            (title + step pills) and the pinned footer. At 460×330 the old
            per-fieldset overflow crushed the rows and the footer overlapped
            the Delimiter row. */}
        <div className="import-body">
          {step === "file" && (
            <>
              <fieldset className="nv-fieldset">
              <legend>{t.import.targetTable}</legend>
              <div className="nv-field">
                {tables === null ? (
                  <span>{t.import.loadingTables}</span>
                ) : tables.length === 0 ? (
                  <span>{t.import.noTables}</span>
                ) : (
                  <select
                    value={targetId ?? ""}
                    aria-label={t.import.targetTable}
                    onChange={(e) => setTargetId(e.target.value || null)}
                  >
                    <option value="" disabled>
                      —
                    </option>
                    {tables.map((node) => (
                      <option key={node.id} value={node.id}>
                        {node.label}
                      </option>
                    ))}
                  </select>
                )}
                {(tablesError !== null || (tables !== null && tables.length === 0)) && (
                  <button type="button" className="nv-btn" onClick={() => void loadTables()}>
                    {t.import.loadTables}
                  </button>
                )}
              </div>
            </fieldset>

            <fieldset className="nv-fieldset">
              <legend>{t.import.stepFile}</legend>
              <div className="nv-field">
                <button type="button" className="nv-btn" onClick={() => void pickFile()}>
                  {path === null ? t.import.selectFile : t.import.changeFile}
                </button>
                {path !== null && <span className="import-path">{path}</span>}
              </div>
              {/* Audit #123: a failed file dialog surfaces here, not silently. */}
              {pickError !== null && <p className="import-error">{pickError}</p>}
              <div className="nv-field">
                <span>{t.import.delimiter}</span>
                <select
                  value={opts.delimiter ?? ""}
                  aria-label={t.import.delimiter}
                  onChange={(e) => setOpt("delimiter", e.target.value === "" ? null : e.target.value)}
                >
                  <option value="">{t.import.delimiterAuto}</option>
                  {[",", ";", "\t", "|"].map((ch) => (
                    <option key={ch} value={ch}>
                      {ch === "\t" ? "TAB" : ch}
                    </option>
                  ))}
                </select>
              </div>
              <div className="nv-field">
                <span>{t.import.encoding}</span>
                <select
                  value={opts.encoding}
                  aria-label={t.import.encoding}
                  onChange={(e) => setOpt("encoding", e.target.value as ImportOptions["encoding"])}
                >
                  <option value="utf8">UTF-8</option>
                  <option value="win1252">Windows-1252</option>
                </select>
              </div>
              <div className="nv-field">
                <span>{t.import.quote}</span>
                <input
                  type="text"
                  value={opts.quote}
                  maxLength={1}
                  aria-label={t.import.quote}
                  onChange={(e) => setOpt("quote", e.target.value)}
                />
              </div>
              <div className="nv-field">
                <span>{t.import.nullRepr}</span>
                <input
                  type="text"
                  value={opts.null_repr}
                  aria-label={t.import.nullRepr}
                  onChange={(e) => setOpt("null_repr", e.target.value)}
                />
              </div>
              <div className="nv-field">
                <span>{t.import.headerRows}</span>
                <input
                  type="number"
                  min={0}
                  value={opts.header_rows}
                  aria-label={t.import.headerRows}
                  onChange={(e) => setOpt("header_rows", Math.max(0, Number(e.target.value) || 0))}
                />
              </div>
              <div className="nv-field">
                <span>{t.import.batchSize}</span>
                <input
                  type="number"
                  min={1}
                  value={opts.batch_size}
                  aria-label={t.import.batchSize}
                  onChange={(e) => setOpt("batch_size", Math.max(1, Number(e.target.value) || 1))}
                />
              </div>
              <label>
                <input
                  type="checkbox"
                  checked={opts.rollback_on_error}
                  onChange={(e) => setOpt("rollback_on_error", e.target.checked)}
                />
                {t.import.rollbackOnError}
              </label>
            </fieldset>

            <fieldset className="nv-fieldset">
              <legend>{t.import.previewTitle}</legend>
              {previewError !== null && <p className="import-error">{previewError}</p>}
              {preview !== null && (
                <>
                  <p className="import-meta">
                    {t.import.detectedDelimiter}: {preview.delimiter === "\t" ? "TAB" : preview.delimiter} ·{" "}
                    {/* Fix #2: proper English pluralization. */}
                    {pluralCount(preview.data_rows, "data row")}
                  </p>
                  {preview.rows.length === 0 ? (
                    <p>{t.import.previewEmpty}</p>
                  ) : (
                    <div className="import-preview-grid">
                      <table>
                        <thead>
                          <tr>
                            {preview.columns.map((c) => (
                              <th key={c.index}>{c.name}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {preview.rows.map((row, i) => (
                            <tr key={i}>
                              {row.map((cell, j) => (
                                <td key={j}>{cell === null ? "NULL" : String(cell)}</td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </>
              )}
            </fieldset>
          </>
        )}

        {step === "mapping" && (
          <fieldset className="nv-fieldset">
            <legend>{t.import.mappingTitle}</legend>
            {preview === null || preview.columns.length === 0 ? (
              <p>{t.import.noColumns}</p>
            ) : (
              <table className="import-mapping-table">
                <thead>
                  <tr>
                    <th>{t.import.csvColumn}</th>
                    <th>{t.import.targetColumn}</th>
                    <th>{t.import.guessedType}</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.columns.map((c) => (
                    <tr key={c.index}>
                      <td>{c.name}</td>
                      <td>
                        <select
                          value={mapping[c.index] ?? ""}
                          aria-label={t.import.targetColumn}
                          onChange={(e) =>
                            setMapping((prev) => {
                              const next = { ...prev };
                              if (e.target.value === "") delete next[c.index];
                              else next[c.index] = e.target.value;
                              return next;
                            })
                          }
                        >
                          <option value="">{t.import.skip}</option>
                          {columns.map((col) => (
                            <option key={col.name} value={col.name}>
                              {col.name}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td>{c.guess}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            <p className="import-meta">
              <strong>{t.import.firstInsert}</strong>{" "}
              {firstInsert ?? t.import.noMappedCells}
            </p>
            {unmappedNotNull.length > 0 && (
              <p className="import-error" data-testid="unmapped-notnull">
                {t.import.unmappedNotNull} {unmappedNotNull.join(", ")}
              </p>
            )}
          </fieldset>
        )}

        {step === "run" && (
          <fieldset className="nv-fieldset">
            <legend>{t.import.stepRun}</legend>
            {running && (
              // Audit #71: the live readout is announced politely to screen
              // readers while the import runs.
              <p className="import-meta" role="status" aria-live="polite">
                {progress === null
                  ? t.import.running
                  : fill(t.import.progress, {
                      done: progress.rows_done,
                      total: progress.total_rows,
                      batch: progress.batch,
                      eta: `${Math.round(progress.eta_ms / 1000)}s`,
                    })}
              </p>
            )}
            {runError !== null && <p className="import-error">{t.import.runFailed}: {runError}</p>}
            {report !== null && (
              <>
                <p className="import-meta">
                  {/* Fix #2: proper English pluralization for batch counts.
                      Audit #124: the report lines come from the i18n catalog. */}
                  {fill(t.import.reportLine, {
                    i: report.inserted,
                    f: report.failed,
                    bc: pluralCount(report.batches_committed, "batch"),
                    bf: report.batches_failed,
                    ms: report.elapsed_ms,
                  })}
                </p>
                {report.cancelled && (
                  <p className="import-meta">
                    {fill(t.import.cancelledNote, { done: pluralCount(report.inserted, "row") })}
                  </p>
                )}
                {report.errors.length > 0 && (
                  <ul className="import-errors">
                    {report.errors.map((err, i) => (
                      <li key={i}>{err}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </fieldset>
        )}
        </div>

        <footer className="nv-slide-foot">
          <button type="button" className="nv-btn" onClick={requestCloseImport}>
            {t.import.cancel}
          </button>
          {step === "file" && (
            <button
              type="button"
              className="nv-btn primary"
              disabled={path === null || targetId === null || preview === null}
              onClick={() => setStep("mapping")}
            >
              {t.import.next}
            </button>
          )}
          {step === "mapping" && (
            <>
              <button type="button" className="nv-btn" onClick={() => setStep("file")}>
                {t.import.back}
              </button>
              <button
                type="button"
                className="nv-btn primary"
                disabled={mappedCount === 0}
                onClick={() => setStep("run")}
              >
                {t.import.next}
              </button>
            </>
          )}
          {step === "run" && !running && report === null && (
            <button type="button" className="nv-btn primary" onClick={() => void runImport()}>
              {runError !== null ? t.import.retry : t.import.run}
            </button>
          )}
          {step === "run" && running && (
            <button type="button" className="nv-btn" onClick={cancelImport}>
              {t.import.cancelImport}
            </button>
          )}
          {step === "run" && report !== null && (
            <>
              <button type="button" className="nv-btn" onClick={openTable}>
                {t.import.openTable}
              </button>
              <button type="button" className="nv-btn primary" onClick={requestCloseImport}>
                {t.import.close}
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}
