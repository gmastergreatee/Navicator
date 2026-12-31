// @vitest-environment jsdom
/**
 * Template Explorer panel contract (src/components/TemplateExplorer.tsx):
 *
 * - Mount fetches `snippets_list`, keeps ONLY template-tagged snippets and
 *   groups them into a category tree (built-in catalog order, My Templates).
 * - Categories collapse/expand via their header button.
 * - Clicking a template inserts its SQL at the live editor's caret through
 *   the active-editor registry (source "template-insert"); with no editor the
 *   insert button is disabled.
 * - Delete calls `snippet_delete` and removes the row.
 * - The add form saves via `snippet_save` tagged template + cat:<category>;
 *   an incomplete form is blocked with the catalog error.
 * - Backend failures surface as the error line.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import TemplateExplorer from "./TemplateExplorer";
import { activeEditors, resetActiveEditor } from "../editor/activeEditor";
import { en as t } from "../i18n/en";
import { TEMPLATE_TAG } from "./templates";
import type { Snippet } from "../api";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

/** Stub Monaco instance recording executeEdits calls. */
function stubEditor(cursor = { lineNumber: 3, column: 7 }) {
  return {
    getPosition: () => cursor,
    executeEdits: vi.fn(),
  };
}

function tpl(id: string, title: string, category: string | null, sql = `SELECT '${id}'`): Snippet {
  const tags = category === null ? [TEMPLATE_TAG] : [TEMPLATE_TAG, `cat:${category}`];
  return { id, title, sql, tags, created_at: 1_700_000_000 };
}

/** Invoke calls for a given command name (args objects). */
function calls(cmd: string): Record<string, unknown>[] {
  return invokeMock.mock.calls
    .filter((c) => c[0] === cmd)
    .map((c) => c[1] as Record<string, unknown>);
}

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue([]);
  resetActiveEditor();
});

afterEach(() => {
  cleanup();
  resetActiveEditor();
});

describe("TemplateExplorer", () => {
  it("groups template-tagged snippets by category and hides non-templates", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "snippets_list"
        ? [
            tpl("t1", "Grant Read Access", "Security"),
            tpl("t2", "My Personal Query", null),
            { id: "s1", title: "Not a template", sql: "SELECT 1", tags: ["demo"], created_at: 1 },
          ]
        : undefined,
    );
    render(<TemplateExplorer />);

    expect(calls("snippets_list")).toHaveLength(1);
    expect(await screen.findByText("Grant Read Access")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Security/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /My Templates/ })).toBeTruthy();
    expect(screen.queryByText("Not a template")).toBeNull();
    expect(screen.getByText("built-in")).toBeTruthy();
    expect(screen.getByText("mine")).toBeTruthy();
  });

  it("an empty library shows the empty hint", async () => {
    invokeMock.mockResolvedValue([]);
    render(<TemplateExplorer />);
    expect(await screen.findByText(t.templates.empty)).toBeTruthy();
  });

  it("the category header collapses and re-expands its list", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "snippets_list" ? [tpl("t1", "Create Database", "Database")] : undefined,
    );
    render(<TemplateExplorer />);
    await screen.findByText("Create Database");
    // The category header is the only button carrying aria-expanded; the row
    // buttons (whose text also contains "Database") are not headers.
    const header = screen
      .getAllByRole("button")
      .find((b) => b.hasAttribute("aria-expanded") && b.textContent?.includes("Database"))!;
    expect(header.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(header);
    expect(screen.queryByText("Create Database")).toBeNull();
    expect(header.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(header);
    expect(screen.getByText("Create Database")).toBeTruthy();
    expect(header.getAttribute("aria-expanded")).toBe("true");
  });

  it("insert is disabled without an editor, inserts at the caret with one", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "snippets_list" ? [tpl("t1", "Create Database", "Database", "CREATE DATABASE x;")] : undefined,
    );

    // No editor mounted -> insert disabled.
    render(<TemplateExplorer />);
    await screen.findByText("Create Database");
    expect(
      (screen.getByText("Create Database").closest("button") as HTMLButtonElement).disabled,
    ).toBe(true);
    cleanup();

    // Editor registered -> click inserts the SQL at the cursor.
    const editor = stubEditor();
    activeEditors.set({ instance: editor as never, connectionId: "c1", tabId: "new-1" });
    render(<TemplateExplorer />);
    fireEvent.click(await screen.findByText("Create Database"));

    expect(editor.executeEdits).toHaveBeenCalledTimes(1);
    const [source, edits] = editor.executeEdits.mock.calls[0] as unknown as [
      string,
      Array<{ text: string; range: { startLineNumber: number; startColumn: number } }>,
    ];
    expect(source).toBe("template-insert");
    expect(edits[0].text).toBe("CREATE DATABASE x;");
    expect(edits[0].range.startLineNumber).toBe(3);
    expect(edits[0].range.startColumn).toBe(7);
  });

  it("delete removes the row through snippet_delete", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "snippets_list" ? [tpl("t1", "Create Database", "Database")] : undefined,
    );
    render(<TemplateExplorer />);
    fireEvent.click(await screen.findByLabelText(t.templates.delete));

    await waitFor(() => expect(screen.queryByText("Create Database")).toBeNull());
    expect(calls("snippet_delete")).toEqual([{ id: "t1" }]);
  });

  it("the add form saves a tagged template into the chosen category", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "snippet_save") {
        return tpl("t9", "My Template", null);
      }
      return [];
    });
    render(<TemplateExplorer />);
    await screen.findByText(t.templates.empty);

    fireEvent.change(screen.getByLabelText(t.templates.titlePlaceholder), {
      target: { value: "My Template" },
    });
    fireEvent.change(screen.getByLabelText(t.templates.categoryLabel), {
      target: { value: "Security" },
    });
    fireEvent.change(screen.getByLabelText(t.templates.sqlPlaceholder), {
      target: { value: "GRANT SELECT ON x TO y;" },
    });
    fireEvent.click(screen.getByRole("button", { name: t.templates.save }));

    await waitFor(() => expect(calls("snippet_save")).toHaveLength(1));
    expect(calls("snippet_save")[0].request).toMatchObject({
      id: null,
      title: "My Template",
      sql: "GRANT SELECT ON x TO y;",
      tags: [TEMPLATE_TAG, "cat:Security"],
    });
    expect(await screen.findByText("My Template")).toBeTruthy();
    expect(screen.getByText(t.templates.saved)).toBeTruthy();
  });

  it("an incomplete add form is blocked with the catalog error", async () => {
    invokeMock.mockResolvedValue([]);
    render(<TemplateExplorer />);
    await screen.findByText(t.templates.empty);

    const save = screen.getByRole("button", { name: t.templates.save }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    // Force-submit the form anyway (e.g. Enter) — guarded, no invoke.
    fireEvent.submit(save.closest("form")!);
    expect(await screen.findByText(t.templates.needTitleAndSql)).toBeTruthy();
    expect(calls("snippet_save")).toHaveLength(0);
  });

  it("surfaces backend failures", async () => {
    invokeMock.mockRejectedValue(new Error("disk gone"));
    render(<TemplateExplorer />);
    expect(await screen.findByText("disk gone")).toBeTruthy();
  });
});
