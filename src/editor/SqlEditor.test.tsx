// @vitest-environment jsdom
/**
 * SqlEditor wrapper contract (src/editor/SqlEditor.tsx). Monaco cannot run in
 * jsdom, so "monaco-editor" is fully mocked; these tests pin the wrapper's
 * obligations: option set from the spec (minimap off, folding, bracket guides,
 * column selection, fonts from theme variables), define-theme-before-create
 * ordering, one-time language registration across remounts, onChange wiring,
 * external value adoption without loops, dark-prop theme re-sync (including a
 * change that lands before the async import resolves), and dispose-on-unmount.
 */

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";

interface FakeEditor {
  getValue(): string;
  setValue(v: string): void;
  onDidChangeModelContent(fn: () => void): { dispose(): void };
  getModel(): { getPositionAt(offset: number): { lineNumber: number; column: number } };
  updateOptions(opts: Record<string, unknown>): void;
  dispose(): void;
}

const {
  mockCreate,
  mockDefineTheme,
  mockSetTheme,
  mockRegister,
  mockSetMonarch,
  mockRegisterCompletion,
  mockRegisterSignatures,
  mockSetMarkers,
} = vi.hoisted(() => ({
  mockCreate: vi.fn(),
  mockDefineTheme: vi.fn(),
  mockSetTheme: vi.fn(),
  mockRegister: vi.fn(),
  mockSetMonarch: vi.fn(),
  mockRegisterCompletion: vi.fn(),
  mockRegisterSignatures: vi.fn(),
  mockSetMarkers: vi.fn(),
}));

vi.mock("monaco-editor", () => ({
  editor: {
    create: (...args: unknown[]) => mockCreate(...args),
    defineTheme: (...args: unknown[]) => mockDefineTheme(...args),
    setTheme: (...args: unknown[]) => mockSetTheme(...args),
    setModelMarkers: (...args: unknown[]) => mockSetMarkers(...args),
  },
  MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
  languages: {
    register: (...args: unknown[]) => mockRegister(...args),
    setMonarchTokensProvider: (...args: unknown[]) => mockSetMonarch(...args),
    registerCompletionItemProvider: (...args: unknown[]) =>
      mockRegisterCompletion(...args),
    registerSignatureHelpProvider: (...args: unknown[]) =>
      mockRegisterSignatures(...args),
  },
}));

// completion.ts imports the real api module; keep it hermetic (invoke never
// fires in these tests — providers only register).
vi.mock("../api", () => ({ completionContext: vi.fn() }));

vi.mock("./monaco-setup", () => ({
  configureMonacoWorkers: vi.fn(),
  resetMonacoWorkers: vi.fn(),
}));

import SqlEditor, {
  TSQL_LANGUAGE_ID,
  resetLanguageRegistration,
  resetMonacoLoader,
  resetThemeSync,
  setMonacoLoader,
} from "./SqlEditor";
import { en as t } from "../i18n/en";

/** Shared call log so cross-mock ordering (define before create) is checkable. */
let callLog: string[] = [];
let fake: FakeEditor | null = null;
let fakeValue = "";
let contentListener: (() => void) | null = null;

function makeFake(): FakeEditor {
  return {
    getValue: () => fakeValue,
    setValue: vi.fn((v: string) => {
      fakeValue = v;
    }),
    getModel: () => ({
      getPositionAt: (offset: number) => ({ lineNumber: 1, column: offset + 1 }),
    }),
    onDidChangeModelContent: vi.fn((fn: () => void) => {
      contentListener = fn;
      return { dispose: () => undefined };
    }),
    updateOptions: vi.fn(),
    dispose: vi.fn(),
  };
}

beforeEach(() => {
  callLog = [];
  fake = null;
  fakeValue = "";
  contentListener = null;
  mockCreate.mockReset();
  mockDefineTheme.mockReset();
  mockSetTheme.mockReset();
  mockRegister.mockReset();
  mockSetMonarch.mockReset();
  mockRegisterCompletion.mockReset();
  mockRegisterSignatures.mockReset();
  mockSetMarkers.mockReset();
  mockDefineTheme.mockImplementation((id: string) => {
    callLog.push(`define:${id}`);
  });
  mockCreate.mockImplementation(() => {
    callLog.push("create");
    fake = makeFake();
    return fake;
  });
  resetLanguageRegistration();
  resetThemeSync();
  // Clear any font variables a previous test wrote onto :root.
  const root = document.documentElement.style;
  root.removeProperty("--nv-font-editor");
  root.removeProperty("--nv-editor-size");
  root.removeProperty("--nv-line-height");
});

/** Render and wait until the lazy import has created the editor. */
async function mount(props: Partial<React.ComponentProps<typeof SqlEditor>> = {}) {
  const all = {
    value: "SELECT 1",
    onChange: vi.fn(),
    dark: true,
    ...props,
  };
  const view = render(<SqlEditor {...all} />);
  await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
  return { ...view, props: all };
}

describe("editor creation", () => {
  it("creates with the spec option set and theme variables for fonts", async () => {
    document.documentElement.style.setProperty("--nv-font-editor", "Fira Code");
    document.documentElement.style.setProperty("--nv-editor-size", "14");
    document.documentElement.style.setProperty("--nv-line-height", "1.6");

    await mount({ value: "SELECT 2" });

    const options = mockCreate.mock.calls[0][1] as Record<string, unknown>;
    expect(options.language).toBe(TSQL_LANGUAGE_ID);
    expect(options.theme).toBe("navicator");
    expect(options.value).toBe("SELECT 2");
    expect(options.minimap).toEqual({ enabled: false });
    expect(options.folding).toBe(true);
    expect(options.bracketPairColorization).toEqual({ enabled: true });
    expect(options.guides).toMatchObject({ bracketPairs: true });
    expect(options.columnSelection).toBe(true);
    expect(options.automaticLayout).toBe(true);
    expect(options.fontFamily).toBe("Fira Code");
    expect(options.fontSize).toBe(14);
    expect(options.lineHeight).toBe(1.6);
  });

  it("falls back to default fonts when theme variables are absent", async () => {
    await mount();
    const options = mockCreate.mock.calls[0][1] as Record<string, unknown>;
    expect(typeof options.fontFamily).toBe("string");
    expect(options.fontSize).toBe(13);
    expect(options.lineHeight).toBe(1.4);
  });

  it("defines the theme BEFORE creating the editor", async () => {
    await mount();
    expect(callLog.indexOf("define:navicator")).toBeLessThan(callLog.indexOf("create"));
  });

  it("registers the T-SQL language exactly once across remounts", async () => {
    const first = await mount();
    first.unmount();
    await mount();
    expect(mockRegister).toHaveBeenCalledTimes(1);
    expect(mockRegister).toHaveBeenCalledWith({ id: TSQL_LANGUAGE_ID });
    expect(mockSetMonarch).toHaveBeenCalledTimes(1);
  });

  it("registers completion and signature providers exactly once across remounts", async () => {
    const first = await mount();
    first.unmount();
    await mount();
    expect(mockRegisterCompletion).toHaveBeenCalledTimes(1);
    expect(mockRegisterCompletion.mock.calls[0][0]).toBe(TSQL_LANGUAGE_ID);
    expect(mockRegisterSignatures).toHaveBeenCalledTimes(1);
    expect(mockRegisterSignatures.mock.calls[0][0]).toBe(TSQL_LANGUAGE_ID);
  });

  it("calls onReady with the instance after wiring", async () => {
    const onReady = vi.fn();
    await mount({ onReady });
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady.mock.calls[0][0]).toBe(fake);
  });
});

describe("value and change plumbing", () => {
  it("forwards model content changes to onChange", async () => {
    const onChange = vi.fn();
    const view = await mount({ onChange, value: "SELECT 1" });
    fakeValue = "SELECT 2";
    act(() => {
      contentListener?.();
    });
    expect(onChange).toHaveBeenCalledWith("SELECT 2");
    // Unmount: the content change schedules a 200ms analysis debounce whose
    // callback would otherwise leak into the next test's marker assertions.
    view.unmount();
  });

  it("pushes lexical markers for initial content and on change (R1.2)", async () => {
    fakeValue = "SELECT (a";
    await mount({ value: "SELECT (a" });
    // Initial analysis runs once the editor is wired.
    expect(mockSetMarkers).toHaveBeenCalledTimes(1);
    const call = mockSetMarkers.mock.calls[0] as [unknown, string, Array<{ message: string }>];
    expect(call[1]).toBe("navicator-analysis");
    expect(call[2].map((m) => m.message)).toEqual(["Unmatched '('"]);

    // Fixed content: the debounced re-analysis clears the marker.
    mockSetMarkers.mockClear();
    fakeValue = "SELECT (a)";
    act(() => {
      contentListener?.();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(mockSetMarkers).toHaveBeenCalledTimes(1);
    expect((mockSetMarkers.mock.calls[0] as unknown[])[2]).toEqual([]);
  });

  it("adopts external value changes", async () => {
    const view = await mount({ value: "SELECT 1" });
    view.rerender(<SqlEditor value="SELECT 9" onChange={vi.fn()} dark />);
    await waitFor(() => expect(fake?.setValue).toHaveBeenCalledWith("SELECT 9"));
  });

  it("does not rewrite the model when the value is unchanged", async () => {
    const view = await mount({ value: "SELECT 1" });
    fakeValue = "SELECT 1"; // model already holds this text
    view.rerender(<SqlEditor value="SELECT 1" onChange={vi.fn()} dark />);
    await act(async () => {});
    expect(fake?.setValue).not.toHaveBeenCalled();
  });

  it("uses the latest prop value even if it changed before the import resolved", async () => {
    // Render with "OLD", flip the prop, then let the async import finish.
    const view = render(
      <SqlEditor value="OLD" onChange={vi.fn()} dark />,
    );
    view.rerender(<SqlEditor value="NEW" onChange={vi.fn()} dark />);
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    const options = mockCreate.mock.calls[0][1] as Record<string, unknown>;
    expect(options.value).toBe("NEW");
  });
});

describe("theme reactivity", () => {
  it("re-defines the theme when the dark prop flips", async () => {
    const view = await mount({ dark: true });
    mockDefineTheme.mockClear();
    view.rerender(<SqlEditor value="SELECT 1" onChange={vi.fn()} dark={false} />);
    await waitFor(() => expect(mockDefineTheme).toHaveBeenCalledTimes(1));
    const data = mockDefineTheme.mock.calls[0][1] as { base: string };
    expect(data.base).toBe("vs");
    expect(mockSetTheme).toHaveBeenCalledWith("navicator");
  });

  it("a dark flip before creation resolves uses the latest variant", async () => {
    const view = render(<SqlEditor value="SELECT 1" onChange={vi.fn()} dark />);
    view.rerender(<SqlEditor value="SELECT 1" onChange={vi.fn()} dark={false} />);
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    // The theme defined at creation must already use the light base.
    const data = mockDefineTheme.mock.calls[0][1] as { base: string };
    expect(data.base).toBe("vs");
  });

  it("a second editor with the same theme does NOT re-define it (cross-panel flicker guard)", async () => {
    // Regression: Monaco's theme service is global — defineTheme on every
    // editor creation refreshed every open editor (all view-lines rebuilt),
    // so switching a tab in one Query Editor panel flickered the others.
    const first = await mount({ dark: true });
    mockDefineTheme.mockClear();
    mockSetTheme.mockClear();
    const second = render(<SqlEditor value="SELECT 2" onChange={vi.fn()} dark />);
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
    expect(mockDefineTheme).not.toHaveBeenCalled();
    expect(mockSetTheme).not.toHaveBeenCalled();
    first.unmount();
    second.unmount();
  });
});

describe("unmount", () => {
  it("disposes the editor instance", async () => {
    const view = await mount();
    view.unmount();
    expect(fake?.dispose).toHaveBeenCalledTimes(1);
  });

  it("never creates an editor if unmounted before the import resolves", async () => {
    const view = render(<SqlEditor value="SELECT 1" onChange={vi.fn()} dark />);
    view.unmount();
    await act(async () => {});
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

/** Full fake module matching the vi.mock factory shape (audit #118 loader). */
type FakeMonaco = typeof import("monaco-editor");
function fakeMonacoModule(): FakeMonaco {
  return {
    editor: {
      create: (...args: unknown[]) => mockCreate(...args),
      defineTheme: (...args: unknown[]) => mockDefineTheme(...args),
      setTheme: (...args: unknown[]) => mockSetTheme(...args),
      setModelMarkers: (...args: unknown[]) => mockSetMarkers(...args),
    },
    MarkerSeverity: { Error: 8, Warning: 4, Info: 2, Hint: 1 },
    languages: {
      register: (...args: unknown[]) => mockRegister(...args),
      setMonarchTokensProvider: (...args: unknown[]) => mockSetMonarch(...args),
      registerCompletionItemProvider: (...args: unknown[]) =>
        mockRegisterCompletion(...args),
      registerSignatureHelpProvider: (...args: unknown[]) =>
        mockRegisterSignatures(...args),
    },
  } as unknown as FakeMonaco;
}

// Audit #118: the lazy Monaco import had no catch and no loading state — a
// failed chunk load was an unhandled rejection with a blank pane forever.
describe("lazy import failure + retry (audit #118)", () => {
  afterEach(() => {
    resetMonacoLoader();
    cleanup(); // no auto-cleanup in this project — drop leaked containers
  });

  it("shows a loading note while the import is pending", async () => {
    let release: ((m: FakeMonaco) => void) | null = null;
    setMonacoLoader(
      () => new Promise<FakeMonaco>((resolve) => {
        release = resolve;
      }),
    );
    const view = render(<SqlEditor value="SELECT 1" onChange={vi.fn()} dark />);
    expect(view.getByRole("status").textContent).toBe(t.editor.monacoLoading);
    expect(mockCreate).not.toHaveBeenCalled();
    act(() => release?.(fakeMonacoModule()));
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(view.queryByRole("status")).toBeNull());
  });

  it("surfaces a retryable error when the import fails", async () => {
    setMonacoLoader(async () => {
      throw new Error("chunk missing");
    });
    const view = render(<SqlEditor value="SELECT 1" onChange={vi.fn()} dark />);
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toContain(t.editor.monacoLoadFailed);
    expect(view.getByRole("button", { name: t.editor.retry })).toBeTruthy();
    expect(mockCreate).not.toHaveBeenCalled();
    expect(view.queryByRole("status")).toBeNull();
  });

  it("retry re-runs the import and recovers", async () => {
    let calls = 0;
    setMonacoLoader(async () => {
      calls += 1;
      if (calls === 1) throw new Error("chunk missing");
      return fakeMonacoModule();
    });
    const view = render(<SqlEditor value="SELECT 1" onChange={vi.fn()} dark />);
    const retry = await view.findByRole("button", { name: t.editor.retry });
    fireEvent.click(retry);
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(view.queryByRole("alert")).toBeNull());
    await waitFor(() => expect(view.queryByRole("status")).toBeNull());
  });

  it("a setup throw after a successful import also surfaces the error", async () => {
    setMonacoLoader(async () => fakeMonacoModule());
    mockCreate.mockImplementationOnce(() => {
      throw new Error("dom not ready");
    });
    const view = render(<SqlEditor value="SELECT 1" onChange={vi.fn()} dark />);
    const alert = await view.findByRole("alert");
    expect(alert.textContent).toContain(t.editor.monacoLoadFailed);
    // The retry button exists and a second attempt goes through.
    fireEvent.click(view.getByRole("button", { name: t.editor.retry }));
    await waitFor(() => expect(mockCreate).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(view.queryByRole("alert")).toBeNull());
  });
});

describe("R1.8 editor defaults (word wrap / auto list completion)", () => {
  it("passes wordWrap=false and autoListCompletion=false through at create", async () => {
    await mount({ wordWrap: false, autoListCompletion: false });
    const options = mockCreate.mock.calls[0][1] as Record<string, unknown>;
    expect(options.wordWrap).toBe("off");
    expect(options.quickSuggestions).toBe(false);
  });

  it("passes wordWrap=true and autoListCompletion=true through at create", async () => {
    await mount({ wordWrap: true, autoListCompletion: true });
    const options = mockCreate.mock.calls[0][1] as Record<string, unknown>;
    expect(options.wordWrap).toBe("on");
    expect(options.quickSuggestions).toBe(true);
  });

  it("omits both keys when no settings are provided (Monaco defaults win)", async () => {
    await mount();
    const options = mockCreate.mock.calls[0][1] as Record<string, unknown>;
    expect(options).not.toHaveProperty("wordWrap");
    expect(options).not.toHaveProperty("quickSuggestions");
  });

  it("re-applies both options live via updateOptions on change", async () => {
    const view = await mount({ wordWrap: true, autoListCompletion: true });
    view.rerender(<SqlEditor {...view.props} wordWrap={false} autoListCompletion={false} />);
    expect(fake?.updateOptions).toHaveBeenCalledWith({ wordWrap: "off" });
    expect(fake?.updateOptions).toHaveBeenCalledWith({ quickSuggestions: false });
  });

  it("undefined settings never trigger an updateOptions call", async () => {
    const view = await mount();
    view.rerender(<SqlEditor {...view.props} />);
    expect(fake?.updateOptions).not.toHaveBeenCalled();
  });
});
