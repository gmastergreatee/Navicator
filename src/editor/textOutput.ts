/**
 * R1.4 text output mode: render a result set as aligned text lines that the
 * Messages tab appends (SSMS "Results to Text" parity). Pure and grid-agnostic;
 * rows are capped at [`TEXT_ROW_CAP`] with a truncation flag for the notice.
 */

import type { ColumnMeta } from "../api";

/** Maximum rows rendered in text mode (SSMS-style cap). */
export const TEXT_ROW_CAP = 10_000;
/** Maximum rendered width of one cell; longer values clip with an ellipsis. */
const MAX_CELL_WIDTH = 128;

/** One value → display text: NULL ghost, compact JSON for structures. */
export function cellText(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  try {
    const s = JSON.stringify(value);
    return s === undefined ? String(value) : s;
  } catch {
    return String(value);
  }
}

function clip(text: string): string {
  return text.length > MAX_CELL_WIDTH ? `${text.slice(0, MAX_CELL_WIDTH - 1)}…` : text;
}

export interface TextOutput {
  /** Header line first, then one aligned line per row. */
  lines: string[];
  /** True when rows were dropped by the cap. */
  truncated: boolean;
}

/** Align columns by rendered width; cap rows at [`TEXT_ROW_CAP`]. */
export function formatResultText(columns: ColumnMeta[], rows: unknown[][]): TextOutput {
  const headers = columns.map((c) => clip(c.name));
  const cells = rows.slice(0, TEXT_ROW_CAP).map((row) =>
    columns.map((_, c) => clip(cellText(row[c] ?? null))),
  );
  const truncated = rows.length > TEXT_ROW_CAP;
  const widths = headers.map((h, c) =>
    Math.max(h.length, ...cells.map((r) => r[c]?.length ?? 0)),
  );
  const line = (parts: string[]): string =>
    parts
      .map((p, c) => p.padEnd(widths[c] ?? 0))
      .join("  ")
      .trimEnd();
  return { lines: [line(headers), ...cells.map(line)], truncated };
}