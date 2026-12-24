/**
 * Virtualized result grid (M3 Stage D, docs/ui-design.md "Results grid").
 *
 * Windowed rendering over api.queryPage pages: a fixed row height lets the
 * visible slice be computed from scrollTop alone; pages are fetched on demand
 * (PAGE_SIZE-aligned windows, de-duplicated through an in-flight set) and
 * cached per result id. Nulls render as a NULL ghost; numbers right-align
 * (the backend sends numerics as full-precision strings).
 */

import { useCallback, useEffect, useRef, useState, type UIEvent } from "react";
import type { ColumnMeta } from "../api";
import { queryPage } from "../api";
import { en as t } from "../i18n/en";
import ColResizeHandle from "../components/ColResizeHandle";
import { Icon } from "../components/icons";
import { copyText } from "../util/clipboard";
import { rowToCsv, rowToSql } from "../util/rowCopy";
import {
  MAX_COL_WIDTH,
  MIN_COL_WIDTH,
  gridTemplate,
  loadColWidths,
  saveColWidths,
  type ColWidths,
} from "../util/colWidths";

export const ROW_HEIGHT = 24;
/** Sticky header height — subtracted before mapping scrollTop to rows. */
export const HEADER_HEIGHT = 30;
/** Extra rows rendered above/below the viewport (smooth scrolling). */
export const OVERSCAN_ROWS = 6;
/** Rows per query_page fetch window. */
export const PAGE_SIZE = 500;
/** Fallback viewport height when the container has not been measured. */
const FALLBACK_VIEWPORT = 320;

const NUMERIC_RE = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

export interface CellDisplay {
  text: string;
  isNull: boolean;
  numeric: boolean;
}

/** Value → display contract. Objects/arrays render as compact JSON. */
export function cellDisplay(value: unknown): CellDisplay {
  if (value === null || value === undefined) return { text: "", isNull: true, numeric: false };
  if (typeof value === "number") {
    return { text: String(value), isNull: false, numeric: Number.isFinite(value) };
  }
  if (typeof value === "boolean") return { text: value ? "true" : "false", isNull: false, numeric: false };
  if (typeof value === "string") {
    return { text: value, isNull: false, numeric: NUMERIC_RE.test(value) };
  }
  return { text: JSON.stringify(value), isNull: false, numeric: false };
}

export interface VisibleRange {
  start: number;
  end: number;
}

/** Pure windowing math: rows [start, end) to render for a scrolled viewport.
 *  `scrollTop` is content-relative (header already subtracted by the caller). */
export function visibleRange(scrollTop: number, viewportHeight: number, totalRows: number): VisibleRange {
  const first = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT));
  const visibleCount = Math.max(1, Math.ceil(viewportHeight / ROW_HEIGHT));
  const start = Math.max(0, first - OVERSCAN_ROWS);
  const end = Math.min(totalRows, first + visibleCount + OVERSCAN_ROWS);
  return { start, end };
}

interface PageCache {
  columns: ColumnMeta[];
  totalRows: number;
  /** offset (PAGE_SIZE-aligned) → rows for that window. */
  pages: Map<number, unknown[][]>;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export default function ResultGrid({ resultId }: { resultId: string }) {
  const [cache, setCache] = useState<PageCache | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(FALLBACK_VIEWPORT);
  // I-3 row context menu: viewport position + the row's values.
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; row: unknown[] } | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inflight = useRef<Set<number>>(new Set());
  const cacheRef = useRef<PageCache | null>(null);
  cacheRef.current = cache;

  // Reset + load the first page whenever the result id changes.
  useEffect(() => {
    let cancelled = false;
    setCache(null);
    setLoadError(null);
    setScrollTop(0);
    setCtxMenu(null);
    inflight.current = new Set();
    if (scrollRef.current !== null) scrollRef.current.scrollTop = 0;
    queryPage(resultId, 0, PAGE_SIZE)
      .then((page) => {
        if (cancelled) return;
        setCache({
          columns: page.columns,
          totalRows: page.total_rows,
          pages: new Map([[0, page.rows]]),
        });
      })
      .catch((e) => {
        if (!cancelled) setLoadError(errText(e));
      });
    return () => {
      cancelled = true;
    };
  }, [resultId]);

  // Measure the real viewport once the grid is on screen (jsdom keeps it at
  // 0; the fallback then stands in until the first scroll refines it).
  useEffect(() => {
    if (cache === null) return;
    const el = scrollRef.current;
    if (el !== null && el.clientHeight > HEADER_HEIGHT) {
      setViewportHeight(el.clientHeight - HEADER_HEIGHT);
    }
  }, [cache]);

  // --- I-1: column widths (drag-resized, persisted per column layout) -----
  // Result grids have no stable id, so widths are scoped by the column-name
  // layout: reruns that return the same columns inherit the sizing.
  const columnScope =
    cache === null ? "" : `res:${cache.columns.map((c) => c.name).join("\u0001")}`;
  const [colWidths, setColWidths] = useState<ColWidths>({});
  // Latest widths, updated synchronously by the resize/reset handlers — the
  // save happens IN the handler, so no effect ordering can interleave a stale
  // width (audit #14 follow-up: under full-suite load a deferred scope-load
  // effect used to consume the dirty flag with the pre-drag width, and the
  // drag's own commit was then skipped — the width never persisted).
  const widthsRef = useRef<ColWidths>({});
  // Scopes the user has edited since mount; the scope-load effect yields to
  // them so a deferred load cannot stomp a pending edit.
  const editedScopes = useRef<Set<string>>(new Set());
  const scopeRef = useRef("");
  scopeRef.current = columnScope;

  useEffect(() => {
    if (columnScope === "" || editedScopes.current.has(columnScope)) return;
    const loaded = loadColWidths(columnScope);
    widthsRef.current = loaded;
    setColWidths(loaded);
  }, [columnScope]);

  /** Drag-resize one column (cumulative delta from pointer-down; the first
   *  delta anchors on the persisted or measured current width). */
  const resizeColumn = useCallback((ci: number, deltaPx: number, measuredPx: number): void => {
    const prev = widthsRef.current;
    const base = prev[ci] ?? measuredPx;
    const w = Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, base + deltaPx));
    const next = { ...prev, [ci]: w };
    widthsRef.current = next;
    editedScopes.current.add(scopeRef.current);
    saveColWidths(scopeRef.current, next);
    setColWidths(next);
  }, []);

  /** Reset one column to the fluid default (double-click / Enter). */
  const resetColumn = useCallback((ci: number): void => {
    if (!(ci in widthsRef.current)) return;
    const next = { ...widthsRef.current };
    delete next[ci];
    widthsRef.current = next;
    editedScopes.current.add(scopeRef.current);
    saveColWidths(scopeRef.current, next);
    setColWidths(next);
  }, []);

  /** Fetch every missing PAGE_SIZE window covering [start, end). */
  const ensure = useCallback(
    async (id: string, start: number, end: number): Promise<void> => {
      const needed = new Set<number>();
      const firstPage = Math.floor(start / PAGE_SIZE) * PAGE_SIZE;
      for (let off = firstPage; off < end; off += PAGE_SIZE) needed.add(off);
      const existing = cacheRef.current;
      const missing = [...needed].filter(
        (off) =>
          !inflight.current.has(off) && (existing === null || !existing.pages.has(off)),
      );
      if (missing.length === 0) return;
      for (const off of missing) inflight.current.add(off);
      await Promise.all(
        missing.map(async (off) => {
          try {
            const page = await queryPage(id, off, PAGE_SIZE);
            setCache((prev) => {
              if (prev === null) return prev;
              const pages = new Map(prev.pages);
              pages.set(off, page.rows);
              return { ...prev, columns: page.columns, totalRows: page.total_rows, pages };
            });
          } catch (e) {
            setLoadError(errText(e));
          } finally {
            inflight.current.delete(off);
          }
        }),
      );
    },
    // cacheRef keeps this stable across renders; state reads go through it.
    [],
  );

  const onScroll = useCallback(
    (e: UIEvent<HTMLDivElement>): void => {
      const el = e.currentTarget;
      setScrollTop(el.scrollTop);
      const current = cacheRef.current;
      if (current === null || current.totalRows === 0) return;
      // The sticky header occupies the first HEADER_HEIGHT px of scroll
      // content, so raw scrollTop already maps one-to-one onto canvas rows.
      const contentScroll = el.scrollTop;
      const viewport = Math.max(ROW_HEIGHT, el.clientHeight - HEADER_HEIGHT);
      const { start, end } = visibleRange(contentScroll, viewport, current.totalRows);
      void ensure(resultId, start, end);
    },
    [ensure, resultId],
  );

  if (loadError !== null) {
    return <div className="nv-grid-error">{loadError}</div>;
  }
  if (cache === null) {
    return <div className="nv-grid-note">{t.editor.loadingResults}</div>;
  }

  const { start, end } = visibleRange(scrollTop, viewportHeight, cache.totalRows);
  const columns = cache.columns;
  const template = gridTemplate(columns.length, colWidths);

  return (
    <div className="nv-result-grid" ref={scrollRef} onScroll={onScroll}>
      <div className="nv-grid-header" role="row" style={{ gridTemplateColumns: template }}>
        {columns.map((col, ci) => (
          <div key={col.name} className="nv-grid-th" title={`${col.name} (${col.type_tag})`}>
            {col.name}
            <ColResizeHandle
              colIndex={ci}
              label={`${t.grid.resizeColumn} — ${col.name}`}
              onResize={resizeColumn}
              onReset={resetColumn}
            />
          </div>
        ))}
      </div>
      {cache.totalRows === 0 ? (
        <div className="nv-grid-note">{t.editor.noRows}</div>
      ) : (
        <div className="nv-grid-canvas" style={{ height: cache.totalRows * ROW_HEIGHT }}>
          {Array.from({ length: Math.max(0, end - start) }, (_, i) => {
            const rowIndex = start + i;
            const row = currentRow(cache, rowIndex);
            return (
              <div
                key={rowIndex}
                className="nv-grid-row"
                style={{ top: rowIndex * ROW_HEIGHT, gridTemplateColumns: template }}
                onContextMenu={
                  row === null
                    ? undefined
                    : (e) => {
                        e.preventDefault();
                        setCtxMenu({ x: e.clientX, y: e.clientY, row });
                      }
                }
              >
                {columns.map((col, ci) => {
                  // Unfetched windows render empty cells — never fake NULLs.
                  if (row === null) return <div key={col.name} className="nv-grid-td" />;
                  const display = cellDisplay(row[ci]);
                  return (
                    <div key={col.name} className={`nv-grid-td${display.numeric ? " num" : ""}`}>
                      {display.isNull ? <span className="nv-null">{t.editor.nullValue}</span> : display.text}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
      {ctxMenu !== null && (
        <>
          <div className="nv-ctx-backdrop" onClick={() => setCtxMenu(null)} />
          <div className="nv-ctx-menu" style={{ left: ctxMenu.x, top: ctxMenu.y }} role="menu">
            <button
              type="button"
              role="menuitem"
              className="nv-ctx-item"
              onClick={() => {
                void copyText(rowToSql(columns, ctxMenu.row));
                setCtxMenu(null);
              }}
            >
              <span className="nv-ctx-check">
                <Icon name="code" size={12} />
              </span>
              {t.editor.copyRowSql}
            </button>
            <button
              type="button"
              role="menuitem"
              className="nv-ctx-item"
              onClick={() => {
                void copyText(rowToCsv(ctxMenu.row));
                setCtxMenu(null);
              }}
            >
              <span className="nv-ctx-check">
                <Icon name="copy" size={12} />
              </span>
              {t.editor.copyRowCsv}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** Row slice for one absolute row index, reading whichever cached page
 *  covers it; null when that window has not been fetched yet. */
function currentRow(cache: PageCache, rowIndex: number): unknown[] | null {
  const off = Math.floor(rowIndex / PAGE_SIZE) * PAGE_SIZE;
  const rows = cache.pages.get(off);
  if (rows === undefined) return null;
  return rows[rowIndex - off] ?? [];
}
