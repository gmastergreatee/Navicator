/**
 * Format scope resolution (M3 Stage F): "Format selection" applies sql-formatter
 * to each non-empty selection; "Format document" applies it to the whole model.
 * Pure decision logic is separated from the Monaco interaction so both halves
 * are unit-testable, and edits are skipped entirely when formatting would not
 * change anything (no spurious dirty flag / undo entry).
 */

import type { editor } from "monaco-editor";
import { formatSql } from "./formatter";

export interface Sel {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export type FormatMode = "selection" | "document";

/** What to format, decided purely from the mode + raw selections. */
export type ResolvedScope =
  | { kind: "all" }
  | { kind: "ranges"; ranges: Sel[] }
  | null; // nothing to do (selection mode without a usable selection)

function isEmpty(sel: Sel): boolean {
  return sel.startLineNumber === sel.endLineNumber && sel.startColumn === sel.endColumn;
}

/**
 * Resolve the scope for a format request. Document mode always resolves;
 * selection mode returns null when there is no non-empty selection, and
 * otherwise returns the non-empty selections sorted by start position.
 */
export function resolveFormatScope(
  mode: FormatMode,
  selections: readonly Sel[] | null | undefined,
): ResolvedScope {
  if (mode === "document") return { kind: "all" };
  const nonEmpty = (selections ?? []).filter((s) => !isEmpty(s));
  if (nonEmpty.length === 0) return null;
  return {
    kind: "ranges",
    ranges: [...nonEmpty].sort((a, b) =>
      a.startLineNumber !== b.startLineNumber
        ? a.startLineNumber - b.startLineNumber
        : a.startColumn - b.startColumn,
    ),
  };
}

/**
 * Format the instance according to `mode`. Returns true when at least one edit
 * was applied. Selection mode is a silent no-op without a usable selection;
 * document mode is a no-op when the formatted text equals the original.
 */
export function formatInstance(
  instance: editor.IStandaloneCodeEditor,
  mode: FormatMode,
): boolean {
  const model = instance.getModel();
  if (model === null) return false;
  const scope = resolveFormatScope(mode, instance.getSelections());
  if (scope === null) return false;

  if (scope.kind === "all") {
    const text = model.getValue();
    const formatted = formatSql(text);
    if (formatted === text) return false;
    instance.executeEdits("navicator-format", [
      { range: model.getFullModelRange(), text: formatted },
    ]);
    return true;
  }

  // Selection mode: format each range independently, one undoable edit.
  const edits: { range: Sel; text: string }[] = [];
  for (const range of scope.ranges) {
    const original = model.getValueInRange(range);
    const formatted = formatSql(original);
    if (formatted !== original) edits.push({ range, text: formatted });
  }
  if (edits.length === 0) return false;
  instance.executeEdits("navicator-format", edits);
  return true;
}
