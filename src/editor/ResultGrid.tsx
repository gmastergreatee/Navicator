/**
 * Virtualized result grid (M3 Stage D, docs/ui-design.md "Results grid").
 *
 * Windowed rendering over api.queryPage pages: a fixed row height lets the
 * visible slice be computed from scrollTop alone; pages are fetched on demand
 * (PAGE_SIZE-aligned windows, de-duplicated through an in-flight set) and
 * cached per result id. Nulls render as a NULL ghost; numbers right-align
 * (the backend sends numerics as full-precision strings).
 */

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type UIEvent,
  type WheelEvent,
} from "react";
import type { ColumnMeta, GridSort } from "../api";
import { queryPage, sortResult, unsortResult } from "../api";
import { en as t } from "../i18n/en";
import ColResizeHandle from "../components/ColResizeHandle";
import ContextMenu from "../components/ContextMenu";
import { Icon } from "../components/icons";
import { copyText } from "../util/clipboard";
import { columnLabel } from "../util/columnLabel";
import { bumpRenderCounter, createFrameScheduler } from "../util/perf";
import { animateScroll, cancelScroll, isAnimatingScroll } from "../util/scroll";
import { csvField, rowToCsv, rowToSql } from "../util/rowCopy";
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
/** Fix #37: fixed-width row-number gutter column (first grid track). */
export const GUTTER_WIDTH = 48;

/** Fix #20/#23: fetch every page of a result set (sequential, PAGE_SIZE
 *  windows) — backs "Copy all rows" and the in-memory filter mode. */
export async function fetchAllRows(resultId: string, totalRows: number): Promise<unknown[][]> {
  const all: unknown[][] = [];
  for (let off = 0; off < Math.max(totalRows, PAGE_SIZE); off += PAGE_SIZE) {
    const page = await queryPage(resultId, off, PAGE_SIZE);
    all.push(...page.rows);
    if (page.rows.length < PAGE_SIZE) break;
  }
  return all;
}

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

/** Perf pass §4: memoized row. A scroll-only update shifts the [start, end)
 *  window; rows that stay inside the new window keep IDENTICAL props (same
 *  row object identity from the page cache, same template, same selection),
 *  so React skips their render entirely instead of rebuilding every cell. */
export const resultRowRenders = { count: 0 };

export interface ResultRowProps {
  rowIndex: number;
  /** null = the window is not fetched yet (renders empty cells, never NULLs). */
  row: unknown[] | null;
  colCount: number;
  template: string;
  /** Selected cell column of this row, or null when not selected. */
  selectedCol: number | null;
  nullLabel: string;
  onCtx: (e: ReactMouseEvent<HTMLDivElement>, row: unknown[]) => void;
}

export const ResultRow = memo(function ResultRow({
  rowIndex,
  row,
  colCount,
  template,
  selectedCol,
  nullLabel,
  onCtx,
}: ResultRowProps): ReactNode {
  bumpRenderCounter(resultRowRenders);
  return (
    <div
      className="nv-grid-row"
      role="row"
      aria-rowindex={rowIndex + 2}
      style={{ top: rowIndex * ROW_HEIGHT, gridTemplateColumns: template }}
      onContextMenu={row === null ? undefined : (e) => onCtx(e, row)}
    >
      {/* Fix #37: row-number gutter (display-space numbering). */}
      <div className="nv-grid-td nv-grid-gutter" role="rowheader">
        {rowIndex + 1}
      </div>
      {Array.from({ length: colCount }, (_unused, ci) => {
        // Unfetched windows render empty cells — never fake NULLs.
        // Keys are positional: engine columns can repeat or be "".
        if (row === null) return <div key={ci} className="nv-grid-td" role="gridcell" />;
        const display = cellDisplay(row[ci]);
        // Fix #38: highlight the keyboard-selected cell.
        const selected = selectedCol === ci;
        return (
          <div
            key={ci}
            role="gridcell"
            className={`nv-grid-td${display.numeric ? " num" : ""}${selected ? " nv-grid-cell-sel" : ""}`}
          >
            {display.isNull ? <span className="nv-null">{nullLabel}</span> : display.text}
          </div>
        );
      })}
    </div>
  );
});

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
  // Fix #15: active header sort (null = engine order). The backend reorders
  // the stored set in place; "none" restores the original order.
  const [sort, setSort] = useState<GridSort | null>(null);
  // Fix #23: row filter overlay (menu/palette "Filter Grid Rows" opens it).
  const [filterOpen, setFilterOpen] = useState(false);
  const [filter, setFilter] = useState("");
  // Fix #20/#23: every row, loaded once while filtering (invalidated on sort).
  const [fullRows, setFullRows] = useState<unknown[][] | null>(null);
  const [fullLoading, setFullLoading] = useState(false);
  // Fix #38: keyboard cell selection (row/col are display-space indices).
  const [sel, setSel] = useState<{ row: number; col: number } | null>(null);
  // Audit #121: bumping this re-runs the load effect — the Retry button on
  // the error branch (CrudGrid parity).
  const [reloadNonce, setReloadNonce] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const filterRef = useRef<HTMLInputElement | null>(null);
  const inflight = useRef<Set<number>>(new Set());
  const cacheRef = useRef<PageCache | null>(null);
  // Perf pass §2: scroll events are coalesced to one window update per frame
  // (latest wins) — smooth scrolling and programmatic assignment can stack
  // several scroll events within a frame, and each one used to re-render and
  // refetch. The callback reads scrollTop at frame time, so intermediate
  // positions are simply skipped.
  const scrollSched = useRef(createFrameScheduler());
  useEffect(() => () => scrollSched.current.cancel(), []);
  // Audit #166: latest-value mirrors updated synchronously during render so
  // event handlers (scroll/keyboard/resize) always see the current value —
  // an effect would leave a stale window between render and commit.
  // eslint-disable-next-line react-hooks/refs
  cacheRef.current = cache;

  // Reset + load the first page whenever the result id changes.
  useEffect(() => {
    let cancelled = false;
    // Audit #166: the synchronous resets are the id-change reset block (the
    // async fetch below runs in promise continuations); the effect is the
    // only trigger for resultId changes originating from the parent — the
    // rule's blessed external-system-sync case, flagged conservatively.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCache(null);
    setLoadError(null);
    setScrollTop(0);
    setCtxMenu(null);
    setSort(null);
    setFilterOpen(false);
    setFilter("");
    setFullRows(null);
    setSel(null);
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
  }, [resultId, reloadNonce]);

  // Fix #23: View ▸ Filter Grid Rows / palette "Filter Grid…" opens the
  // overlay and focuses it (same nv-grid-filter event the CRUD grid uses).
  useEffect(() => {
    function onFilterRequest(): void {
      setFilterOpen(true);
      filterRef.current?.focus();
    }
    window.addEventListener("nv-grid-filter", onFilterRequest);
    return () => window.removeEventListener("nv-grid-filter", onFilterRequest);
  }, []);

  /** Fix #23: while a filter is active, load every row once and filter in
   *  memory (the paged cache only covers the visible window). */
  useEffect(() => {
    if (filter.trim() === "" || fullRows !== null || cache === null) return;
    let cancelled = false;
    // Audit #166: async one-shot fetch of all rows for in-memory filtering;
    // the only remaining setStates run in promise continuations. The
    // fullLoading flag must be up before the first await so the UI shows the
    // loading state during the fetch (rule text blesses the async pattern).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setFullLoading(true);
    fetchAllRows(resultId, cache.totalRows)
      .then((rows) => {
        if (!cancelled) setFullRows(rows);
      })
      .catch((e) => {
        if (!cancelled) setLoadError(errText(e));
      })
      .finally(() => {
        if (!cancelled) setFullLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [filter, fullRows, cache, resultId]);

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
  // Audit #166: latest-scope mirror for the resize handlers — see cacheRef.
  // eslint-disable-next-line react-hooks/refs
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

  /** Fix #15: cycle header sort — unsorted → asc → desc → unsorted. The
   *  backend reorders the stored set in place; every step refetches from the
   *  top so the virtualized pages match the new order. */
  const onSortClick = useCallback(
    (colName: string): void => {
      const next: GridSort | null =
        sort !== null && sort.column === colName && sort.direction === "asc"
          ? { column: colName, direction: "desc" }
          : sort !== null && sort.column === colName
            ? null
            : { column: colName, direction: "asc" };
      void (async () => {
        try {
          if (next === null) await unsortResult(resultId);
          else await sortResult(resultId, next.column, next.direction);
          setSort(next);
          setLoadError(null);
          inflight.current = new Set();
          setScrollTop(0);
          if (scrollRef.current !== null) scrollRef.current.scrollTop = 0;
          setCache((prev) => (prev === null ? prev : { ...prev, pages: new Map() }));
          // The in-memory filter cache is in the OLD order — drop it so the
          // filter effect refetches in the new order.
          setFullRows(null);
          setSel(null);
          const total = cacheRef.current?.totalRows ?? 0;
          const { start, end } = visibleRange(0, viewportHeight, total);
          void ensure(resultId, start, end);
        } catch (e) {
          setLoadError(errText(e));
        }
      })();
    },
    [sort, resultId, ensure, viewportHeight],
  );

  /** Fix #20: copy every row of the result set as CSV (fetches all pages).
   *  Audit #57: the clipboard copy now leads with the column-name header —
   *  matching the Export dialog's default (header row on), RFC4180-escaped.
   *  Audit #120: the copyText result is no longer discarded — a success
   *  flashes "Copied" in the footer's aria-live region (StatusBar pattern),
   *  a failure leaves the footer untouched (the copy simply didn't happen). */
  const [copiedFlash, setCopiedFlash] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    },
    [],
  );
  const copyAllRows = useCallback(async (): Promise<void> => {
    const c = cacheRef.current;
    if (c === null) return;
    const all = await fetchAllRows(resultId, c.totalRows);
    const header = c.columns.map((col) => csvField(col.name)).join(",");
    const ok = await copyText([header, ...all.map((r) => rowToCsv(r))].join("\n"));
    if (!ok) return;
    setCopiedFlash(true);
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedFlash(false), 1500);
  }, [resultId]);

  /** Fix #23: in-memory filtered rows (null when no filter is active). */
  const displayRows = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (needle === "" || fullRows === null) return null;
    return fullRows.filter((r) =>
      r.some((v) => (v === null || v === undefined ? "" : String(v)).toLowerCase().includes(needle)),
    );
  }, [filter, fullRows]);
  /** Live row count of whatever is displayed (filtered or paged) — read by
   *  the scroll handler and the keyboard navigation. */
  const totalRef = useRef(0);
  // Audit #166: latest row-count mirror for the scroll/keyboard handlers —
  // see cacheRef. The render-time read below (visibleRange) uses the same
  // value; the ref exists so handlers read it without a stale closure.
  // eslint-disable-next-line react-hooks/refs
  totalRef.current = displayRows !== null ? displayRows.length : cache?.totalRows ?? 0;

  /** Fix #38: keyboard cell navigation — arrows move the selection (scrolled
   *  rows included), Ctrl+C copies the selected row as CSV. */
  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>): void => {
      if (totalRef.current === 0) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const maxCol = Math.max((cacheRef.current?.columns.length ?? 1) - 1, 0);
        const cur = sel ?? { row: 0, col: 0 };
        const next =
          e.key === "ArrowDown"
            ? { row: Math.min(cur.row + 1, totalRef.current - 1), col: cur.col }
            : e.key === "ArrowUp"
              ? { row: Math.max(cur.row - 1, 0), col: cur.col }
              : e.key === "ArrowRight"
                ? { row: cur.row, col: Math.min(cur.col + 1, maxCol) }
                : { row: cur.row, col: Math.max(cur.col - 1, 0) };
        setSel(next);
        // Scroll the selection into view (header height accounted for).
        const el = scrollRef.current;
        if (el !== null) {
          const top = HEADER_HEIGHT + next.row * ROW_HEIGHT;
          const bottom = top + ROW_HEIGHT;
          if (top < el.scrollTop) el.scrollTop = Math.max(0, top - HEADER_HEIGHT);
          else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight;
        }
        return;
      }
      // Audit #56: PageUp/PageDown jump a full viewport of rows, Ctrl/Cmd+Home
      // jumps to the first cell. The target row is scrolled into view and its
      // page is fetched directly — programmatic scrollTop assignment does not
      // fire a scroll event on its own, so the windowing math is mirrored from
      // onScroll here instead of relying on the event.
      if (
        e.key === "PageDown" ||
        e.key === "PageUp" ||
        ((e.ctrlKey || e.metaKey) && e.key === "Home")
      ) {
        e.preventDefault();
        const pageRows = Math.max(1, Math.floor(viewportHeight / ROW_HEIGHT));
        const cur = sel ?? { row: 0, col: 0 };
        const next =
          e.key === "PageDown"
            ? { row: Math.min(cur.row + pageRows, totalRef.current - 1), col: cur.col }
            : e.key === "PageUp"
              ? { row: Math.max(cur.row - pageRows, 0), col: cur.col }
              : { row: 0, col: 0 };
        setSel(next);
        const el = scrollRef.current;
        if (el !== null) {
          const top = HEADER_HEIGHT + next.row * ROW_HEIGHT;
          const bottom = top + ROW_HEIGHT;
          const target =
            top < el.scrollTop
              ? Math.max(0, top - HEADER_HEIGHT)
              : bottom > el.scrollTop + el.clientHeight
                ? bottom - el.clientHeight
                : el.scrollTop;
          // Perf pass §4: lerp the jump (motion-gated) while fetching the
          // target window immediately so data arrives mid-scroll. Intermediate
          // positions are skipped by the isAnimatingScroll guard in onScroll.
          setScrollTop(target);
          const { start, end } = visibleRange(
            target,
            Math.max(ROW_HEIGHT, el.clientHeight - HEADER_HEIGHT),
            totalRef.current,
          );
          void ensure(resultId, start, end);
          void animateScroll(el, target);
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === "c" || e.key === "C") && sel !== null) {
        const c = cacheRef.current;
        const row =
          displayRows !== null
            ? displayRows[sel.row]
            : c === null
              ? undefined
              : currentRow(c, sel.row);
        if (row !== undefined && row !== null) void copyText(row.map(csvField).join(","));
      }
    },
    [sel, displayRows, viewportHeight, ensure, resultId],
  );

  const onScroll = useCallback(
    (e: UIEvent<HTMLDivElement>): void => {
      const el = e.currentTarget;
      scrollSched.current.schedule(() => {
        // Mid-jump animation: intermediate positions must not re-window —
        // the final position re-fires a scroll event once the animator ends.
        if (isAnimatingScroll(el)) return;
        setScrollTop(el.scrollTop);
        const current = cacheRef.current;
        // Filter mode virtualizes the in-memory row list instead of pages.
        if (current === null || totalRef.current === 0) return;
        // The sticky header occupies the first HEADER_HEIGHT px of scroll
        // content, so raw scrollTop already maps one-to-one onto canvas rows.
        const viewport = Math.max(ROW_HEIGHT, el.clientHeight - HEADER_HEIGHT);
        const { start, end } = visibleRange(el.scrollTop, viewport, totalRef.current);
        void ensure(resultId, start, end);
      });
    },
    [ensure, resultId],
  );

  // Perf pass §4: user wheel input cancels a jump animation outright —
  // the scroll handler then takes over from the current position.
  const onWheel = useCallback((e: WheelEvent<HTMLDivElement>): void => {
    cancelScroll(e.currentTarget);
  }, []);

  // Perf pass §4: stable row context-menu opener — a per-row closure would
  // defeat the ResultRow memo on every parent render.
  const onRowCtx = useCallback((e: ReactMouseEvent<HTMLDivElement>, row: unknown[]): void => {
    e.preventDefault();
    setCtxMenu({ x: e.clientX, y: e.clientY, row });
  }, []);

  if (loadError !== null) {
    // Audit #121: a load failure gets a Retry (CrudGrid parity) — the bump
    // re-runs the load effect, which clears the error and refetches page 0.
    return (
      <div className="nv-grid-error">
        <Icon name="alert" size={12} /> {loadError}{" "}
        <button
          type="button"
          className="nv-btn sm"
          onClick={() => setReloadNonce((n) => n + 1)}
        >
          {t.grid.retry}
        </button>
      </div>
    );
  }
  if (cache === null) {
    return <div className="nv-grid-note">{t.editor.loadingResults}</div>;
  }

  // Audit #166: render-time read of the latest row-count mirror (totalRef) —
  // see its declaration above.
  // eslint-disable-next-line react-hooks/refs
  const { start, end } = visibleRange(scrollTop, viewportHeight, totalRef.current);
  const columns = cache.columns;
  // Fix #37: the row-number gutter is the grid's first fixed track.
  const template = `${GUTTER_WIDTH}px ${gridTemplate(columns.length, colWidths)}`;
  // Fix #23: while filtering, the displayed set is the in-memory list.
  const total = displayRows !== null ? displayRows.length : cache.totalRows;
  const filtering = filter.trim() !== "";

  return (
    <div className="nv-result-wrap">
      {filterOpen && (
        <div className="nv-grid-filter-bar">
          <input
            ref={filterRef}
            className="nv-grid-filter-input"
            value={filter}
            placeholder={t.editor.filterRowsPlaceholder}
            aria-label={t.editor.filterRowsPlaceholder}
            onChange={(e) => setFilter(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                // Audit #141: Escape first clears the filter so the rows come
                // back; a second Escape (filter already empty) closes the bar.
                if (filter !== "") setFilter("");
                else setFilterOpen(false);
              }
            }}
          />
          {fullLoading ? <span className="nv-grid-filter-note">{t.editor.filterLoading}</span> : null}
        </div>
      )}
      <div
        className="nv-result-grid"
        ref={scrollRef}
        onScroll={onScroll}
        onWheel={onWheel}
        onKeyDown={onKeyDown}
        tabIndex={0}
        role="grid"
        aria-label={t.editor.gridAria}
        // Audit #98: virtualized grids need an explicit row count so screen
        // readers can announce "row X of N" while only a window is rendered.
        aria-rowcount={total}
      >
        <div className="nv-grid-header" role="row" aria-rowindex={1} style={{ gridTemplateColumns: template }}>
          <div className="nv-grid-th nv-grid-th-gutter" role="columnheader" aria-label="#" />
          {columns.map((col, ci) => {
          // Fix #10: unnamed engine columns render as "column N", never a
          // dangling " (Type)" tooltip. Fix #15: the whole header cell is the
          // sort button (cycle asc → desc → original order).
          const label = columnLabel(col.name, ci);
          const dir = sort !== null && sort.column === col.name ? sort.direction : null;
          return (
            <div
              key={`${ci}:${col.name}`}
              className="nv-grid-th"
              // Audit #67: every data header cell is a real columnheader and
              // publishes the sort state (ARIA grid semantics).
              role="columnheader"
              aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none"}
              title={`${label} (${col.type_tag})`}
            >
              <button
                type="button"
                className="nv-grid-th-sort"
                title={dir === "asc" ? t.grid.sortDesc : dir === "desc" ? t.grid.sortNone : t.grid.sortAsc}
                aria-label={`${label}: ${dir ?? t.grid.sortNone}`}
                onClick={() => onSortClick(col.name)}
              >
                {label}
                <span className="nv-grid-sort-ind" aria-hidden>
                  {dir === "asc" ? " ▲" : dir === "desc" ? " ▼" : ""}
                </span>
              </button>
              <ColResizeHandle
                colIndex={ci}
                label={`${t.grid.resizeColumn} — ${label}`}
                onResize={resizeColumn}
                onReset={resetColumn}
              />
            </div>
          );
        })}
      </div>
      {total === 0 ? (
        <div className="nv-grid-note">{filtering ? t.editor.noFilterMatches : t.editor.noRows}</div>
      ) : (
        <div className="nv-grid-canvas" style={{ height: total * ROW_HEIGHT }}>
          {Array.from({ length: Math.max(0, end - start) }, (_, i) => {
            const rowIndex = start + i;
            const row = displayRows !== null ? displayRows[rowIndex] : currentRow(cache, rowIndex);
            return (
              <ResultRow
                key={rowIndex}
                rowIndex={rowIndex}
                row={row}
                colCount={columns.length}
                template={template}
                selectedCol={sel !== null && sel.row === rowIndex ? sel.col : null}
                nullLabel={t.editor.nullValue}
                onCtx={onRowCtx}
              />
            );
          })}
        </div>
      )}
      {/* Audit #92: row-count footer — the stored result set's size is always
          visible (the grid only renders a virtualized window, so without this
          a large/truncated-looking result is indistinguishable from a small
          one). While filtering: match count of the total. While the full-row
          load for filtering is in flight: the loading note. */}
      <div className="nv-grid-footer" role="status" aria-live="polite">
        {copiedFlash
          ? t.status.copied
          : filtering && fullLoading
            ? t.editor.filterLoading
            : filtering && displayRows !== null
              ? t.editor.filterMatchCount(displayRows.length, cache.totalRows)
              : t.editor.rowCount(cache.totalRows)}
      </div>
      {ctxMenu !== null && (
        // Fix #20/#22: shared clamped menu shell + copy-all-rows entry.
        <ContextMenu x={ctxMenu.x} y={ctxMenu.y} onClose={() => setCtxMenu(null)}>
          <button
            type="button"
            role="menuitem"
            className="nv-ctx-item"
            onClick={() => {
              void copyAllRows();
              setCtxMenu(null);
            }}
          >
            <span className="nv-ctx-check">
              <Icon name="copy" size={12} />
            </span>
            {t.editor.copyAllRows}
          </button>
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
        </ContextMenu>
      )}
      </div>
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
