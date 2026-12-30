/**
 * Editor workspace contract (src/editor/workspace.ts). Covers: load mapping
 * and dedupe, new-tab naming with collision avoidance, dirty/version tracking,
 * debounced autosave with first-save id reconciliation, the edit-during-save
 * race, save errors, view-state recording, rename, saveNow debounce cancel,
 * close semantics (delete + active handoff + first-save race), flushAll, and
 * reset. Timers are faked; the api module is fully mocked.
 */

import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

const { mockList, mockSave, mockDelete } = vi.hoisted(() => ({
  mockList: vi.fn(),
  mockSave: vi.fn(),
  mockDelete: vi.fn(),
}));

vi.mock("../api", () => ({
  editorTabsList: (...args: unknown[]) => mockList(...args),
  editorTabSave: (...args: unknown[]) => mockSave(...args),
  editorTabDelete: (...args: unknown[]) => mockDelete(...args),
}));

const { mockActivateType } = vi.hoisted(() => ({ mockActivateType: vi.fn(() => true) }));
vi.mock("../dock/dockStore", () => ({ dockActivateType: mockActivateType }));

import type { EditorTab } from "../api";
import {
  AUTOSAVE_DEBOUNCE_MS,
  closeTab,
  flushAll,
  loadTabs,
  newTab,
  openFileTab,
  openGridTab,
  renameTab,
  resetWorkspace,
  saveNow,
  selectTab,
  selectTabInPanel,
  setGridTabDirty,
  setViewState,
  setText,
  tabsFor,
  workspace,
} from "./workspace";

function row(overrides: Partial<EditorTab> = {}): EditorTab {
  return {
    id: "row-1",
    connection_id: "conn-1",
    name: "Query 1",
    sql_text: "SELECT 1",
    cursor: { line: 1, col: 1 },
    selection: null,
    scroll_top: null,
    created_at: 100,
    updated_at: 100,
    ...overrides,
  };
}

/** Echo the save request back as an EditorTab (backend semantics). */
function echoSave(): void {
  mockSave.mockImplementation(async (req: Record<string, unknown>) => ({
    id: req.id ?? "generated-id",
    connection_id: req.connection_id,
    name: req.name,
    sql_text: req.sql_text,
    cursor: req.cursor ?? { line: 0, col: 0 },
    selection: req.selection ?? null,
    scroll_top: req.scroll_top ?? null,
    created_at: 1,
    updated_at: 2,
  }));
}

beforeEach(() => {
  vi.useFakeTimers();
  resetWorkspace();
  mockList.mockReset().mockResolvedValue([]);
  mockSave.mockReset();
  mockDelete.mockReset().mockResolvedValue(undefined);
  echoSave();
});

afterEach(() => {
  vi.useRealTimers();
});

const state = () => workspace.getState();

describe("loadTabs", () => {
  it("maps rows and activates the most recent (last) one", async () => {
    mockList.mockResolvedValue([row({ id: "a" }), row({ id: "b", name: "Query 2" })]);
    await loadTabs("conn-1");
    expect(state().tabs["a"]).toMatchObject({
      connectionId: "conn-1", name: "Query 1", sqlText: "SELECT 1",
      dirty: false, persistedId: "a", cursor: { line: 1, col: 1 },
      filePath: null,
    });
    expect(state().activeByConnection["conn-1"]).toBe("b");
    expect(state().loading["conn-1"]).toBe(false);
  });

  it("skips rows already open locally under the same persisted id", async () => {
    newTab("conn-1"); // local temp tab, unsaved
    const tab = newTab("conn-1");
    await saveNow(tab.id); // now persisted as "generated-id"
    mockList.mockResolvedValue([row({ id: "generated-id" }), row({ id: "other" })]);
    await loadTabs("conn-1");
    expect(Object.values(state().tabs).filter((t) => t.persistedId === "generated-id")).toHaveLength(1);
    expect(state().tabs["other"]).toBeDefined();
  });

  it("records the error and clears loading on failure", async () => {
    mockList.mockRejectedValue(new Error("db down"));
    await loadTabs("conn-1");
    expect(state().loadError["conn-1"]).toBe("db down");
    expect(state().loading["conn-1"]).toBe(false);
  });

  it("ignores a concurrent second load while one is in flight", async () => {
    let resolveFirst!: (rows: EditorTab[]) => void;
    mockList.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFirst = resolve as (rows: EditorTab[]) => void; }),
    );
    const first = loadTabs("conn-1");
    await Promise.resolve(); // let the guard latch
    expect(state().loading["conn-1"]).toBe(true);
    await loadTabs("conn-1"); // second call: no-op, mockList not called again
    expect(mockList).toHaveBeenCalledTimes(1);
    resolveFirst([row()]);
    await first;
  });

  it("preserves an active tab created while the load is in flight", async () => {
    let resolveFirst!: (rows: EditorTab[]) => void;
    mockList.mockImplementationOnce(
      () => new Promise((resolve) => { resolveFirst = resolve as (rows: EditorTab[]) => void; }),
    );
    const first = loadTabs("conn-1");
    await Promise.resolve(); // let the guard latch
    const created = newTab("conn-1"); // user clicks "+" mid-load
    expect(state().activeByConnection["conn-1"]).toBe(created.id);
    resolveFirst([row({ id: "persisted" })]);
    await first;
    // The completed load must not steal activation from the live tab.
    expect(state().activeByConnection["conn-1"]).toBe(created.id);
    expect(state().tabs["persisted"]).toBeDefined(); // row still added
  });
});

describe("newTab", () => {
  it("names sequentially and activates the new tab", () => {
    const a = newTab("conn-1");
    const b = newTab("conn-1");
    expect(a.name).toBe("Query 1");
    expect(b.name).toBe("Query 2");
    expect(state().activeByConnection["conn-1"]).toBe(b.id);
    expect(tabsFor("conn-1")).toHaveLength(2);
  });

  it("reuses the lowest free Query N after a close", async () => {
    const a = newTab("conn-1");
    newTab("conn-1"); // Query 2
    await closeTab(a.id);
    const c = newTab("conn-1");
    expect(c.name).toBe("Query 1");
  });

  it("scopes names per connection", () => {
    newTab("conn-1");
    const other = newTab("conn-2");
    expect(other.name).toBe("Query 1");
  });
});

describe("openFileTab (SSMS parity)", () => {
  it("creates a clean tab named after the file, remembering the path", () => {
    const tab = openFileTab("conn-1", String.raw`C:\sql\report.sql`, "SELECT 1");
    expect(tab.name).toBe("report.sql");
    expect(tab.sqlText).toBe("SELECT 1");
    expect(tab.filePath).toBe(String.raw`C:\sql\report.sql`);
    expect(tab.dirty).toBe(false);
    expect(tab.persistedId).toBeNull();
    expect(state().activeByConnection["conn-1"]).toBe(tab.id);
    // It participates in the regular tab set (tabsFor / close semantics).
    expect(tabsFor("conn-1")).toHaveLength(1);
  });

  it("accepts forward-slash paths and falls back to the raw path", () => {
    expect(openFileTab("conn-1", "/home/user/a.sql", "x").name).toBe("a.sql");
    // No separator at all: the whole string is the (degenerate) name.
    expect(openFileTab("conn-2", "noslash", "x").name).toBe("noslash");
  });

  it("two file tabs get distinct ids and coexist", () => {
    const a = openFileTab("conn-1", "/x/one.sql", "1");
    const b = openFileTab("conn-1", "/x/two.sql", "2");
    expect(a.id).not.toBe(b.id);
    expect(state().activeByConnection["conn-1"]).toBe(b.id);
    expect(tabsFor("conn-1")).toHaveLength(2);
  });

  // Fix #168: a file opened while another panel is active must surface the
  // workspace panel — same contract as openDdlTab/openGridTab (F-11).
  it("surfaces the workspace panel (fix #168)", () => {
    mockActivateType.mockClear();
    openFileTab("conn-1", "/x/report.sql", "SELECT 1");
    expect(mockActivateType).toHaveBeenCalledWith("queryEditor");
    expect(mockActivateType).toHaveBeenCalledTimes(1);
  });
});

describe("setText and autosave debounce", () => {
  it("marks dirty and saves after the debounce window", async () => {
    const tab = newTab("conn-1");
    setText(tab.id, "SELECT 2");
    expect(state().tabs[tab.id].dirty).toBe(true);

    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS - 1);
    expect(mockSave).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(mockSave).toHaveBeenCalledTimes(1);
    const req = mockSave.mock.calls[0][0];
    expect(req.id).toBeNull(); // first save: backend assigns the uuid
    expect(req.sql_text).toBe("SELECT 2");
    expect(state().tabs[tab.id]).toMatchObject({
      dirty: false, saving: false, persistedId: "generated-id", saveError: null,
    });
  });

  it("ignores identical text (no dirty, no timer)", async () => {
    const tab = newTab("conn-1");
    setText(tab.id, "");
    expect(state().tabs[tab.id].dirty).toBe(false);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS * 2);
    expect(mockSave).not.toHaveBeenCalled();
  });

  it("subsequent saves carry the persisted id and latest view state", async () => {
    const tab = newTab("conn-1");
    setText(tab.id, "SELECT 1");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS);
    setViewState(tab.id, { cursor: { line: 2, col: 3 }, scrollTop: 40 });
    setText(tab.id, "SELECT 2");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS);

    expect(mockSave).toHaveBeenCalledTimes(2);
    const req = mockSave.mock.calls[1][0];
    expect(req.id).toBe("generated-id");
    expect(req.sql_text).toBe("SELECT 2");
    expect(req.cursor).toEqual({ line: 2, col: 3 });
    expect(req.scroll_top).toBe(40);
  });

  it("keeps dirty when an edit lands during an in-flight save", async () => {
    const tab = newTab("conn-1");
    setText(tab.id, "v1");
    let release!: () => void;
    mockSave.mockImplementationOnce(
      () => new Promise((resolve) => {
        release = () => resolve(echoReturn({ id: null }, mockSave.mock.calls[0][0]));
      }),
    );
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS); // save starts, hangs
    expect(state().tabs[tab.id].saving).toBe(true);

    setText(tab.id, "v2"); // edit during save bumps the version
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(state().tabs[tab.id].dirty).toBe(true); // not cleared by the stale save

    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS); // queued save runs
    expect(mockSave).toHaveBeenCalledTimes(2);
    expect(mockSave.mock.calls[1][0].sql_text).toBe("v2");
    expect(state().tabs[tab.id].dirty).toBe(false);
  });

  it("records the error and keeps dirty on failure", async () => {
    const tab = newTab("conn-1");
    setText(tab.id, "SELECT 1");
    mockSave.mockRejectedValueOnce(new Error("disk full"));
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS);
    expect(state().tabs[tab.id]).toMatchObject({
      dirty: true, saving: false, saveError: "disk full", persistedId: null,
    });
  });
});

/** Helper for the deferred-save test above. */
function echoReturn(_unused: Record<string, unknown>, req: Record<string, unknown>): EditorTab {
  return {
    id: (req.id as string | null) ?? "generated-id",
    connection_id: req.connection_id as string,
    name: req.name as string,
    sql_text: req.sql_text as string,
    cursor: (req.cursor as EditorTab["cursor"]) ?? { line: 0, col: 0 },
    selection: (req.selection as EditorTab["selection"]) ?? null,
    scroll_top: (req.scroll_top as number | null) ?? null,
    created_at: 1,
    updated_at: 2,
  };
}

describe("setViewState", () => {
  it("records view state and schedules a save without marking dirty", async () => {
    const tab = newTab("conn-1");
    setViewState(tab.id, { cursor: { line: 1, col: 2 }, selection: null, scrollTop: 10 });
    expect(state().tabs[tab.id]).toMatchObject({
      dirty: false, cursor: { line: 1, col: 2 }, scrollTop: 10,
    });
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS);
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave.mock.calls[0][0].cursor).toEqual({ line: 1, col: 2 });
  });

  it("empty view patch is a no-op", async () => {
    const tab = newTab("conn-1");
    setViewState(tab.id, {});
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS * 2);
    expect(mockSave).not.toHaveBeenCalled();
  });
});

describe("renameTab", () => {
  it("updates the name and persists it", async () => {
    const tab = newTab("conn-1");
    renameTab(tab.id, "My query");
    expect(state().tabs[tab.id].name).toBe("My query");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS);
    expect(mockSave.mock.calls[0][0].name).toBe("My query");
  });

  it("identical name is a no-op", async () => {
    const tab = newTab("conn-1");
    renameTab(tab.id, "Query 1");
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS * 2);
    expect(mockSave).not.toHaveBeenCalled();
  });
});

describe("saveNow", () => {
  it("cancels the pending debounce and saves immediately once", async () => {
    const tab = newTab("conn-1");
    setText(tab.id, "SELECT 1");
    const p = saveNow(tab.id);
    await p;
    expect(mockSave).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS * 2);
    expect(mockSave).toHaveBeenCalledTimes(1); // debounce was cancelled
  });
});

describe("closeTab", () => {
  it("removes an unpersisted tab without calling delete", async () => {
    const a = newTab("conn-1");
    const b = newTab("conn-1");
    await closeTab(a.id);
    expect(state().tabs[a.id]).toBeUndefined();
    expect(mockDelete).not.toHaveBeenCalled();
    // Active handoff: closing the active tab activates the most recent other.
    expect(state().activeByConnection["conn-1"]).toBe(b.id);
  });

  it("deletes the persisted row and hands off to the last remaining tab", async () => {
    const a = newTab("conn-1");
    setText(a.id, "SELECT 1");
    await saveNow(a.id); // persisted as generated-id
    const b = newTab("conn-1");
    await closeTab(b.id); // active is b -> handoff to a
    expect(state().activeByConnection["conn-1"]).toBe(a.id);

    await closeTab(a.id);
    expect(mockDelete).toHaveBeenCalledWith("generated-id");
    expect(state().activeByConnection["conn-1"]).toBeNull();
  });

  it("first-save race: delete uses the id assigned by the in-flight save", async () => {
    const tab = newTab("conn-1");
    setText(tab.id, "SELECT 1");
    let release!: () => void;
    mockSave.mockImplementationOnce(
      () => new Promise((resolve) => {
        release = () => resolve(echoReturn({}, mockSave.mock.calls[0][0]));
      }),
    );
    await vi.advanceTimersByTimeAsync(AUTOSAVE_DEBOUNCE_MS); // save in flight
    const closing = closeTab(tab.id); // waits for the chain, then deletes
    release();
    await closing;
    expect(mockDelete).toHaveBeenCalledWith("generated-id");
  });

  it("unknown id is a no-op", async () => {
    await closeTab("does-not-exist");
    expect(mockDelete).not.toHaveBeenCalled();
  });
});

describe("flushAll", () => {
  it("saves every dirty tab without waiting for debounces", async () => {
    const a = newTab("conn-1");
    const b = newTab("conn-2");
    setText(a.id, "A");
    setText(b.id, "B");
    await flushAll();
    expect(mockSave).toHaveBeenCalledTimes(2);
    expect(state().tabs[a.id].dirty).toBe(false);
    expect(state().tabs[b.id].dirty).toBe(false);
  });

  it("clean workspace flushes nothing", async () => {
    newTab("conn-1");
    await flushAll();
    expect(mockSave).not.toHaveBeenCalled();
  });
});

describe("selectTab", () => {
  it("switches the active tab per connection", () => {
    const a = newTab("conn-1");
    const b = newTab("conn-2");
    selectTab(b.id);
    expect(state().activeByConnection["conn-1"]).toBe(a.id); // untouched
    expect(state().activeByConnection["conn-2"]).toBe(b.id);
    selectTab("nope");
    expect(state().activeByConnection["conn-2"]).toBe(b.id);
  });
});

describe("selectTabInPanel + activeByPanel (fix H)", () => {
  it("records per-panel selection and mirrors to activeByConnection", () => {
    const a = newTab("conn-1");
    newTab("conn-1");
    selectTabInPanel("p1", a.id);
    expect(state().activeByPanel["p1"]).toBe(a.id);
    expect(state().activeByConnection["conn-1"]).toBe(a.id);
    // Unknown id: no-op, like selectTab.
    selectTabInPanel("p1", "nope");
    expect(state().activeByPanel["p1"]).toBe(a.id);
  });

  it("external selectTab clears this connection's overrides and keeps others", () => {
    const a = newTab("conn-1");
    const b = newTab("conn-2");
    selectTabInPanel("p1", a.id);
    selectTabInPanel("p2", b.id);
    selectTab(b.id); // external activation on conn-2
    expect(state().activeByPanel["p1"]).toBe(a.id); // conn-1 override survives
    expect(state().activeByPanel["p2"]).toBeUndefined(); // conn-2 override cleared
  });

  it("newTab clears stale overrides for its connection", () => {
    const a = newTab("conn-1");
    selectTabInPanel("p1", a.id);
    const fresh = newTab("conn-1");
    expect(state().activeByPanel["p1"]).toBeUndefined();
    expect(state().activeByConnection["conn-1"]).toBe(fresh.id);
  });

  it("closeTab drops overrides pointing at the closed tab", async () => {
    const a = newTab("conn-1");
    const b = newTab("conn-1");
    selectTabInPanel("p1", a.id);
    await closeTab(a.id);
    expect(state().activeByPanel["p1"]).toBeUndefined();
    expect(state().activeByConnection["conn-1"]).toBe(b.id); // fallback intact
  });

  it("loadTabs clears overrides for the loaded connection", async () => {
    const a = newTab("conn-1");
    selectTabInPanel("p1", a.id);
    mockList.mockResolvedValue([row({ id: "row-x", connection_id: "conn-1" })]);
    await loadTabs("conn-1");
    expect(state().activeByPanel["p1"]).toBeUndefined();
  });
});

describe("openGridTab workspace surfacing (F-11)", () => {
  it("activates the workspace panel for a fresh grid tab", () => {
    mockActivateType.mockClear();
    const tab = openGridTab("conn-1", "table:db:dbo:T", "T");
    expect(mockActivateType).toHaveBeenCalledWith("queryEditor");
    expect(mockActivateType).toHaveBeenCalledTimes(1);
    expect(tab.kind).toBe("grid");
  });

  it("activates the workspace panel when re-opening an existing grid tab", () => {
    mockActivateType.mockClear();
    openGridTab("conn-1", "table:db:dbo:T", "T");
    mockActivateType.mockClear();
    openGridTab("conn-1", "table:db:dbo:T", "T"); // existing path
    expect(mockActivateType).toHaveBeenCalledTimes(1);
  });
});

describe("setGridTabDirty (audit #112)", () => {
  it("toggles a grid tab's dirty flag both ways", () => {
    const tab = openGridTab("conn-1", "table:db:dbo:T", "T");
    setGridTabDirty(tab.id, true);
    expect(state().tabs[tab.id]).toMatchObject({ dirty: true });
    setGridTabDirty(tab.id, false);
    expect(state().tabs[tab.id]).toMatchObject({ dirty: false });
  });

  it("is a no-op for editor tabs and unknown ids", () => {
    const tab = newTab("conn-1");
    setGridTabDirty(tab.id, true);
    expect(state().tabs[tab.id]).toMatchObject({ dirty: false }); // editor tab untouched
    setGridTabDirty("nope", true); // must not throw
  });

  it("does not notify subscribers when the flag already matches", () => {
    const tab = openGridTab("conn-1", "table:db:dbo:T2", "T2");
    let calls = 0;
    const unsub = workspace.subscribe(() => {
      calls += 1;
    });
    setGridTabDirty(tab.id, false); // already false — early return
    expect(calls).toBe(0);
    setGridTabDirty(tab.id, true);
    expect(calls).toBe(1);
    unsub();
  });
});
