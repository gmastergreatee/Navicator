// @vitest-environment jsdom
/**
 * Query History panel contract (src/components/HistoryPanel.tsx):
 *
 * - Mount fetches `history_list` (limit 500, blank filters ignored) and
 *   renders rows: SQL, database · duration · row count · status.
 * - Typing in the search box does NOT hit SQLite; Enter re-queries with the
 *   trimmed term; changing the connection filter re-queries immediately.
 * - Re-run creates a NEW editor tab on the record's connection with the SQL,
 *   selects that connection and surfaces the editor panel (fix #168).
 * - Copy hands the SQL to the clipboard helper.
 * - Delete removes the row locally after `history_delete`.
 * - Clear-all is a two-step inline confirm; confirming calls `history_clear`
 *   (null scope) and empties the list; canceling does nothing.
 * - Privacy: `historyEnabled: false` shows the "recording is off" hint.
 * - A failing query surfaces the error text.
 *
 * The Tauri command layer and clipboard are mocked.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import HistoryPanel from "./HistoryPanel";
import { store, type AppState } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import { isGridTab, resetWorkspace, workspace } from "../editor/workspace";
import { copyText } from "../util/clipboard";
import { fmtTimestamp } from "../util/time";
import { en as t } from "../i18n/en";
import type { ConnectionSummary, HistoryRecord } from "../api";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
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

function makeRecord(id: number, overrides: Partial<HistoryRecord> = {}): HistoryRecord {
  return {
    id,
    connection_id: "c1",
    database: "TestDb",
    sql: `SELECT ${id}`,
    started_at: 1_700_000_000 + id,
    duration_ms: 42,
    row_count: 7,
    status: "ok",
    ...overrides,
  };
}

/** The `history_list` invoke calls: [connectionId, search, limit] triples. */
function listCalls(): unknown[][] {
  return invokeMock.mock.calls
    .filter((c) => c[0] === "history_list")
    .map((c) => [c[1].connectionId, c[1].search, c[1].limit]);
}

beforeEach(() => {
  resetStore();
  resetWorkspace();
});

afterEach(cleanup);

describe("HistoryPanel", () => {
  it("fetches on mount and renders rows with metadata", async () => {
    invokeMock.mockImplementation(async (_cmd: string, args?: { cmd?: string }) => {
      void args;
      return [makeRecord(1), makeRecord(2, { status: "error", duration_ms: 1500 })];
    });

    render(<HistoryPanel />);

    expect(listCalls()).toEqual([[null, null, 500]]);
    expect(await screen.findByText("SELECT 1")).toBeTruthy();
    expect(screen.getByText("SELECT 2")).toBeTruthy();
    // 42 ms stays as-is; 1500 ms formats to seconds.
    expect(screen.getByText(/42 ms/)).toBeTruthy();
    expect(screen.getByText(/1\.5 s/)).toBeTruthy();
  });

  it("row meta renders when the statement ran (audit #94)", async () => {
    const rec = makeRecord(4); // started_at is unix SECONDS — the panel scales
    invokeMock.mockResolvedValue([rec]);
    render(<HistoryPanel />);
    expect(await screen.findByText("SELECT 4")).toBeTruthy();
    const meta = document.querySelector(".nv-history-row .nv-history-meta");
    expect(meta?.textContent).toContain(fmtTimestamp(rec.started_at * 1000));
    expect(meta?.textContent?.trim().startsWith(fmtTimestamp(rec.started_at * 1000))).toBe(true);
  });

  it("row meta renders translated status labels (audit #95)", async () => {
    invokeMock.mockResolvedValue([
      makeRecord(1),
      makeRecord(2, { status: "error", duration_ms: 1500 }),
      makeRecord(3, { status: "weird" }), // unknown falls through raw
    ]);

    render(<HistoryPanel />);

    expect(await screen.findByText("SELECT 1")).toBeTruthy();
    expect(screen.getByText(/· OK/)).toBeTruthy();
    expect(screen.getByText(/· Error/)).toBeTruthy();
    expect(screen.getByText(/· weird/)).toBeTruthy();
    // The raw lowercase literals are gone from the meta line.
    expect(screen.queryByText(/· ok\b/)).toBeNull();
  });

  it("empty history shows the empty hint", async () => {
    invokeMock.mockResolvedValue([]);
    render(<HistoryPanel />);
    expect(await screen.findByText(t.history.empty)).toBeTruthy();
  });

  it("search re-queries only on Enter, with the trimmed term", async () => {
    invokeMock.mockResolvedValue([]);
    render(<HistoryPanel />);
    await screen.findByText(t.history.empty);
    expect(listCalls()).toHaveLength(1);

    const box = screen.getByPlaceholderText(t.history.search);
    fireEvent.change(box, { target: { value: "  fee  " } });
    expect(listCalls()).toHaveLength(1); // typing alone does not query

    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    expect(listCalls()[1]).toEqual([null, "fee", 500]);
  });

  it("the connection filter re-queries immediately and lists connections", async () => {
    resetStore({ connections: [makeConnection("c1", "Local"), makeConnection("c2", "Prod")] });
    invokeMock.mockResolvedValue([]);
    render(<HistoryPanel />);
    await screen.findByText(t.history.empty);

    fireEvent.change(screen.getByLabelText(t.history.title), {
      target: { value: "c2" },
    });
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    expect(listCalls()[1][0]).toBe("c2");
    expect(screen.getByText("Prod")).toBeTruthy();
  });

  it("re-run opens a new editor tab on the record's connection with the SQL", async () => {
    resetStore({ connections: [makeConnection("c1", "Local")] });
    invokeMock.mockResolvedValue([makeRecord(9, { sql: "UPDATE FeeInvoice SET x = 1" })]);
    render(<HistoryPanel />);
    const rerun = await screen.findByLabelText(t.history.rerun);

    fireEvent.click(rerun);

    const tabs = Object.values(workspace.getState().tabs);
    expect(tabs).toHaveLength(1);
    expect(tabs[0].connectionId).toBe("c1");
    expect(isGridTab(tabs[0])).toBe(false);
    if (!isGridTab(tabs[0])) expect(tabs[0].sqlText).toBe("UPDATE FeeInvoice SET x = 1");
    // Fix #168: the record's connection is selected (tree node cleared) and
    // the editor panel is surfaced — the tab is visible, not orphaned.
    expect(store.getState().selectedConnectionId).toBe("c1");
    expect(store.getState().selectedNode).toBeNull();
    expect(mockActivateType).toHaveBeenCalledWith("queryEditor");
  });

  // Fix #168 adversarial: a record whose connection was deleted must not
  // hijack the selection — its tab still exists on the dangling id.
  it("re-run of a dangling record keeps the selection but still creates the tab", async () => {
    resetStore(); // no connections at all
    invokeMock.mockResolvedValue([makeRecord(9, { sql: "SELECT dangling" })]);
    render(<HistoryPanel />);
    const rerun = await screen.findByLabelText(t.history.rerun);

    fireEvent.click(rerun);

    expect(Object.values(workspace.getState().tabs)).toHaveLength(1);
    expect(store.getState().selectedConnectionId).toBeNull();
    expect(mockActivateType).toHaveBeenCalledWith("queryEditor");
  });

  it("copy hands the SQL to the clipboard helper and flashes Copied (audit #132)", async () => {
    invokeMock.mockResolvedValue([makeRecord(3, { sql: "COPY ME" })]);
    render(<HistoryPanel />);
    fireEvent.click(await screen.findByLabelText(t.history.copy));
    expect(copyTextMock).toHaveBeenCalledWith("COPY ME");
    const flashed = await screen.findByLabelText(t.status.copied);
    expect(flashed.textContent).toBe("✓");
  });

  it("audit #132: a failed copy leaves the button untouched", async () => {
    invokeMock.mockResolvedValue([makeRecord(3, { sql: "COPY ME" })]);
    copyTextMock.mockResolvedValueOnce(false);
    render(<HistoryPanel />);
    const btn = await screen.findByLabelText(t.history.copy);
    fireEvent.click(btn);
    await waitFor(() => expect(copyTextMock).toHaveBeenCalledWith("COPY ME"));
    expect(screen.getByLabelText(t.history.copy).textContent).toBe("⧉");
  });

  it("delete removes the row after history_delete", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "history_list" ? [makeRecord(1), makeRecord(2)] : undefined,
    );
    render(<HistoryPanel />);
    expect(await screen.findByText("SELECT 1")).toBeTruthy();

    fireEvent.click(screen.getAllByLabelText(t.history.delete)[0]); // arm
    fireEvent.click(screen.getAllByLabelText(t.history.deleteConfirm)[0]); // confirm

    await waitFor(() => expect(screen.queryByText("SELECT 1")).toBeNull());
    expect(screen.getByText("SELECT 2")).toBeTruthy();
    expect(invokeMock).toHaveBeenCalledWith("history_delete", { id: 1 });
  });

  // Audit #89: single-row delete is a two-step inline confirm, matching
  // clear-all (one click arms, the second deletes).
  it("audit #89: first click arms the row without deleting", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "history_list" ? [makeRecord(1), makeRecord(2)] : undefined,
    );
    render(<HistoryPanel />);
    expect(await screen.findByText("SELECT 1")).toBeTruthy();

    fireEvent.click(screen.getAllByLabelText(t.history.delete)[0]);

    expect(invokeMock.mock.calls.filter((c) => c[0] === "history_delete")).toHaveLength(0);
    expect(screen.queryByText("SELECT 1")).toBeTruthy(); // still listed
    const armed = screen.getAllByLabelText(t.history.deleteConfirm)[0];
    expect(armed.className).toContain("armed");
  });

  it("audit #89: the second click on the armed row deletes it", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "history_list" ? [makeRecord(1), makeRecord(2)] : undefined,
    );
    render(<HistoryPanel />);
    expect(await screen.findByText("SELECT 1")).toBeTruthy();

    fireEvent.click(screen.getAllByLabelText(t.history.delete)[0]); // arm
    fireEvent.click(screen.getAllByLabelText(t.history.deleteConfirm)[0]); // confirm

    await waitFor(() => expect(screen.queryByText("SELECT 1")).toBeNull());
    expect(invokeMock).toHaveBeenCalledWith("history_delete", { id: 1 });
  });

  it("audit #89: arming another row moves the arm (first row disarms)", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "history_list" ? [makeRecord(1), makeRecord(2)] : undefined,
    );
    render(<HistoryPanel />);
    expect(await screen.findByText("SELECT 1")).toBeTruthy();

    fireEvent.click(screen.getAllByLabelText(t.history.delete)[0]); // arm row 1
    fireEvent.click(screen.getAllByLabelText(t.history.delete)[0]); // arm row 2

    expect(screen.getAllByLabelText(t.history.deleteConfirm)).toHaveLength(1);
    fireEvent.click(screen.getAllByLabelText(t.history.deleteConfirm)[0]); // confirm row 2
    await waitFor(() => expect(screen.queryByText("SELECT 2")).toBeNull());
    expect(screen.getByText("SELECT 1")).toBeTruthy(); // row 1 survived
    expect(invokeMock).toHaveBeenCalledWith("history_delete", { id: 2 });
  });

  it("audit #89: a re-query disarms the pending row", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "history_list" ? [makeRecord(1)] : undefined,
    );
    render(<HistoryPanel />);
    expect(await screen.findByText("SELECT 1")).toBeTruthy();

    fireEvent.click(screen.getByLabelText(t.history.delete)); // arm
    expect(screen.getAllByLabelText(t.history.deleteConfirm)).toHaveLength(1);

    fireEvent.keyDown(screen.getByPlaceholderText(t.history.search), { key: "Enter" });
    await waitFor(() => expect(listCalls()).toHaveLength(2));
    expect(screen.queryAllByLabelText(t.history.deleteConfirm)).toHaveLength(0);
    expect(invokeMock.mock.calls.filter((c) => c[0] === "history_delete")).toHaveLength(0);
  });

  it("clear-all is two-step: confirm wipes, cancel does nothing", async () => {
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "history_list" ? [makeRecord(1)] : undefined,
    );
    render(<HistoryPanel />);
    expect(await screen.findByText("SELECT 1")).toBeTruthy();

    // First click only arms the confirm.
    fireEvent.click(screen.getByText(t.history.clearAll));
    expect(invokeMock.mock.calls.filter((c) => c[0] === "history_clear")).toHaveLength(0);

    // Cancel hides the confirm without querying.
    fireEvent.click(screen.getByText(t.history.keep));
    expect(screen.getByText(t.history.clearAll)).toBeTruthy();

    // Arm again and confirm.
    fireEvent.click(screen.getByText(t.history.clearAll));
    fireEvent.click(screen.getByText(t.history.clearConfirm));
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("history_clear", { connectionId: null }),
    );
    expect(await screen.findByText(t.history.empty)).toBeTruthy();
  });

  it("shows the privacy hint when recording is disabled", async () => {
    resetStore({
      settings: { ...structuredClone(DEFAULT_SETTINGS), historyEnabled: false },
    });
    invokeMock.mockResolvedValue([]);
    render(<HistoryPanel />);
    expect(await screen.findByText(t.history.privacyOff)).toBeTruthy();
  });

  it("surfaces a failing query", async () => {
    invokeMock.mockRejectedValue(new Error("db exploded"));
    render(<HistoryPanel />);
    expect(await screen.findByText("db exploded")).toBeTruthy();
  });
});
