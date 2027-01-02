// @vitest-environment jsdom
/**
 * Query Log panel contract (src/components/QueryLogPanel.tsx):
 *
 * - Mount fetches `query_log_list` (limit 200, blank filters ignored) and
 *   renders rows: statement, category badge, database · duration · snapshot
 *   row count or status (+ error text).
 * - Typing in the search box does NOT hit the log; Enter re-queries with the
 *   trimmed term; changing the category filter re-queries immediately.
 * - The connection filter is client-side: it narrows the rendered rows without
 *   re-querying (the wire command has no connection filter).
 * - Re-run creates a NEW editor tab on the entry's connection with the SQL,
 *   selects that connection and surfaces the editor panel (fix #168).
 * - Copy hands the statement text to the clipboard helper.
 * - Snapshot disclosure renders the column headers and rows (null → NULL) and
 *   the "first N shown" note when truncated.
 * - Clear is a two-step inline confirm; confirming calls `query_log_clear`
 *   and empties the list; canceling does nothing.
 * - The persistence hint is always shown (GUI fix #13: the log survives
 *   restarts via the SQLite-backed store).
 * - Export (GUI fix #29): the native Save dialog yields a path; the visible
 *   rows are written as RFC4180 CSV through `write_text_file` and a
 *   "Exported N entries." notice appears. Cancelling writes nothing; a
 *   failing write surfaces the error.
 * - A failing query surfaces the error text.
 *
 * The Tauri command layer, the save dialog and the clipboard are mocked.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import QueryLogPanel from "./QueryLogPanel";
import { store, type AppState } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import { isGridTab, resetWorkspace, workspace } from "../editor/workspace";
import { copyText } from "../util/clipboard";
import { fmtTimestamp } from "../util/time";
import { en as t } from "../i18n/en";
import type { ConnectionSummary, QueryLogEntry } from "../api";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
const saveMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/plugin-dialog", () => ({ save: saveMock }));
vi.mock("../util/clipboard", () => ({ copyText: vi.fn(async () => true) }));
vi.mock("../theme/engine", () => ({
  DEFAULT_FONTS: { ui: "system-ui", editor: "monospace", editorSize: 13, lineHeight: 1.5 },
  applyTokens: vi.fn(),
  applyDensity: vi.fn(),
  applyFonts: vi.fn(),
  applyMotion: vi.fn(),
  systemPrefersDark: () => true,
  watchSystemDark: () => () => undefined,
  currentVariant: (pref: string) => (pref === "light" ? "light" : "dark"),
}));

// Fix #168: rerun must surface the editor panel — spy on the dock action.
const { mockActivateType } = vi.hoisted(() => ({ mockActivateType: vi.fn(() => true) }));
vi.mock("../dock/dockStore", () => ({ dockActivateType: mockActivateType }));

const copyTextMock = vi.mocked(copyText);

function resetStore(patch: Partial<AppState> = {}): void {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue([]);
  copyTextMock.mockClear();
  mockActivateType.mockClear();
  store.set({
    loaded: true,
    loadError: null,
    connections: [],
    engines: [],
    customs: [],
    settings: structuredClone(DEFAULT_SETTINGS),
    prefersDark: true,
    managerOpen: false,
    editingId: null,
    selectedConnectionId: null,
    paletteOpen: false,
    settingsOpen: false,
    aboutOpen: false,
    panelPickerOpen: false,
    managerClosing: false,
    paletteClosing: false,
    settingsClosing: false,
    testResults: {},
    busy: false,
    trees: {},
    sessionsOpen: {},
    selectedNode: null,
    nodeDdl: {},
    nodeDdlLoading: {},
    nodeDdlError: {},
    ...patch,
  });
}

function makeConnection(id: string, name: string): ConnectionSummary {
  return {
    id,
    name,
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
}

function makeEntry(seq: number, overrides: Partial<QueryLogEntry> = {}): QueryLogEntry {
  return {
    seq,
    at_ms: 1_700_000_000_000 + seq,
    connection_id: "c1",
    database: "TestDb",
    category: "editor",
    sql: `SELECT ${seq}`,
    duration_ms: 42,
    status: "ok",
    error: null,
    snapshot: null,
    ...overrides,
  };
}

/** The `query_log_list` invoke calls: [category, search, limit] triples. */
function listCalls(): unknown[][] {
  return invokeMock.mock.calls
    .filter((c) => c[0] === "query_log_list")
    .map((c) => [c[1].category, c[1].search, c[1].limit]);
}

beforeEach(() => {
  resetStore();
  resetWorkspace();
});

afterEach(cleanup);

describe("QueryLogPanel", () => {
  it("fetches on mount and renders rows with metadata", async () => {
    invokeMock.mockImplementation(async () => [
      makeEntry(1),
      makeEntry(2, { status: "error", error: "boom", duration_ms: 1500 }),
    ]);

    render(<QueryLogPanel />);

    expect(listCalls()).toEqual([[null, null, 200]]);
    expect(await screen.findByText("SELECT 1")).toBeTruthy();
    expect(screen.getByText("SELECT 2")).toBeTruthy();
    // The category badge renders; the filter <option> carries the same text.
    expect(screen.getAllByText("editor").length).toBeGreaterThan(0);
    // 42 ms stays as-is; 1500 ms formats to seconds.
    expect(screen.getByText(/42 ms/)).toBeTruthy();
    expect(screen.getByText(/1\.5 s/)).toBeTruthy();
    expect(screen.getByText(/boom/)).toBeTruthy();
  });

  it("row meta renders when the statement ran (audit #94)", async () => {
    const entry = makeEntry(7); // at_ms is milliseconds (Nov 2023)
    invokeMock.mockResolvedValue([entry]);
    render(<QueryLogPanel />);
    expect(await screen.findByText("SELECT 7")).toBeTruthy();
    const meta = document.querySelector(".nv-querylog-row .nv-history-meta");
    expect(meta?.textContent).toContain(fmtTimestamp(entry.at_ms));
    // The timestamp leads the meta line, before the category chip.
    expect(meta?.textContent?.trim().startsWith(fmtTimestamp(entry.at_ms))).toBe(true);
  });

  it("row meta renders translated status labels (audit #78)", async () => {
    invokeMock.mockResolvedValue([
      makeEntry(1, { snapshot: null }),
      makeEntry(2, { status: "error", error: "boom", snapshot: null }),
      makeEntry(3, { status: "weird", snapshot: null }), // unknown falls through raw
    ]);
    render(<QueryLogPanel />);
    expect(await screen.findByText("SELECT 1")).toBeTruthy();
    expect(screen.getByText(/· OK/)).toBeTruthy();
    expect(screen.getByText(/· Error/)).toBeTruthy();
    expect(screen.getByText(/· weird/)).toBeTruthy();
    // The raw lowercase literals are gone from the meta line.
    expect(screen.queryByText(/· ok\b/)).toBeNull();
  });

  it("snapshot row counts pluralize (audit #78)", async () => {
    const one = makeEntry(1, {
      snapshot: {
        columns: [{ name: "a", type_tag: "int" }],
        rows: [["x"]],
        total_rows: 1,
        truncated: false,
      },
    });
    invokeMock.mockResolvedValue([one]);
    render(<QueryLogPanel />);
    expect(await screen.findByText("SELECT 1")).toBeTruthy();
    expect(screen.getByText(/· 1 row/)).toBeTruthy();
  });

  it("empty log shows the empty hint and the persistence note", async () => {
    invokeMock.mockResolvedValue([]);
    render(<QueryLogPanel />);
    expect(await screen.findByText(t.queryLog.empty)).toBeTruthy();
    expect(screen.getByText(t.queryLog.persistedNote)).toBeTruthy();
  });

  it("category options are translated labels over wire-tag values (audit #63)", async () => {
    invokeMock.mockResolvedValue([]);
    render(<QueryLogPanel />);
    await screen.findByText(t.queryLog.empty);

    const sel = screen.getByLabelText(t.queryLog.allCategories);
    const opts = [...sel.querySelectorAll("option")];
    expect(opts.map((o) => o.textContent)).toEqual([
      t.queryLog.allCategories,
      t.queryLog.catEditor,
      t.queryLog.catGrid,
      t.queryLog.catInternal,
    ]);
    // The wire tags are unchanged — only the display text is translated.
    expect(opts.map((o) => o.value)).toEqual(["", "editor", "grid", "internal"]);
  });

  it("search re-queries only on Enter, with the trimmed term", async () => {
    invokeMock.mockResolvedValue([]);
    render(<QueryLogPanel />);
    await screen.findByText(t.queryLog.empty);
    expect(listCalls()).toHaveLength(1);

    const box = screen.getByPlaceholderText(t.queryLog.search);
    fireEvent.change(box, { target: { value: "  fee  " } });
    expect(listCalls()).toHaveLength(1); // typing alone does not query

    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    expect(listCalls()[1]).toEqual([null, "fee", 200]);
  });

  it("the category filter re-queries immediately with the tag", async () => {
    invokeMock.mockResolvedValue([]);
    render(<QueryLogPanel />);
    await screen.findByText(t.queryLog.empty);

    fireEvent.change(screen.getByLabelText(t.queryLog.allCategories), {
      target: { value: "grid" },
    });
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    expect(listCalls()[1]).toEqual(["grid", null, 200]);
  });

  it("the connection filter narrows rendered rows client-side, without re-querying", async () => {
    resetStore({ connections: [makeConnection("c1", "Local"), makeConnection("c2", "Prod")] });
    invokeMock.mockImplementation(async () => [
      makeEntry(1, { connection_id: "c1" }),
      makeEntry(2, { connection_id: "c2" }),
    ]);
    render(<QueryLogPanel />);
    expect(await screen.findByText("SELECT 1")).toBeTruthy();
    expect(screen.getByText("SELECT 2")).toBeTruthy();
    const calls = listCalls().length;

    fireEvent.change(screen.getByLabelText(t.queryLog.allConnections), {
      target: { value: "c2" },
    });

    await waitFor(() => expect(screen.queryByText("SELECT 1")).toBeNull());
    expect(screen.getByText("SELECT 2")).toBeTruthy();
    expect(listCalls()).toHaveLength(calls); // no new query for a client-side filter
    expect(screen.getByText("Prod")).toBeTruthy();
  });

  it("re-run opens a new editor tab on the entry's connection with the SQL", async () => {
    resetStore({ connections: [makeConnection("c1", "Local")] });
    invokeMock.mockResolvedValue([
      makeEntry(9, { sql: "UPDATE FeeInvoice SET x = 1", category: "grid" }),
    ]);
    render(<QueryLogPanel />);
    const rerun = await screen.findByLabelText(t.history.rerun);

    fireEvent.click(rerun);

    const tabs = Object.values(workspace.getState().tabs);
    expect(tabs).toHaveLength(1);
    expect(tabs[0].connectionId).toBe("c1");
    expect(isGridTab(tabs[0])).toBe(false);
    if (!isGridTab(tabs[0])) expect(tabs[0].sqlText).toBe("UPDATE FeeInvoice SET x = 1");
    // Fix #168: the entry's connection is selected (tree node cleared) and
    // the editor panel is surfaced — the tab is visible, not orphaned.
    expect(store.getState().selectedConnectionId).toBe("c1");
    expect(store.getState().selectedNode).toBeNull();
    expect(mockActivateType).toHaveBeenCalledWith("queryEditor");
  });

  // Fix #168 adversarial: an entry whose connection was deleted must not
  // hijack the selection — its tab still exists on the dangling id.
  it("re-run of a dangling entry keeps the selection but still creates the tab", async () => {
    resetStore(); // no connections at all
    invokeMock.mockResolvedValue([makeEntry(9, { sql: "SELECT dangling", category: "grid" })]);
    render(<QueryLogPanel />);
    const rerun = await screen.findByLabelText(t.history.rerun);

    fireEvent.click(rerun);

    expect(Object.values(workspace.getState().tabs)).toHaveLength(1);
    expect(store.getState().selectedConnectionId).toBeNull();
    expect(mockActivateType).toHaveBeenCalledWith("queryEditor");
  });

  it("copy hands the statement text to the clipboard helper and flashes Copied (audit #132)", async () => {
    invokeMock.mockResolvedValue([makeEntry(3, { sql: "COPY ME" })]);
    render(<QueryLogPanel />);
    fireEvent.click(await screen.findByLabelText(t.history.copy));
    expect(copyTextMock).toHaveBeenCalledWith("COPY ME");
    const flashed = await screen.findByLabelText(t.status.copied);
    expect(flashed.textContent).toBe("✓");
  });

  it("audit #132: a failed copy leaves the button untouched", async () => {
    invokeMock.mockResolvedValue([makeEntry(3, { sql: "COPY ME" })]);
    copyTextMock.mockResolvedValueOnce(false);
    render(<QueryLogPanel />);
    const btn = await screen.findByLabelText(t.history.copy);
    fireEvent.click(btn);
    await waitFor(() => expect(copyTextMock).toHaveBeenCalledWith("COPY ME"));
    expect(screen.getByLabelText(t.history.copy).textContent).toBe("⧉");
  });

  it("renders the snapshot table with NULL cells and the truncation note", async () => {
    invokeMock.mockResolvedValue([
      makeEntry(1, {
        snapshot: {
          columns: [
            { name: "id", type_tag: "int" },
            { name: "name", type_tag: "varchar" },
          ],
          rows: [
            [1, "fee"],
            [2, null],
          ],
          total_rows: 50,
          truncated: true,
        },
      }),
    ]);
    render(<QueryLogPanel />);
    const summary = await screen.findByText(/Result snapshot \(truncated\)/);
    fireEvent.click(summary);

    expect(screen.getByText("id")).toBeTruthy();
    expect(screen.getByText("name")).toBeTruthy();
    expect(screen.getByText("NULL")).toBeTruthy();
    expect(screen.getByText(/50 total rows — first 2 shown\./)).toBeTruthy();
  });

  it("clear is two-step: confirm wipes, cancel does nothing", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "query_log_list" ? [makeEntry(1)] : undefined,
    );
    render(<QueryLogPanel />);
    expect(await screen.findByText("SELECT 1")).toBeTruthy();

    // First click only arms the confirm.
    fireEvent.click(screen.getByText(t.queryLog.clear));
    expect(invokeMock.mock.calls.filter((c) => c[0] === "query_log_clear")).toHaveLength(0);

    // Cancel hides the confirm without querying.
    fireEvent.click(screen.getByText(t.queryLog.keep));
    expect(screen.getByText(t.queryLog.clear)).toBeTruthy();

    // Arm again and confirm.
    fireEvent.click(screen.getByText(t.queryLog.clear));
    fireEvent.click(screen.getByText(t.queryLog.clearConfirm));
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("query_log_clear"));
    expect(await screen.findByText(t.queryLog.empty)).toBeTruthy();
  });

  it("the refresh button re-queries", async () => {
    invokeMock.mockResolvedValue([]);
    render(<QueryLogPanel />);
    await screen.findByText(t.queryLog.empty);
    expect(listCalls()).toHaveLength(1);

    // Audit #62: the glyph button carries an accessible name.
    const btn = screen.getByRole("button", { name: t.queryLog.refresh });
    expect(btn.getAttribute("title")).toBe(t.queryLog.refresh);

    fireEvent.click(btn);
    await waitFor(() => expect(listCalls()).toHaveLength(2));
  });

  it("surfaces a failing query", async () => {
    invokeMock.mockRejectedValue(new Error("log exploded"));
    render(<QueryLogPanel />);
    expect(await screen.findByText("log exploded")).toBeTruthy();
  });
});

describe("export (fix #29)", () => {
  const exportBtn = (): HTMLElement =>
    screen.getByRole("button", { name: t.queryLog.export });
  const writeCalls = (): Array<{ path: string; contents: string }> =>
    invokeMock.mock.calls
      .filter((c) => c[0] === "write_text_file")
      .map((c) => c[1] as { path: string; contents: string });

  beforeEach(() => {
    saveMock.mockReset();
    // A real connection so the filter select has a matching option (jsdom
    // coerces a value with no option back to "").
    resetStore({ connections: [makeConnection("c2", "C2")] });
  });

  it("writes the visible rows as CSV and announces the count", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "query_log_list" ? [makeEntry(1), makeEntry(2)] : undefined,
    );
    saveMock.mockResolvedValue("C:/out/log.csv");
    render(<QueryLogPanel />);
    await screen.findByText(makeEntry(1).sql);
    fireEvent.click(exportBtn());
    await waitFor(() => expect(writeCalls()).toHaveLength(1));
    const w = writeCalls()[0];
    expect(w.path).toBe("C:/out/log.csv");
    expect(w.contents).toContain("seq,category,connection_id,database,status,duration_ms,sql");
    expect(w.contents).toContain("1,editor,c1,TestDb,ok,42,SELECT 1");
    expect(w.contents).toContain("2,editor,c1,TestDb,ok,42,SELECT 2");
    expect(screen.getByText(t.queryLog.exportDone(2))).toBeTruthy();
  });

  it("cancelling the dialog writes nothing", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "query_log_list" ? [makeEntry(1)] : undefined,
    );
    saveMock.mockResolvedValue(null);
    render(<QueryLogPanel />);
    await screen.findByText(makeEntry(1).sql);
    fireEvent.click(exportBtn());
    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
    expect(writeCalls()).toHaveLength(0);
    expect(screen.queryByText(t.queryLog.exportDone(1))).toBeNull();
  });

  it("exports only the rows the connection filter shows", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "query_log_list"
        ? [makeEntry(1, { connection_id: "c1" }), makeEntry(2, { connection_id: "c2" })]
        : undefined,
    );
    saveMock.mockResolvedValue("C:/out/log.csv");
    const view = render(<QueryLogPanel />);
    await screen.findByText(makeEntry(1).sql);
    const selects = view.container.querySelectorAll("select");
    fireEvent.change(selects[1], { target: { value: "c2" } }); // connection filter
    fireEvent.click(exportBtn());
    await waitFor(() => expect(writeCalls()).toHaveLength(1));
    expect(writeCalls()[0].contents).toContain("SELECT 2");
    expect(writeCalls()[0].contents).not.toContain("SELECT 1");
    expect(screen.getByText(t.queryLog.exportDone(1))).toBeTruthy();
  });

  it("a failing write surfaces the error", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "query_log_list") return [makeEntry(1)];
      throw new Error("disk full");
    });
    saveMock.mockResolvedValue("C:/out/log.csv");
    render(<QueryLogPanel />);
    await screen.findByText(makeEntry(1).sql);
    fireEvent.click(exportBtn());
    expect(await screen.findByText("disk full")).toBeTruthy();
    expect(screen.queryByText(t.queryLog.exportDone(1))).toBeNull();
  });
});
