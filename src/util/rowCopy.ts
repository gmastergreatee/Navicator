/**
 * Result-row copy helpers (issue I-3): render one result-grid row as a
 * T-SQL literal SELECT (reconstructs the row when pasted into a script) and
 * as an RFC4180 CSV line. Pure; exported for tests.
 */

/** Best-effort JSON for structure values (circular refs degrade, never throw). */
function structText(value: unknown): string {
  try {
    const s = JSON.stringify(value);
    return s === undefined ? String(value) : s;
  } catch {
    return String(value);
  }
}

/** T-SQL literal for one cell value (N-prefixed strings, bit 1/0, NULL ghost). */
export function sqlLiteral(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  const text = typeof value === "string" ? value : structText(value);
  return `N'${text.replace(/'/g, "''")}'`;
}

/** Bracket-quoted T-SQL identifier (`]` doubled). */
export function bracket(name: string): string {
  return `[${name.replace(/]/g, "]]")}]`;
}

/** One row as a literal SELECT: `<literal> AS [col], …` (empty → SELECT NULL). */
export function rowToSql(columns: { name: string }[], row: unknown[]): string {
  if (columns.length === 0) return "SELECT NULL";
  return `SELECT ${columns
    .map((c, i) => `${sqlLiteral(row[i])} AS ${bracket(c.name)}`)
    .join(", ")}`;
}

/** RFC4180 CSV field: quote only when the text contains , " CR or LF. */
export function csvField(value: unknown): string {
  if (value === null || value === undefined) return "";
  const text =
    typeof value === "string" ? value : typeof value === "number" ? String(value) : structText(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One row as a CSV line (no trailing newline; NULL → empty field). */
export function rowToCsv(row: unknown[]): string {
  return row.map(csvField).join(",");
}
