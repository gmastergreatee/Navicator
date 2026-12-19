/**
 * Editor instance operations (M3 Stage F): undo/redo, cut/copy/paste, select
 * all, find and toggle-comment — implemented directly against the Monaco
 * instance so the menu bar, command palette and keyboard shortcuts can all
 * trigger the SAME behaviour without going through DOM events.
 *
 * Every function takes the instance as a parameter (no hidden globals) so it
 * is unit-testable with a fake editor. Semantics mirror Monaco/VS Code where
 * it matters (verified against monaco-editor 0.58 sources):
 *
 * - copy with a collapsed selection copies the whole line INCLUDING its line
 *   break (emptySelectionClipboard default), duplicate lines on one cursor are
 *   copied once, and multiple selections join with the model's EOL;
 * - cut deletes exactly what it copied: full line + newline for collapsed
 *   selections (last-line rules per DeleteOperations.cut), the range itself
 *   otherwise;
 * - paste inserts the clipboard text at every selection, normalised to the
 *   model's EOL so a file never ends up with mixed line endings; denial of
 *   clipboard read is a silent no-op.
 */

import type { editor } from "monaco-editor";
import { copyText, readText } from "../util/clipboard";

/** Fire-and-forget a `void | Promise<void>` result without unhandled rejections. */
function settle(p: void | Promise<void>): void {
  if (p !== undefined) void Promise.resolve(p).catch(() => undefined);
}

/** Undo the last edit on the instance's model (no-op without a model). */
export function undoEdit(instance: editor.IStandaloneCodeEditor): void {
  const model = instance.getModel();
  if (model === null) return;
  settle(model.undo());
}

/** Redo the next undone edit (no-op without a model or nothing to redo). */
export function redoEdit(instance: editor.IStandaloneCodeEditor): void {
  const model = instance.getModel();
  if (model === null) return;
  settle(model.redo());
}

interface Sel {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

function isEmpty(sel: Sel): boolean {
  return sel.startLineNumber === sel.endLineNumber && sel.startColumn === sel.endColumn;
}

/** Sort selections by start position (Monaco compares ranges using starts). */
function sortedSelections(instance: editor.IStandaloneCodeEditor): Sel[] {
  const raw = instance.getSelections();
  if (raw === null || raw === undefined) return [];
  return [...raw].sort((a, b) =>
    a.startLineNumber !== b.startLineNumber
      ? a.startLineNumber - b.startLineNumber
      : a.startColumn - b.startColumn,
  );
}

/** Full-line range for `lineNumber` (columns 1..maxColumn). */
function fullLine(model: { getLineMaxColumn(line: number): number }, lineNumber: number): Sel {
  return { startLineNumber: lineNumber, startColumn: 1, endLineNumber: lineNumber, endColumn: model.getLineMaxColumn(lineNumber) };
}

/**
 * Copy the current selections to the clipboard. Collapsed selections copy
 * their whole line plus the line break (Monaco `emptySelectionClipboard`);
 * repeated cursors on one line copy that line once; multiple selections join
 * with the model's EOL. Never throws.
 */
export function copySelection(instance: editor.IStandaloneCodeEditor): void {
  const model = instance.getModel();
  if (model === null) return;
  const selections = sortedSelections(instance);
  if (selections.length === 0) return;

  const eol = model.getEOL();
  const parts: string[] = [];
  let prevLine = -1;
  for (const sel of selections) {
    if (isEmpty(sel)) {
      // Whole line + its break, deduplicated per line (Monaco semantics).
      if (sel.startLineNumber !== prevLine) {
        parts.push(model.getValueInRange(fullLine(model, sel.startLineNumber)) + eol);
      }
    } else {
      parts.push(model.getValueInRange(sel));
    }
    prevLine = sel.startLineNumber;
  }
  void copyText(parts.join(eol));
}

/**
 * Cut the current selections: copies exactly what will be deleted, then
 * removes it in one undoable edit. Collapsed selections cut their whole line
 * including the following newline (Monaco `DeleteOperations.cut` rules); the
 * last line keeps its predecessor's break when other lines exist.
 */
export function cutSelection(instance: editor.IStandaloneCodeEditor): void {
  const model = instance.getModel();
  if (model === null) return;
  const selections = sortedSelections(instance);
  if (selections.length === 0) return;

  // 1) Copy first — same text the deletion will remove.
  copySelection(instance);

  // 2) Build delete ranges mirroring DeleteOperations.cut.
  const deletes: Sel[] = [];
  let lastCutEndLine: number | null = null;
  for (const sel of selections) {
    if (!isEmpty(sel)) {
      deletes.push(sel);
      continue; // Monaco does not track lastCutRange for non-empty cuts.
    }
    const line = sel.startLineNumber;
    let del: Sel;
    if (line < model.getLineCount()) {
      // Middle of the model: whole line + its terminating break.
      del = { startLineNumber: line, startColumn: 1, endLineNumber: line + 1, endColumn: 1 };
    } else if (line > 1 && lastCutEndLine !== line) {
      // Last line with more lines above: remove the preceding break + content.
      del = {
        startLineNumber: line - 1,
        startColumn: model.getLineMaxColumn(line - 1),
        endLineNumber: line,
        endColumn: model.getLineMaxColumn(line),
      };
    } else {
      // Single-line model (or a previous cut already touched this line).
      del = fullLine(model, line);
    }
    lastCutEndLine = del.endLineNumber;
    if (!isEmpty(del)) deletes.push(del);
  }

  if (deletes.length === 0) return;
  instance.executeEdits("navicator-cut", deletes.map((d) => ({ range: d, text: null })));
}

/**
 * Paste the clipboard text at every selection, normalised to the model's EOL.
 * Resolves silently when the clipboard is empty or the read is denied.
 */
export async function pasteFromClipboard(instance: editor.IStandaloneCodeEditor): Promise<void> {
  const model = instance.getModel();
  if (model === null) return;
  const text = await readText();
  if (text === null || text.length === 0) return;
  const selections = sortedSelections(instance);
  if (selections.length === 0) return;

  // Never mix line endings inside one file: CRLF, CR and LF all become the
  // model's EOL (order matters — the two-char form must win over its parts).
  const eol = model.getEOL();
  const normalized = text.replace(/\r\n|\r|\n/g, eol);
  instance.executeEdits(
    "navicator-paste",
    selections.map((sel) => ({ range: sel, text: normalized })),
  );
}

/** Select the entire document (Monaco: select all). */
export function selectAllInEditor(instance: editor.IStandaloneCodeEditor): void {
  const model = instance.getModel();
  if (model === null) return;
  instance.setSelection(model.getFullModelRange());
}

/** Open Monaco's find widget (Ctrl+F default binding also reaches it). */
export function openFind(instance: editor.IStandaloneCodeEditor): void {
  instance.getAction("actions.find")?.run();
}

/** Toggle line comments on the current selections (Ctrl+/ default binding). */
export function toggleComment(instance: editor.IStandaloneCodeEditor): void {
  instance.getAction("editor.action.commentLine")?.run();
}
