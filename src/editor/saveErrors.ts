/**
 * Friendly translation of grid save failures (audit #151).
 *
 * The raw engine message for a NOT NULL violation arrives wrapped in driver
 * noise — `mssql: Token error: '<message>' executing  on line 7 (code: 515,
 * state: 2, class: 16)` — and the server reports violations ONE column at a
 * time, so every retry reveals only the next complaint. This module
 * (a) collapses the wrapper noise, (b) when the violated NOT NULL column is
 * identified, computes ALL pending required cells that are still empty so a
 * single failure lists every one of them, and (c) degrades gracefully: an
 * unrecognised error is surfaced verbatim (whitespace-collapsed).
 */

import type { GridMeta } from "../api";
import { en as t } from "../i18n/en";
import type { CellEdit, InsertRowCells } from "./gridStore";

/** SQL Server 515: `Cannot insert the value NULL into column 'Id', ...`. */
const MSSQL_NOT_NULL = /Cannot insert the value NULL into column '([^']+)'/i;
/** SQLite: `NOT NULL constraint failed: table.col`. */
const SQLITE_NOT_NULL = /NOT NULL constraint failed:\s*(?:[A-Za-z0-9_$]+\.)?"?([A-Za-z0-9_$]+)"?/i;

/** Everything about the pending buffer the translation needs. */
export interface SaveErrorContext {
  meta: GridMeta | null;
  inserts: InsertRowCells[];
  edits: Map<string, Map<number, CellEdit>>;
}

/** Engine text of an unknown failure, whitespace-collapsed (the raw tiberius
 *  wrapper contains an empty statement slot: `executing  on line`). */
export function errText(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return raw.replace(/\s+/g, " ").trim();
}

/** A cell counts as "not filled" when it is absent, null or empty string. */
function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

/** Column indices whose value ONLY the user can supply: NOT NULL, no engine
 *  default, and not engine-generated (identity/computed). */
function requiredColumns(meta: GridMeta | null): Set<number> {
  const out = new Set<number>();
  if (meta === null) return out;
  meta.columns.forEach((col, ci) => {
    if (!col.nullable && !col.identity && !col.computed && col.default === null) {
      out.add(ci);
    }
  });
  return out;
}

/** True when a dirty cell edit currently evaluates to a blank value. */
function editIsBlank(edit: CellEdit): boolean {
  if (edit.stack.length === 0) return false;
  return isBlank(edit.stack[edit.stack.length - 1]);
}

/**
 * Distinct column names that are required but still empty in the pending
 * buffer (insert rows + dirty cell edits), in column order. Empty when the
 * meta is unknown or every required cell is filled — callers fall back to the
 * engine's own single-column complaint in that case.
 */
export function emptyRequiredColumns(ctx: SaveErrorContext): string[] {
  const required = requiredColumns(ctx.meta);
  if (required.size === 0) return [];
  const out: string[] = [];
  const add = (ci: number): void => {
    const name = ctx.meta?.columns[ci]?.name;
    if (name !== undefined && !out.includes(name)) out.push(name);
  };
  for (const cells of ctx.inserts) {
    for (const ci of required) {
      if (isBlank(cells[ci])) add(ci);
    }
  }
  for (const byCol of ctx.edits.values()) {
    for (const [ci, edit] of byCol) {
      if (required.has(ci) && editIsBlank(edit)) add(ci);
    }
  }
  return out;
}

/**
 * Translate a save failure for the banner. A recognised NOT NULL violation
 * becomes a list of every required-but-empty column ("Fill required cells
 * before saving: Id, Start"); anything else is the raw text, de-noised.
 */
export function friendlySaveError(e: unknown, ctx: SaveErrorContext): string {
  const raw = errText(e);
  const m = raw.match(MSSQL_NOT_NULL) ?? raw.match(SQLITE_NOT_NULL);
  if (m === null) return raw;
  const missing = emptyRequiredColumns(ctx);
  if (missing.length > 0) {
    return t.grid.saveRequiresValues.replace("{columns}", missing.join(", "));
  }
  return t.grid.saveRequiresValue.replace("{column}", m[1]);
}