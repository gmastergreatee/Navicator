// @vitest-environment jsdom
/**
 * File > Open / Save file actions contract (src/editor/fileActions.ts).
 * Covers the SSMS-parity round trip: dialog gating (no connection / dismissed
 * dialogs), read failures creating no tab, direct writes to a remembered path,
 * Save-As fallback for pathless tabs, and error surfacing through saveError.
 * Fix #34: overwriting a remembered path that exists asks via the native
 * confirm first; declining writes nothing; a failed existence check still
 * saves; Save As never confirms (the OS dialog handles that).
 * The dialog plugin and api module are mocked; stores are real.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockOpen, mockSave, mockConfirm, mockRead, mockWrite, mockExists } = vi.hoisted(() => ({
  mockOpen: vi.fn(),
  mockSave: vi.fn(),
  mockConfirm: vi.fn(),
  mockRead: vi.fn(),
  mockWrite: vi.fn(),
  mockExists: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (...args: unknown[]) => mockOpen(...args),
  save: (...args: unknown[]) => mockSave(...args),
  confirm: (...args: unknown[]) => mockConfirm(...args),
}));

vi.mock("../api", () => ({
  readTextFile: (...args: unknown[]) => mockRead(...args),
  writeTextFile: (...args: unknown[]) => mockWrite(...args),
  fileExists: (...args: unknown[]) => mockExists(...args),
}));

import type { editor } from "monaco-editor";
import { en as t } from "../i18n/en";
import { resetActiveEditor, setActiveEditor } from "./activeEditor";
import { openSqlFile, saveSqlFile } from "./fileActions";
import { newTab, openFileTab, resetWorkspace, workspace, type SqlTabState } from "./workspace";

const state = () => workspace.getState();
/** Narrow helper: file actions only ever touch editor tabs. */
const editorTab = (id: string): SqlTabState => state().tabs[id] as SqlTabState;

function registerActive(tabId: string, connectionId = "conn-1"): void {
  setActiveEditor({} as editor.IStandaloneCodeEditor, connectionId, tabId);
}

beforeEach(() => {
  resetWorkspace();
  resetActiveEditor();
  mockOpen.mockReset();
  mockSave.mockReset();
  mockConfirm.mockReset().mockResolvedValue(true);
  mockRead.mockReset().mockResolvedValue("");
  mockWrite.mockReset().mockResolvedValue(undefined);
  mockExists.mockReset().mockResolvedValue(false);
});

describe("openSqlFile", () => {
  it("is a no-op without a selected connection (dialog never opens)", async () => {
    await openSqlFile(null);
    expect(mockOpen).not.toHaveBeenCalled();
    expect(Object.keys(state().tabs)).toHaveLength(0);
  });

  it("swallows dialog plugin failures (no tab, no read)", async () => {
    mockOpen.mockRejectedValue(new Error("no dialog"));
    await openSqlFile("conn-1");
    expect(mockRead).not.toHaveBeenCalled();
    expect(Object.keys(state().tabs)).toHaveLength(0);
  });

  it("does nothing when the dialog is dismissed (null result)", async () => {
    mockOpen.mockResolvedValue(null);
    await openSqlFile("conn-1");
    expect(mockRead).not.toHaveBeenCalled();
    expect(Object.keys(state().tabs)).toHaveLength(0);
  });

  it("reads the chosen file and opens a clean tab named after it", async () => {
    mockOpen.mockResolvedValue(String.raw`C:\sql\report.sql`);
    mockRead.mockResolvedValue("SELECT 42");
    await openSqlFile("conn-1");
    expect(mockRead).toHaveBeenCalledWith(String.raw`C:\sql\report.sql`);
    expect(state().activeByConnection["conn-1"]).toBeTruthy();
    const tab = state().tabs[state().activeByConnection["conn-1"]!];
    expect(tab).toMatchObject({
      kind: "editor",
      name: "report.sql",
      sqlText: "SELECT 42",
      filePath: String.raw`C:\sql\report.sql`,
      dirty: false,
    });
  });

  it("a failed read alerts the user and creates no tab", async () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    alertSpy.mockClear();
    mockOpen.mockResolvedValue("/x/broken.sql");
    mockRead.mockRejectedValue(new Error("io"));
    await expect(openSqlFile("conn-1")).resolves.toBeUndefined();
    expect(Object.keys(state().tabs)).toHaveLength(0);
    // Audit #119: the failure surfaces through the alert channel (#61 precedent).
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy).toHaveBeenCalledWith(t.menu.openFileFailed("/x/broken.sql", "io"));
  });

  it("a non-Error read rejection alerts with the raw string (#119)", async () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    alertSpy.mockClear();
    mockOpen.mockResolvedValue("/x/raw.sql");
    mockRead.mockRejectedValue("disk offline");
    await openSqlFile("conn-1");
    expect(alertSpy).toHaveBeenCalledWith(t.menu.openFileFailed("/x/raw.sql", "disk offline"));
  });

  it("a successful read alerts nothing (#119)", async () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    alertSpy.mockClear();
    mockOpen.mockResolvedValue("/x/ok.sql");
    mockRead.mockResolvedValue("SELECT 1");
    await openSqlFile("conn-1");
    expect(Object.keys(state().tabs)).toHaveLength(1);
    expect(alertSpy).not.toHaveBeenCalled();
  });

  it("a dialog plugin failure stays silent — alert is read-failure only (#119)", async () => {
    const alertSpy = vi.spyOn(window, "alert").mockImplementation(() => {});
    alertSpy.mockClear();
    mockOpen.mockRejectedValue(new Error("no dialog"));
    await openSqlFile("conn-1");
    expect(alertSpy).not.toHaveBeenCalled();
    expect(Object.keys(state().tabs)).toHaveLength(0);
  });
});

describe("saveSqlFile", () => {
  it("is a no-op with no mounted editor", async () => {
    await saveSqlFile();
    expect(mockSave).not.toHaveBeenCalled();
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("is a no-op when the registry points at a closed tab", async () => {
    registerActive("gone");
    await saveSqlFile();
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("writes directly to a remembered filePath without any dialog", async () => {
    const tab = openFileTab("conn-1", "/x/keep.sql", "SELECT 1");
    registerActive(tab.id);
    // Simulate an unsaved edit: sqlText diverges from disk.
    workspace.patchTab(tab.id, { sqlText: "SELECT 2", dirty: true });
    await saveSqlFile();
    expect(mockSave).not.toHaveBeenCalled();
    expect(mockWrite).toHaveBeenCalledWith("/x/keep.sql", "SELECT 2");
    expect(editorTab(tab.id)).toMatchObject({ filePath: "/x/keep.sql", saveError: null });
  });

  it("asks via the save dialog for a pathless tab and remembers the choice", async () => {
    const tab = newTab("conn-1"); // "Query 1", no filePath
    workspace.patchTab(tab.id, { sqlText: "SELECT 9" });
    registerActive(tab.id);
    mockSave.mockResolvedValue("/x/saved.sql");
    await saveSqlFile();
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockWrite).toHaveBeenCalledWith("/x/saved.sql", "SELECT 9");
    expect(editorTab(tab.id).filePath).toBe("/x/saved.sql");
  });

  it("dismissed save dialog writes nothing", async () => {
    const tab = newTab("conn-1");
    registerActive(tab.id);
    mockSave.mockResolvedValue(null);
    await saveSqlFile();
    expect(mockWrite).not.toHaveBeenCalled();
    expect(editorTab(tab.id).filePath).toBeNull();
  });

  it("save dialog plugin failure is swallowed", async () => {
    const tab = newTab("conn-1");
    registerActive(tab.id);
    mockSave.mockRejectedValue(new Error("boom"));
    await expect(saveSqlFile()).resolves.toBeUndefined();
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it("write failures land in the tab's saveError and keep filePath unset", async () => {
    const tab = newTab("conn-1");
    registerActive(tab.id);
    mockSave.mockResolvedValue("/x/fail.sql");
    mockWrite.mockRejectedValue(new Error("disk full"));
    await saveSqlFile();
    expect(editorTab(tab.id).saveError).toBe("disk full");
    expect(editorTab(tab.id).filePath).toBeNull();
  });

  it("a successful re-save clears a previous saveError", async () => {
    const tab = openFileTab("conn-1", "/x/ok.sql", "SELECT 1");
    workspace.patchTab(tab.id, { saveError: "disk full" });
    registerActive(tab.id);
    await saveSqlFile();
    expect(editorTab(tab.id).saveError).toBeNull();
  });

  it("ignores non-editor (grid) tabs even if registered", async () => {
    // Registry says an editor is active, but the store tab is a grid tab:
    // the isEditorTab guard must reject it instead of writing a grid tab.
    const tab = openFileTab("conn-1", "/x/g.sql", "SELECT 1");
    registerActive(tab.id);
    workspace.patchTab(tab.id, { kind: "grid", nodeId: "n1" } as never);
    await saveSqlFile();
    expect(mockWrite).not.toHaveBeenCalled();
  });
});

describe("saveSqlFile overwrite confirm (fix #34)", () => {
  it("asks before clobbering an existing remembered file and writes on accept", async () => {
    const tab = openFileTab("conn-1", "/x/keep.sql", "SELECT 1");
    registerActive(tab.id);
    mockExists.mockResolvedValue(true);
    mockConfirm.mockResolvedValue(true);
    await saveSqlFile();
    expect(mockConfirm).toHaveBeenCalledWith(t.menu.overwriteConfirm);
    expect(mockWrite).toHaveBeenCalledWith("/x/keep.sql", "SELECT 1");
  });

  it("declining the confirm writes nothing and leaves the tab untouched", async () => {
    const tab = openFileTab("conn-1", "/x/keep.sql", "SELECT 1");
    workspace.patchTab(tab.id, { sqlText: "SELECT 2", dirty: true });
    registerActive(tab.id);
    mockExists.mockResolvedValue(true);
    mockConfirm.mockResolvedValue(false);
    await saveSqlFile();
    expect(mockConfirm).toHaveBeenCalledTimes(1);
    expect(mockWrite).not.toHaveBeenCalled();
    expect(editorTab(tab.id).dirty).toBe(true);
    expect(editorTab(tab.id).saveError).toBeNull();
  });

  it("skips the confirm when the remembered file does not exist", async () => {
    const tab = openFileTab("conn-1", "/x/new.sql", "SELECT 1");
    registerActive(tab.id);
    mockExists.mockResolvedValue(false);
    await saveSqlFile();
    expect(mockExists).toHaveBeenCalledWith("/x/new.sql");
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockWrite).toHaveBeenCalledWith("/x/new.sql", "SELECT 1");
  });

  it("a failed existence check still saves (no confirm, write attempted)", async () => {
    const tab = openFileTab("conn-1", "/x/keep.sql", "SELECT 1");
    registerActive(tab.id);
    mockExists.mockRejectedValue(new Error("stat failed"));
    await expect(saveSqlFile()).resolves.toBeUndefined();
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockWrite).toHaveBeenCalledWith("/x/keep.sql", "SELECT 1");
  });

  it("Save As never confirms, even when the chosen path exists", async () => {
    const tab = newTab("conn-1");
    registerActive(tab.id);
    mockSave.mockResolvedValue("/x/over.sql");
    mockExists.mockResolvedValue(true);
    await saveSqlFile();
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockWrite).toHaveBeenCalledWith("/x/over.sql", tab.sqlText);
  });
});