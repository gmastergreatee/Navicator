// @vitest-environment jsdom
/**
 * Sidebar drag-reorder contract (GUI fix #40): dragging a connection row and
 * dropping it on another row persists the new order through
 * `connections_reorder` (optimistic update, revert on failure); dropping onto
 * the row itself never calls the backend. The store is real and reset per
 * test; only the Tauri command layer is mocked.
 */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Sidebar from "./Sidebar";
import { applyTheme, store, type AppState } from "../state/store";
import type { ConnectionSummary, GroupSummary } from "../api";
import { en as t } from "../i18n/en";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

function conn(id: string, name: string): ConnectionSummary {
  return {
    id,
    name,
    engine: "mssql",
    host: "localhost",
    port: 1433,
    database: "master",
    user: null,
    auth_mode: "windows",
    tls: true,
    color: null,
    note: null,
    has_password: false,
    group_id: null,
    created_at: 1,
    updated_at: 1,
    config: {} as ConnectionSummary["config"],
  };
}

/** Baseline store with three connections in a known order. */
function resetStore(): void {
  invokeMock.mockReset();
  invokeMock.mockImplementation((cmd: string, args?: { ids?: string[] }) => {
    if (cmd === "connections_reorder") {
      const byId = new Map(base.map((c) => [c.id, c]));
      return Promise.resolve((args?.ids ?? []).map((id) => byId.get(id)!));
    }
    return Promise.resolve(undefined);
  });
  store.set({
    loaded: true,
    loadError: null,
    connections: base,
    selectedConnectionId: null,
    testResults: {},
    busy: false,
    trees: {},
    sessionsOpen: {},
    selectedNode: null,
    nodeDdl: {},
    nodeDdlLoading: {},
    nodeDdlError: {},
  } satisfies Partial<AppState>);
  applyTheme(store.getState());
}

const base = [conn("a", "Alpha"), conn("b", "Beta"), conn("c", "Charlie")];

function rowEl(id: string): HTMLElement {
  const el = document.querySelector(`[data-conn-id="${id}"]`);
  if (!el) throw new Error(`row ${id} not rendered`);
  return el as HTMLElement;
}

function dataTransfer(): unknown {
  return { setData: vi.fn(), getData: vi.fn(() => ""), effectAllowed: "", dropEffect: "" };
}

const order = (): string[] => store.getState().connections.map((c) => c.id);

const reorderCalls = (): unknown[][] =>
  invokeMock.mock.calls.filter((c) => c[0] === "connections_reorder");

beforeEach(() => {
  resetStore();
  render(<Sidebar />);
});

afterEach(() => {
  cleanup();
});

describe("sidebar drag reorder", () => {
  it("dragging a row onto another persists the new order", async () => {
    fireEvent.dragStart(rowEl("a"), { dataTransfer: dataTransfer() });
    expect(rowEl("a").className).toContain("dragging");
    fireEvent.dragOver(rowEl("c"), { dataTransfer: dataTransfer() });
    fireEvent.drop(rowEl("c"), { dataTransfer: dataTransfer() });

    await waitFor(() => expect(reorderCalls()).toHaveLength(1));
    expect(reorderCalls()[0][1]).toEqual({ ids: ["b", "a", "c"] });
    expect(order()).toEqual(["b", "a", "c"]);
  });

  it("dropping onto the row itself never calls the backend", () => {
    fireEvent.dragStart(rowEl("b"), { dataTransfer: dataTransfer() });
    fireEvent.drop(rowEl("b"), { dataTransfer: dataTransfer() });
    expect(reorderCalls()).toHaveLength(0);
    expect(order()).toEqual(["a", "b", "c"]);
    expect(rowEl("b").className).not.toContain("dragging");
  });

  it("a failed reorder reverts the optimistic order", async () => {
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "connections_reorder" ? Promise.reject(new Error("boom")) : Promise.resolve(undefined),
    );
    fireEvent.dragStart(rowEl("c"), { dataTransfer: dataTransfer() });
    fireEvent.drop(rowEl("a"), { dataTransfer: dataTransfer() });

    await waitFor(() => expect(reorderCalls()).toHaveLength(1));
    await waitFor(() => expect(order()).toEqual(["a", "b", "c"]));
  });

  it("dragEnd clears the drag state even without a drop", () => {
    fireEvent.dragStart(rowEl("a"), { dataTransfer: dataTransfer() });
    fireEvent.dragEnd(rowEl("a"), { dataTransfer: dataTransfer() });
    expect(rowEl("a").className).not.toContain("dragging");
    fireEvent.drop(rowEl("c"), { dataTransfer: dataTransfer() });
    expect(reorderCalls()).toHaveLength(0);
  });

  it("rows outside a drag ignore drop events", () => {
    fireEvent.drop(rowEl("b"), { dataTransfer: dataTransfer() });
    expect(reorderCalls()).toHaveLength(0);
  });
});

describe("sidebar quick filter (audit #58)", () => {
  const filterBox = (): HTMLInputElement =>
    document.querySelector<HTMLInputElement>("input.nv-conn-filter")!;

  it("narrows the list by case-insensitive name substring", () => {
    fireEvent.change(filterBox(), { target: { value: "ALP" } });
    expect(document.querySelector('[data-conn-id="a"]')).not.toBeNull();
    expect(document.querySelector('[data-conn-id="b"]')).toBeNull();
    expect(document.querySelector('[data-conn-id="c"]')).toBeNull();
  });

  it("shows a no-match message and clearing the box restores the list", () => {
    fireEvent.change(filterBox(), { target: { value: "zzz" } });
    expect(document.body.textContent).toContain("No connections match");
    expect(document.querySelector('[data-conn-id="a"]')).toBeNull();

    fireEvent.change(filterBox(), { target: { value: "" } });
    expect(rowEl("a")).toBeDefined();
    expect(rowEl("b")).toBeDefined();
    expect(rowEl("c")).toBeDefined();
  });

  it("whitespace-only input does not filter", () => {
    fireEvent.change(filterBox(), { target: { value: "   " } });
    expect(rowEl("a")).toBeDefined();
    expect(rowEl("b")).toBeDefined();
    expect(rowEl("c")).toBeDefined();
  });

  it("drag reorder still targets real ids while filtered", () => {
    fireEvent.change(filterBox(), { target: { value: "Alpha" } });
    expect(document.querySelector('[data-conn-id="c"]')).toBeNull();
    // Drag the only visible row onto the (hidden) "c" position is impossible,
    // so drop onto the visible row itself: no backend call, no crash.
    fireEvent.dragStart(rowEl("a"), { dataTransfer: dataTransfer() });
    fireEvent.drop(rowEl("a"), { dataTransfer: dataTransfer() });
    expect(reorderCalls()).toHaveLength(0);

    // Unfiltered drag onto a different row still reorders the full list.
    fireEvent.change(filterBox(), { target: { value: "" } });
    fireEvent.dragStart(rowEl("c"), { dataTransfer: dataTransfer() });
    fireEvent.drop(rowEl("a"), { dataTransfer: dataTransfer() });
    expect(reorderCalls()).toHaveLength(1);
    expect(order()).toEqual(["c", "a", "b"]);
  });
});

// Fix #73: keyboard alternative to drag reorder.
describe("sidebar keyboard reorder (audit #73)", () => {
  it("Alt+ArrowDown moves a row down one position", async () => {
    fireEvent.keyDown(rowEl("a"), { key: "ArrowDown", altKey: true });

    await waitFor(() => expect(reorderCalls()).toHaveLength(1));
    expect(reorderCalls()[0][1]).toEqual({ ids: ["b", "a", "c"] });
    expect(order()).toEqual(["b", "a", "c"]);
  });

  it("Alt+ArrowUp moves a row up one position", async () => {
    fireEvent.keyDown(rowEl("c"), { key: "ArrowUp", altKey: true });

    await waitFor(() => expect(reorderCalls()).toHaveLength(1));
    expect(order()).toEqual(["a", "c", "b"]);
  });

  it("first row has no up neighbour and last row no down neighbour", () => {
    fireEvent.keyDown(rowEl("a"), { key: "ArrowUp", altKey: true });
    fireEvent.keyDown(rowEl("c"), { key: "ArrowDown", altKey: true });
    expect(reorderCalls()).toHaveLength(0);
    expect(order()).toEqual(["a", "b", "c"]);
  });

  it("a single connection list is a no-op", () => {
    act(() => {
      store.set({ connections: [conn("a", "Alpha")] });
    });
    fireEvent.keyDown(rowEl("a"), { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(rowEl("a"), { key: "ArrowUp", altKey: true });
    expect(reorderCalls()).toHaveLength(0);
  });

  it("plain arrows (no Alt) never reorder", () => {
    fireEvent.keyDown(rowEl("a"), { key: "ArrowDown" });
    expect(reorderCalls()).toHaveLength(0);
    expect(order()).toEqual(["a", "b", "c"]);
  });

  it("moves refer to the full order while a filter hides rows", async () => {
    fireEvent.change(document.querySelector<HTMLInputElement>("input.nv-conn-filter")!, {
      target: { value: "Cha" },
    });
    // Only "c" is visible; Alt+ArrowUp moves it before "b" in the FULL list.
    fireEvent.keyDown(rowEl("c"), { key: "ArrowUp", altKey: true });

    await waitFor(() => expect(reorderCalls()).toHaveLength(1));
    expect(order()).toEqual(["a", "c", "b"]);
    // The filtered view now shows nothing (c moved, still matches "Cha") —
    // the row remains visible and the list did not crash.
    expect(rowEl("c")).toBeDefined();
  });

  it("a failed keyboard reorder reverts the optimistic order", async () => {
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "connections_reorder" ? Promise.reject(new Error("boom")) : Promise.resolve(undefined),
    );
    fireEvent.keyDown(rowEl("a"), { key: "ArrowDown", altKey: true });

    await waitFor(() => expect(reorderCalls()).toHaveLength(1));
    await waitFor(() => expect(order()).toEqual(["a", "b", "c"]));
  });
});

// Audit #135: delete failures used to be swallowed — the row silently stayed.
describe("sidebar delete failure surfacing (audit #135)", () => {
  function armDelete(id: string): void {
    fireEvent.click(rowEl(id).querySelector('[aria-label="' + t.connections.delete + '"]')!);
  }
  function confirmDelete(): void {
    fireEvent.click(document.querySelector<HTMLElement>(".nv-confirm .nv-btn.danger")!);
  }
  function failDeletes(msg: string): void {
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "connections_delete" ? Promise.reject(new Error(msg)) : Promise.resolve(undefined),
    );
  }
  function succeedDeletes(): void {
    invokeMock.mockImplementation(() => Promise.resolve(undefined));
  }

  it("a failed delete keeps the row and shows the error under it", async () => {
    failDeletes("row locked");
    armDelete("b");
    confirmDelete();
    await waitFor(() => expect(document.body.textContent).toContain("row locked"));
    expect(order()).toEqual(["a", "b", "c"]); // nothing removed
    expect(rowEl("b").querySelector(".nv-conn-result.err")).not.toBeNull();
  });

  it("a successful delete removes the row and shows no error", async () => {
    armDelete("b");
    confirmDelete();
    await waitFor(() => expect(order()).toEqual(["a", "c"]));
    expect(document.body.textContent).not.toContain("row locked");
  });

  it("the error is scoped to the failed row only", async () => {
    invokeMock.mockImplementation((cmd: string, args?: { id?: string }) =>
      cmd === "connections_delete" && args?.id === "b"
        ? Promise.reject(new Error("row locked"))
        : Promise.resolve(undefined),
    );
    armDelete("b");
    confirmDelete();
    await waitFor(() => expect(document.body.textContent).toContain("row locked"));
    expect(rowEl("a").querySelector(".nv-conn-result.err")).toBeNull();
    expect(rowEl("c").querySelector(".nv-conn-result.err")).toBeNull();
  });

  it("a later successful delete clears the previous error", async () => {
    failDeletes("row locked");
    armDelete("b");
    confirmDelete();
    await waitFor(() => expect(document.body.textContent).toContain("row locked"));
    succeedDeletes();
    armDelete("c");
    confirmDelete();
    await waitFor(() => expect(order()).toEqual(["a", "b"]));
    expect(document.body.textContent).not.toContain("row locked");
  });
});
// Audit #140: arrow-key focus navigation across connection rows (roving
// tabIndex, same pattern as the tree). Plain arrows walk focus through the
// VISIBLE list; Alt+arrows still reorder.
describe("sidebar arrow-key focus navigation (audit #140)", () => {
  const mainBtn = (id: string): HTMLButtonElement =>
    rowEl(id).querySelector(".nv-conn-main") as HTMLButtonElement;

  it("ArrowDown moves focus to the next row, ArrowUp back", () => {
    mainBtn("a").focus();
    fireEvent.keyDown(mainBtn("a"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(mainBtn("b"));
    fireEvent.keyDown(mainBtn("b"), { key: "ArrowUp" });
    expect(document.activeElement).toBe(mainBtn("a"));
  });

  it("the first and last rows have no neighbour to move to", () => {
    mainBtn("a").focus();
    fireEvent.keyDown(mainBtn("a"), { key: "ArrowUp" });
    expect(document.activeElement).toBe(mainBtn("a"));
    mainBtn("c").focus();
    fireEvent.keyDown(mainBtn("c"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(mainBtn("c"));
  });

  it("arrows walk the filtered (visible) list only", () => {
    fireEvent.change(document.querySelector<HTMLInputElement>("input.nv-conn-filter")!, {
      target: { value: "Cha" },
    });
    // Only "c" is visible: down/up are no-ops.
    mainBtn("c").focus();
    fireEvent.keyDown(mainBtn("c"), { key: "ArrowDown" });
    fireEvent.keyDown(mainBtn("c"), { key: "ArrowUp" });
    expect(document.activeElement).toBe(mainBtn("c"));
  });

  it("focus from a row action button also navigates", () => {
    const testBtn = rowEl("a").querySelector<HTMLButtonElement>(".nv-conn-actions button[title]")!;
    testBtn.focus();
    fireEvent.keyDown(testBtn, { key: "ArrowDown" });
    expect(document.activeElement).toBe(mainBtn("b"));
  });

  it("roving tabIndex: first row tabbable, others -1; selection takes over", () => {
    expect(mainBtn("a").tabIndex).toBe(0);
    expect(mainBtn("b").tabIndex).toBe(-1);
    expect(mainBtn("c").tabIndex).toBe(-1);
    act(() => {
      store.set({ selectedConnectionId: "b" });
    });
    expect(mainBtn("a").tabIndex).toBe(-1);
    expect(mainBtn("b").tabIndex).toBe(0);
    expect(mainBtn("c").tabIndex).toBe(-1);
  });

  it("a selection hidden by the filter hands tabIndex to the first visible row", () => {
    act(() => {
      store.set({ selectedConnectionId: "b" });
    });
    fireEvent.change(document.querySelector<HTMLInputElement>("input.nv-conn-filter")!, {
      target: { value: "Cha" },
    });
    expect(mainBtn("c").tabIndex).toBe(0);
  });

  it("a single-row list is a no-op", () => {
    act(() => {
      store.set({ connections: [conn("a", "Alpha")], selectedConnectionId: null });
    });
    mainBtn("a").focus();
    fireEvent.keyDown(mainBtn("a"), { key: "ArrowDown" });
    fireEvent.keyDown(mainBtn("a"), { key: "ArrowUp" });
    expect(document.activeElement).toBe(mainBtn("a"));
  });

  it("plain arrows never reorder (reorder needs Alt)", () => {
    fireEvent.keyDown(mainBtn("a"), { key: "ArrowDown" });
    expect(reorderCalls()).toHaveLength(0);
    expect(order()).toEqual(["a", "b", "c"]);
  });
});

// R3.1 (#21): server-group sections — headers with member counts, Ungrouped
// leftovers, drag/drop assignment, collapse, batch connect, context menu.
describe("sidebar server groups (R3.1 #21)", () => {
  function group(id: string, name: string): GroupSummary {
    return { id, name, sort_order: 0, member_count: 0, has_credentials: false, created_at: 0, updated_at: 0 };
  }

  function grouped(id: string, name: string, groupId: string | null): ConnectionSummary {
    return { ...conn(id, name), group_id: groupId };
  }

  function setup(groups: GroupSummary[], conns: ConnectionSummary[]): void {
    act(() => {
      store.set({ groups, connections: conns, selectedConnectionId: null });
    });
  }

  const section = (id: string): HTMLElement =>
    document.querySelector(`[data-group-id="${id}"]`) as HTMLElement;

  const head = (id: string): HTMLElement =>
    section(id).querySelector(".nv-group-head") as HTMLElement;

  const rowsIn = (id: string): string[] =>
    [...section(id).querySelectorAll("[data-conn-id]")].map((el) => (el as HTMLElement).dataset.connId!);

  /** Routes the store actions a group interaction triggers (assign + reload). */
  function routeGroupActions(reloaded: ConnectionSummary[]): void {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "groups_assign") return undefined;
      if (cmd === "connections_list") return reloaded;
      if (cmd === "groups_list") return store.getState().groups;
      if (cmd === "connections_reorder") return store.getState().connections;
      if (cmd === "catalog_browse") return [];
      return undefined;
    });
  }

  it("renders group sections with member counts and an Ungrouped leftover", () => {
    setup(
      [group("g1", "Prod")],
      [grouped("a", "Alpha", "g1"), grouped("b", "Beta", null), grouped("c", "Charlie", "g1")],
    );
    expect(rowsIn("g1")).toEqual(["a", "c"]);
    expect(section("g1").querySelector(".nv-group-count")?.textContent).toBe("2");
    expect(rowsIn("")).toEqual(["b"]);
    expect(section("").textContent).toContain(t.connections.ungrouped);
  });

  it("a stale group_id falls back to the Ungrouped section", () => {
    setup([group("g1", "Prod")], [grouped("a", "Alpha", "ghost")]);
    expect(rowsIn("g1")).toEqual([]);
    expect(rowsIn("")).toEqual(["a"]);
  });

  it("with no groups the list renders flat (no section headers)", () => {
    setup([], [conn("a", "Alpha"), conn("b", "Beta")]);
    expect(document.querySelectorAll(".nv-group-section")).toHaveLength(0);
    expect(document.querySelectorAll("[data-conn-id]")).toHaveLength(2);
  });

  it("dragging a row onto a group header assigns it to that group", async () => {
    setup([group("g1", "Prod")], [grouped("a", "Alpha", null), grouped("b", "Beta", "g1")]);
    routeGroupActions([grouped("a", "Alpha", "g1"), grouped("b", "Beta", "g1")]);

    fireEvent.dragStart(rowEl("a"), { dataTransfer: dataTransfer() });
    fireEvent.dragOver(head("g1"), { dataTransfer: dataTransfer() });
    fireEvent.drop(head("g1"), { dataTransfer: dataTransfer() });

    await waitFor(() =>
      expect(store.getState().connections.find((c) => c.id === "a")?.group_id).toBe("g1"),
    );
    const assign = invokeMock.mock.calls.filter((c) => c[0] === "groups_assign");
    expect(assign).toHaveLength(1);
    expect(assign[0][1]).toEqual({ connectionId: "a", groupId: "g1" });
  });

  it("dropping onto a row inside another group moves the dragged connection there", async () => {
    setup([group("g1", "Prod")], [grouped("a", "Alpha", null), grouped("b", "Beta", "g1")]);
    routeGroupActions([grouped("a", "Alpha", "g1"), grouped("b", "Beta", "g1")]);

    fireEvent.dragStart(rowEl("a"), { dataTransfer: dataTransfer() });
    fireEvent.drop(rowEl("b"), { dataTransfer: dataTransfer() });

    await waitFor(() =>
      expect(store.getState().connections.find((c) => c.id === "a")?.group_id).toBe("g1"),
    );
  });

  it("the group toggle collapses its members and flips aria-expanded", () => {
    setup([group("g1", "Prod")], [grouped("a", "Alpha", "g1"), grouped("b", "Beta", null)]);
    const toggle = head("g1").querySelector<HTMLButtonElement>(".nv-icon-btn")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(rowsIn("g1")).toEqual(["a"]);
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(section("g1").querySelector(".nv-conn-list-group")).toBeNull();
    expect(document.querySelectorAll("[data-conn-id]")).toHaveLength(1); // only b remains
  });

  it("batch connect folds member outcomes into the row feedback", async () => {
    setup([group("g1", "Prod")], [grouped("a", "Alpha", "g1"), grouped("b", "Beta", "g1")]);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "groups_connect") {
        return [
          { connection_id: "a", name: "Alpha", ok: true, server_version: "16.0", latency_ms: 3, error: null },
          { connection_id: "b", name: "Beta", ok: false, server_version: null, latency_ms: null, error: "login failed" },
        ];
      }
      return undefined;
    });

    fireEvent.click(head("g1").querySelector<HTMLButtonElement>(".nv-group-batch")!);

    await waitFor(() =>
      expect(store.getState().testResults["a"]).toEqual({ server_version: "16.0", latency_ms: 3 }),
    );
    expect(store.getState().testResults["b"]).toBe("login failed");
    expect(rowEl("a").querySelector(".nv-conn-result.ok")).not.toBeNull();
    expect(rowEl("b").querySelector(".nv-conn-result.err")).not.toBeNull();
  });

  it("the context menu offers move-to-group items and assigns on click", async () => {
    setup([group("g1", "Prod"), group("g2", "Dev")], [grouped("a", "Alpha", "g1"), grouped("b", "Beta", null)]);
    routeGroupActions([grouped("a", "Alpha", "g1"), grouped("b", "Beta", "g2")]);

    fireEvent.contextMenu(rowEl("b"));
    // b is ungrouped: both groups are offered, and there is no "No group" item.
    const items = [...document.querySelectorAll<HTMLButtonElement>(".nv-ctx-item")];
    expect(items.some((btn) => btn.textContent === t.connections.moveToGroup("Prod"))).toBe(true);
    expect(items.some((btn) => btn.textContent === t.connections.moveToGroup("Dev"))).toBe(true);
    expect(items.some((btn) => btn.textContent === t.connections.noGroupItem)).toBe(false);

    const devItem = items.find((btn) => btn.textContent === t.connections.moveToGroup("Dev"))!;
    fireEvent.click(devItem);
    await waitFor(() =>
      expect(store.getState().connections.find((c) => c.id === "b")?.group_id).toBe("g2"),
    );
    const assign = invokeMock.mock.calls.filter((c) => c[0] === "groups_assign");
    expect(assign[0][1]).toEqual({ connectionId: "b", groupId: "g2" });
  });

  it("a grouped connection's menu skips its current group and offers 'No group'", async () => {
    setup([group("g1", "Prod"), group("g2", "Dev")], [grouped("a", "Alpha", "g1"), grouped("b", "Beta", null)]);
    routeGroupActions([grouped("a", "Alpha", null), grouped("b", "Beta", null)]);

    fireEvent.contextMenu(rowEl("a"));
    const items = [...document.querySelectorAll<HTMLButtonElement>(".nv-ctx-item")].map((b) => b.textContent);
    expect(items).toContain(t.connections.moveToGroup("Dev"));
    expect(items).not.toContain(t.connections.moveToGroup("Prod"));
    expect(items).toContain(t.connections.noGroupItem);

    const leave = [...document.querySelectorAll<HTMLButtonElement>(".nv-ctx-item")].find(
      (btn) => btn.textContent === t.connections.noGroupItem,
    )!;
    fireEvent.click(leave);
    await waitFor(() =>
      expect(store.getState().connections.find((c) => c.id === "a")?.group_id).toBeNull(),
    );
  });
});
