/**
 * Header label for a result column (GUI fix #10). SQL Server returns "" for
 * computed/unaliased expression columns; rendering the raw name produced a
 * dangling " (Int4)" tooltip and an empty header. Unnamed columns get a
 * positional label ("column 3") instead; the sort/resize handlers keep using
 * the RAW name (an empty name matches an empty-named engine column).
 */

import { en as t } from "../i18n/en";

export function columnLabel(name: string, colIndex: number): string {
  return name === "" ? `${t.grid.unnamedColumn} ${colIndex + 1}` : name;
}