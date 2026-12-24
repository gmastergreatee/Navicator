/**
 * T-SQL formatting (M3 Stage E, roadmap task 6): `sql-formatter` with the
 * `transactsql` dialect as the baseline (prettier-plugin-sql-cst evaluation
 * is a later concern). The wrapper never loses SQL: empty/whitespace text
 * passes through untouched and any formatter error returns the input
 * unchanged. Selection-vs-document scope is the caller's job (Stage F binds
 * Ctrl+Shift+F to format selection or whole document).
 */

import { format } from "sql-formatter";

/** sql-formatter dialect id for Transact-SQL. */
export const FORMATTER_LANGUAGE = "transactsql";

/** Format `text`; returns the input unchanged when empty or on error. */
export function formatSql(text: string): string {
  if (text.trim().length === 0) return text;
  try {
    return format(text, { language: FORMATTER_LANGUAGE });
  } catch {
    return text;
  }
}
