/**
 * CRUD grid document store (M4 Stage C, docs/roadmap/m4-crud-grid.md).
 *
 * Observable container in the same style as src/state/store.ts and
 * workspace.ts: a private state object, listener set, exported action
 * functions. One document per connection + node pair holds everything the
 * grid UI needs: loaded pages (keyset-paginated via api.tableOpen), the edit
 * buffer, insert rows, delete marks, save state and load generation.
 *
 * Edit-buffer semantics (full semantics in Stage C + D; diff review lands in
 * Stage E):
 * - A cell edit is a STACK of successive edited values; the top is current.
 *   undoCell pops one entry — restoring an INTERMEDIATE value; with an empty
 *   stack the cell reverts to its original loaded value.
 * - A cell is dirty when its stack is non-empty and the top differs from the
 *   original (strict equality — grid values are JSON scalars per the backend
 *   conventions: binary as bare hex string, numeric as full-precision string).
 * - Rows are addressed by a TOKEN: JSON.stringify of the key-column values
 *   when meta.key_columns is non-empty; heap tables fall back to a
 *   position-based token within the load generation (saves clear/rebase
 *   buffers, so drift is acceptable).
 *
 * Save flow (Stage E): build changes -> api.tableSave -> committed removes
 * the committed changes from the buffer (edits revert, delete marks clear,
 * insert rows drop) and reloads page 0; conflicts keep the buffer and record
 * lastResult. The review dialog can save a SUBSET — uncommitted changes stay
 * in the buffer for the next save.
 */

import { useSyncExternalStore } from "react";
import type { GridChange, GridMeta, GridSaveResult, GridSort } from "../api";
import { tableOpen, tableSave } from "../api";
import { friendlySaveError } from "./saveErrors";

/** One cell's edit history: the loaded original plus every successive edit. */
export interface CellEdit {
  original: unknown;
  /** Successive edited values; top of stack = current value. */
  stack: unknown[];
}

/** A pending insert row: only cells the user actually provided (untouched
 *  columns take their defaults server-side). */
export type InsertRowCells = Record<number, unknown>;

export interface GridDoc {
  loading: boolean;
  loadError: string | null;
  /** Edit metadata from the last successful open (columns, key, read-only). */
  meta: GridMeta | null;
  /** Loaded pages keyed by PAGE_SIZE-aligned offset. */
  pages: Map<number, unknown[][]>;
  totalRows: number | null;
  warning: string | null;
  /** M4 Stage F: the server-side sort in effect for page loads (null = the
   *  backend's default order). Survives reloads; cleared only by another
   *  sort. */
  sort: GridSort | null;
  saving: boolean;
  saveError: string | null;
  lastResult: GridSaveResult | null;
  /** Row token -> cell edits. */
  edits: Map<string, Map<number, CellEdit>>;
  /** Audit #143: undo history for INSERT-row cell edits, keyed
   *  `${index}:${colIndex}` (insert rows have no stable token — their index
   *  shifts on removal/commit, so stacks rebase with the rows). Top of each
   *  stack = the current cell value; an empty stack drops the cell entirely. */
  insertStacks: Map<string, unknown[]>;
  deleted: Set<string>;
  inserts: InsertRowCells[];
  /** Bumped on every reload so stale in-flight page responses are dropped. */
  generation: number;
  /** UI state (selection/draft) — component-local concerns kept here so the
   *  grid survives tab switches without losing focus context. */
  selectedCell: { rowToken: string; colIndex: number } | null;
  draftText: string | null;
  /** Audit #86: Ctrl+A selects every row (any explicit cell selection clears
   *  it — setDocUiState enforces that by contract). */
  selectAll: boolean;
}

export interface GridStoreState {
  docs: Record<string, GridDoc>;
}

const initialState: GridStoreState = { docs: {} };

type Listener = () => void;

class GridStore {
  private state: GridStoreState = initialState;
  private listeners = new Set<Listener>();

  getState = (): GridStoreState => this.state;

  subscribe = (fn: Listener): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  set(patch: Partial<GridStoreState>): void {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  /** Patch one doc immutably. No-op when the doc does not exist. */
  patchDoc(key: string, patch: Partial<GridDoc>): void {
    const doc = this.state.docs[key];
    if (!doc) return;
    this.set({ docs: { ...this.state.docs, [key]: { ...doc, ...patch } } });
  }

  replaceAll(state: GridStoreState): void {
    this.state = state;
    for (const fn of this.listeners) fn();
  }
}

export const gridStore = new GridStore();

/** React binding for the grid store (same pattern as useApp/useEditorWorkspace). */
export function useGridStore(): GridStoreState {
  return useSyncExternalStore(gridStore.subscribe, gridStore.getState);
}

// --- pure helpers -------------------------------------------------------------

/** Document key: connection + node pair. */
export function docKey(connectionId: string, nodeId: string): string {
  return `${connectionId}\u0000${nodeId}`;
}

/** M4 Stage F: true when at least one grid document exists. Menu/palette
 *  gating reads this at build time; subscribers re-render on store changes. */
export function hasGridDoc(): boolean {
  return Object.keys(gridStore.getState().docs).length > 0;
}

/** Rows per table_open fetch window (same cadence as the result grid). */
export const GRID_PAGE_SIZE = 500;

/** Row token for one loaded row. Keyed tables: JSON of the key-column values
 *  (collision-free for composite keys). Heap tables: position within the doc
 *  ("pos:<offset>:<rowIndex>") — stable only until a reload rebases it. */
export function rowToken(meta: GridMeta, offset: number, rowIndex: number, row: unknown[]): string {
  if (meta.key_columns.length > 0) {
    return JSON.stringify(meta.key_columns.map((ci) => row[ci] ?? null));
  }
  return `pos:${offset}:${rowIndex}`;
}

/** Audit #111: scalar equality with numeric-vs-numeric-string tolerance. The
 *  wire delivers integral numerics as JSON numbers, but a committed cell edit
 *  stays a string (coerceForColumn only rewrites bit columns), so strict
 *  equality marks a committed-as-typed value dirty even when it renders
 *  identically to the loaded value — the phantom "Id: 1 → 1" review entry and
 *  the enabled-with-no-edits Save button. Only plain-integer pairs are
 *  compared numerically (BigInt — exact beyond 2^53); everything else falls
 *  back to strict equality. */
export function scalarEquals(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const num = typeof a === "number" ? a : typeof b === "number" ? b : null;
  const str = typeof a === "string" ? a : typeof b === "string" ? b : null;
  if (num === null || str === null) return false;
  if (!Number.isInteger(num)) return false;
  const trimmed = str.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) return false;
  try {
    return BigInt(trimmed) === BigInt(num);
  } catch {
    return false;
  }
}

/** True when a cell edit is dirty (stack non-empty, top differs from the
 *  original — audit #111: number-vs-numeric-string drift does not count). */
export function isDirtyCell(edit: CellEdit | undefined): boolean {
  if (edit === undefined || edit.stack.length === 0) return false;
  return !scalarEquals(edit.stack[edit.stack.length - 1], edit.original);
}

/** Current value of a cell: top of the edit stack, else the original. */
export function cellValue(original: unknown, edit: CellEdit | undefined): unknown {
  if (edit === undefined || edit.stack.length === 0) return original;
  return edit.stack[edit.stack.length - 1];
}

/** Coerce a typed-in string to the column's wire type before saving. Bit
 *  columns arrive as booleans from the backend, so "true"/"false"/"1"/"0"
 *  strings become real booleans (clean bit binding instead of relying on the
 *  engine's nvarchar→bit conversion). Everything else passes through verbatim —
 *  the backend binds via type precedence (Stage B probe-verified: guid/money/
 *  decimal/datetime2 all match against nvarchar-bound params). */
export function coerceForColumn(value: unknown, typeTag: string): unknown {
  if (typeof value !== "string") return value;
  if (typeTag.toLowerCase() !== "bit") return value;
  const lower = value.trim().toLowerCase();
  if (lower === "true" || lower === "1") return true;
  if (lower === "false" || lower === "0") return false;
  return value; // let the engine reject it verbatim
}

/** Leniently parse an inserted identity value. SCOPE_IDENTITY() comes back as
 *  numeric(38,0) regardless of the identity column type, so values arrive as
 *  strings — scale-0 renders "4.0" with a trailing ".0". Split on "." and take
 *  the integer part; non-numeric input yields null (defensive). */
export function parseIdentityValue(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const intPart = value.split(".")[0];
    if (intPart === "" || !/^-?\d+$/.test(intPart)) return null;
    const n = Number(intPart);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

/** Build the full original-row pairs (every column, in column order). */
function originalPairs(meta: GridMeta, row: unknown[]): [string, unknown][] {
  return meta.columns.map((col, ci) => [col.name, row[ci] ?? null]);
}

/** True when every cell of a doc's edit buffer is clean (no updates/deletes/
 *  inserts pending). */
export function hasPendingChanges(doc: GridDoc): boolean {
  if (doc.inserts.length > 0 || doc.deleted.size > 0) return true;
  for (const cells of doc.edits.values()) {
    for (const edit of cells.values()) {
      if (isDirtyCell(edit)) return true;
    }
  }
  return false;
}

/** Pure change builder: walks every loaded page and emits updates/deletes in
 *  page order, then inserts. Delete wins over edits on the same row. Original
 *  pairs use meta.columns[i].name + the loaded value; changed cells carry only
 *  dirty ones (coerced per column type). */
export function buildChanges(doc: GridDoc): GridChange[] {
  const changes: GridChange[] = [];
  if (doc.meta === null) return changes;
  const meta = doc.meta;

  for (const offset of [...doc.pages.keys()].sort((a, b) => a - b)) {
    const rows = doc.pages.get(offset);
    if (rows === undefined) continue;
    for (let ri = 0; ri < rows.length; ri += 1) {
      const row = rows[ri];
      const token = rowToken(meta, offset, ri, row);
      if (doc.deleted.has(token)) {
        changes.push({ op: "delete", original: originalPairs(meta, row) });
        continue; // delete wins over edits on the same row
      }
      const cells = doc.edits.get(token);
      if (cells === undefined) continue;
      const changed: [string, unknown][] = [];
      for (const [ciStr, edit] of cells) {
        if (!isDirtyCell(edit)) continue;
        const ci = Number(ciStr);
        const col = meta.columns[ci];
        if (col === undefined) continue; // schema drift since load — skip
        changed.push([col.name, coerceForColumn(cellValue(edit.original, edit), col.type_tag)]);
      }
      if (changed.length > 0) {
        changes.push({ op: "update", original: originalPairs(meta, row), changed });
      }
    }
  }

  for (const cells of doc.inserts) {
    const pairs: [string, unknown][] = [];
    for (const ciStr of Object.keys(cells)) {
      const ci = Number(ciStr);
      const col = meta.columns[ci];
      if (col === undefined) continue; // schema drift since load — skip
      pairs.push([col.name, coerceForColumn(cells[ci], col.type_tag)]);
    }
    changes.push({ op: "insert", cells: pairs });
  }

  return changes;
}

// --- internals -----------------------------------------------------------------

/** In-flight page loads: `${docKey}\u0000${offset}` -> generation at fetch
 *  start. Dedupe is generation-aware so a reload/commit that bumps the
 *  generation can immediately refetch the same offset (the stale response
 *  still dies on its own generation check). */
const inflightPages = new Map<string, number>();
/** True while a save is in flight per doc key (blocks overlapping saves). */
const savingDocs = new Set<string>();

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function blankDoc(): GridDoc {
  return {
    loading: false,
    loadError: null,
    meta: null,
    pages: new Map(),
    totalRows: null,
    warning: null,
    sort: null,
    saving: false,
    saveError: null,
    lastResult: null,
    edits: new Map(),
    insertStacks: new Map(),
    deleted: new Set(),
    inserts: [],
    generation: 0,
    selectedCell: null,
    draftText: null,
    selectAll: false,
  };
}

/** Ensure the doc entry exists; returns its key. */
function ensureDoc(connectionId: string, nodeId: string): string {
  const key = docKey(connectionId, nodeId);
  if (gridStore.getState().docs[key] === undefined) {
    gridStore.set({ docs: { ...gridStore.getState().docs, [key]: blankDoc() } });
  }
  return key;
}

// --- actions -------------------------------------------------------------------

/** Open a grid document. Idempotent: an existing doc is NOT reloaded (unsaved
 *  edits survive tab close/reopen — the buffer is keyed by connection+node).
 *  A fresh doc loads its first page immediately. */
export async function openDoc(connectionId: string, nodeId: string): Promise<void> {
  const key = ensureDoc(connectionId, nodeId);
  const doc = gridStore.getState().docs[key];
  if (doc === undefined || doc.meta !== null || doc.loading) return; // already loaded/loading
  await loadPage(key, connectionId, nodeId, 0);
}

/** Fetch one PAGE_SIZE-aligned page into the doc. Stale responses (a reload
 *  bumped the generation mid-flight) are dropped. */
async function loadPage(
  key: string,
  connectionId: string,
  nodeId: string,
  offset: number,
): Promise<void> {
  const genKey = `${key}\u0000${offset}`;
  const currentGen = gridStore.getState().docs[key]?.generation ?? 0;
  const inflightGen = inflightPages.get(genKey);
  if (inflightGen !== undefined && inflightGen === currentGen) return; // same-generation fetch in flight
  inflightPages.set(genKey, currentGen);
  gridStore.patchDoc(key, { loading: true, loadError: null });
  try {
    const sort = gridStore.getState().docs[key]?.sort ?? null;
    const result = await tableOpen(connectionId, nodeId, offset, GRID_PAGE_SIZE, sort ?? undefined);
    if ((gridStore.getState().docs[key]?.generation ?? 0) !== currentGen) return; // stale
    gridStore.patchDoc(key, {
      loading: false,
      loadError: null,
      meta: result.meta,
      pages: new Map(gridStore.getState().docs[key]?.pages ?? new Map()).set(offset, result.page.rows),
      totalRows: result.page.total_rows,
      warning: result.page.warning,
    });
  } catch (e) {
    if ((gridStore.getState().docs[key]?.generation ?? 0) !== currentGen) return; // stale
    gridStore.patchDoc(key, { loading: false, loadError: errText(e) });
  } finally {
    // Only clear the slot when it still belongs to THIS fetch — a newer
    // generation may have already started its own request under the same key.
    if (inflightPages.get(genKey) === currentGen) inflightPages.delete(genKey);
  }
}

/** Fetch a page on demand (scroll past loaded rows). No-op when cached or in
 *  flight. */
export async function ensurePage(connectionId: string, nodeId: string, offset: number): Promise<void> {
  const key = docKey(connectionId, nodeId);
  const doc = gridStore.getState().docs[key];
  if (doc === null || doc === undefined) return;
  if (doc.pages.has(offset)) return;
  await loadPage(key, connectionId, nodeId, offset);
}

/** M4 Stage F: switch the server-side sort and reload page 0. Bumps the
 *  generation (stale in-flight responses drop) and clears cached pages.
 *  Keyed tables keep their edit buffer — row tokens are key-column values,
 *  stable across sorts; heap tables clear it (position tokens shift). `sort`
 *  null restores the backend's default order. A failed sort leaves the doc in
 *  its new state with `loadError` set — Retry re-runs the same request. */
export async function applySort(
  connectionId: string,
  nodeId: string,
  sort: GridSort | null,
): Promise<void> {
  const key = ensureDoc(connectionId, nodeId);
  const doc = gridStore.getState().docs[key];
  if (doc === undefined) return;
  const keepBuffer = doc.meta !== null && doc.meta.key_columns.length > 0;
  gridStore.patchDoc(key, {
    sort,
    generation: doc.generation + 1,
    pages: new Map(),
    totalRows: null,
    ...(keepBuffer ? {} : { edits: new Map(), insertStacks: new Map(), deleted: new Set(), inserts: [] }),
  });
  await loadPage(key, connectionId, nodeId, 0);
}

/** Set one cell's edited value (pushes onto the edit stack). Setting a value
 *  equal to the ORIGINAL pops it off — restoring any intermediate value below.
 *  Audit #111: equality is representation-tolerant (scalarEquals), and
 *  committing the loaded value on a never-edited cell creates NO entry — a
 *  pristine buffer stays pristine (no phantom review entry, Save stays off). */
export function setCellEdit(
  connectionId: string,
  nodeId: string,
  token: string,
  colIndex: number,
  value: unknown,
): void {
  const key = docKey(connectionId, nodeId);
  const doc = gridStore.getState().docs[key];
  if (doc === undefined || doc.meta === null) return;
  const original = findOriginal(doc, token, colIndex);
  if (original === undefined) return; // row not loaded (or column drifted)

  const cells = new Map(doc.edits.get(token) ?? new Map<number, CellEdit>());
  const existing = cells.get(colIndex);
  if (existing !== undefined && scalarEquals(value, existing.original)) {
    // Reverted to original: pop this entry, keeping intermediate history.
    const stack = existing.stack.slice(0, -1);
    cells.set(colIndex, { original: existing.original, stack });
  } else if (existing !== undefined) {
    cells.set(colIndex, { original: existing.original, stack: [...existing.stack, value] });
  } else if (scalarEquals(value, original.value)) {
    // Audit #111: committing the loaded value is a no-op — leave the buffer
    // untouched (do not create an entry that only ever renders identically).
    return;
  } else {
    cells.set(colIndex, { original: original.value, stack: [value] });
  }
  const edits = new Map(doc.edits);
  edits.set(token, cells);
  gridStore.patchDoc(key, { edits });
}

/** Undo one cell edit: pops the top of the stack (restores an intermediate
 *  value; empty stack reverts to the original). No-op on clean cells. */
export function undoCellEdit(connectionId: string, nodeId: string, token: string, colIndex: number): void {
  const key = docKey(connectionId, nodeId);
  const doc = gridStore.getState().docs[key];
  if (doc === undefined) return;
  const cells = doc.edits.get(token);
  if (cells === undefined) return;
  const edit = cells.get(colIndex);
  if (edit === undefined || edit.stack.length === 0) return;

  const nextCells = new Map(cells);
  nextCells.set(colIndex, { original: edit.original, stack: edit.stack.slice(0, -1) });
  const edits = new Map(doc.edits);
  if (nextCells.size === 0) edits.delete(token);
  else edits.set(token, nextCells);
  gridStore.patchDoc(key, { edits });
}

/** Toggle a row's delete mark (delete wins over edits at save time). */
export function toggleRowDeleted(connectionId: string, nodeId: string, token: string): void {
  const key = docKey(connectionId, nodeId);
  const doc = gridStore.getState().docs[key];
  if (doc === undefined) return;
  const deleted = new Set(doc.deleted);
  if (deleted.has(token)) deleted.delete(token);
  else deleted.add(token);
  gridStore.patchDoc(key, { deleted });
}

/** Add an insert row. Returns its index (inserts render after loaded rows).
 *  Audit #91: optional `at` index (clamped) inserts at a position instead of
 *  the end, and optional `cells` seeds the row's values — the duplicate-row
 *  path uses both; the plain Add-row path stays append-empty. */
export function addInsertRow(
  connectionId: string,
  nodeId: string,
  opts?: { at?: number; cells?: InsertRowCells },
): number | null {
  const key = docKey(connectionId, nodeId);
  const doc = gridStore.getState().docs[key];
  if (doc === undefined) return null;
  const inserts = [...doc.inserts];
  const at =
    opts?.at === undefined
      ? inserts.length
      : Math.min(Math.max(0, Math.trunc(opts.at)), inserts.length);
  inserts.splice(at, 0, opts?.cells ?? {});
  gridStore.patchDoc(key, { inserts });
  return at;
}

/** Remove an insert row by index (no-op out of range). Audit #143: its undo
 *  stacks drop and later rows rebase. */
export function removeInsertRow(connectionId: string, nodeId: string, index: number): void {
  const key = docKey(connectionId, nodeId);
  const doc = gridStore.getState().docs[key];
  if (doc === undefined) return;
  if (index < 0 || index >= doc.inserts.length) return;
  const inserts = doc.inserts.filter((_, i) => i !== index);
  gridStore.patchDoc(key, {
    inserts,
    insertStacks: rebaseInsertStacks(doc.insertStacks, new Set([index])),
  });
}

/** Set one insert row's cell value. Audit #143: every committed value pushes
 *  onto the cell's undo stack (undoInsertCellEdit pops it). */
export function setInsertCell(
  connectionId: string,
  nodeId: string,
  index: number,
  colIndex: number,
  value: unknown,
): void {
  const key = docKey(connectionId, nodeId);
  const doc = gridStore.getState().docs[key];
  if (doc === undefined) return;
  const cells = doc.inserts[index];
  if (cells === undefined) return;
  const inserts = doc.inserts.map((c, i) => (i === index ? { ...c, [colIndex]: value } : c));
  const cellKey = `${index}:${colIndex}`;
  const insertStacks = new Map(doc.insertStacks);
  insertStacks.set(cellKey, [...(doc.insertStacks.get(cellKey) ?? []), value]);
  gridStore.patchDoc(key, { inserts, insertStacks });
}

/** Audit #143: undo one insert row's cell edit — pops the top of the stack
 *  (restoring the previous value; an empty stack drops the cell so it falls
 *  back to its server-side default). No-op out of range or on clean cells. */
export function undoInsertCellEdit(
  connectionId: string,
  nodeId: string,
  index: number,
  colIndex: number,
): void {
  const key = docKey(connectionId, nodeId);
  const doc = gridStore.getState().docs[key];
  if (doc === undefined) return;
  if (doc.inserts[index] === undefined) return;
  const cellKey = `${index}:${colIndex}`;
  const stack = doc.insertStacks.get(cellKey);
  if (stack === undefined || stack.length === 0) return;

  const next = stack.slice(0, -1);
  const insertStacks = new Map(doc.insertStacks);
  const inserts =
    next.length === 0
      ? doc.inserts.map((c, i) => {
          if (i !== index) return c;
          const rest: InsertRowCells = { ...c };
          delete rest[colIndex];
          return rest;
        })
      : doc.inserts.map((c, i) =>
          i === index ? { ...c, [colIndex]: next[next.length - 1] } : c,
        );
  if (next.length === 0) insertStacks.delete(cellKey);
  else insertStacks.set(cellKey, next);
  gridStore.patchDoc(key, { inserts, insertStacks });
}

/** Audit #143: insert-cell stacks are keyed by row index — when rows are
 *  removed (manually or by a committed save) every later index shifts down by
 *  one. Removed rows' stacks drop; survivors rebase. */
function rebaseInsertStacks(
  stacks: Map<string, unknown[]>,
  removed: Set<number>,
): Map<string, unknown[]> {
  if (removed.size === 0) return stacks;
  const next = new Map<string, unknown[]>();
  for (const [key, stack] of stacks) {
    const sep = key.indexOf(":");
    const idx = Number(key.slice(0, sep));
    if (removed.has(idx)) continue;
    let shift = 0;
    for (const r of removed) if (r < idx) shift += 1;
    next.set(`${idx - shift}${key.slice(sep)}`, stack);
  }
  return next;
}

/** Find the loaded row token for one change's original pairs. Keyed tables:
 *  rebuild the token from the key-column values (same shape as rowToken).
 *  Heap tables: scan loaded rows for a full-column-equality match. Returns
 *  null when no loaded row matches (schema drift). */
function tokenForChange(doc: GridDoc, original: [string, unknown][]): string | null {
  const meta = doc.meta;
  if (meta === null) return null;
  if (meta.key_columns.length > 0) {
    const values = meta.key_columns.map((ci) => {
      const col = meta.columns[ci];
      const pair = col === undefined ? undefined : original.find(([n]) => n === col.name);
      return pair === undefined ? null : pair[1];
    });
    return JSON.stringify(values);
  }
  for (const [offset, rows] of doc.pages) {
    for (let ri = 0; ri < rows.length; ri += 1) {
      const pairs = originalPairs(meta, rows[ri]);
      if (
        pairs.length === original.length &&
        pairs.every(([n, v], i) => n === original[i][0] && v === original[i][1])
      ) {
        return rowToken(meta, offset, ri, rows[ri]);
      }
    }
  }
  return null;
}

/** Remove committed changes from the edit buffer: update cells revert to
 *  original (stack emptied; tokens left with no dirty cell are dropped),
 *  delete marks clear, insert rows drop. The buffer keeps everything that
 *  was NOT committed. Insert changes map to doc.inserts in order — the
 *  j-th insert change is doc.inserts[j]. */
function applyCommittedChanges(key: string, changes: GridChange[]): void {
  const doc = gridStore.getState().docs[key];
  if (doc === undefined || doc.meta === null) return;
  const meta = doc.meta;
  const edits = new Map(doc.edits);
  const deleted = new Set(doc.deleted);
  const insertIndices = new Set<number>();
  let insertPos = 0;
  for (const change of changes) {
    if (change.op === "insert") {
      insertIndices.add(insertPos);
      insertPos += 1;
      continue;
    }
    const token = tokenForChange(doc, change.original);
    if (token === null) continue; // schema drift — nothing loaded matches
    if (change.op === "delete") {
      deleted.delete(token);
      edits.delete(token); // the row is gone — its edits are moot
      continue;
    }
    // update: empty the stack of each committed cell (cell becomes clean)
    const cells = edits.get(token);
    if (cells === undefined) continue;
    const nextCells = new Map(cells);
    for (const [name] of change.changed) {
      const ci = meta.columns.findIndex((c) => c.name === name);
      if (ci === -1) continue; // column drifted away — leave as is
      const edit = nextCells.get(ci);
      if (edit === undefined) continue;
      nextCells.set(ci, { original: edit.original, stack: [] });
    }
    // Drop the token once no dirty cell remains — keeps the buffer tidy and
    // mirrors hasPendingChanges semantics (a clean cell is not pending).
    let dirty = false;
    for (const edit of nextCells.values()) {
      if (isDirtyCell(edit)) {
        dirty = true;
        break;
      }
    }
    if (dirty) edits.set(token, nextCells);
    else edits.delete(token);
  }
  const inserts = doc.inserts.filter((_, i) => !insertIndices.has(i));
  // Audit #143: committed rows leave — their undo stacks drop, survivors rebase.
  gridStore.patchDoc(key, {
    edits,
    deleted,
    inserts,
    insertStacks: rebaseInsertStacks(doc.insertStacks, insertIndices),
  });
}

/** Save a set of changes (possibly a review-dialog subset) and clear the
 *  committed ones from the buffer. Committed: committed changes leave the
 *  buffer (edits revert, delete marks clear, insert rows drop), the
 *  generation bumps and page 0 reloads. Conflicts: buffer kept, lastResult
 *  recorded (Stage E builds the conflict UI). A save in flight blocks
 *  overlapping saves. */
export async function saveChanges(
  connectionId: string,
  nodeId: string,
  changes: GridChange[],
  force: boolean,
): Promise<GridSaveResult | null> {
  if (changes.length === 0) return null; // nothing checked — no dispatch
  const key = docKey(connectionId, nodeId);
  if (savingDocs.has(key)) return null;
  savingDocs.add(key);
  gridStore.patchDoc(key, { saving: true, saveError: null });
  try {
    const result = await tableSave(connectionId, nodeId, changes, force);
    if (result.committed) {
      applyCommittedChanges(key, changes);
      // Read the CURRENT generation — a concurrent reload may have bumped it
      // while this save was in flight; basing the bump on a stale capture
      // would rewind it.
      const curGen = gridStore.getState().docs[key]?.generation ?? 0;
      gridStore.patchDoc(key, {
        saving: false,
        saveError: null,
        lastResult: result,
        generation: curGen + 1,
        selectedCell: null,
        draftText: null,
        selectAll: false,
      });
      await loadPage(key, connectionId, nodeId, 0);
    } else {
      gridStore.patchDoc(key, { saving: false, saveError: null, lastResult: result });
    }
    return result;
  } catch (e) {
    // Audit #151: NOT NULL violations arrive wrapped in driver noise and one
    // column at a time — translate against the pending buffer so the banner
    // lists every empty required cell in ONE message.
    const doc = gridStore.getState().docs[key];
    gridStore.patchDoc(key, {
      saving: false,
      saveError: friendlySaveError(e, {
        meta: doc?.meta ?? null,
        inserts: doc?.inserts ?? [],
        edits: doc?.edits ?? new Map(),
      }),
    });
    return null;
  } finally {
    savingDocs.delete(key);
  }
}

/** Save all pending changes: build the full change list and dispatch it. */
export async function saveDoc(
  connectionId: string,
  nodeId: string,
  force: boolean = false,
): Promise<GridSaveResult | null> {
  const key = docKey(connectionId, nodeId);
  const doc = gridStore.getState().docs[key];
  if (doc === undefined) return null;
  return saveChanges(connectionId, nodeId, buildChanges(doc), force);
}

/** Explicit reload: bump generation (stale in-flight responses drop), clear
 *  cached pages and the edit buffer, refetch page 0. */
export async function reloadDoc(connectionId: string, nodeId: string): Promise<void> {
  const key = ensureDoc(connectionId, nodeId);
  const doc = gridStore.getState().docs[key];
  if (doc === undefined) return;
  gridStore.patchDoc(key, {
    generation: doc.generation + 1,
    pages: new Map(),
    meta: null,
    totalRows: null,
    warning: null,
    edits: new Map(),
    insertStacks: new Map(),
    deleted: new Set(),
    inserts: [],
    lastResult: null,
    selectedCell: null,
    draftText: null,
    selectAll: false,
  });
  await loadPage(key, connectionId, nodeId, 0);
}

/** Record UI selection/draft state on a doc (component-driven focus context). */
export function setDocUiState(
  connectionId: string,
  nodeId: string,
  ui: {
    selectedCell?: { rowToken: string; colIndex: number } | null;
    draftText?: string | null;
    selectAll?: boolean;
  },
): void {
  const key = docKey(connectionId, nodeId);
  const doc = gridStore.getState().docs[key];
  if (doc === undefined) return;
  const patch: Partial<GridDoc> = {};
  if (ui.selectedCell !== undefined) {
    patch.selectedCell = ui.selectedCell;
    // Audit #86 contract: any explicit cell selection clears select-all.
    if (ui.selectedCell !== null && ui.selectAll === undefined) patch.selectAll = false;
  }
  if (ui.draftText !== undefined) patch.draftText = ui.draftText;
  if (ui.selectAll !== undefined) patch.selectAll = ui.selectAll;
  gridStore.patchDoc(key, patch);
}

/** Locate a loaded row's original value for one cell by token. */
function findOriginal(
  doc: GridDoc,
  token: string,
  colIndex: number,
): { value: unknown } | undefined {
  if (doc.meta === null) return undefined;
  for (const [offset, rows] of doc.pages) {
    for (let ri = 0; ri < rows.length; ri += 1) {
      if (rowToken(doc.meta, offset, ri, rows[ri]) !== token) continue;
      return { value: rows[ri][colIndex] ?? null };
    }
  }
  return undefined;
}

/** Test seam: reset all state and in-flight bookkeeping. */
export function resetGridStore(): void {
  inflightPages.clear();
  savingDocs.clear();
  gridStore.replaceAll(structuredClone(initialState));
}
