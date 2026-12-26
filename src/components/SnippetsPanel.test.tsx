// @vitest-environment jsdom
/**
 * Snippets library panel contract (src/components/SnippetsPanel.tsx):
 *
 * - Mount fetches `snippets_list` and renders title + tag badges; empty shows
 *   the empty hint.
 * - Clicking a row loads it into the form (edit mode — the submit button
 *   becomes Update and saves with the row's id); "New" resets the form.
 * - Save posts `snippet_save` with parsed comma-separated tags; an empty
 *   title disables the button and shows the no-title error on submit.
 * - Delete calls `snippet_delete` and removes the row; deleting the row being
 *   edited drops edit mode.
 * - Insert-at-cursor is disabled with no mounted editor; with one registered
 *   it applies the form SQL via executeEdits at the current cursor position.
 * - Export: dialog cancel does nothing; a path calls `snippets_export`.
 * - Import: a path calls `snippets_import` then refreshes the list; cancel
 *   does nothing.
 * - Backend failures surface as the error line.
 *
 * The Tauri command layer, the file dialog and the clipboard are mocked; the
 * active-editor registry is driven directly with a stub Monaco instance.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import SnippetsPanel from "./SnippetsPanel";
import { activeEditors, resetActiveEditor } from "../editor/activeEditor";
import { en as t } from "../i18n/en";
import type { Snippet } from "../api";

const invokeMock = vi.hoisted(() => vi.fn());
const openMock = vi.hoisted(() => vi.fn());
const saveMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: openMock, save: saveMock }));

/** Stub Monaco instance recording executeEdits calls. */
function stubEditor(cursor = { lineNumber: 2, column: 5 }) {
  return {
    getPosition: () => cursor,
    executeEdits: vi.fn(),
  };
}

function makeSnippet(id: string, overrides: Partial<Snippet> = {}): Snippet {
  return {
    id,
    title: `Snippet ${id}`,
    sql: `SELECT '${id}'`,
    tags: ["demo"],
    created_at: 1_700_000_000,
    ...overrides,
  };
}

/** Invoke calls for a given command name (args objects). */
function calls(cmd: string): Record<string, unknown>[] {
  return invokeMock.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1] as Record<string, unknown>);
}

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue([]);
  openMock.mockReset();
  saveMock.mockReset();
  resetActiveEditor();
});

afterEach(() => {
  cleanup();
  resetActiveEditor();
});

describe("SnippetsPanel", () => {
  it("fetches on mount and renders titles with tag badges", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "snippets_list" ? [makeSnippet("s1")] : undefined,
    );
    render(<SnippetsPanel />);

    expect(calls("snippets_list")).toHaveLength(1);
    expect(await screen.findByText("Snippet s1")).toBeTruthy();
    expect(screen.getByText("demo")).toBeTruthy();
  });

  it("empty library shows the empty hint", async () => {
    invokeMock.mockResolvedValue([]);
    render(<SnippetsPanel />);
    expect(await screen.findByText(t.snippets.empty)).toBeTruthy();
  });

  it("clicking a row loads it into the form (edit mode)", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "snippets_list" ? [makeSnippet("s1", { tags: ["a", "b"] })] : undefined,
    );
    render(<SnippetsPanel />);
    fireEvent.click(await screen.findByText("Snippet s1"));

    expect(screen.getByDisplayValue("Snippet s1")).toBeTruthy();
    expect(screen.getByDisplayValue("a, b")).toBeTruthy();
    // Submit button flips to Update.
    expect(screen.getByRole("button", { name: t.snippets.update })).toBeTruthy();
  });

  it("New resets the form back to create mode", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "snippets_list" ? [makeSnippet("s1")] : undefined,
    );
    render(<SnippetsPanel />);
    fireEvent.click(await screen.findByText("Snippet s1"));
    fireEvent.click(screen.getByRole("button", { name: t.snippets.new }));

    expect((screen.getByPlaceholderText(t.snippets.titlePlaceholder) as HTMLInputElement).value).toBe("");
    expect(screen.getByRole("button", { name: t.snippets.save })).toBeTruthy();
  });

  it("save posts a parsed tag list and appends the stored row", async () => {
    invokeMock.mockImplementation(
      async (cmd: string, args?: { request?: { id?: string | null; tags?: string[] } }) => {
        if (cmd === "snippet_save") {
          return makeSnippet("s2", { title: "My query", tags: args?.request?.tags ?? [] });
        }
        return [];
      },
    );
    render(<SnippetsPanel />);
    await screen.findByText(t.snippets.empty);

    fireEvent.change(screen.getByPlaceholderText(t.snippets.titlePlaceholder), {
      target: { value: "My query" },
    });
    fireEvent.change(screen.getByPlaceholderText("SQL"), { target: { value: "SELECT 1" } });
    fireEvent.change(screen.getByPlaceholderText(t.snippets.tagsPlaceholder), {
      target: { value: " perf , fast ,, " },
    });
    fireEvent.click(screen.getByRole("button", { name: t.snippets.save }));

    await waitFor(() => expect(calls("snippet_save")).toHaveLength(1));
    expect(calls("snippet_save")[0].request).toEqual({
      id: null,
      title: "My query",
      sql: "SELECT 1",
      tags: ["perf", "fast"],
    });
    expect(await screen.findByText("My query")).toBeTruthy();
    expect(screen.getByText(t.snippets.saved)).toBeTruthy();
  });

  it("an empty title disables save and blocks the submit", async () => {
    invokeMock.mockResolvedValue([]);
    render(<SnippetsPanel />);
    await screen.findByText(t.snippets.empty);

    expect(screen.getByRole("button", { name: t.snippets.save })).toBeTruthy();
    expect((screen.getByRole("button", { name: t.snippets.save }) as HTMLButtonElement).disabled).toBe(true);

    // Force-submit via the form (e.g. Enter) — guarded, no invoke.
    fireEvent.submit(screen.getByRole("button", { name: t.snippets.save }).closest("form")!);
    expect(calls("snippet_save")).toHaveLength(0);
  });

  it("delete arms on the first click, removes the row on the second, and exits edit mode", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "snippets_list" ? [makeSnippet("s1")] : undefined,
    );
    render(<SnippetsPanel />);
    fireEvent.click(await screen.findByText("Snippet s1"));

    // Fix #26: the first click only arms the row — nothing is deleted yet.
    fireEvent.click(screen.getByLabelText(t.snippets.delete));
    expect(calls("snippet_delete")).toHaveLength(0);
    expect(screen.queryByText("Snippet s1")).toBeTruthy();

    // Audit #115: the armed row's accessible name flips to the confirm text.
    expect(screen.getByLabelText(t.snippets.confirmDelete)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(t.snippets.confirmDelete));

    await waitFor(() => expect(screen.queryByText("Snippet s1")).toBeNull());
    expect(calls("snippet_delete")).toEqual([{ id: "s1" }]);
    expect(screen.getByRole("button", { name: t.snippets.save })).toBeTruthy(); // back to create mode
  });

  // Audit #115: aria-label tracks the armed state per row; arming another
  // row returns the first to the plain delete label.
  it("arming one row flips only that row's delete label back when another arms", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "snippets_list" ? [makeSnippet("s1"), makeSnippet("s2")] : undefined,
    );
    render(<SnippetsPanel />);
    await screen.findByText("Snippet s1");
    const delButtons = () => screen.getAllByLabelText(t.snippets.delete);
    expect(delButtons()).toHaveLength(2);

    // Arm the second row (index 1): its label flips, the first stays plain.
    fireEvent.click(delButtons()[1]);
    const confirmBtn = screen.getByLabelText(t.snippets.confirmDelete);
    expect(confirmBtn.closest("li")?.textContent).toContain("Snippet s2");
    expect(screen.getAllByLabelText(t.snippets.delete)).toHaveLength(1);

    // Arm the first row: the second returns to the plain label.
    fireEvent.click(delButtons()[0]);
    expect(screen.getAllByLabelText(t.snippets.confirmDelete)).toHaveLength(1);
    expect(screen.getAllByLabelText(t.snippets.delete)).toHaveLength(1);
    expect(
      screen.getByLabelText(t.snippets.confirmDelete).closest("li")?.textContent,
    ).toContain("Snippet s1");
  });

  it("insert is disabled without an editor, applies SQL at cursor with one", async () => {
    invokeMock.mockResolvedValue([]);
    const editor = stubEditor();
    activeEditors.set({
      instance: editor as never,
      connectionId: "c1",
      tabId: "new-1",
    });

    render(<SnippetsPanel />);
    await screen.findByText(t.snippets.empty);
    fireEvent.change(screen.getByPlaceholderText("SQL"), { target: { value: "INSERT INTO x" } });

    const insert = screen.getByRole("button", { name: t.snippets.insert }) as HTMLButtonElement;
    expect(insert.disabled).toBe(false);
    fireEvent.click(insert);

    expect(editor.executeEdits).toHaveBeenCalledTimes(1);
    const [source, edits] = editor.executeEdits.mock.calls[0] as unknown as [
      string,
      Array<{ text: string; range: { startLineNumber: number; startColumn: number } }>,
    ];
    expect(source).toBe("snippets-insert");
    expect(edits[0].text).toBe("INSERT INTO x");
    expect(edits[0].range.startLineNumber).toBe(2);
    expect(edits[0].range.startColumn).toBe(5);
  });

  it("insert stays disabled while no editor is mounted", async () => {
    invokeMock.mockResolvedValue([]);
    render(<SnippetsPanel />);
    await screen.findByText(t.snippets.empty);
    fireEvent.change(screen.getByPlaceholderText("SQL"), { target: { value: "SELECT 1" } });

    expect((screen.getByRole("button", { name: t.snippets.insert }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("export writes through snippets_export; dialog cancel does nothing", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "snippets_list" ? [makeSnippet("s1")] : undefined,
    );
    render(<SnippetsPanel />);
    await screen.findByText("Snippet s1");

    // Cancel: dialog returns null.
    saveMock.mockResolvedValue(null);
    fireEvent.click(screen.getByRole("button", { name: t.snippets.export }));
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
    expect(saveMock).toHaveBeenCalledWith({ defaultPath: "snippets.json" });
    expect(calls("snippets_export")).toHaveLength(0);

    // Confirm: path is handed to the backend and the count is surfaced (fix #9).
    saveMock.mockResolvedValue("C:/out/snippets.json");
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "snippets_list" ? [makeSnippet("s1")] : cmd === "snippets_export" ? 1 : undefined,
    );
    fireEvent.click(screen.getByRole("button", { name: t.snippets.export }));
    await waitFor(() => expect(calls("snippets_export")).toEqual([{ path: "C:/out/snippets.json" }]));
    // Audit #65: the status wording comes from the catalog.
    expect(await screen.findByText(t.snippets.exported("1 snippet"))).toBeTruthy();
  });

  it("import reads through snippets_import and refreshes; cancel does nothing", async () => {
    invokeMock.mockResolvedValue([]);
    render(<SnippetsPanel />);
    await screen.findByText(t.snippets.empty);

    openMock.mockResolvedValue(null);
    fireEvent.click(screen.getByRole("button", { name: t.snippets.import }));
    await waitFor(() => expect(openMock).toHaveBeenCalledTimes(1));
    expect(calls("snippets_import")).toHaveLength(0);

    openMock.mockResolvedValue("C:/in/snippets.json");
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "snippets_import") return 2;
      return [makeSnippet("s9", { title: "Imported" })];
    });
    fireEvent.click(screen.getByRole("button", { name: t.snippets.import }));
    await waitFor(() => expect(calls("snippets_import")).toEqual([{ path: "C:/in/snippets.json" }]));
    expect(await screen.findByText("Imported")).toBeTruthy();
    // Fix #9 / audit #65: the imported count is reported via the catalog.
    expect(await screen.findByText(t.snippets.imported("2 snippets"))).toBeTruthy();
  });

  it("surfaces backend failures", async () => {
    invokeMock.mockRejectedValue(new Error("disk gone"));
    render(<SnippetsPanel />);
    expect(await screen.findByText("disk gone")).toBeTruthy();
  });
});
