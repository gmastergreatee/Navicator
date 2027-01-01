/**
 * CRUD data grid (M4 Stage C, docs/roadmap/m4-crud-grid.md).
 *
 * Virtualized editable grid over gridStore documents: windowed rendering
 * reuses ResultGrid's math (ROW_HEIGHT / visibleRange / cellDisplay), pages
 * are fetched on demand through the store (generation-aware dedupe), and the
 * edit buffer lives in gridStore.ts so closing/reopening the tab preserves
 * unsaved edits.
 *
 * Stage C interaction model (Stage D adds type-aware editors + the identity
 * toggle + the spreadsheet focus model; Stage E adds the diff review dialog +
 * the conflict reload/retry/force actions):
 * - Click selects a cell; double-click (or Enter/F2) starts an inline edit.
 * - Spreadsheet focus model (Stage D3): typing a printable character starts
 *   an edit seeded with that character (it replaces the cell content);
 *   Tab/Shift+Tab move the selection cell by cell in row-major order.
 * - Enter commits, Escape cancels, clicking away commits via blur.
 * - Ctrl+Z undoes the focused cell's last edit (stack semantics live in the store).
 * - Delete marks/unmarks the focused row for deletion (struck-through until
 *   saved); on an insert row it removes the row instead.
 * - Read-only gating: meta.read_only_reason, computed columns and identity
 *   columns are not editable — EXCEPT identity cells when the per-table
 *   "Allow identity editing" toggle is on (table-tab context menu, persisted
 *   in settings.gridIdentityEditing; an absent key follows the R1.8
 *   app-level default settings.grid.defaultIdentityEditing). Edit attempts on
 *   a gated cell are a silent no-op (no custom wording), matching Navicat's
 *   feedback model.
 */

import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type UIEvent,
  type WheelEvent,
} from "react";
import type { GridChange, GridColumn, GridMeta } from "../api";
import { en as t } from "../i18n/en";
import ColResizeHandle from "../components/ColResizeHandle";
import ContextMenu from "../components/ContextMenu";
import { Icon } from "../components/icons";
import { columnLabel } from "../util/columnLabel";
import { copyText, readText } from "../util/clipboard";
import { csvField } from "../util/rowCopy";
import { bumpRenderCounter, createFrameScheduler } from "../util/perf";
import { animateScroll, cancelScroll, isAnimatingScroll } from "../util/scroll";
import { pluralCount } from "../i18n/plural";
import type { GridSort } from "../api";
import { setGridIdentityEditing, useApp } from "../state/store";
import {
  MAX_COL_WIDTH,
  MIN_COL_WIDTH,
  gridTemplate,
  loadColWidths,
  saveColWidths,
  type ColWidths,
} from "../util/colWidths";
import { HEADER_HEIGHT, ROW_HEIGHT, cellDisplay, visibleRange } from "./ResultGrid";
import {
  addInsertRow,
  applySort,
  buildChanges,
  cellValue,
  coerceForColumn,
  docKey,
  ensurePage,
  gridStore,
  GRID_PAGE_SIZE,
  hasPendingChanges,
  isDirtyCell,
  openDoc,
  reloadDoc,
  removeInsertRow,
  rowToken,
  saveChanges,
  saveDoc,
  setCellEdit,
  setDocUiState,
  setInsertCell,
  toggleRowDeleted,
  undoCellEdit,
  undoInsertCellEdit,
  useGridStore,
  type CellEdit,
  type GridDoc,
  type InsertRowCells,
} from "./gridStore";

/** Fallback viewport height before the container is measured (jsdom: 0). */
const FALLBACK_VIEWPORT = 320;

/** Selection-token prefix for insert rows (they are not loaded rows). */
export const INSERT_TOKEN_PREFIX = "insert:";

/** One entry of the keyboard navigation order: loaded rows in page order,
 *  then insert rows. `rowIndex` is the absolute render index (used to keep a
 *  moved selection inside the viewport). */
interface NavEntry {
  token: string;
  kind: "existing" | "insert";
  rowIndex: number;
}

/** Current value of one existing cell: top of the edit stack, else loaded. */
function currentValue(doc: GridDoc, token: string, colIndex: number): unknown {
  if (doc.meta === null) return null;
  for (const [offset, rows] of doc.pages) {
    for (let ri = 0; ri < rows.length; ri += 1) {
      if (rowToken(doc.meta, offset, ri, rows[ri]) !== token) continue;
      const edit = doc.edits.get(token)?.get(colIndex);
      return cellValue(rows[ri][colIndex] ?? null, edit);
    }
  }
  return null;
}

/** Keyboard navigation order: every loaded row (page order), then inserts.
 *  `loadedEnd` is the absolute index just past the last loaded row — insert
 *  rows render after it. */
function navEntries(doc: GridDoc, loadedEnd: number): NavEntry[] {
  const entries: NavEntry[] = [];
  if (doc.meta !== null) {
    for (const offset of [...doc.pages.keys()].sort((a, b) => a - b)) {
      const rows = doc.pages.get(offset);
      if (rows === undefined) continue;
      for (let ri = 0; ri < rows.length; ri += 1) {
        entries.push({ token: rowToken(doc.meta, offset, ri, rows[ri]), kind: "existing", rowIndex: offset + ri });
      }
    }
  }
  for (let i = 0; i < doc.inserts.length; i += 1) {
    entries.push({ token: `${INSERT_TOKEN_PREFIX}${i}`, kind: "insert", rowIndex: loadedEnd + i });
  }
  return entries;
}

/** Absolute index just past the last loaded row. Prefers the server count;
 *  degrades to the deepest covered page window when totalRows is null. */
function loadedEndFor(doc: GridDoc): number {
  if (doc.totalRows !== null) return doc.totalRows;
  let end = 0;
  for (const [offset, rows] of doc.pages) end = Math.max(end, offset + rows.length);
  return end;
}

/** Fresh doc read — event handlers never trust a stale render closure. */
function docAt(key: string): GridDoc | undefined {
  return gridStore.getState().docs[key];
}

/** Is this column editable in the current document? Read-only targets and
 *  computed columns never are; identity columns are only editable when the
 *  per-table toggle is on (Stage D). Unknown indices (schema drift) are
 *  never editable. */
function columnEditable(meta: GridMeta, colIndex: number, identityAllowed: boolean): boolean {
  if (meta.read_only_reason !== null) return false;
  const col = meta.columns[colIndex];
  if (col === undefined) return false;
  if (col.computed) return false;
  if (col.identity && !identityAllowed) return false;
  return true;
}

// --- type-aware editor classification (M4 Stage D) ---------------------------------

/** Long-form columns open a modal textarea editor instead of the inline
 *  overlay: legacy LOBs (`text`/`ntext`), every `(max)` variant, and the
 *  free-form structured types (`xml`, `json`). */
export function isLongText(col: GridColumn): boolean {
  const tag = col.type_tag.toLowerCase();
  return (
    tag === "text" ||
    tag === "ntext" ||
    tag === "xml" ||
    tag === "json" ||
    tag.endsWith("(max)")
  );
}

/** Bit columns render as a checkbox toggle (values are booleans on the wire). */
export function isBit(col: GridColumn): boolean {
  return col.type_tag.toLowerCase() === "bit";
}

/** Date-only columns get the native date picker — the backend emits strict
 *  ISO `YYYY-MM-DD` for them, so seeding and commit are lossless. Datetime
 *  family keeps the text editor (space-separated wire format; a native
 *  datetime-local input would silently truncate seconds/milliseconds). */
export function isDateOnly(col: GridColumn): boolean {
  return col.type_tag.toLowerCase() === "date";
}

/** Draft text for one cell: the current value without the NULL ghost. */
function draftFor(doc: GridDoc, token: string | null, colIndex: number): string {
  if (token === null) return "";
  let value: unknown;
  if (token.startsWith(INSERT_TOKEN_PREFIX)) {
    const index = Number(token.slice(INSERT_TOKEN_PREFIX.length));
    value = doc.inserts[index]?.[colIndex];
  } else {
    value = currentValue(doc, token, colIndex);
  }
  if (value === null || value === undefined) return "";
  return cellDisplay(value).text;
}

/** Resolve the slice to render for one absolute row index. `token: null` /
 *  `row: null` mark a window that has not been fetched yet — empty cells,
 *  never fake NULLs (same contract as ResultGrid). */
type RowSlice =
  | { kind: "existing"; token: string | null; row: unknown[] | null }
  | { kind: "insert"; index: number };

function resolveRow(doc: GridDoc, rowIndex: number, loadedEnd: number): RowSlice {
  if (rowIndex >= loadedEnd) return { kind: "insert", index: rowIndex - loadedEnd };
  const meta = doc.meta;
  if (meta === null) return { kind: "existing", token: null, row: null };
  const off = Math.floor(rowIndex / GRID_PAGE_SIZE) * GRID_PAGE_SIZE;
  const rows = doc.pages.get(off);
  if (rows === undefined) return { kind: "existing", token: null, row: null };
  const ri = rowIndex - off;
  const row = rows[ri];
  if (row === undefined) return { kind: "existing", token: null, row: null };
  return { kind: "existing", token: rowToken(meta, off, ri, row), row };
}

/** Map a committed draft string to the wire value for one column. Empty text
 *  on a nullable column means NULL (spreadsheet convention); bit columns get
 *  their boolean coercion; everything else passes through verbatim — the
 *  backend binds via type precedence (Stage B probe-verified). */
function commitValue(raw: string, col: GridColumn): unknown {
  const coerced = coerceForColumn(raw, col.type_tag);
  if (coerced === "" && col.nullable) return null;
  return coerced;
}

/** Human-readable cell value for the review dialog; NULL renders as the
 *  literal string NULL (matches the grid's null display convention). */
export function formatCellValue(v: unknown): string {
  return v === null || v === undefined ? "NULL" : String(v);
}

/** Row-key chip text for the review dialog: the key-column values as a JSON
 *  token ("[1]"), or "?" when the table has no primary key. */
export function rowKeyLabel(original: [string, unknown][], meta: GridMeta): string {
  if (meta.key_columns.length === 0) return "?";
  return JSON.stringify(
    meta.key_columns.map((ci) => {
      const col = meta.columns[ci];
      const pair = col === undefined ? undefined : original.find(([n]) => n === col.name);
      return pair === undefined ? null : pair[1];
    }),
  );
}

/** One-line human description of a pending change for the review dialog
 *  (Stage E): row keys render as their JSON token, old→new pairs show the
 *  loaded value and the pending value. Exported for unit tests. */
export function describeChange(change: GridChange, meta: GridMeta): string {
  const keyLabel = (original: [string, unknown][]): string => rowKeyLabel(original, meta);
  if (change.op === "delete") return `${t.grid.reviewDelete} ${keyLabel(change.original)}`;
  if (change.op === "insert") {
    if (change.cells.length === 0) return t.grid.reviewInsertDefaults;
    return `${t.grid.reviewInsert}: ${change.cells.map(([n, v]) => `${n} = ${formatCellValue(v)}`).join(", ")}`;
  }
  const detail = change.changed
    .map(([n, v]) => {
      const old = change.original.find(([name]) => name === n)?.[1];
      return `${n}: ${formatCellValue(old)} → ${formatCellValue(v)}`;
    })
    .join(", ");
  return `${t.grid.reviewUpdate} ${keyLabel(change.original)}: ${detail}`;
}

// --- component -------------------------------------------------------------------

export interface CrudGridProps {
  connectionId: string;
  nodeId: string;
}

/** Perf pass §4: stable event handlers for memoized rows. Every handler reads
 *  FRESH store state internally (docAt), so their identities survive doc
 *  changes — a scroll-only update keeps them referentially equal. */
export interface CrudRowHandlers {
  onCellClick: (token: string, ci: number) => void;
  onStartEdit: (token: string, ci: number) => void;
  onApplyEdit: (token: string, ci: number, value: unknown) => void;
  onSetDraft: (draft: string | null) => void;
  onCommitDraft: () => void;
  onCancelDraft: () => void;
  onCommitNull: () => void;
  onRefocus: () => void;
}

/** Perf pass §4 test hook: counts CrudRow render bodies. */
export const crudRowRenders = { count: 0 };

export interface CrudRowProps {
  abs: number;
  rowIndex: number;
  top: number;
  template: string;
  kind: "insert" | "blank" | "existing";
  /** Row token for selection/edits: loaded token, or the insert token. */
  token: string | null;
  insertIndex: number;
  row: unknown[] | null;
  edits: Map<number, CellEdit> | null;
  insertCells: InsertRowCells | null;
  selectedCol: number | null;
  draftText: string | null;
  meta: GridColumn[];
  deleted: boolean;
  selectAll: boolean;
  hints: { removeInsertHint: string; deleteRowHint: string; setNull: string; nullValue: string };
  handlers: CrudRowHandlers;
}

/** Memoized row: a scroll-only update shifts the [start, end) window; rows
 *  that stay inside the new window keep IDENTICAL props (same row/edits
 *  object identity from the store, same selection, same handlers), so React
 *  skips their render instead of rebuilding every cell of every row. */
export const CrudRow = memo(function CrudRow(props: CrudRowProps): ReactNode {
  bumpRenderCounter(crudRowRenders);
  const {
    abs, rowIndex, top, template, kind, token, insertIndex, row, edits, insertCells,
    selectedCol, draftText, meta, deleted, selectAll, hints, handlers,
  } = props;

  /** Inline text editor (default for most column types). Enter commits,
   *  Escape cancels, blur commits — all race-free via fresh-state reads. */
  const draftInput = (): ReactNode => (
    <input
      className="nv-grid-cell-input"
      autoFocus
      value={draftText ?? ""}
      onChange={(ev) => handlers.onSetDraft(ev.target.value)}
      onKeyDown={(ev) => {
        ev.stopPropagation();
        if (ev.key === "Enter") {
          ev.preventDefault();
          handlers.onCommitDraft();
          handlers.onRefocus(); // audit #136 — keep the spreadsheet flow alive
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          handlers.onCancelDraft();
          handlers.onRefocus(); // audit #136
        }
      }}
      onBlur={() => handlers.onCommitDraft()}
    />
  );

  /** Bit editor: a checkbox that commits its boolean immediately on toggle. */
  const bitEditor = (tok: string, ci: number): ReactNode => (
    <input
      type="checkbox"
      className="nv-grid-cell-input nv-grid-bit-input"
      autoFocus
      checked={draftText === "true" || draftText === "1"}
      onChange={(ev) => {
        handlers.onApplyEdit(tok, ci, ev.target.checked);
        handlers.onSetDraft(null);
        handlers.onRefocus(); // audit #136 — the toggle closes the overlay
      }}
      onKeyDown={(ev) => {
        ev.stopPropagation();
        if (ev.key === "Escape") {
          ev.preventDefault();
          handlers.onCancelDraft();
          handlers.onRefocus(); // audit #136
        }
      }}
      onBlur={() => handlers.onSetDraft(null)}
    />
  );

  /** Date editor: the native picker; a COMPLETE date commits immediately. */
  const dateEditor = (tok: string, ci: number): ReactNode => (
    <input
      type="date"
      className="nv-grid-cell-input nv-grid-date-input"
      autoFocus
      value={draftText ?? ""}
      onChange={(ev) => {
        const v = ev.target.value;
        handlers.onSetDraft(v);
        if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
          handlers.onApplyEdit(tok, ci, v);
          handlers.onSetDraft(null);
          handlers.onRefocus(); // audit #136 — the complete date closes the overlay
        }
      }}
      onKeyDown={(ev) => {
        ev.stopPropagation();
        if (ev.key === "Enter") {
          ev.preventDefault();
          handlers.onCommitDraft();
          handlers.onRefocus(); // audit #136
        } else if (ev.key === "Escape") {
          ev.preventDefault();
          handlers.onCancelDraft();
          handlers.onRefocus(); // audit #136
        }
      }}
      onBlur={() => handlers.onCommitDraft()}
    />
  );

  /** The editor overlay for the cell being edited: type-aware editor plus an
   *  explicit NULL button on nullable columns. */
  const draftEditor = (tok: string, ci: number): ReactNode => {
    const col = meta[ci];
    if (col === undefined) return null; // schema drift — caller guards
    const editor = isBit(col) ? bitEditor(tok, ci) : isDateOnly(col) ? dateEditor(tok, ci) : draftInput();
    return (
      <div className="nv-grid-edit-overlay" onClick={(ev) => ev.stopPropagation()}>
        {editor}
        {col.nullable && (
          <button type="button" className="nv-grid-null-btn" title={hints.setNull} onClick={() => handlers.onCommitNull()}>
            {hints.nullValue}
          </button>
        )}
      </div>
    );
  };

  /** One cell: insert/blank/existing branches, NULL ghost, numeric alignment,
   *  dirty + selected states, or the edit overlay. */
  const cell = (ci: number): ReactNode => {
    const col = meta[ci];
    if (col === undefined) return <div key={ci} className="nv-grid-td" role="gridcell" />; // schema drift
    if (kind === "insert") {
      const tok = `${INSERT_TOKEN_PREFIX}${insertIndex}`;
      const selected = selectedCol === ci;
      const editing = selected && draftText !== null;
      const value = insertCells?.[ci];
      const display = value === undefined ? { text: "", isNull: false, numeric: false } : cellDisplay(value);
      return (
        <div
          key={ci}
          role="gridcell"
          className={`nv-grid-td${selected ? " selected" : ""}${display.numeric && !editing ? " num" : ""}`}
          title={col.name}
          onClick={() => handlers.onCellClick(tok, ci)}
          onDoubleClick={() => handlers.onStartEdit(tok, ci)}
        >
          {editing ? draftEditor(tok, ci) : display.text}
        </div>
      );
    }
    if (row === null || token === null) return <div key={ci} className="nv-grid-td" role="gridcell" />;
    const edit = edits?.get(ci);
    const selected = selectedCol === ci;
    const editing = selected && draftText !== null;
    // Show the CURRENT value (top of the edit stack), not the stale loaded one.
    const display = cellDisplay(cellValue(row[ci] ?? null, edit));
    const cls = `nv-grid-td${selected ? " selected" : ""}${isDirtyCell(edit) ? " dirty" : ""}`;
    return (
      <div
        key={ci}
        role="gridcell"
        className={`${cls}${display.numeric && !editing ? " num" : ""}`}
        title={col.name}
        onClick={() => handlers.onCellClick(token, ci)}
        onDoubleClick={() => handlers.onStartEdit(token, ci)}
      >
        {editing
          ? draftEditor(token, ci)
          : display.isNull
            ? <span className="nv-null">{hints.nullValue}</span>
            : display.text}
      </div>
    );
  };

  if (kind === "insert") {
    return (
      <div
        key={abs}
        className="nv-grid-row insert"
        role="row"
        aria-rowindex={rowIndex + 2}
        title={hints.removeInsertHint}
        style={{ top, gridTemplateColumns: template }}
      >
        {meta.map((_col, ci) => cell(ci))}
      </div>
    );
  }
  if (kind === "blank" || row === null || token === null) {
    // Unfetched window — empty cells, never fake NULLs.
    return (
      <div
        key={abs}
        className="nv-grid-row"
        role="row"
        aria-rowindex={rowIndex + 2}
        style={{ top, gridTemplateColumns: template }}
      >
        {meta.map((col) => (
          <div key={col.name} className="nv-grid-td" role="gridcell" />
        ))}
      </div>
    );
  }
  return (
    <div
      key={abs}
      className={`nv-grid-row${deleted ? " deleted" : ""}${selectAll ? " select-all" : ""}`}
      role="row"
      aria-rowindex={rowIndex + 2}
      title={hints.deleteRowHint}
      style={{ top, gridTemplateColumns: template }}
    >
      {meta.map((_col, ci) => cell(ci))}
    </div>
  );
});

/** CRUD grid tab content. Persistent state (rows, edits, selection, draft)
 *  lives in gridStore keyed by connection+node — closing and reopening the
 *  tab keeps unsaved work. Scroll position is component-local. */
export default function CrudGrid({ connectionId, nodeId }: CrudGridProps) {
  const store = useGridStore();
  const doc = store.docs[docKey(connectionId, nodeId)];
  const app = useApp();
  // Per-table identity opt-in (Stage D): absent/false keeps identity cells
  // read-only with a silent no-op; true lets changed values ride the UPDATE
  // and server errors surface verbatim. R1.8: an absent key follows the
  // app-level default (Settings > Grid > default identity editing) instead
  // of hard-coded read-only.
  const identityAllowed =
    app.settings.gridIdentityEditing[nodeId] ?? app.settings.grid.defaultIdentityEditing;
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(FALLBACK_VIEWPORT);
  // Table-tab context menu (Stage D): null = closed. Only offered when the
  // target has identity columns and is not read-only — nothing else to toggle.
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  // Long-value modal editor (Stage D): null = closed. Seeded from the cell's
  // current value when a long-text column starts editing instead of the
  // inline overlay.
  const [longText, setLongText] = useState<{ rowToken: string; colIndex: number; text: string } | null>(
    null,
  );
  // Diff review dialog (Stage E): null = closed. `excluded` holds the change
  // indices the user unchecked — those stay in the buffer for the next save.
  const [review, setReview] = useState<{ excluded: Set<number> } | null>(null);
  // M4 Stage F: client-side filter over the LOADED rows (case-insensitive
  // contains over every column's display text) and the jump-to-row field.
  const [filter, setFilter] = useState("");
  // Audit #96: reload armed inline confirm (dirty buffer discards edits).
  const [reloadArmed, setReloadArmed] = useState(false);
  // Disarm whenever the buffer goes clean (saved or reloaded) so the next
  // reload asks again if the user dirties it once more.
  useEffect(() => {
    // Audit #164: reactive disarm keyed on the external grid store — every
    // buffer change (save, reload, undo) must disarm, which no single event
    // handler can enumerate. The hasPendingChanges guard makes the set fire
    // only on the armed→clean transition (no repeated cascades); the rule
    // flags it conservatively because the trigger is store identity.
    const d = store.docs[docKey(connectionId, nodeId)];
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (d !== undefined && d.meta !== null && !hasPendingChanges(d)) setReloadArmed(false);
  }, [store, connectionId, nodeId]);
  const [gotoInput, setGotoInput] = useState("");
  const gotoInputRef = useRef<HTMLInputElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Perf pass §2: coalesce scroll events to one window update per frame
  // (latest wins); the callback reads scrollTop at frame time.
  const scrollSched = useRef(createFrameScheduler());
  useEffect(() => () => scrollSched.current.cancel(), []);

  // Audit #136: a keyboard-driven editor close unmounts the overlay and drops
  // focus to BODY — arrows/typing go dead until the next click. Every such
  // close returns focus to the grid container (spreadsheet convention).
  // Blur-driven commits deliberately do NOT call this: the user clicked
  // somewhere else and that element keeps focus.
  const refocusGrid = useCallback((): void => {
    scrollRef.current?.focus({ preventScroll: true });
  }, []);

  // Audit #143: undo the SELECTED cell's last edit. Shared by the in-grid
  // Ctrl+Z binding and the `nv-grid-undo` window event that Edit > Undo
  // dispatches on grid tabs (see editor/actions.ts). Insert rows have no
  // `edits` entries — their undo stacks live in `insertStacks`.
  const undoSelection = useCallback((): void => {
    const fresh = docAt(docKey(connectionId, nodeId));
    if (fresh === undefined) return;
    const sel = fresh.selectedCell;
    if (sel === null) return;
    if (sel.rowToken.startsWith(INSERT_TOKEN_PREFIX)) {
      undoInsertCellEdit(
        connectionId,
        nodeId,
        Number(sel.rowToken.slice(INSERT_TOKEN_PREFIX.length)),
        sel.colIndex,
      );
      return;
    }
    undoCellEdit(connectionId, nodeId, sel.rowToken, sel.colIndex);
  }, [connectionId, nodeId]);

  // Open on mount — idempotent: an existing doc (edits included) is not reloaded.
  useEffect(() => {
    void openDoc(connectionId, nodeId);
  }, [connectionId, nodeId]);

  // Measure the real viewport once rows exist (jsdom keeps it at 0; the
  // fallback stands in until the first scroll refines it — ResultGrid pattern).
  const hasMeta = doc !== undefined && doc.meta !== null;
  useEffect(() => {
    if (!hasMeta) return;
    const el = scrollRef.current;
    if (el !== null && el.clientHeight > HEADER_HEIGHT) {
      setViewportHeight(el.clientHeight - HEADER_HEIGHT);
    }
  }, [hasMeta]);

  // --- I-1: per-table column widths (drag-resized, persisted per table) ----

  const widthScope = `crud:${connectionId}:${nodeId}`;
  const [colWidths, setColWidths] = useState<ColWidths>({});
  // Latest widths, updated synchronously by the resize/reset handlers — the
  // save happens IN the handler, so no effect ordering can interleave a stale
  // width (same race ResultGrid documents; the load effect yields to
  // user-edited scopes via the marker the handlers set synchronously).
  const widthsRef = useRef<ColWidths>({});
  const editedScopes = useRef<Set<string>>(new Set());
  const lastScopeRef = useRef<string | null>(null);

  useEffect(() => {
    // Audit #152: on a scope change, forget the PREVIOUS scope's edit marker.
    // Every save is synchronous, so persisted data is already current, and
    // re-entering a scope must show THAT scope's widths — not the widths of
    // the scope last visited (the stale marker used to block the reload and
    // the grid kept the previous table's column widths). The marker still
    // covers the drag-before-effect race inside the current scope.
    const prev = lastScopeRef.current;
    if (prev !== null && prev !== widthScope) editedScopes.current.delete(prev);
    lastScopeRef.current = widthScope;
    if (editedScopes.current.has(widthScope)) return;
    const loaded = loadColWidths(widthScope);
    widthsRef.current = loaded;
    setColWidths(loaded);
  }, [widthScope]);

  /** Drag-resize one column: the FIRST delta of a drag anchors on the
   *  column's current width (persisted, else the header's measured width),
   *  then the cumulative delta moves absolutely — no state races.
   *  Audit #152: `widthScope` MUST be a dep — EditorWorkspace renders one
   *  CrudGrid instance per grid tab WITHOUT a key, so switching tabs changes
   *  the scope in place; a `[]`-memoized handler would persist the NEW
   *  table's widths under the OLD table's scope. */
  const resizeColumn = useCallback((ci: number, deltaPx: number, measuredPx: number): void => {
    const prev = widthsRef.current;
    const base = prev[ci] ?? measuredPx;
    const w = Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, base + deltaPx));
    const next = { ...prev, [ci]: w };
    widthsRef.current = next;
    editedScopes.current.add(widthScope);
    saveColWidths(widthScope, next);
    setColWidths(next);
  }, [widthScope]);

  /** Reset one column to the fluid default (double-click / Enter). */
  const resetColumn = useCallback((ci: number): void => {
    if (!(ci in widthsRef.current)) return;
    const next = { ...widthsRef.current };
    delete next[ci];
    widthsRef.current = next;
    editedScopes.current.add(widthScope);
    saveColWidths(widthScope, next);
    setColWidths(next);
  }, [widthScope]);

  // --- edit lifecycle --------------------------------------------------------------

  const selectCell = useCallback(
    (rowToken: string, colIndex: number): void => {
      setDocUiState(connectionId, nodeId, { selectedCell: { rowToken, colIndex } });
      // Keyboard focus model (Stage F): the grid container is focusable, and
      // selecting a cell moves focus to it so the container's key handler
      // (arrows/Tab/typing) works without a second click.
      scrollRef.current?.focus({ preventScroll: true });
    },
    [connectionId, nodeId],
  );

  /** Start editing one cell: select it and seed the draft from its current
   *  value. `seed` overrides the seed (Stage D3: a typed printable character
   *  replaces the cell content, spreadsheet-style). Gated by column
   *  editability (read-only targets, computed columns and — unless the toggle
   *  is on — identity columns). Setting the selection here is required — the
   *  overlay renders only for the selected cell. */
  const startEdit = useCallback(
    (rowToken: string, colIndex: number, seed?: string): void => {
      const fresh = docAt(docKey(connectionId, nodeId));
      if (fresh === undefined || fresh.meta === null) return;
      if (!columnEditable(fresh.meta, colIndex, identityAllowed)) return;
      // Long-form columns edit in a modal textarea — no inline draft.
      const col = fresh.meta.columns[colIndex];
      if (col !== undefined && isLongText(col)) {
        setDocUiState(connectionId, nodeId, { selectedCell: { rowToken, colIndex }, draftText: null });
        setLongText({ rowToken, colIndex, text: seed ?? draftFor(fresh, rowToken, colIndex) });
        return;
      }
      setDocUiState(connectionId, nodeId, {
        selectedCell: { rowToken, colIndex },
        draftText: seed ?? draftFor(fresh, rowToken, colIndex),
      });
    },
    [connectionId, nodeId, identityAllowed],
  );

  // Audit #145: paste the clipboard into the selected cell (seeds the editor —
  // Enter/Tab commits, Esc cancels). Shared by the in-grid Ctrl+V binding and
  // the `nv-grid-paste` window event that Edit > Paste dispatches on grid tabs.
  const pasteClipboard = useCallback((): void => {
    const fresh = docAt(docKey(connectionId, nodeId));
    if (fresh === undefined) return;
    const sel = fresh.selectedCell;
    if (sel === null) return;
    const token = sel.rowToken;
    const col = sel.colIndex;
    void readText().then((text) => {
      if (text === null || text === "") return;
      startEdit(token, col, text);
    });
  }, [connectionId, nodeId, startEdit]);

  /** Write one committed value into the edit buffer — insert rows go through
   *  setInsertCell, loaded rows through setCellEdit (stack semantics). */
  const applyEdit = useCallback(
    (token: string, colIndex: number, value: unknown): void => {
      if (token.startsWith(INSERT_TOKEN_PREFIX)) {
        setInsertCell(connectionId, nodeId, Number(token.slice(INSERT_TOKEN_PREFIX.length)), colIndex, value);
      } else {
        setCellEdit(connectionId, nodeId, token, colIndex, value);
      }
    },
    [connectionId, nodeId],
  );

  /** Commit the draft to the selected cell. Race-free: reads FRESH state and
   *  no-ops when the draft is already gone (Enter→commit→unmount→blur chain). */
  const commitDraft = useCallback((): void => {
    const fresh = docAt(docKey(connectionId, nodeId));
    if (fresh === undefined || fresh.meta === null || fresh.draftText === null) return;
    const sel = fresh.selectedCell;
    if (sel === null) {
      setDocUiState(connectionId, nodeId, { draftText: null });
      return;
    }
    const col = fresh.meta.columns[sel.colIndex];
    if (col === undefined || !columnEditable(fresh.meta, sel.colIndex, identityAllowed)) {
      setDocUiState(connectionId, nodeId, { draftText: null });
      return;
    }
    applyEdit(sel.rowToken, sel.colIndex, commitValue(fresh.draftText, col));
    setDocUiState(connectionId, nodeId, { draftText: null });
  }, [connectionId, nodeId, identityAllowed, applyEdit]);

  /** Explicit NULL (Stage D): the editor overlay's NULL button on nullable
   *  columns writes a real null without needing to clear text first. Same
   *  race-free fresh-state reads as commitDraft. */
  const commitNull = useCallback((): void => {
    const fresh = docAt(docKey(connectionId, nodeId));
    if (fresh === undefined || fresh.meta === null) return;
    const sel = fresh.selectedCell;
    if (sel === null) return;
    const col = fresh.meta.columns[sel.colIndex];
    if (col === undefined || !columnEditable(fresh.meta, sel.colIndex, identityAllowed)) {
      setDocUiState(connectionId, nodeId, { draftText: null });
      refocusGrid(); // audit #136
      return;
    }
    applyEdit(sel.rowToken, sel.colIndex, null);
    setDocUiState(connectionId, nodeId, { draftText: null });
    refocusGrid(); // audit #136 — the NULL button click closes the overlay
  }, [connectionId, nodeId, identityAllowed, applyEdit, refocusGrid]);

  /** Commit/cancel the long-value modal editor. Empty text on a nullable
   *  column follows the same empty→NULL convention as the inline editors.
   *  Audit #136: closing the modal returns focus to the grid container. */
  const commitLongText = useCallback((): void => {
    if (longText === null) return;
    const fresh = docAt(docKey(connectionId, nodeId));
    const col = fresh?.meta?.columns[longText.colIndex];
    if (fresh === undefined || fresh.meta === null || col === undefined) {
      setLongText(null);
      refocusGrid();
      return;
    }
    applyEdit(longText.rowToken, longText.colIndex, commitValue(longText.text, col));
    setLongText(null);
    refocusGrid();
  }, [longText, connectionId, nodeId, applyEdit, refocusGrid]);

  const cancelLongText = useCallback((): void => {
    setLongText(null);
    refocusGrid();
  }, [refocusGrid]);

  /** Cancel the draft (Escape). The subsequent blur sees a null draft and no-ops. */
  const cancelDraft = useCallback((): void => {
    setDocUiState(connectionId, nodeId, { draftText: null });
  }, [connectionId, nodeId]);

  // --- toolbar actions --------------------------------------------------------------

  /** Open the diff review dialog (Stage E): the Save button never dispatches
   *  directly — the user reviews the pending changes first. */
  const onSave = useCallback((): void => {
    setReview({ excluded: new Set() });
  }, []);

  /** Toggle one change's inclusion in the review dialog. */
  const onToggleReviewChange = useCallback((index: number): void => {
    setReview((prev) => {
      if (prev === null) return prev;
      const excluded = new Set(prev.excluded);
      if (excluded.has(index)) excluded.delete(index);
      else excluded.add(index);
      return { excluded };
    });
  }, []);

  /** Commit the checked changes (Stage E). The dialog closes; committed
   *  changes leave the buffer, unchecked ones stay for the next save.
   *  Audit #136: the dialog close returns focus to the grid container. */
  const onReviewCommit = useCallback(
    (checked: GridChange[]): void => {
      setReview(null);
      refocusGrid();
      void saveChanges(connectionId, nodeId, checked, false);
    },
    [connectionId, nodeId, refocusGrid],
  );

  /** Audit #164: review-dialog Save handler. The subset is derived HERE (in
   *  the click handler) instead of the dialog JSX capturing `checked` via an
   *  inline arrow — the inline arrow made the JSX operand a ref-reading
   *  closure (react-hooks/refs "passing a ref to a function may read its
   *  value during render"); passing `onReviewCommitChecked` directly keeps
   *  the operand a plain function reference. */
  const onReviewCommitChecked = useCallback(
    (): void => {
      if (review === null) return;
      const changes = buildChanges(doc);
      onReviewCommit(changes.filter((_, i) => !review.excluded.has(i)));
    },
    [review, doc, onReviewCommit],
  );

  /** Close the review dialog without committing (Cancel / scrim click). */
  const closeReview = useCallback((): void => {
    setReview(null);
    refocusGrid(); // audit #136
  }, [refocusGrid]);

  /** Conflict follow-ups (Stage E): re-send the full buffer — Retry as-is,
   *  Force with key-only WHERE conditions (overwrites conflicting rows). */
  const onRetry = useCallback((): void => {
    void saveDoc(connectionId, nodeId, false);
  }, [connectionId, nodeId]);

  const onForce = useCallback((): void => {
    void saveDoc(connectionId, nodeId, true);
  }, [connectionId, nodeId]);

  /** Audit #96: reload discards the whole edit buffer, so a dirty buffer
   *  arms an inline two-step confirm (the #60 pattern); the second click
   *  reloads. A clean buffer stays one click. Saving first (pending -> false)
   *  reverts the button to the direct path. The doc is read from the store at
   *  click time (no stale closure — `pending` is derived after early returns). */
  const onReload = useCallback((): void => {
    const fresh = gridStore.getState().docs[docKey(connectionId, nodeId)];
    const dirty = fresh !== undefined && fresh.meta !== null && hasPendingChanges(fresh);
    if (dirty && !reloadArmed) {
      setReloadArmed(true);
      return;
    }
    setReloadArmed(false);
    void reloadDoc(connectionId, nodeId);
  }, [connectionId, nodeId, reloadArmed]);

  /** Append an insert row, scroll to it and select its first editable column. */
  const onAddRow = useCallback((): void => {
    const index = addInsertRow(connectionId, nodeId);
    if (index === null) return;
    const fresh = docAt(docKey(connectionId, nodeId));
    if (fresh === undefined || fresh.meta === null) return;
    let col = 0;
    for (let ci = 0; ci < fresh.meta.columns.length; ci += 1) {
      if (columnEditable(fresh.meta, ci, identityAllowed)) {
        col = ci;
        break;
      }
    }
    setDocUiState(connectionId, nodeId, {
      selectedCell: { rowToken: `${INSERT_TOKEN_PREFIX}${index}`, colIndex: col },
    });
    // I-1 focus flow: hand keyboard focus to the grid container so typing
    // immediately starts editing the new row's first editable cell
    // (the Stage D3 type-to-edit model) — no second click needed.
    scrollRef.current?.focus({ preventScroll: true });
    const el = scrollRef.current;
    if (el !== null) {
      // Scroll to the bottom so the new row is visible (the browser clamps).
      el.scrollTop = (loadedEndFor(fresh) + fresh.inserts.length) * ROW_HEIGHT;
      setScrollTop(el.scrollTop);
    }
  }, [connectionId, nodeId, identityAllowed]);

  // --- context menu (Stage D identity toggle) --------------------------------------

  /** Right-click over the grid: offer the per-table "Allow identity editing"
   *  toggle when the target has identity columns and is editable at all.
   *  Otherwise fall through to the native menu (nothing to toggle here). */
  const onContextMenu = useCallback(
    (e: MouseEvent<HTMLDivElement>): void => {
      const fresh = docAt(docKey(connectionId, nodeId));
      if (fresh === undefined || fresh.meta === null) return;
      const hasIdentity = fresh.meta.columns.some((c) => c.identity);
      if (!hasIdentity || fresh.meta.read_only_reason !== null) return;
      e.preventDefault();
      setCtxMenu({ x: e.clientX, y: e.clientY });
    },
    [connectionId, nodeId],
  );

  /** Flip the toggle for this table and close the menu. Persistence goes
   *  through settings.gridIdentityEditing (SQLite-backed, per node id; an
   *  explicit boolean wins over the R1.8 app-level default). */
  const onToggleIdentity = useCallback((): void => {
    void setGridIdentityEditing(nodeId, !identityAllowed);
    setCtxMenu(null);
  }, [nodeId, identityAllowed]);

  // --- scroll -----------------------------------------------------------------------

  const onScroll = useCallback(
    (e: UIEvent<HTMLDivElement>): void => {
      const el = e.currentTarget;
      scrollSched.current.schedule(() => {
        // Mid-jump animation: intermediate positions must not re-window —
        // the final position re-fires a scroll event once the animator ends.
        if (isAnimatingScroll(el)) return;
        setScrollTop(el.scrollTop);
        const fresh = docAt(docKey(connectionId, nodeId));
        if (fresh === undefined || fresh.meta === null) return;
        const totalRendered = loadedEndFor(fresh) + fresh.inserts.length;
        if (totalRendered === 0) return;
        const viewport = Math.max(ROW_HEIGHT, el.clientHeight - HEADER_HEIGHT);
        const { start, end } = visibleRange(el.scrollTop, viewport, totalRendered);
        // Fetch every missing PAGE_SIZE window covering the visible range. The
        // store dedupes cached/in-flight windows and drops stale generations.
        for (
          let off = Math.floor(start / GRID_PAGE_SIZE) * GRID_PAGE_SIZE;
          off < end;
          off += GRID_PAGE_SIZE
        ) {
          if (!fresh.pages.has(off)) void ensurePage(connectionId, nodeId, off);
        }
      });
    },
    [connectionId, nodeId],
  );

  // Perf pass §4: user wheel input cancels a jump animation outright —
  // the scroll handler then takes over from the current position.
  const onWheel = useCallback((e: WheelEvent<HTMLDivElement>): void => {
    cancelScroll(e.currentTarget);
  }, []);

  // --- M4 Stage F: navigation ------------------------------------------------------

  /** Palette/Menu "Go to Row"/"Filter Grid" focus requests (window events
   *  dispatched by the menu/palette handlers). */
  useEffect(() => {
    const onGoto = (): void => {
      gotoInputRef.current?.focus();
      gotoInputRef.current?.select();
    };
    const onFilter = (): void => {
      filterInputRef.current?.focus();
      filterInputRef.current?.select();
    };
    window.addEventListener("nv-grid-goto-row", onGoto);
    window.addEventListener("nv-grid-filter", onFilter);
    // Audit #143: Edit > Undo (and any other global undo route) lands here on
    // grid tabs — same path as the in-grid Ctrl+Z binding.
    const onUndo = (): void => {
      undoSelection();
    };
    // Audit #145: Edit > Paste lands here on grid tabs — same path as the
    // in-grid Ctrl+V binding.
    const onPaste = (): void => {
      pasteClipboard();
    };
    window.addEventListener("nv-grid-undo", onUndo);
    window.addEventListener("nv-grid-paste", onPaste);
    return () => {
      window.removeEventListener("nv-grid-goto-row", onGoto);
      window.removeEventListener("nv-grid-filter", onFilter);
      window.removeEventListener("nv-grid-undo", onUndo);
      window.removeEventListener("nv-grid-paste", onPaste);
    };
  }, [undoSelection, pasteClipboard]);

  /** Jump to an absolute row index: fetch its page and scroll it into view.
   *  Clamped to [0, totalRows-1] when the count is known; unfetched windows
   *  render empty cells and the scroll handler fetches on demand. */
  const gotoRow = useCallback(
    async (rowIndex: number): Promise<void> => {
      const fresh = docAt(docKey(connectionId, nodeId));
      if (fresh === undefined || fresh.meta === null) return;
      const max =
        fresh.totalRows !== null ? Math.max(0, fresh.totalRows - 1) : Number.MAX_SAFE_INTEGER;
      const idx = Math.min(max, Math.max(0, Math.trunc(rowIndex)));
      const off = Math.floor(idx / GRID_PAGE_SIZE) * GRID_PAGE_SIZE;
      await ensurePage(connectionId, nodeId, off);
      const el = scrollRef.current;
      if (el !== null) {
        // Perf pass §4: lerp the jump (motion-gated). The window state moves
        // immediately so the just-fetched page renders during the scroll.
        const target = idx * ROW_HEIGHT;
        setScrollTop(target);
        void animateScroll(el, target);
      }
    },
    [connectionId, nodeId],
  );

  /** Header sort cycle: none → asc → desc → none. Server-side reload through
   *  the store (keyed tables keep their edit buffer; heaps clear it). A failed
   *  sort surfaces verbatim via the load-error banner. */
  const onSortClick = useCallback(
    (colIndex: number): void => {
      const fresh = docAt(docKey(connectionId, nodeId));
      if (fresh === undefined || fresh.meta === null) return;
      const col = fresh.meta.columns[colIndex];
      if (col === undefined) return;
      const cur = fresh.sort;
      let next: GridSort | null;
      if (cur !== null && cur.column === col.name) {
        next = cur.direction === "asc" ? { column: col.name, direction: "desc" } : null;
      } else {
        next = { column: col.name, direction: "asc" };
      }
      void applySort(connectionId, nodeId, next);
    },
    [connectionId, nodeId],
  );

  /** Commit the jump-to-row field: 1-based row number, clamped to the table. */
  const onGotoSubmit = useCallback((): void => {
    const n = Number(gotoInput.trim());
    if (!Number.isFinite(n) || n < 1) return;
    void gotoRow(Math.trunc(n) - 1);
  }, [gotoInput, gotoRow]);

  // --- keyboard -----------------------------------------------------------------------

  const onKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>): void => {
      // The review dialog owns the keyboard while it is up.
      if (review !== null) {
        if (e.key === "Escape") {
          e.preventDefault();
          setReview(null);
        }
        return;
      }
      // The open context menu owns the keyboard while it is up.
      if (ctxMenu !== null) {
        if (e.key === "Escape") {
          e.preventDefault();
          setCtxMenu(null);
        }
        return;
      }
      // The long-value modal owns the keyboard while it is open. Its textarea
      // stops propagation anyway — this backstop closes on Escape if focus ever
      // lands outside it (e.g. after clicking a non-focusable area of the card).
      if (longText !== null) {
        if (e.key === "Escape") {
          e.preventDefault();
          setLongText(null);
        }
        return;
      }
      const fresh = docAt(docKey(connectionId, nodeId));
      if (fresh === undefined || fresh.meta === null) return;
      // While editing the input owns the keys (it stops propagation); this is
      // a belt-and-braces guard so container keys never fight the draft.
      if (fresh.draftText !== null) return;
      const meta = fresh.meta;
      if (meta.columns.length === 0) return;
      const entries = navEntries(fresh, loadedEndFor(fresh));
      if (entries.length === 0) return;

      const sel = fresh.selectedCell;
      const idx = sel === null ? -1 : entries.findIndex((en) => en.token === sel.rowToken);
      const curIdx = idx === -1 ? 0 : idx;
      const curCol = idx !== -1 && sel !== null ? sel.colIndex : 0;

      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const delta = e.key === "ArrowDown" ? 1 : -1;
        const next = entries[Math.min(entries.length - 1, Math.max(0, curIdx + delta))];
        // Spreadsheet convention: vertical moves keep the column (clamped for
        // schema drift); horizontal moves stay on this row.
        const col = Math.min(meta.columns.length - 1, Math.max(0, curCol));
        setDocUiState(connectionId, nodeId, { selectedCell: { rowToken: next.token, colIndex: col } });
        return;
      }
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        const delta = e.key === "ArrowRight" ? 1 : -1;
        const col = Math.min(meta.columns.length - 1, Math.max(0, curCol + delta));
        setDocUiState(connectionId, nodeId, { selectedCell: { rowToken: entries[curIdx].token, colIndex: col } });
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        // Spreadsheet convention (Stage D3): Tab/Shift+Tab move the selection
        // cell by cell in row-major order (existing rows, then insert rows),
        // clamped at both ends. No selection → Tab starts at the first cell,
        // Shift+Tab at the last.
        const colCount = meta.columns.length;
        const total = entries.length * colCount;
        const rowIdx = sel === null ? -1 : entries.findIndex((en) => en.token === sel.rowToken);
        const curColSafe = sel === null ? 0 : Math.min(colCount - 1, Math.max(0, sel.colIndex));
        const curFlat = rowIdx === -1 || sel === null ? -1 : rowIdx * colCount + curColSafe;
        const delta = e.shiftKey ? -1 : 1;
        // No selection → Tab starts at the first cell, Shift+Tab at the last;
        // with a selection, move one cell and clamp at both ends.
        const next =
          curFlat === -1
            ? delta === 1
              ? 0
              : total - 1
            : Math.min(total - 1, Math.max(0, curFlat + delta));
        const target = entries[Math.floor(next / colCount)];
        setDocUiState(connectionId, nodeId, {
          selectedCell: { rowToken: target.token, colIndex: next % colCount },
        });
        return;
      }
      if (e.key === "Enter" || e.key === "F2") {
        e.preventDefault();
        selectCell(entries[curIdx].token, curCol);
        startEdit(entries[curIdx].token, curCol);
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        if (sel === null) return;
        if (sel.rowToken.startsWith(INSERT_TOKEN_PREFIX)) {
          removeInsertRow(connectionId, nodeId, Number(sel.rowToken.slice(INSERT_TOKEN_PREFIX.length)));
          setDocUiState(connectionId, nodeId, { selectedCell: null });
        } else {
          toggleRowDeleted(connectionId, nodeId, sel.rowToken);
        }
        return;
      }
      // Spreadsheet focus model (Stage D3): typing a printable character on a
      // selected cell starts editing seeded with that character — it replaces
      // the cell content. Modifier combos (Ctrl+Z & friends) and control keys
      // are excluded; the editable-column gate inside startEdit keeps gated
      // cells a silent no-op, matching Navicat's feedback model.
      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && sel !== null) {
        e.preventDefault();
        startEdit(sel.rowToken, sel.colIndex, e.key);
        return;
      }
      // Audit #86: Ctrl/Cmd+A selects every row (highlight), clearing any
      // single-cell selection. The draft guard above keeps this out of the
      // inline editor's way (the input owns Ctrl+A while editing).
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        setDocUiState(connectionId, nodeId, { selectedCell: null, selectAll: true });
        return;
      }
      // Audit #91 (Navicat parity): Ctrl/Cmd+D duplicates the selected row —
      // a copy of its editable cells becomes a new insert row and is selected.
      // Identity/computed/read-only columns are skipped (same gating as
      // type-to-edit) so the copy is saveable. Duplicating an insert row keeps
      // adjacency; duplicating a loaded row appends after the insert block
      // (loaded rows always render before inserts).
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
        e.preventDefault();
        if (sel === null) return;
        const entry = entries.find((en) => en.token === sel.rowToken);
        if (entry === undefined) return;
        if (meta.read_only_reason !== null) return;
        const cells: Record<number, unknown> = {};
        if (entry.kind === "insert") {
          Object.assign(cells, fresh.inserts[entry.rowIndex - loadedEndFor(fresh)] ?? {});
        } else {
          for (let ci = 0; ci < meta.columns.length; ci += 1) {
            if (!columnEditable(meta, ci, identityAllowed)) continue;
            cells[ci] = currentValue(fresh, entry.token, ci);
          }
        }
        const at =
          entry.kind === "insert" ? entry.rowIndex - loadedEndFor(fresh) + 1 : undefined;
        const index = addInsertRow(connectionId, nodeId, { at, cells });
        if (index === null) return;
        setDocUiState(connectionId, nodeId, {
          selectedCell: { rowToken: `${INSERT_TOKEN_PREFIX}${index}`, colIndex: 0 },
        });
        scrollRef.current?.focus({ preventScroll: true });
        const el = scrollRef.current;
        if (el !== null) {
          el.scrollTop = (loadedEndFor(fresh) + fresh.inserts.length) * ROW_HEIGHT;
          setScrollTop(el.scrollTop);
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        undoSelection(); // audit #143 — insert-row aware
        return;
      }
      // Fix #24: Ctrl+C copies the selected cell's CURRENT value (top of the
      // edit stack; insert-row drafts included) as a single CSV field —
      // spreadsheet convention, matching ResultGrid's row copy.
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
        e.preventDefault();
        if (sel === null) return;
        const entry = entries.find((en) => en.token === sel.rowToken);
        if (entry === undefined) return;
        const ci = Math.min(meta.columns.length - 1, Math.max(0, sel.colIndex));
        const value =
          entry.kind === "insert"
            ? fresh.inserts[entry.rowIndex - loadedEndFor(fresh)]?.[ci]
            : currentValue(fresh, entry.token, ci);
        void copyText(csvField(value));
      }
      // Fix #55: Ctrl/Cmd+V pastes the clipboard text into the selected cell
      // by seeding the editor with it (Enter/Tab commits, Esc cancels) — the
      // same gated path as type-to-edit, so identity/gated columns stay
      // no-ops and an empty clipboard is a silent no-op. Audit #145 shares
      // this path with Edit > Paste via the nv-grid-paste event.
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") {
        e.preventDefault();
        pasteClipboard();
      }
    },
    [connectionId, nodeId, selectCell, startEdit, pasteClipboard, ctxMenu, longText, review, identityAllowed, undoSelection],
  );

  // --- render -------------------------------------------------------------------------

  /** Click selects; clicking the already-selected cell starts editing. Reads
   *  FRESH state (the closure's `sel` can be stale) and ignores clicks inside
   *  its own overlay — those bubble up from the input and must not re-seed the
   *  draft mid-edit. */
  const handleCellClick = useCallback(
    (token: string, ci: number): void => {
      const fresh = docAt(docKey(connectionId, nodeId));
      if (fresh === undefined) return;
      const selFresh = fresh.selectedCell;
      const same = selFresh !== null && selFresh.rowToken === token && selFresh.colIndex === ci;
      if (same && fresh.draftText !== null) return; // click inside the live overlay
      selectCell(token, ci);
      if (same) startEdit(token, ci);
    },
    [connectionId, nodeId, selectCell, startEdit],
  );

  /** Perf pass §4: stable draft writer + stable handler bundle handed to the
   *  memoized rows — unstable identities would defeat the row memo. */
  const setDraft = useCallback(
    (draft: string | null): void => {
      setDocUiState(connectionId, nodeId, { draftText: draft });
    },
    [connectionId, nodeId],
  );

  const rowHandlers = useMemo<CrudRowHandlers>(
    () => ({
      onCellClick: handleCellClick,
      onStartEdit: startEdit,
      onApplyEdit: applyEdit,
      onSetDraft: setDraft,
      onCommitDraft: commitDraft,
      onCancelDraft: cancelDraft,
      onCommitNull: commitNull,
      onRefocus: refocusGrid,
    }),
    [handleCellClick, startEdit, applyEdit, setDraft, commitDraft, cancelDraft, commitNull, refocusGrid],
  );

  // t is a module-level catalog: identities never change across renders.
  const rowHints = useMemo(
    () => ({
      removeInsertHint: t.grid.removeInsertHint,
      deleteRowHint: t.grid.deleteRowHint,
      setNull: t.grid.setNull,
      nullValue: t.editor.nullValue,
    }),
    [],
  );

  if (doc === undefined || (doc.meta === null && doc.loadError === null)) {
    return <div className="nv-grid-note">{t.grid.loadingRows}</div>;
  }
  if (doc.meta === null) {
    // loadError is set here — surface it with a retry (openDoc re-attempts).
    return (
      <div className="nv-grid-error">
        <Icon name="alert" size={12} /> {doc.loadError}{" "}
        <button type="button" className="nv-btn sm" onClick={() => void openDoc(connectionId, nodeId)}>
          {t.grid.retry}
        </button>
      </div>
    );
  }

  const meta = doc.meta;
  const loadedEnd = loadedEndFor(doc);
  const totalRendered = loadedEnd + doc.inserts.length;
  // M4 Stage F: the filter applies to the LOADED rows only (case-insensitive
  // contains over every column's display text); unfetched windows never match.
  // The render list compacts matched rows so virtualization stays contiguous.
  const filterQ = filter.trim().toLowerCase();
  const filterActive = filterQ !== "";
  const matchesValues = (values: unknown[]): boolean =>
    values.some((v) => v !== null && v !== undefined && String(v).toLowerCase().includes(filterQ));
  const renderList: { abs: number; slice: RowSlice }[] = [];
  for (let abs = 0; abs < totalRendered; abs += 1) {
    const slice = resolveRow(doc, abs, loadedEnd);
    if (slice.kind === "insert") {
      const cells = doc.inserts[slice.index];
      if (!filterActive || matchesValues(meta.columns.map((_c, ci) => cells?.[ci]))) {
        renderList.push({ abs, slice });
      }
    } else if (!filterActive) {
      renderList.push({ abs, slice });
    } else if (slice.row !== null && matchesValues(slice.row)) {
      renderList.push({ abs, slice });
    }
  }
  const { start, end } = visibleRange(scrollTop, viewportHeight, renderList.length);
  // Audit #100: loaded-row match count for the pager's live range readout.
  // Insert rows are excluded — the filter is a loaded-rows concept.
  const filterMatches = renderList.filter((entry) => entry.slice.kind === "existing").length;
  const template = gridTemplate(meta.columns.length, colWidths);
  const keySet = new Set(meta.key_columns);
  const editable = meta.read_only_reason === null;
  const pending = hasPendingChanges(doc);
  // Audit #149: pager edge states. Buttons that cannot move the viewport get a
  // real disabled state instead of silent no-ops — top edge at scrollTop 0,
  // bottom edge when the content fits the viewport (single-page tables) or the
  // scroll is already at its max. Unknown row counts keep the pager fully
  // probeable (all four enabled, as before).
  const contentHeight = totalRendered * ROW_HEIGHT;
  const pagerReady = !doc.loading && doc.totalRows !== null;
  const topEdgeDisabled = !pagerReady || scrollTop <= 0;
  const bottomEdgeDisabled = !pagerReady || contentHeight <= scrollTop + viewportHeight;
  const sel = doc.selectedCell;

  // Heading for the long-value modal editor (Stage D): column name + type,
  // degrading to a generic label if schema drift removed the column.
  let longTextHeading: string = t.grid.editValue;
  if (longText !== null) {
    const ltCol = meta.columns[longText.colIndex];
    if (ltCol !== undefined) longTextHeading = `${ltCol.name} (${ltCol.type_tag})`;
  }

  return (
    <>
      <div className="nv-crud-toolbar">
        {meta.read_only_reason !== null && (
          <span className="nv-crud-banner">
            {t.grid.readOnly.replace("{reason}", meta.read_only_reason)}
          </span>
        )}
        {doc.warning !== null && <span className="nv-crud-banner warn">{doc.warning}</span>}
        {doc.saveError !== null && <span className="nv-crud-banner warn">{doc.saveError}</span>}
        {doc.loadError !== null && (
          // M4 Stage F: a failed sort/load surfaces verbatim; Retry re-runs the
          // same request (the doc keeps its sort until one succeeds).
          <span className="nv-crud-banner warn">
            {doc.loadError}{" "}
            <button
              type="button"
              className="nv-btn sm"
              onClick={() => void applySort(connectionId, nodeId, doc.sort)}
            >
              {t.grid.retry}
            </button>
          </span>
        )}
        {doc.lastResult !== null && !doc.lastResult.committed && (
          <span className="nv-crud-conflict">
            <span className="nv-crud-banner warn">
              {/* Fix #2: proper English pluralization. */}
              {pluralCount(doc.lastResult.conflict_indices.length, "conflicting change")} — nothing was saved
            </span>
            <button type="button" className="nv-btn sm" title={t.grid.retryTitle} onClick={onRetry}>
              {t.grid.retry}
            </button>
            <button type="button" className="nv-btn sm" title={t.grid.forceTitle} onClick={onForce}>
              {t.grid.force}
            </button>
          </span>
        )}
        <input
          ref={filterInputRef}
          className="nv-grid-filter"
          placeholder={t.grid.filterTitle}
          aria-label={t.grid.filterTitle}
          value={filter}
          onChange={(ev) => setFilter(ev.target.value)}
          onKeyDown={(ev) => {
            ev.stopPropagation();
            // Audit #141: Escape clears the filter (rows come back).
            if (ev.key === "Escape") setFilter("");
          }}
        />
        <span className="nv-crud-spacer" />
        <button
          type="button"
          className="nv-btn sm"
          title={t.grid.saveTitle}
          disabled={!pending || doc.saving}
          onClick={onSave}
        >
          {t.grid.save}
        </button>
        <button
          type="button"
          className={reloadArmed ? "nv-btn sm danger armed" : "nv-btn sm"}
          title={reloadArmed ? t.grid.reloadConfirm : t.grid.reloadTitle}
          onClick={onReload}
        >
          {reloadArmed ? t.grid.reloadConfirm : t.grid.reload}
        </button>
        <button
          type="button"
          className="nv-btn sm"
          title={t.grid.addRowTitle}
          disabled={!editable || doc.saving}
          onClick={onAddRow}
        >
          {t.grid.addRow}
        </button>
      </div>
      <div
        className="nv-result-grid"
        ref={scrollRef}
        tabIndex={0}
        // Audit #48: ResultGrid parity — the editable grid is a role=grid
        // with an accessible name, not an anonymous scroll box.
        role="grid"
        aria-label={t.grid.gridAria}
        // Audit #98: parity with ResultGrid — explicit row count for the
        // virtualized editable grid (omitted when the server total is unknown).
        aria-rowcount={doc.totalRows ?? undefined}
        onScroll={onScroll}
        onWheel={onWheel}
        onKeyDown={onKeyDown}
        onContextMenu={onContextMenu}
      >
        <div className="nv-grid-header" role="row" aria-rowindex={1} style={{ gridTemplateColumns: template }}>
          {meta.columns.map((col, ci) => {
            const dir = doc.sort !== null && doc.sort.column === col.name ? doc.sort.direction : null;
            // Fix #10: unnamed engine columns render as "column N".
            const label = columnLabel(col.name, ci);
            // Audit #109: ResultGrid parity (#67) — the editable grid's header
            // cells are columnheaders publishing aria-sort, so screen readers
            // can associate columns with their cells.
            return (
              <div
                key={`${ci}:${col.name}`}
                className="nv-grid-th"
                title={`${label} (${col.type_tag})`}
                role="columnheader"
                aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none"}
              >
                {keySet.has(ci) && (
                  <span className="nv-grid-th-key">
                    <Icon name="key" size={12} />
                  </span>
                )}
                {col.identity && (
                  <span className="nv-grid-th-identity" title={t.grid.identityColumn}>
                    <Icon name="identity" size={12} />
                  </span>
                )}
                <button
                  type="button"
                  className="nv-grid-th-sort"
                  // Audit #46: the tooltip advertises the NEXT action (what a
                  // click does), matching ResultGrid — not the current state.
                  title={dir === "asc" ? t.grid.sortDesc : dir === "desc" ? t.grid.sortNone : t.grid.sortAsc}
                  aria-label={`${label}: ${dir ?? t.grid.sortNone}`}
                  onClick={() => onSortClick(ci)}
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
        {renderList.length === 0 ? (
          <div className="nv-grid-note">
            {filterActive ? t.grid.noFilterMatches : t.editor.noRows}
          </div>
        ) : (
          <div className="nv-grid-canvas" style={{ height: renderList.length * ROW_HEIGHT }}>
            {Array.from({ length: Math.max(0, end - start) }, (_, i) => {
              const entry = renderList[start + i];
              const rowIndex = start + i;
              const slice = entry.slice;
              const kind =
                slice.kind === "insert"
                  ? "insert"
                  : slice.row === null || slice.token === null
                    ? "blank"
                    : "existing";
              const token = slice.kind === "insert" ? `${INSERT_TOKEN_PREFIX}${slice.index}` : slice.token;
              return (
                <CrudRow
                  key={entry.abs}
                  abs={entry.abs}
                  rowIndex={rowIndex}
                  top={rowIndex * ROW_HEIGHT}
                  template={template}
                  kind={kind}
                  token={token}
                  insertIndex={slice.kind === "insert" ? slice.index : -1}
                  row={slice.kind === "insert" ? null : slice.row}
                  edits={kind === "existing" && token !== null ? doc.edits.get(token) ?? null : null}
                  insertCells={slice.kind === "insert" ? doc.inserts[slice.index] ?? null : null}
                  selectedCol={sel !== null && sel.rowToken === token ? sel.colIndex : null}
                  draftText={doc.draftText}
                  meta={meta.columns}
                  deleted={kind === "existing" && token !== null && doc.deleted.has(token)}
                  selectAll={doc.selectAll}
                  hints={rowHints}
                  handlers={rowHandlers}
                />
              );
            })}
          </div>
        )}
      </div>
      <div className="nv-grid-pager">
        <span className="nv-grid-range" role="status" aria-live="polite">
          {/* Audit #100: while filtering, the range slot becomes the match
              count ("N of M rows match.") over the loaded rows — an empty
              grid then reads as "no matches", never as a lost result. */}
          {filterActive
            ? t.editor.filterMatchCount(filterMatches, loadedEnd)
            : doc.totalRows !== null
              ? t.grid.rowsRange
                  .replace("{a}", String(Math.min(start + 1, doc.totalRows)))
                  .replace("{b}", String(Math.min(end, doc.totalRows)))
                  .replace("{n}", String(doc.totalRows))
              : ""}
        </span>
        <button
          type="button"
          className="nv-btn sm"
          title={t.grid.firstPage}
          disabled={topEdgeDisabled}
          onClick={() => void gotoRow(0)}
        >
          «
        </button>
        <button
          type="button"
          className="nv-btn sm"
          title={t.grid.prevPage}
          disabled={topEdgeDisabled}
          onClick={() => void gotoRow((Math.floor(start / GRID_PAGE_SIZE) - 1) * GRID_PAGE_SIZE)}
        >
          ‹
        </button>
        <button
          type="button"
          className="nv-btn sm"
          title={t.grid.nextPage}
          disabled={bottomEdgeDisabled}
          onClick={() => void gotoRow((Math.floor(start / GRID_PAGE_SIZE) + 1) * GRID_PAGE_SIZE)}
        >
          ›
        </button>
        <button
          type="button"
          className="nv-btn sm"
          title={t.grid.lastPage}
          disabled={bottomEdgeDisabled}
          onClick={() => void gotoRow((doc.totalRows ?? 1) - 1)}
        >
          »
        </button>
        <input
          ref={gotoInputRef}
          className="nv-grid-goto"
          placeholder={t.grid.gotoRowTitle}
          aria-label={t.grid.gotoRowTitle}
          value={gotoInput}
          onChange={(ev) => setGotoInput(ev.target.value)}
          onKeyDown={(ev) => {
            ev.stopPropagation();
            if (ev.key === "Enter") {
              ev.preventDefault();
              onGotoSubmit();
            }
          }}
        />
        <button
          type="button"
          className="nv-btn sm"
          disabled={doc.totalRows === null}
          onClick={onGotoSubmit}
        >
          {t.grid.goto}
        </button>
      </div>
      {ctxMenu !== null && (
        // Audit #68: shared ContextMenu — viewport-edge clamping + Escape
        // handling, same contract as every other in-app context menu.
        <ContextMenu x={ctxMenu.x} y={ctxMenu.y} onClose={() => setCtxMenu(null)}>
          <button
            type="button"
            className="nv-ctx-item"
            role="menuitemcheckbox"
            aria-checked={identityAllowed}
            onClick={onToggleIdentity}
          >
            <span className="nv-ctx-check">{identityAllowed ? <Icon name="check" size={12} /> : null}</span>
            {t.grid.allowIdentityEditing}
          </button>
        </ContextMenu>
      )}
      {longText !== null && (
        // Long-value modal editor (Stage D): textarea for long-form columns.
        // Scrim click and Escape cancel; Save or Ctrl+Enter commits.
        <div className="nv-overlay nv-modal-overlay" onClick={cancelLongText}>
          <div
            className="nv-modal-card nv-grid-text-card"
            role="dialog"
            aria-modal="true"
            aria-label={t.grid.editValue}
            onClick={(ev) => ev.stopPropagation()}
          >
            <div className="nv-grid-text-head">{longTextHeading}</div>
            <textarea
              className="nv-grid-text-area"
              autoFocus
              value={longText.text}
              onChange={(ev) => setLongText({ ...longText, text: ev.target.value })}
              onKeyDown={(ev) => {
                ev.stopPropagation();
                if (ev.key === "Escape") {
                  ev.preventDefault();
                  cancelLongText();
                } else if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
                  ev.preventDefault();
                  commitLongText();
                }
              }}
            />
            <div className="nv-grid-text-actions">
              <button type="button" className="nv-btn" onClick={cancelLongText}>
                {t.editor.cancel}
              </button>
              <button type="button" className="nv-btn primary" onClick={commitLongText}>
                {t.grid.save}
              </button>
            </div>
          </div>
        </div>
      )}
      {review !== null &&
        (() => {
          // Diff review dialog (Stage E): one structured card per pending change
          // (op pill + key chip + old → new value chips) with a per-change toggle;
          // Save commits the checked subset, unchecked changes stay in the buffer.
          const changes = buildChanges(doc);
          const checked = changes.filter((_, i) => !review.excluded.has(i));
          const opLabel = (op: GridChange["op"]): string =>
            op === "update" ? t.grid.reviewUpdate : op === "insert" ? t.grid.reviewInsert : t.grid.reviewDelete;
          return (
            <div className="nv-overlay nv-modal-overlay" onClick={closeReview}>
              <div
                className="nv-modal-card nv-review-card"
                role="dialog"
                aria-modal="true"
                aria-label={t.grid.reviewTitle}
                onClick={(ev) => ev.stopPropagation()}
              >
                <div className="nv-review-head">
                  <span className="nv-review-title">{t.grid.reviewTitle}</span>
                  <span className="nv-review-count">{changes.length}</span>
                </div>
                <div className="nv-review-list">
                  {changes.map((change, i) => {
                    const isChecked = !review.excluded.has(i);
                    return (
                      <label key={i} className={`nv-review-row${isChecked ? "" : " off"}`}>
                        <input
                          type="checkbox"
                          checked={isChecked}
                          onChange={() => onToggleReviewChange(i)}
                          aria-label={describeChange(change, meta)}
                        />
                        <span className={`nv-review-op op-${change.op}`}>{opLabel(change.op)}</span>
                        {change.op !== "insert" && (
                          <span className="nv-review-key">{rowKeyLabel(change.original, meta)}</span>
                        )}
                        <span className="nv-review-text">
                          {change.op === "update" &&
                            change.changed.map(([name, value]) => (
                              <span className="nv-review-diff" key={name}>
                                <span className="nv-review-col">{name}</span>
                                <span className="nv-review-old">
                                  {formatCellValue(change.original.find(([n]) => n === name)?.[1])}
                                </span>
                                <span className="nv-review-arrow">→</span>
                                <span className="nv-review-new">{formatCellValue(value)}</span>
                              </span>
                            ))}
                          {change.op === "insert" &&
                            (change.cells.length === 0 ? (
                              <span className="nv-review-defaults">{t.grid.reviewInsertDefaults}</span>
                            ) : (
                              change.cells.map(([name, value]) => (
                                <span className="nv-review-diff" key={name}>
                                  <span className="nv-review-col">{name}</span>
                                  <span className="nv-review-new">{formatCellValue(value)}</span>
                                </span>
                              ))
                            ))}
                        </span>
                      </label>
                    );
                  })}
                </div>
                <div className="nv-review-foot">
                  <span className="nv-review-selected">
                    {t.grid.reviewSelected.replace("{a}", String(checked.length)).replace("{b}", String(changes.length))}
                  </span>
                  <button type="button" className="nv-btn" onClick={closeReview}>
                    {t.editor.cancel}
                  </button>
                  <button
                    type="button"
                    className="nv-btn primary"
                    disabled={checked.length === 0}
                    onClick={onReviewCommitChecked}
                  >
                    {checked.length === 1
                      ? t.grid.reviewSaveOne
                      : t.grid.reviewSaveMany.replace("{n}", String(checked.length))}
                  </button>
                </div>
              </div>
            </div>
          );
        })()}
    </>
  );
}
