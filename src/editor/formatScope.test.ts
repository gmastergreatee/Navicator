/**
 * Format scope contract (src/editor/formatScope.ts): resolveFormatScope is the
 * pure decision — document mode always resolves to "all", selection mode drops
 * collapsed selections and sorts the rest by start position without mutating
 * the caller's array. formatInstance applies sql-formatter through ONE
 * undoable edit ("navicator-format") and returns false — no edit, so no dirty
 * flag and no undo entry — when there is no model, no usable selection, or the
 * formatted text would equal the original.
 */

import { describe, expect, it, vi } from "vitest";
import type { editor } from "monaco-editor";
import { formatSql } from "./formatter";
import { formatInstance, resolveFormatScope, type Sel } from "./formatScope";

/** Minimal text-backed model: enough for range math on "\n"-joined lines. */
class FakeModel {
  lines: string[];

  constructor(text: string) {
    this.lines = text.split("\n");
  }

  getValue(): string {
    return this.lines.join("\n");
  }

  getEOL(): string {
    return "\n";
  }

  getLineCount(): number {
    return this.lines.length;
  }

  getLineMaxColumn(line: number): number {
    return (this.lines[line - 1] ?? "").length + 1;
  }

  getValueInRange(range: Sel): string {
    if (range.startLineNumber === range.endLineNumber) {
      return (this.lines[range.startLineNumber - 1] ?? "").slice(
        range.startColumn - 1,
        range.endColumn - 1,
      );
    }
    const parts = [(this.lines[range.startLineNumber - 1] ?? "").slice(range.startColumn - 1)];
    for (let l = range.startLineNumber; l <= range.endLineNumber - 2; l++) {
      parts.push(this.lines[l] ?? "");
    }
    parts.push((this.lines[range.endLineNumber - 1] ?? "").slice(0, Math.max(0, range.endColumn - 1)));
    return parts.join("\n");
  }

  getFullModelRange(): Sel {
    const last = this.lines.length;
    return { startLineNumber: 1, startColumn: 1, endLineNumber: last, endColumn: this.getLineMaxColumn(last) };
  }
}

function fakeEditor(model: FakeModel | null, selections: readonly Sel[] | null = []) {
  const recorded: { source: string; edits: { range: Sel; text: string }[] }[] = [];
  const instance = {
    getModel: () => model,
    getSelections: () => selections,
    executeEdits: vi.fn((source: string, edits) => {
      recorded.push({ source, edits });
      return true;
    }),
  };
  return { instance: instance as unknown as editor.IStandaloneCodeEditor, recorded };
}

const sel = (sl: number, sc: number, el: number, ec: number): Sel => ({
  startLineNumber: sl,
  startColumn: sc,
  endLineNumber: el,
  endColumn: ec,
});

describe("resolveFormatScope", () => {
  it("document mode always resolves to 'all', regardless of selections", () => {
    expect(resolveFormatScope("document", null)).toEqual({ kind: "all" });
    expect(resolveFormatScope("document", undefined)).toEqual({ kind: "all" });
    expect(resolveFormatScope("document", [sel(1, 1, 1, 1)])).toEqual({ kind: "all" });
  });

  it("selection mode without a usable selection resolves to null", () => {
    expect(resolveFormatScope("selection", null)).toBeNull();
    expect(resolveFormatScope("selection", undefined)).toBeNull();
    expect(resolveFormatScope("selection", [])).toBeNull();
    // Collapsed-only selections are not usable.
    expect(resolveFormatScope("selection", [sel(2, 3, 2, 3)])).toBeNull();
  });

  it("drops collapsed selections and sorts the rest by start position", () => {
    const later = sel(5, 1, 5, 4);
    const earlier = sel(2, 3, 2, 9);
    const collapsed = sel(1, 1, 1, 1);
    expect(resolveFormatScope("selection", [later, collapsed, earlier])).toEqual({
      kind: "ranges",
      ranges: [earlier, later],
    });
  });

  it("sorts same-line selections by start column", () => {
    const right = sel(3, 8, 3, 12);
    const left = sel(3, 2, 3, 5);
    expect(resolveFormatScope("selection", [right, left])).toEqual({
      kind: "ranges",
      ranges: [left, right],
    });
  });

  it("does not mutate the caller's array", () => {
    const input = [sel(5, 1, 5, 4), sel(2, 3, 2, 9)];
    resolveFormatScope("selection", input);
    expect(input.map((s) => s.startLineNumber)).toEqual([5, 2]);
  });
});

describe("formatInstance — document mode", () => {
  it("returns false without a model (no edits possible)", () => {
    const { instance, recorded } = fakeEditor(null);
    expect(formatInstance(instance, "document")).toBe(false);
    expect(recorded).toHaveLength(0);
  });

  it("replaces the whole model in one undoable edit when formatting changes", () => {
    const text = "select a from b";
    const formatted = formatSql(text);
    expect(formatted).not.toBe(text); // sanity: sql-formatter rewrites this input
    const { instance, recorded } = fakeEditor(new FakeModel(text));
    expect(formatInstance(instance, "document")).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].source).toBe("navicator-format");
    expect(recorded[0].edits).toHaveLength(1);
    expect(recorded[0].edits[0]).toEqual({
      range: { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: text.length + 1 },
      text: formatted,
    });
  });

  it("is a no-op when the text is already formatted (idempotent input)", () => {
    const formatted = formatSql("select a from b");
    expect(formatSql(formatted)).toBe(formatted); // sql-formatter is idempotent here
    const { instance, recorded } = fakeEditor(new FakeModel(formatted));
    expect(formatInstance(instance, "document")).toBe(false);
    expect(recorded).toHaveLength(0);
  });

  it("is a no-op for whitespace-only text (formatter passthrough)", () => {
    const { instance, recorded } = fakeEditor(new FakeModel("   "));
    expect(formatSql("   ")).toBe("   ");
    expect(formatInstance(instance, "document")).toBe(false);
    expect(recorded).toHaveLength(0);
  });
});

describe("formatInstance — selection mode", () => {
  it("is a silent no-op without a usable selection", () => {
    const { instance, recorded } = fakeEditor(new FakeModel("select a from b"), []);
    expect(formatInstance(instance, "selection")).toBe(false);
    expect(recorded).toHaveLength(0);
  });

  it("formats each changed range in ONE undoable edit", () => {
    // Line 2 "from b" reformats to "from\n  b"; line 1 is collapsed (dropped).
    const model = new FakeModel("select a\nfrom b");
    const selections: Sel[] = [sel(1, 3, 1, 3), sel(2, 1, 2, model.getLineMaxColumn(2))];
    const { instance, recorded } = fakeEditor(model, selections);
    expect(formatInstance(instance, "selection")).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].source).toBe("navicator-format");
    expect(recorded[0].edits).toHaveLength(1);
    expect(recorded[0].edits[0].range).toEqual(sel(2, 1, 2, 7));
    expect(recorded[0].edits[0].text).toBe(formatSql("from b"));
    expect(recorded[0].edits[0].text).not.toBe("from b");
  });

  it("skips ranges whose formatted text equals the original", () => {
    // Both lines already formatted -> no edit at all, returns false.
    const model = new FakeModel("select\n  a\nfrom\n  b");
    const selections: Sel[] = [sel(1, 1, 1, 7), sel(3, 1, 3, 5)];
    const { instance, recorded } = fakeEditor(model, selections);
    expect(formatSql("select")).toBe("select");
    expect(formatSql("from")).toBe("from");
    expect(formatInstance(instance, "selection")).toBe(false);
    expect(recorded).toHaveLength(0);
  });

  it("returns false without a model even when selections exist", () => {
    const { instance, recorded } = fakeEditor(null, [sel(1, 1, 1, 5)]);
    expect(formatInstance(instance, "selection")).toBe(false);
    expect(recorded).toHaveLength(0);
  });
});
