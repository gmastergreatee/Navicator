// @vitest-environment jsdom
/**
 * Results pane contract (src/editor/ResultsPane.tsx): Messages synthesizes
 * SQL echoes + status lines from run outcomes; one tab per result set is
 * numbered across the whole run and the first is auto-selected when a run
 * completes (Navicat behavior); while running the pane stays on Messages with
 * a running line; run-level errors and discarded sessions surface there; an
 * empty finished run shows "No messages."; CSV export goes options dialog →
 * save dialog → resultExportCsv with edited options, plus export-all for
 * multi-set runs; cancel/failure paths surface cleanly. hasRunContent gates
 * visibility: running, outcomes or error.
 */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resultExportCsvMock = vi.hoisted(() => vi.fn());
const resultExportAppDataMock = vi.hoisted(() => vi.fn());
const queryPageMock = vi.hoisted(() => vi.fn());
vi.mock("../api", async () => {
  const actual = await vi.importActual<typeof import("../api")>("../api");
  return {
    ...actual,
    resultExportCsv: (...a: unknown[]) => resultExportCsvMock(...a),
    resultExportAppData: (...a: unknown[]) => resultExportAppDataMock(...a),
    queryPage: (...a: unknown[]) => queryPageMock(...a),
  };
});

const saveMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: (...a: unknown[]) => saveMock(...a),
}));

// Stub the grid: pane tests must not drive queryPage.
vi.mock("./ResultGrid", () => ({
  default: (props: { resultId: string }) => (
    <div data-testid="grid-stub">{props.resultId}</div>
  ),
}));

import ResultsPane, { hasRunContent } from "./ResultsPane";
import { __resetLastOptions } from "./ExportDialog";
import { getOutputMode, type OutputMode } from "./outputMode";
import { clearResults, resetRuns, runStateFor, runs } from "./runs";
import type { RunState } from "./runs";
import type { BatchOutcome, ConnectionSummary } from "../api";
import { store } from "../state/store";
import { en as t } from "../i18n/en";

const CONNECTION: ConnectionSummary = {
  id: "conn1",
  name: "Local",
  engine: "mssql",
  host: "localhost",
  port: null,
  database: null,
  user: null,
  auth_mode: "windows",
  tls: true,
  color: null,
  note: null,
  has_password: false,
  group_id: null,
  created_at: 0,
  updated_at: 0,
  config: {
    engine: "mssql",
    version: 1,
    host: "localhost",
    port: null,
    instance: null,
    database: null,
    auth: { mode: "windows" },
    tls: { encrypt: true, trust_cert: true, ca_file: null },
    transport: { kind: "tcp" },
    query_timeout_secs: null,
    application_name: "Navicator",
  },
};

const BASE: RunState = {
  running: false,
  runId: null,
  progress: null,
  outcomes: [],
  connectionDiscarded: false,
  error: null,
  generation: 0,
};

function seed(patch: Partial<RunState>): void {
  act(() => {
    runs.replaceAll({ byConnection: { conn1: { ...BASE, ...patch } } });
  });
}

function outcome(index: number, patch: Partial<BatchOutcome> = {}): BatchOutcome {
  return {
    index,
    sql: `SELECT ${index}`,
    status: "ok",
    error: null,
    duration_ms: 10,
    row_count: 0,
    result_ids: [],
    message: null,
    stats: null,
    ...patch,
  };
}

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** R1.4: the output-target button with the given label (Grid/Text/File). */
function modeBtn(view: ReturnType<typeof render>, label: string): HTMLButtonElement {
  const btn = [...view.container.querySelectorAll(".nv-output-mode-btn")].find(
    (b) => b.textContent === label,
  ) as HTMLButtonElement | undefined;
  if (!btn) throw new Error(`no output-mode button labeled ${label}`);
  return btn;
}

beforeEach(() => {
  resetRuns();
  resultExportCsvMock.mockReset();
  resultExportAppDataMock.mockReset();
  queryPageMock.mockReset();
  saveMock.mockReset();
  localStorage.removeItem("navicator.outputMode.conn1");
  localStorage.removeItem("navicator.captureStatistics.conn1"); // R2.9
});

afterEach(() => {
  cleanup();
});

describe("messages synthesis", () => {
  it("echoes SQL and renders ok/error/cancelled status lines", () => {
    seed({
      generation: 1,
      outcomes: [
        outcome(0, { row_count: 2, duration_ms: 1500, message: "DBCC executed." }),
        outcome(1, { sql: "SELECT bad", status: "error", error: "Invalid column name 'bad'." }),
        outcome(2, { sql: "WAITFOR DELAY '0:0:30'", status: "cancelled" }),
      ],
    });
    const view = render(<ResultsPane connection={CONNECTION} />);

    const lines = [...view.container.querySelectorAll(".nv-msg-line")].map((l) => l.textContent);
    expect(lines).toContain("SELECT 0");
    expect(lines).toContain("DBCC executed."); // backend notice → info line
    expect(lines).toContain("OK — 2 row(s), 1.500s");
    expect(lines).toContain("Invalid column name 'bad'.");
    expect(lines).toContain("Cancelled");

    // Kind classes drive styling hooks.
    expect(view.container.querySelector(".nv-msg-line.ok")?.textContent).toBe(
      "OK — 2 row(s), 1.500s",
    );
    expect(view.container.querySelector(".nv-msg-line.error")).not.toBeNull();
    expect(view.container.querySelector(".nv-msg-line.cancelled")).not.toBeNull();
    expect(view.container.querySelector(".nv-msg-note")).toBeNull();
  });

  it("shows the run-level error and the discarded notice", () => {
    seed({ generation: 1, error: "use statement failed", connectionDiscarded: true });
    const view = render(<ResultsPane connection={CONNECTION} />);

    expect(view.container.querySelector(".nv-msg-line.error")?.textContent).toBe(
      "use statement failed",
    );
    expect(view.container.querySelector(".nv-msg-line.info")?.textContent).toContain(
      "Connection discarded",
    );
    // An error suppresses the empty-run note.
    expect(view.container.querySelector(".nv-msg-note")).toBeNull();
  });

  it("shows the empty note for a finished run with nothing to show", () => {
    seed({ generation: 1 });
    const view = render(<ResultsPane connection={CONNECTION} />);
    expect(view.container.querySelector(".nv-msg-note")?.textContent).toBe(t.editor.noMessages);
  });

  it("stays on Messages while running, then auto-selects the first result", async () => {
    seed({ generation: 1, running: true });
    const view = render(<ResultsPane connection={CONNECTION} />);

    // Running line at the top; no result tabs yet.
    expect(view.container.querySelector(".nv-msg-line.info")?.textContent).toBe(t.editor.running);
    expect(view.container.querySelectorAll(".nv-results-tab")).toHaveLength(1);

    act(() => {
      runs.patch("conn1", {
        running: false,
        outcomes: [outcome(0, { row_count: 1, result_ids: ["r1"] })],
      });
    });
    await waitFor(() =>
      expect(view.container.querySelector('[data-testid="grid-stub"]')?.textContent).toBe("r1"),
    );
    const labels = [...view.container.querySelectorAll(".nv-results-tab")].map((b) => b.textContent);
    expect(labels).toEqual(["Messages", "Result 1"]);
    expect(view.container.querySelectorAll(".nv-results-tab")[1].getAttribute("aria-selected")).toBe(
      "true",
    );
  });
});

describe("result tabs", () => {
  it("numbers result sets across the whole run in batch order", async () => {
    seed({
      generation: 2,
      outcomes: [
        outcome(0, { row_count: 1, result_ids: ["r1"] }),
        // An errored batch carries no result ids and contributes nothing.
        outcome(1, { sql: "SELECT bad", status: "error", error: "boom" }),
        outcome(2, { row_count: 1, result_ids: ["r2", "r3"] }),
      ],
    });
    const view = render(<ResultsPane connection={CONNECTION} />);

    await waitFor(() => expect(view.container.querySelectorAll(".nv-results-tab")).toHaveLength(4));
    const labels = [...view.container.querySelectorAll(".nv-results-tab")].map((b) => b.textContent);
    expect(labels).toEqual(["Messages", "Result 1", "Result 2", "Result 3"]);
    // The first result is auto-selected on completion.
    await waitFor(() =>
      expect(view.container.querySelector('[data-testid="grid-stub"]')?.textContent).toBe("r1"),
    );
  });

  it("selects a later result tab on click and swaps the grid", async () => {
    seed({
      generation: 1,
      outcomes: [outcome(0, { result_ids: ["r1"] }), outcome(1, { result_ids: ["r2"] })],
    });
    const view = render(<ResultsPane connection={CONNECTION} />);

    await waitFor(() =>
      expect(view.container.querySelector('[data-testid="grid-stub"]')?.textContent).toBe("r1"),
    );
    fireEvent.click(view.container.querySelectorAll(".nv-results-tab")[2]); // "Result 2"
    await waitFor(() =>
      expect(view.container.querySelector('[data-testid="grid-stub"]')?.textContent).toBe("r2"),
    );
  });

  it("moves auto-selection to the newest run's first result", async () => {
    seed({ generation: 1, outcomes: [outcome(0, { result_ids: ["r1"] })] });
    const view = render(<ResultsPane connection={CONNECTION} />);
    await waitFor(() =>
      expect(view.container.querySelector('[data-testid="grid-stub"]')?.textContent).toBe("r1"),
    );

    // A second run starts (generation bumps, outcomes cleared): the stale tab
    // disappears while running — nothing selectable remains.
    act(() => {
      runs.patch("conn1", { generation: 2, running: true, outcomes: [], progress: null });
    });
    await flush();
    expect(view.container.querySelector('[data-testid="grid-stub"]')).toBeNull();

    // Completion selects the new run's first result exactly once.
    act(() => {
      runs.patch("conn1", {
        generation: 2,
        running: false,
        outcomes: [outcome(0, { result_ids: ["r9"] })],
      });
    });
    await waitFor(() =>
      expect(view.container.querySelector('[data-testid="grid-stub"]')?.textContent).toBe("r9"),
    );
    const labels = [...view.container.querySelectorAll(".nv-results-tab")].map((b) => b.textContent);
    expect(labels).toEqual(["Messages", "Result 1"]);
  });
});

describe("tab keyboard navigation (audit #77)", () => {
  it("ArrowRight/Left activate the neighbouring tab and move focus", async () => {
    seed({
      generation: 1,
      outcomes: [outcome(0, { result_ids: ["r1"] }), outcome(1, { result_ids: ["r2"] })],
    });
    const view = render(<ResultsPane connection={CONNECTION} />);
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-results-tab")).toHaveLength(3),
    );

    const tabs = (): HTMLElement[] =>
      [...view.container.querySelectorAll<HTMLElement>(".nv-results-tab")];
    // Auto-select landed on Result 1 (index 1). ArrowRight → Result 2.
    fireEvent.keyDown(tabs()[1], { key: "ArrowRight" });
    expect(tabs()[2].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs()[2]);

    // ArrowLeft → back to Result 1.
    fireEvent.keyDown(tabs()[2], { key: "ArrowLeft" });
    expect(tabs()[1].getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tabs()[1]);
  });

  it("wraps at both ends", async () => {
    seed({ generation: 1, outcomes: [outcome(0, { result_ids: ["r1"] })] });
    const view = render(<ResultsPane connection={CONNECTION} />);
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-results-tab")).toHaveLength(2),
    );

    const tabs = (): HTMLElement[] =>
      [...view.container.querySelectorAll<HTMLElement>(".nv-results-tab")];
    // On Result 1 (index 1); ArrowRight wraps to Messages (index 0).
    fireEvent.keyDown(tabs()[1], { key: "ArrowRight" });
    expect(tabs()[0].getAttribute("aria-selected")).toBe("true");
    // ArrowLeft wraps back to Result 1.
    fireEvent.keyDown(tabs()[0], { key: "ArrowLeft" });
    expect(tabs()[1].getAttribute("aria-selected")).toBe("true");
  });

  it("a single (Messages-only) tab is a no-op", () => {
    seed({ generation: 1 });
    const view = render(<ResultsPane connection={CONNECTION} />);
    const tab = view.container.querySelector<HTMLElement>(".nv-results-tab")!;
    fireEvent.keyDown(tab, { key: "ArrowRight" });
    expect(tab.getAttribute("aria-selected")).toBe("true");
  });
});

describe("CSV export", () => {
  async function mountWithResults(count: number) {
    seed({
      generation: 1,
      outcomes: Array.from({ length: count }, (_, i) =>
        outcome(i, { row_count: 3, result_ids: [`r${i + 1}`] }),
      ),
    });
    const view = render(<ResultsPane connection={CONNECTION} />);
    await waitFor(() => expect(view.container.querySelector(".nv-export-btn")).not.toBeNull());
    return view;
  }

  /** Click the export button, then confirm the options dialog. */
  async function confirmExport(view: ReturnType<typeof render>, all = false) {
    fireEvent.click(
      view.container.querySelectorAll(".nv-export-btn")[all ? 1 : 0]!,
    );
    await waitFor(() =>
      expect(view.container.querySelector(".export-overlay")).not.toBeNull(),
    );
    fireEvent.click(view.container.querySelector(".export-overlay .nv-btn.primary")!);
    await waitFor(() =>
      expect(view.container.querySelector(".export-overlay")).toBeNull(),
    );
  }

  beforeEach(__resetLastOptions);

  it("exports through the save dialog and reports the row count", async () => {
    saveMock.mockResolvedValue("C:\\out\\result-1.csv");
    resultExportCsvMock.mockResolvedValue(3);
    const view = await mountWithResults(1);

    await confirmExport(view);
    await waitFor(() =>
      expect(resultExportCsvMock).toHaveBeenCalledWith("r1", "C:\\out\\result-1.csv", {
        delimiter: ",",
        quote: '"',
        header: true,
        null_repr: "",
        encoding: "utf8",
        line_ending: "crlf",
        date_format: "iso",
      }),
    );
    await waitFor(() =>
      expect(view.container.querySelector(".nv-export-status")?.textContent).toBe(
        // Audit #65: wording comes from the catalog.
        t.editor.exportedRows("3 rows"),
      ),
    );
  });

  it("flows edited options through to the backend", async () => {
    saveMock.mockResolvedValue("C:\\out\\result-1.csv");
    resultExportCsvMock.mockResolvedValue(3);
    const view = await mountWithResults(1);

    fireEvent.click(view.container.querySelectorAll(".nv-export-btn")[0]!);
    await waitFor(() =>
      expect(view.container.querySelector(".export-overlay")).not.toBeNull(),
    );
    fireEvent.change(view.container.querySelector(".export-overlay input")!, {
      target: { value: ";" },
    });
    fireEvent.click(view.container.querySelector(".export-overlay .nv-btn.primary")!);

    await waitFor(() =>
      expect(resultExportCsvMock).toHaveBeenCalledWith("r1", "C:\\out\\result-1.csv", {
        delimiter: ";",
        quote: '"',
        header: true,
        null_repr: "",
        encoding: "utf8",
        line_ending: "crlf",
        date_format: "iso",
      }),
    );
  });

  it("cancelling the options dialog exports nothing", async () => {
    const view = await mountWithResults(1);

    fireEvent.click(view.container.querySelectorAll(".nv-export-btn")[0]!);
    await waitFor(() =>
      expect(view.container.querySelector(".export-overlay")).not.toBeNull(),
    );
    fireEvent.click(
      view.container.querySelector(".export-overlay .nv-slide-foot .nv-btn:not(.primary)")!,
    );

    await flush();
    expect(view.container.querySelector(".export-overlay")).toBeNull();
    expect(saveMock).not.toHaveBeenCalled();
    expect(resultExportCsvMock).not.toHaveBeenCalled();
  });

  it("does nothing when the save dialog is cancelled", async () => {
    saveMock.mockResolvedValue(null);
    const view = await mountWithResults(1);

    await confirmExport(view);
    expect(resultExportCsvMock).not.toHaveBeenCalled();
    expect(view.container.querySelector(".nv-export-status")).toBeNull();
  });

  it("surfaces a dialog failure", async () => {
    saveMock.mockRejectedValue(new Error("dialog blew up"));
    const view = await mountWithResults(1);

    await confirmExport(view);
    await waitFor(() =>
      expect(view.container.querySelector(".nv-export-status")?.textContent).toBe("dialog blew up"),
    );
  });

  it("surfaces an export command failure", async () => {
    saveMock.mockResolvedValue("C:\\out\\result-1.csv");
    resultExportCsvMock.mockRejectedValue(new Error("disk full"));
    const view = await mountWithResults(1);

    await confirmExport(view);
    await waitFor(() =>
      expect(view.container.querySelector(".nv-export-status")?.textContent).toBe("disk full"),
    );
  });

  it("export all writes one result-N.csv sibling per result set", async () => {
    saveMock.mockResolvedValue("C:\\out\\report.csv");
    resultExportCsvMock.mockResolvedValue(3);
    const view = await mountWithResults(3);

    await confirmExport(view, true);
    await waitFor(() => expect(resultExportCsvMock).toHaveBeenCalledTimes(3));
    expect(resultExportCsvMock.mock.calls.map((c) => c[1])).toEqual([
      "C:\\out\\result-1.csv",
      "C:\\out\\result-2.csv",
      "C:\\out\\result-3.csv",
    ]);
    await waitFor(() =>
      expect(view.container.querySelector(".nv-export-status")?.textContent).toBe(
        t.editor.exportAllDone("3 result sets", "9 rows"),
      ),
    );
  });

  it("offers export all only for multi-set runs", async () => {
    const single = await mountWithResults(1);
    expect(single.container.querySelectorAll(".nv-export-btn")).toHaveLength(1);
    cleanup();
    const multi = await mountWithResults(2);
    expect(multi.container.querySelectorAll(".nv-export-btn")).toHaveLength(2);
  });

  const exportBtns = (view: ReturnType<typeof render>): HTMLButtonElement[] =>
    [...view.container.querySelectorAll<HTMLButtonElement>(".nv-export-btn")];

  it("audit #122: export buttons disable in flight and re-enable on success", async () => {
    let releaseSave: ((p: string) => void) | null = null;
    saveMock.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          releaseSave = resolve;
        }),
    );
    resultExportCsvMock.mockResolvedValue(3);
    const view = await mountWithResults(2);

    await confirmExport(view, true);
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    // Both buttons are dead while the export command is pending.
    expect(exportBtns(view)).toHaveLength(2);
    expect(exportBtns(view).every((b) => b.disabled)).toBe(true);

    act(() => releaseSave?.("C:\\out\\result-1.csv"));
    await waitFor(() =>
      expect(view.container.querySelector(".nv-export-status")).not.toBeNull(),
    );
    expect(exportBtns(view).every((b) => !b.disabled)).toBe(true);
  });

  it("audit #122: a cancelled save dialog re-enables the buttons", async () => {
    saveMock.mockResolvedValue(null);
    const view = await mountWithResults(1);

    await confirmExport(view);
    await waitFor(() => expect(saveMock).toHaveBeenCalled());
    await flush();
    expect(exportBtns(view).every((b) => !b.disabled)).toBe(true);
    expect(view.container.querySelector(".nv-export-status")).toBeNull();
  });

  it("audit #122: an export failure re-enables the buttons", async () => {
    saveMock.mockResolvedValue("C:\\out\\result-1.csv");
    resultExportCsvMock.mockRejectedValue(new Error("disk full"));
    const view = await mountWithResults(1);

    await confirmExport(view);
    await waitFor(() =>
      expect(view.container.querySelector(".nv-export-status")?.textContent).toBe("disk full"),
    );
    expect(exportBtns(view).every((b) => !b.disabled)).toBe(true);
  });
});

describe("hasRunContent", () => {
  it("is false for a never-run connection and true for running/outcomes/error", () => {
    expect(hasRunContent("conn1")).toBe(false);
    seed({ running: true });
    expect(hasRunContent("conn1")).toBe(true);
    seed({ generation: 1, outcomes: [outcome(0)] });
    expect(hasRunContent("conn1")).toBe(true);
    seed({ generation: 2, error: "boom" });
    expect(hasRunContent("conn1")).toBe(true);
    // Clean slate again: the pane hides.
    seed({ generation: 3 });
    expect(hasRunContent("conn1")).toBe(false);
    expect(hasRunContent("other")).toBe(false);
  });
});

describe("clear results (fix #33)", () => {
  const clearBtn = (view: ReturnType<typeof render>): HTMLElement | null =>
    view.container.querySelector(".nv-results-clear");

  it("is hidden for a never-run connection and while a run is in flight", () => {
    seed({});
    let view = render(<ResultsPane connection={CONNECTION} />);
    expect(clearBtn(view)).toBeNull();
    cleanup();
    seed({ running: true, generation: 1 });
    view = render(<ResultsPane connection={CONNECTION} />);
    expect(clearBtn(view)).toBeNull();
  });

  it("wipes outcomes, returns to the empty Messages pane, hides itself", async () => {
    seed({ generation: 1, outcomes: [outcome(0, { result_ids: ["r1"], row_count: 3 })] });
    const view = render(<ResultsPane connection={CONNECTION} />);
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-results-tab")).toHaveLength(2),
    );
    // Navicat-style auto-select landed on Result 1; Clear is offered.
    expect(view.container.querySelector(".nv-results-tab.active")?.textContent).toBe(
      "Result 1",
    );
    expect(clearBtn(view)).not.toBeNull();

    act(() => {
      fireEvent.click(clearBtn(view)!);
    });

    expect(view.container.querySelectorAll(".nv-results-tab")).toHaveLength(1);
    expect(view.container.querySelector(".nv-msg-note")?.textContent).toBe(t.editor.noMessages);
    expect(clearBtn(view)).toBeNull();
    // Store state is fully blank (only the generation moved forward).
    const st = runStateFor("conn1");
    expect(st.outcomes).toEqual([]);
    expect(st.error).toBeNull();
    expect(st.running).toBe(false);
    expect(st.generation).toBe(2);
  });

  it("clears a run-level error back to the empty note", () => {
    seed({ generation: 2, error: "boom" });
    const view = render(<ResultsPane connection={CONNECTION} />);
    expect(view.container.querySelector(".nv-msg-line.error")?.textContent).toBe("boom");
    act(() => {
      fireEvent.click(clearBtn(view)!);
    });
    expect(view.container.querySelector(".nv-msg-line.error")).toBeNull();
    expect(view.container.querySelector(".nv-msg-note")?.textContent).toBe(t.editor.noMessages);
  });

  it("clearResults is a no-op while the run is still in flight", () => {
    seed({ running: true, generation: 5, runId: "run-x" });
    clearResults("conn1");
    expect(runStateFor("conn1")).toMatchObject({ running: true, generation: 5, runId: "run-x" });
  });
});

describe("output modes (R1.4)", () => {
  it("renders the toggle with grid preselected and persists the choice", () => {
    seed({ generation: 0 });
    const view = render(<ResultsPane connection={CONNECTION} />);
    const btns = [...view.container.querySelectorAll(".nv-output-mode-btn")];
    expect(btns.map((b) => b.textContent)).toEqual(["Grid", "Text", "File"]);
    expect(btns[0].getAttribute("aria-pressed")).toBe("true");
    act(() => {
      fireEvent.click(modeBtn(view, "Text"));
    });
    expect(getOutputMode("conn1")).toBe("text");
    cleanup();
    const view2 = render(<ResultsPane connection={CONNECTION} />);
    expect(modeBtn(view2, "Text").getAttribute("aria-pressed")).toBe("true");
  });

  it("text mode appends aligned rows to Messages", async () => {
    seed({ generation: 1, outcomes: [outcome(0, { row_count: 2, result_ids: ["r1"] })] });
    queryPageMock.mockResolvedValue({
      columns: [
        { name: "id", type_tag: "int" },
        { name: "name", type_tag: "nvarchar" },
      ],
      rows: [
        ["1", "ab"],
        ["2", "cd"],
      ],
      offset: 0,
      limit: 10000,
      total_rows: 2,
    });
    const view = render(<ResultsPane connection={CONNECTION} />);
    act(() => {
      fireEvent.click(modeBtn(view, "Text"));
    });
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-msg-text").length).toBeGreaterThan(0),
    );
    const text = [...view.container.querySelectorAll(".nv-msg-text")].map((l) => l.textContent);
    expect(text).toContain("id  name");
    expect(text.join("\n")).toContain("-- Result 1 (2 rows)");
    expect(queryPageMock).toHaveBeenCalledWith("r1", 0, 10000);
  });

  it("text mode appends the truncation notice past the row cap", async () => {
    seed({ generation: 1, outcomes: [outcome(0, { row_count: 10001, result_ids: ["r1"] })] });
    queryPageMock.mockResolvedValue({
      columns: [{ name: "n", type_tag: "int" }],
      rows: Array.from({ length: 10001 }, (_, i) => [String(i)]),
      offset: 0,
      limit: 10000,
      total_rows: 10001,
    });
    const view = render(<ResultsPane connection={CONNECTION} />);
    act(() => {
      fireEvent.click(modeBtn(view, "Text"));
    });
    await waitFor(() =>
      expect(view.container.textContent).toContain(t.editor.textOutputTruncated),
    );
  });

  it("text mode surfaces a failed fetch as a Messages line", async () => {
    seed({ generation: 1, outcomes: [outcome(0, { row_count: 1, result_ids: ["r1"] })] });
    queryPageMock.mockRejectedValue(new Error("evicted"));
    const view = render(<ResultsPane connection={CONNECTION} />);
    act(() => {
      fireEvent.click(modeBtn(view, "Text"));
    });
    await waitFor(() =>
      expect(view.container.textContent).toContain(t.editor.textOutputFailed("evicted")),
    );
  });

  it("file mode writes app-data files and logs the paths", async () => {
    seed({ generation: 1, outcomes: [outcome(0, { row_count: 1, result_ids: ["r1"] })] });
    resultExportAppDataMock.mockResolvedValue({ path: "C:/data/results/x-set1.csv", rows: 1 });
    const view = render(<ResultsPane connection={CONNECTION} />);
    act(() => {
      fireEvent.click(modeBtn(view, "File"));
    });
    await waitFor(() =>
      expect(view.container.textContent).toContain(
        t.editor.fileExportedTo("C:/data/results/x-set1.csv", "1 row"),
      ),
    );
    expect(resultExportAppDataMock).toHaveBeenCalledWith("r1", 1);
    expect(saveMock).not.toHaveBeenCalled();
  });

  it("switching text → file replaces the text lines with export notes", async () => {
    seed({ generation: 1, outcomes: [outcome(0, { row_count: 1, result_ids: ["r1"] })] });
    queryPageMock.mockResolvedValue({
      columns: [{ name: "a", type_tag: "int" }],
      rows: [["1"]],
      offset: 0,
      limit: 10000,
      total_rows: 1,
    });
    resultExportAppDataMock.mockResolvedValue({ path: "C:/data/results/x-set1.csv", rows: 1 });
    const view = render(<ResultsPane connection={CONNECTION} />);
    act(() => {
      fireEvent.click(modeBtn(view, "Text"));
    });
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-msg-text").length).toBeGreaterThan(0),
    );
    act(() => {
      fireEvent.click(modeBtn(view, "File"));
    });
    await waitFor(() =>
      expect(view.container.textContent).toContain(
        t.editor.fileExportedTo("C:/data/results/x-set1.csv", "1 row"),
      ),
    );
    expect(view.container.querySelectorAll(".nv-msg-text")).toHaveLength(0);
  });

  it("file mode logs failures per result set", async () => {
    seed({ generation: 1, outcomes: [outcome(0, { row_count: 1, result_ids: ["r1"] })] });
    resultExportAppDataMock.mockRejectedValue(new Error("disk full"));
    const view = render(<ResultsPane connection={CONNECTION} />);
    act(() => {
      fireEvent.click(modeBtn(view, "File"));
    });
    await waitFor(() =>
      expect(view.container.textContent).toContain(t.editor.fileExportFailed("disk full")),
    );
  });

  it("Clear results wipes the text/file buffers", async () => {
    seed({ generation: 1, outcomes: [outcome(0, { row_count: 2, result_ids: ["r1"] })] });
    queryPageMock.mockResolvedValue({
      columns: [{ name: "a", type_tag: "int" }],
      rows: [
        ["1"],
        ["2"],
      ],
      offset: 0,
      limit: 10000,
      total_rows: 2,
    });
    const view = render(<ResultsPane connection={CONNECTION} />);
    act(() => {
      fireEvent.click(modeBtn(view, "Text"));
    });
    await waitFor(() =>
      expect(view.container.querySelectorAll(".nv-msg-text").length).toBeGreaterThan(0),
    );
    act(() => {
      fireEvent.click(view.container.querySelector(".nv-results-clear")!);
    });
    expect(view.container.querySelectorAll(".nv-msg-text")).toHaveLength(0);
  });
});

describe("R1.8 default output mode fallback", () => {
  function setDefaultMode(mode: OutputMode): void {
    const s = store.getState().settings;
    act(() => {
      store.set({ settings: { ...s, results: { ...s.results, defaultOutputMode: mode } } });
    });
  }

  beforeEach(() => {
    setDefaultMode("grid");
  });
  afterEach(() => {
    setDefaultMode("grid");
  });

  it("a connection with no saved mode follows the app-level default", () => {
    setDefaultMode("text");
    seed({ generation: 0 });
    const view = render(<ResultsPane connection={CONNECTION} />);
    expect(modeBtn(view, "Text").getAttribute("aria-pressed")).toBe("true");
    expect(modeBtn(view, "Grid").getAttribute("aria-pressed")).toBe("false");
    expect(modeBtn(view, "File").getAttribute("aria-pressed")).toBe("false");
  });

  it("an explicit per-connection choice wins over the app-level default", () => {
    localStorage.setItem("navicator.outputMode.conn1", "grid");
    setDefaultMode("text");
    seed({ generation: 0 });
    const view = render(<ResultsPane connection={CONNECTION} />);
    expect(modeBtn(view, "Grid").getAttribute("aria-pressed")).toBe("true");
    expect(modeBtn(view, "Text").getAttribute("aria-pressed")).toBe("false");
  });
});

describe("capture statistics toggle (R2.9)", () => {
  /** The pane-header capture button. */
  function captureBtn(view: ReturnType<typeof render>): HTMLButtonElement {
    const btn = view.container.querySelector(".nv-capture-toggle") as HTMLButtonElement | null;
    if (!btn) throw new Error("no capture toggle button");
    return btn;
  }

  it("defaults off and persists the toggle state per connection", () => {
    seed({ generation: 1 });
    const view = render(<ResultsPane connection={CONNECTION} />);

    const btn = captureBtn(view);
    expect(btn.textContent).toBe(t.editor.captureStats);
    expect(btn.title).toBe(t.editor.captureStatsHint);
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(localStorage.getItem("navicator.captureStatistics.conn1")).toBeNull();

    fireEvent.click(btn);
    expect(btn.getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("navicator.captureStatistics.conn1")).toBe("1");

    fireEvent.click(btn);
    expect(btn.getAttribute("aria-pressed")).toBe("false");
    expect(localStorage.getItem("navicator.captureStatistics.conn1")).toBe("0");
  });

  it("restores a persisted on state on mount", () => {
    localStorage.setItem("navicator.captureStatistics.conn1", "1");
    seed({ generation: 1 });
    const view = render(<ResultsPane connection={CONNECTION} />);
    expect(captureBtn(view).getAttribute("aria-pressed")).toBe("true");
  });
});
