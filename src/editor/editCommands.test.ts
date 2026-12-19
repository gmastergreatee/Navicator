/**
 * Editor instance operations contract (src/editor/editCommands.ts): every
 * function takes the instance as a parameter and mirrors Monaco semantics —
 * copy with collapsed selections grabs whole lines plus their break
 * (deduplicated per line), multiple selections join with the model EOL; cut
 * copies exactly what it deletes and removes it in one undoable edit
 * (DeleteOperations.cut rules incl. the last-line break handling); paste
 * normalises clipboard text to the model EOL and no-ops on empty/denied
 * reads; select-all sets the full model range; find/toggle-comment route
 * through Monaco actions and survive a missing action.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { editor } from "monaco-editor";

const copyTextMock = vi.hoisted(() => vi.fn());
const readTextMock = vi.hoisted(() => vi.fn());
vi.mock("../util/clipboard", () => ({
  copyText: (...a: unknown[]) => copyTextMock(...a),
  readText: (...a: unknown[]) => readTextMock(...a),
}));

import {
  copySelection,
  cutSelection,
  openFind,
  pasteFromClipboard,
  redoEdit,
  selectAllInEditor,
  toggleComment,
  undoEdit,
} from "./editCommands";

interface Sel {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

/** Text-backed fake model with undo/redo spies. */
class FakeModel {
  lines: string[];
  eol: string;
  undo = vi.fn();
  redo = vi.fn();

  constructor(text: string, eol = "\n") {
    this.lines = text.split(/\r\n|\r|\n/);
    this.eol = eol;
  }

  getValue(): string {
    return this.lines.join(this.eol);
  }

  getEOL(): string {
    return this.eol;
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
    return parts.join(this.eol);
  }

  getFullModelRange(): Sel {
    const last = this.lines.length;
    return { startLineNumber: 1, startColumn: 1, endLineNumber: last, endColumn: this.getLineMaxColumn(last) };
  }
}

function fakeEditor(model: FakeModel | null, selections: Sel[] | null = []) {
  const recorded: { source: string; edits: { range: Sel; text: string | null }[] }[] = [];
  const findRun = vi.fn();
  const commentRun = vi.fn();
  const instance = {
    getModel: () => model,
    getSelections: () => selections,
    executeEdits: vi.fn((source: string, edits) => {
      recorded.push({ source, edits });
      return true;
    }),
    setSelection: vi.fn(),
    getAction: vi.fn((id: string) => {
      if (id === "actions.find") return { run: findRun };
      if (id === "editor.action.commentLine") return { run: commentRun };
      return null;
    }),
  };
  return {
    instance: instance as unknown as editor.IStandaloneCodeEditor,
    recorded,
    findRun,
    commentRun,
  };
}

const sel = (sl: number, sc: number, el: number, ec: number): Sel => ({
  startLineNumber: sl,
  startColumn: sc,
  endLineNumber: el,
  endColumn: ec,
});

describe("undoEdit / redoEdit", () => {
  it("route through the model's undo/redo stacks", () => {
    const model = new FakeModel("x");
    const { instance } = fakeEditor(model);
    undoEdit(instance);
    redoEdit(instance);
    expect(model.undo).toHaveBeenCalledTimes(1);
    expect(model.redo).toHaveBeenCalledTimes(1);
  });

  it("are no-ops without a model", () => {
    const { instance } = fakeEditor(null);
    expect(() => undoEdit(instance)).not.toThrow();
    expect(() => redoEdit(instance)).not.toThrow();
  });

  it("settle rejected promise results without surfacing them", async () => {
    const model = new FakeModel("x");
    model.undo.mockReturnValue(Promise.reject(new Error("stack gone")));
    const { instance } = fakeEditor(model);
    expect(() => undoEdit(instance)).not.toThrow();
    await Promise.resolve(); // let the settle().catch() run
  });
});

describe("copySelection", () => {
  beforeEach(() => {
    copyTextMock.mockReset();
  });

  it("copies a non-empty selection verbatim (no line break appended)", () => {
    const { instance } = fakeEditor(new FakeModel("alpha\nbeta"), [sel(2, 1, 2, 5)]);
    copySelection(instance);
    expect(copyTextMock).toHaveBeenCalledWith("beta");
  });

  it("collapsed selections copy the whole line plus its break", () => {
    const { instance } = fakeEditor(new FakeModel("alpha\nbeta\ngamma"), [sel(2, 3, 2, 3)]);
    copySelection(instance);
    expect(copyTextMock).toHaveBeenCalledWith("beta\n");
  });

  it("duplicate cursors on one line copy that line once", () => {
    const { instance } = fakeEditor(new FakeModel("alpha\nbeta"), [sel(2, 1, 2, 1), sel(2, 4, 2, 4)]);
    copySelection(instance);
    expect(copyTextMock).toHaveBeenCalledWith("beta\n");
  });

  it("multiple selections join with the model EOL, sorted by start", () => {
    const { instance } = fakeEditor(new FakeModel("alpha\nbeta\ngamma"), [
      sel(3, 1, 3, 6), // given out of order
      sel(1, 1, 1, 6),
    ]);
    copySelection(instance);
    expect(copyTextMock).toHaveBeenCalledWith("alpha\ngamma");
  });

  it("does nothing without selections, a null selection list, or a model", () => {
    copySelection(fakeEditor(new FakeModel("x"), []).instance);
    copySelection(fakeEditor(new FakeModel("x"), null).instance);
    copySelection(fakeEditor(null, [sel(1, 1, 1, 2)]).instance);
    expect(copyTextMock).not.toHaveBeenCalled();
  });
});

describe("cutSelection", () => {
  beforeEach(() => {
    copyTextMock.mockReset();
  });

  it("copies exactly what a non-empty selection deletes and removes that range", () => {
    const { instance, recorded } = fakeEditor(new FakeModel("alpha\nbeta"), [sel(1, 1, 1, 6)]);
    cutSelection(instance);
    expect(copyTextMock).toHaveBeenCalledWith("alpha");
    expect(recorded).toHaveLength(1);
    expect(recorded[0].source).toBe("navicator-cut");
    expect(recorded[0].edits).toEqual([{ range: sel(1, 1, 1, 6), text: null }]);
  });

  it("collapsed middle line cuts the whole line plus its terminating break", () => {
    const { instance, recorded } = fakeEditor(new FakeModel("alpha\nbeta\ngamma"), [sel(2, 3, 2, 3)]);
    cutSelection(instance);
    expect(copyTextMock).toHaveBeenCalledWith("beta\n");
    expect(recorded[0].edits).toEqual([{ range: sel(2, 1, 3, 1), text: null }]);
  });

  it("collapsed last line keeps the preceding break (cuts prev end -> own end)", () => {
    const { instance, recorded } = fakeEditor(new FakeModel("alpha\nbeta\ngamma"), [sel(3, 2, 3, 2)]);
    cutSelection(instance);
    expect(copyTextMock).toHaveBeenCalledWith("gamma\n");
    // "beta" max column is 5; "gamma" max column is 6.
    expect(recorded[0].edits).toEqual([{ range: sel(2, 5, 3, 6), text: null }]);
  });

  it("collapsed cursor on line 1 of a multi-line model cuts line + break", () => {
    const { instance, recorded } = fakeEditor(new FakeModel("alpha\nbeta"), [sel(1, 1, 1, 1)]);
    cutSelection(instance);
    expect(recorded[0].edits).toEqual([{ range: sel(1, 1, 2, 1), text: null }]);
  });

  it("collapsed cursor on a single-line model cuts just that line", () => {
    const { instance, recorded } = fakeEditor(new FakeModel("alpha"), [sel(1, 2, 1, 2)]);
    cutSelection(instance);
    expect(recorded[0].edits).toEqual([{ range: sel(1, 1, 1, 6), text: null }]);
  });

  it("does nothing without selections or a model", () => {
    const empty = fakeEditor(new FakeModel("x"), []);
    cutSelection(empty.instance);
    expect(copyTextMock).not.toHaveBeenCalled();
    expect(empty.recorded).toHaveLength(0);
    const noModel = fakeEditor(null, [sel(1, 1, 1, 2)]);
    cutSelection(noModel.instance);
    expect(copyTextMock).not.toHaveBeenCalled();
    expect(noModel.recorded).toHaveLength(0);
  });
});

describe("pasteFromClipboard", () => {
  beforeEach(() => {
    readTextMock.mockReset();
  });

  it("inserts clipboard text at every selection, normalised to the model EOL", async () => {
    const { instance, recorded } = fakeEditor(new FakeModel("alpha\nbeta"), [
      sel(1, 1, 1, 6),
      sel(2, 1, 2, 5),
    ]);
    readTextMock.mockResolvedValue("x\r\ny");
    await pasteFromClipboard(instance);
    expect(recorded).toHaveLength(1);
    expect(recorded[0].source).toBe("navicator-paste");
    expect(recorded[0].edits).toEqual([
      { range: sel(1, 1, 1, 6), text: "x\ny" },
      { range: sel(2, 1, 2, 5), text: "x\ny" },
    ]);
  });

  it("normalises to a CRLF model's EOL", async () => {
    const { instance, recorded } = fakeEditor(new FakeModel("alpha\r\nbeta", "\r\n"), [sel(1, 1, 1, 6)]);
    readTextMock.mockResolvedValue("x\ny\r\nz");
    await pasteFromClipboard(instance);
    expect(recorded[0].edits[0].text).toBe("x\r\ny\r\nz");
  });

  it("normalises lone CR (old-Mac) endings to the model EOL", async () => {
    const { instance, recorded } = fakeEditor(new FakeModel("alpha"), [sel(1, 1, 1, 6)]);
    readTextMock.mockResolvedValue("x\ry\r\nz");
    await pasteFromClipboard(instance);
    expect(recorded[0].edits[0].text).toBe("x\ny\nz");
  });

  it("no-ops on an empty clipboard, a denied read, or no selections", async () => {
    const denied = fakeEditor(new FakeModel("alpha"), [sel(1, 1, 1, 6)]);
    readTextMock.mockResolvedValue(null);
    await pasteFromClipboard(denied.instance);
    expect(denied.recorded).toHaveLength(0);

    const empty = fakeEditor(new FakeModel("alpha"), [sel(1, 1, 1, 6)]);
    readTextMock.mockResolvedValue("");
    await pasteFromClipboard(empty.instance);
    expect(empty.recorded).toHaveLength(0);

    const noSel = fakeEditor(new FakeModel("alpha"), []);
    readTextMock.mockResolvedValue("x");
    await pasteFromClipboard(noSel.instance);
    expect(noSel.recorded).toHaveLength(0);
  });

  it("returns before touching the clipboard without a model", async () => {
    const { instance } = fakeEditor(null, [sel(1, 1, 1, 2)]);
    await pasteFromClipboard(instance);
    expect(readTextMock).not.toHaveBeenCalled();
  });
});

describe("selectAllInEditor", () => {
  it("selects the full model range", () => {
    const { instance } = fakeEditor(new FakeModel("alpha\nbeta"));
    selectAllInEditor(instance);
    expect(instance.setSelection).toHaveBeenCalledWith({
      startLineNumber: 1,
      startColumn: 1,
      endLineNumber: 2,
      endColumn: 5,
    });
  });

  it("is a no-op without a model", () => {
    const { instance } = fakeEditor(null);
    expect(() => selectAllInEditor(instance)).not.toThrow();
    expect(instance.setSelection).not.toHaveBeenCalled();
  });
});

describe("openFind / toggleComment", () => {
  it("run Monaco's find and comment-line actions", () => {
    const { instance, findRun, commentRun } = fakeEditor(new FakeModel("x"));
    openFind(instance);
    toggleComment(instance);
    expect(findRun).toHaveBeenCalledTimes(1);
    expect(commentRun).toHaveBeenCalledTimes(1);
  });

  it("survive a missing action (getAction returns null)", () => {
    const instance = {
      getModel: () => new FakeModel("x"),
      getAction: () => null,
    } as unknown as editor.IStandaloneCodeEditor;
    expect(() => openFind(instance)).not.toThrow();
    expect(() => toggleComment(instance)).not.toThrow();
  });
});


