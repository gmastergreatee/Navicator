// @vitest-environment jsdom
/**
 * Schema tree contract (src/components/Tree.tsx):
 *
 * - ARIA: flat `<ul role="tree">` of `<li role="treeitem">` rows with
 *   aria-level / aria-expanded (container kinds only) / aria-selected;
 *   loading and error surfaces are NON-treeitem pseudo-rows.
 * - Mouse: row click selects; double-click opens a table/view's grid tab or
 *   toggles other containers; the caret toggles AND selects; action buttons
 *   stop propagation (they never select).
 * - Keyboard: ↑/↓ move focus, → expand-or-first-child, ← collapse-or-parent,
 *   Enter selects, Space toggles-if-children-else-selects.
 * - Roving tabindex: the selected row owns tabIndex 0, otherwise the first
 *   row does; everything else is -1.
 * - copy-name copies the label; copy-SELECT-TOP-100 appears only on
 *   table/view rows that carry `meta.qualified_name`.
 *
 * The Tauri command layer and the clipboard helper are mocked.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Tree, { findTypeAhead } from "./Tree";
import { store, type AppState } from "../state/store";
import { isGridTab, resetWorkspace, workspace } from "../editor/workspace";
import { DEFAULT_SETTINGS } from "../state/settings";
import { en as t } from "../i18n/en";
import type { ConnectionSummary, FavoriteEntry, TreeNode } from "../api";
import { copyText } from "../util/clipboard";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("../util/clipboard", () => ({ copyText: vi.fn(async () => true) }));
vi.mock("../theme/engine", () => ({
  DEFAULT_FONTS: {
    ui: "system-ui",
    editor: "monospace",
    editorSize: 13,
    lineHeight: 1.5,
  },
  applyTokens: vi.fn(),
  applyDensity: vi.fn(),
  applyFonts: vi.fn(),
  applyMotion: vi.fn(),
  systemPrefersDark: () => true,
  watchSystemDark: () => () => undefined,
  currentVariant: (pref: string) => (pref === "light" ? "light" : "dark"),
}));

const copyTextMock = vi.mocked(copyText);

/** Seed every AppState field so tests never inherit each other's state. */
function resetStore(patch: Partial<AppState> = {}): void {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue([]);
  copyTextMock.mockClear();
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
    favorites: {},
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

function node(
  id: string,
  kind: string,
  label: string,
  hasChildren: boolean,
  meta: Record<string, unknown> = {},
): TreeNode {
  return { id, kind, label, has_children: hasChildren, meta };
}

// Standard fixture rows.
const DB = node("db:db_test", "db", "db_test", true);
const SCHEMA = node("schema:db_test:dbo", "schema", "dbo", true);
const TABLE = node("table:db_test:dbo:Users", "table", "Users", true, {
  qualified_name: "dbo.Users",
});
const VIEW = node("view:db_test:dbo:v_users", "view", "v_users", true, {
  qualified_name: "dbo.v_users",
});
const LEAF = node("procedure:db_test:dbo:usp_x", "procedure", "usp_x", false);

/** Seed connection c1 with one root row (the DB node). */
function seedRoot(roots: TreeNode[] = [DB], extra: Partial<AppState> = {}): void {
  resetStore({
    connections: [makeConnection("c1", "Local")],
    selectedConnectionId: "c1",
    sessionsOpen: { c1: true },
    trees: {
      c1: {
        nodes: { "": roots },
        expanded: {},
        loading: {},
        errors: {},
        search: null,
        searchLoading: false,
        searchError: null,
      },
    },
    ...extra,
  });
}

function treeitems(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll('[role="treeitem"]'));
}

function rowByLabel(container: HTMLElement, label: string): HTMLElement {
  const row = treeitems(container).find(
    (li) => li.querySelector(".nv-tree-label")?.textContent === label,
  );
  if (!row) throw new Error(`no row labelled ${label}`);
  return row;
}

/** Flush microtasks and timers inside act() so async store updates settle
 *  (invoke mocks resolve immediately; one tick is not enough for the full
 *  await chain). */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

beforeEach(() => {
  resetWorkspace();
});

afterEach(() => {
  cleanup();
});

describe("Tree — structure and ARIA", () => {
  it("renders a labelled flat tree with treeitem rows", () => {
    seedRoot();
    const view = render(<Tree connId="c1" />);

    const tree = view.container.querySelector(".nv-tree");
    expect(tree).not.toBeNull();
    expect(tree!.getAttribute("role")).toBe("tree");
    expect(tree!.getAttribute("aria-label")).toBe(`${t.tree.title}: Local`);

    const items = treeitems(view.container);
    expect(items).toHaveLength(1);
    expect(items[0].getAttribute("aria-level")).toBe("1");
    expect(items[0].getAttribute("aria-expanded")).toBe("false"); // container, collapsed
    expect(items[0].getAttribute("aria-selected")).toBe("false");
    expect(items[0].querySelector(".nv-tree-label")!.textContent).toBe("db_test");
  });

  it("a leaf row has no aria-expanded and a caret spacer instead of a caret", () => {
    seedRoot([LEAF]);
    const view = render(<Tree connId="c1" />);

    const row = treeitems(view.container)[0];
    expect(row.hasAttribute("aria-expanded")).toBe(false);
    expect(row.querySelector(".nv-tree-caret")).toBeNull();
    expect(row.querySelector(".nv-tree-caret-spacer")).not.toBeNull();
  });

  it("an expanded row exposes aria-expanded=true, the open caret, and child levels", () => {
    seedRoot([DB], {
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [SCHEMA] },
          expanded: { "db:db_test": true },
          loading: {},
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    const view = render(<Tree connId="c1" />);

    const dbRow = rowByLabel(view.container, "db_test");
    expect(dbRow.getAttribute("aria-expanded")).toBe("true");
    expect(dbRow.querySelector(".nv-tree-caret")!.className).toContain("open");

    const items = treeitems(view.container);
    expect(items).toHaveLength(2);
    expect(rowByLabel(view.container, "dbo").getAttribute("aria-level")).toBe("2");
  });

  // Audit #108: the caret BUTTON itself publishes aria-expanded (the treeitem
  // already does — the audit probed the caret element specifically).
  it("the caret button carries aria-expanded matching the row state", () => {
    seedRoot([DB], {
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [SCHEMA] },
          expanded: { "db:db_test": false },
          loading: {},
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    const collapsed = render(<Tree connId="c1" />);
    expect(
      rowByLabel(collapsed.container, "db_test").querySelector(".nv-tree-caret")!.getAttribute(
        "aria-expanded",
      ),
    ).toBe("false");
    cleanup();

    seedRoot([DB], {
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [SCHEMA] },
          expanded: { "db:db_test": true },
          loading: {},
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    const expanded = render(<Tree connId="c1" />);
    expect(
      rowByLabel(expanded.container, "db_test").querySelector(".nv-tree-caret")!.getAttribute(
        "aria-expanded",
      ),
    ).toBe("true");
  });

  it("a leaf row's row/caret pair has no aria-expanded anywhere (#108)", () => {
    seedRoot([LEAF]);
    const view = render(<Tree connId="c1" />);
    const row = treeitems(view.container)[0];
    expect(row.hasAttribute("aria-expanded")).toBe(false);
    expect(row.querySelector(".nv-tree-caret")).toBeNull();
  });

  it("the selected row carries aria-selected and the selected class", () => {
    seedRoot([DB], {
      selectedNode: TABLE,
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [TABLE] },
          expanded: { "db:db_test": true },
          loading: {},
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    const view = render(<Tree connId="c1" />);

    const usersRow = rowByLabel(view.container, "Users");
    expect(usersRow.getAttribute("aria-selected")).toBe("true");
    expect(usersRow.className).toContain("selected");
    expect(rowByLabel(view.container, "db_test").getAttribute("aria-selected")).toBe("false");
  });

  it("renders nothing when the connection has no tree slot", () => {
    resetStore({ connections: [makeConnection("c1", "Local")] });
    const view = render(<Tree connId="c1" />);
    expect(view.container.querySelector(".nv-tree")).toBeNull();
  });
});

describe("Tree — expand/collapse all (audit #69)", () => {
  it("collapse-all clears the expansion cache", () => {
    seedRoot([DB, SCHEMA], {
      trees: {
        c1: {
          nodes: { "": [DB, SCHEMA], "db:db_test": [TABLE] },
          expanded: { "db:db_test": true, "schema:db_test:dbo": true },
          loading: {},
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    const view = render(<Tree connId="c1" />);
    expect(treeitems(view.container).length).toBeGreaterThan(2);

    act(() => {
      fireEvent.click(view.container.querySelector(".nv-tree-toolbar button[title*=\"Collapse\"]")!);
    });

    expect(store.getState().trees["c1"].expanded).toEqual({});
    expect(treeitems(view.container)).toHaveLength(2);
  });

  it("expand-all expands the whole cached subtree and fetches uncached levels", async () => {
    seedRoot([DB], {
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [SCHEMA] },
          expanded: {},
          loading: {},
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    invokeMock.mockImplementation(async (cmd: string, args: { parent: string }) => {
      if (cmd === "catalog_browse") {
        if (args.parent === "schema:db_test:dbo") return [TABLE];
        return [];
      }
      throw new Error(`unexpected command ${cmd}`);
    });
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.click(view.container.querySelector(".nv-tree-toolbar button[title*=\"Expand\"]")!);
    });
    await flush();

    // Cached levels expanded; the uncached schema level was fetched and shows
    // its child (lazy-friendly: expansion state, not fetched content, per node).
    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(true);
    expect(store.getState().trees["c1"].expanded["schema:db_test:dbo"]).toBe(true);
    expect(treeitems(view.container).some((r) => r.textContent?.includes("Users"))).toBe(true);

    // Audit #187: a second press walks ONE LEVEL DEEPER — the freshly-fetched
    // table level is now expanded (its own lazy fetch lands an empty list).
    act(() => {
      fireEvent.click(view.container.querySelector(".nv-tree-toolbar button[title*=\"Expand\"]")!);
    });
    await flush();
    expect(store.getState().trees["c1"].expanded).toEqual({
      "db:db_test": true,
      "schema:db_test:dbo": true,
      "table:db_test:dbo:Users": true,
    });
  });

  it("expand-all reaches a level fetched by an earlier press (audit #187)", async () => {
    // The DB's children are NOT cached at press time: press 0 lazily fetches
    // the schema level; press 1 must walk into that cached subtree and fetch
    // the table level (the old code skipped expanded parents entirely, so the
    // table level stayed unreachable forever).
    seedRoot([DB]);
    invokeMock.mockImplementation(async (cmd: string, args: { parent: string }) => {
      if (cmd === "catalog_browse") {
        if (args.parent === "db:db_test") return [SCHEMA];
        if (args.parent === "schema:db_test:dbo") return [TABLE];
        return [];
      }
      throw new Error(`unexpected command ${cmd}`);
    });
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.click(view.container.querySelector(".nv-tree-toolbar button[title*=\"Expand\"]")!);
    });
    await flush();
    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(true);
    expect(store.getState().trees["c1"].expanded["schema:db_test:dbo"]).toBeUndefined();

    act(() => {
      fireEvent.click(view.container.querySelector(".nv-tree-toolbar button[title*=\"Expand\"]")!);
    });
    await flush();
    expect(store.getState().trees["c1"].expanded["schema:db_test:dbo"]).toBe(true);
    expect(treeitems(view.container).some((r) => r.textContent?.includes("Users"))).toBe(true);
  });

  it("expand/collapse-all are no-ops without a tree slot", () => {
    resetStore({ connections: [makeConnection("c1", "Local")] });
    const view = render(<Tree connId="c1" />);
    // No toolbar at all — no crash, no tree.
    expect(view.container.querySelector(".nv-tree-toolbar")).toBeNull();
  });
});

describe("Tree — roving tabindex", () => {
  it("with nothing selected, the first row owns tabIndex 0", () => {
    seedRoot([DB, SCHEMA]);
    const view = render(<Tree connId="c1" />);

    expect(treeitems(view.container)[0].getAttribute("tabindex")).toBe("0");
    expect(treeitems(view.container)[1].getAttribute("tabindex")).toBe("-1");
  });

  it("the selected row owns tabIndex 0; every other row is -1", () => {
    seedRoot([DB, SCHEMA], { selectedNode: SCHEMA });
    const view = render(<Tree connId="c1" />);

    expect(rowByLabel(view.container, "dbo").getAttribute("tabindex")).toBe("0");
    expect(rowByLabel(view.container, "db_test").getAttribute("tabindex")).toBe("-1");
  });

  it("a hidden selection (collapsed ancestor) falls back to the first row", () => {
    // The selected table lives under a collapsed DB — its row is not
    // rendered, so the tree must still expose exactly one tabbable row.
    seedRoot([DB], {
      selectedNode: TABLE,
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [TABLE] },
          expanded: {},
          loading: {},
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    const view = render(<Tree connId="c1" />);

    const items = treeitems(view.container);
    expect(items).toHaveLength(1); // only the DB row is visible
    expect(items[0].getAttribute("tabindex")).toBe("0");
  });
});

describe("Tree — mouse interaction", () => {
  it("clicking a row selects it", () => {
    seedRoot();
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.click(rowByLabel(view.container, "db_test"));
    });

    expect(store.getState().selectedNode?.id).toBe("db:db_test");
  });

  it("the caret click expands AND selects (and fetches children)", async () => {
    seedRoot();
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "catalog_browse") return [SCHEMA];
      throw new Error(`unexpected command ${cmd}`);
    });
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.click(rowByLabel(view.container, "db_test").querySelector(".nv-tree-caret")!);
    });
    await flush();

    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(true);
    expect(store.getState().selectedNode?.id).toBe("db:db_test");
    expect(invokeMock).toHaveBeenCalledWith("catalog_browse", {
      id: "c1",
      parent: "db:db_test",
      includeSystem: false,
    });
    expect(rowByLabel(view.container, "dbo")).toBeDefined();
  });

  it("double-clicking the caret does not leak into the row's toggle", () => {
    seedRoot();
    const view = render(<Tree connId="c1" />);
    const caret = rowByLabel(view.container, "db_test").querySelector(".nv-tree-caret")!;

    act(() => {
      fireEvent.click(caret); // expands + selects
    });
    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(true);

    act(() => {
      fireEvent.doubleClick(caret); // stopPropagation — the row must NOT collapse it
    });

    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(true);
  });

  it("double-clicking a row toggles it", () => {
    seedRoot();
    const view = render(<Tree connId="c1" />);
    const row = rowByLabel(view.container, "db_test");

    act(() => {
      fireEvent.doubleClick(row);
    });
    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(true);

    act(() => {
      fireEvent.doubleClick(row);
    });
    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(false);
  });

  // --- double-click opens grid tabs (M4 Stage C) -------------------------------

  /** DB expanded with a table and a view underneath; TABLE pre-selected. */
  function seedExpanded(): void {
    seedRoot([DB], {
      selectedNode: TABLE,
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [TABLE, VIEW] },
          expanded: { "db:db_test": true },
          loading: {},
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
  }

  it("double-clicking a table opens its grid tab and switches to the workspace", () => {
    seedExpanded();
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.doubleClick(rowByLabel(view.container, "Users"));
    });

    // selectConnection cleared the node selection (NodeDetail → workspace).
    expect(store.getState().selectedNode).toBeNull();
    expect(store.getState().selectedConnectionId).toBe("c1");

    const tabs = Object.values(workspace.getState().tabs);
    expect(tabs).toHaveLength(1);
    const tab = tabs[0];
    expect(isGridTab(tab)).toBe(true);
    if (!isGridTab(tab)) return;
    expect(tab.connectionId).toBe("c1");
    expect(tab.nodeId).toBe("table:db_test:dbo:Users");
    expect(tab.name).toBe("Users");
    expect(workspace.getState().activeByConnection["c1"]).toBe(tab.id);
  });

  it("double-clicking a view opens its grid tab too", () => {
    seedExpanded();
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.doubleClick(rowByLabel(view.container, "v_users"));
    });

    expect(store.getState().selectedNode).toBeNull();
    const tabs = Object.values(workspace.getState().tabs);
    expect(tabs).toHaveLength(1);
    const tab = tabs[0];
    expect(isGridTab(tab)).toBe(true);
    if (!isGridTab(tab)) return;
    expect(tab.nodeId).toBe("view:db_test:dbo:v_users");
    expect(tab.name).toBe("v_users");
  });

  it("re-opening the same node activates the existing tab instead of duplicating", () => {
    seedExpanded();
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.doubleClick(rowByLabel(view.container, "Users"));
    });
    act(() => {
      fireEvent.doubleClick(rowByLabel(view.container, "Users"));
    });

    expect(Object.values(workspace.getState().tabs)).toHaveLength(1);
  });

  it("double-clicking a table does NOT toggle its expansion", () => {
    seedExpanded(); // TABLE has children (columns) but is collapsed.
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.doubleClick(rowByLabel(view.container, "Users"));
    });

    expect(store.getState().trees["c1"].expanded["table:db_test:dbo:Users"]).toBeUndefined();
  });

  it("double-clicking the database node still toggles and opens no grid tab", () => {
    seedRoot(); // DB only, collapsed.
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.doubleClick(rowByLabel(view.container, "db_test"));
    });

    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(true);
    expect(Object.values(workspace.getState().tabs)).toHaveLength(0);
  });

  it("action buttons stop propagation — they never select the row", () => {
    seedRoot([TABLE]);
    const view = render(<Tree connId="c1" />);
    const row = rowByLabel(view.container, "Users");

    act(() => {
      fireEvent.click(row.querySelector('[aria-label="' + t.tree.copyName + '"]')!);
    });
    expect(store.getState().selectedNode).toBeNull();
    expect(copyTextMock).toHaveBeenCalledWith("Users");

    act(() => {
      fireEvent.click(row.querySelector(".nv-icon-btn")!); // refresh button
    });
    expect(store.getState().selectedNode).toBeNull();
  });

  it("audit #133: a successful copy flashes the Copied chip in the toolbar", async () => {
    seedRoot([TABLE]);
    const view = render(<Tree connId="c1" />);
    const row = rowByLabel(view.container, "Users");
    act(() => {
      fireEvent.click(row.querySelector('[aria-label="' + t.tree.copyName + '"]')!);
    });
    expect(await screen.findByText(t.status.copied)).toBeTruthy();
    expect(view.container.querySelector(".nv-tree-copied")).toBeTruthy();
  });

  it("audit #133: a failed copy stays silent (no chip)", async () => {
    copyTextMock.mockResolvedValueOnce(false);
    seedRoot([TABLE]);
    const view = render(<Tree connId="c1" />);
    const row = rowByLabel(view.container, "Users");
    act(() => {
      fireEvent.click(row.querySelector('[aria-label="' + t.tree.copyName + '"]')!);
    });
    await waitFor(() => expect(copyTextMock).toHaveBeenCalledWith("Users"));
    expect(view.container.querySelector(".nv-tree-copied")).toBeNull();
  });

  it("the refresh button refetches the node's children", async () => {
    seedRoot([DB]);
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.click(rowByLabel(view.container, "db_test").querySelector(".nv-icon-btn")!);
    });
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("catalog_browse", {
      id: "c1",
      parent: "db:db_test",
      includeSystem: false,
    });
  });

  it("copy-SELECT-TOP-100 appears only on table/view rows with a qualified name", () => {
    const noQname = node("table:db_test:dbo:NoQ", "table", "NoQ", true);
    const procWithQ = node("procedure:db_test:dbo:p", "procedure", "p", false, {
      qualified_name: "dbo.p",
    });
    seedRoot([TABLE, VIEW, noQname, procWithQ]);
    const view = render(<Tree connId="c1" />);

    expect(rowByLabel(view.container, "Users").querySelector('[aria-label="' + t.tree.copySelectTop + '"]')).not.toBeNull();
    expect(rowByLabel(view.container, "v_users").querySelector('[aria-label="' + t.tree.copySelectTop + '"]')).not.toBeNull();
    expect(rowByLabel(view.container, "NoQ").querySelector('[aria-label="' + t.tree.copySelectTop + '"]')).toBeNull();
    // A procedure is never a table/view — even with a qualified_name meta.
    expect(rowByLabel(view.container, "p").querySelector('[aria-label="' + t.tree.copySelectTop + '"]')).toBeNull();
  });

  it("copy-SELECT-TOP-100 copies the qualified-name statement", () => {
    seedRoot([TABLE]);
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.click(rowByLabel(view.container, "Users").querySelector('[aria-label="' + t.tree.copySelectTop + '"]')!);
    });

    expect(copyTextMock).toHaveBeenCalledWith("SELECT TOP 100 * FROM dbo.Users");
  });
});

describe("Tree — keyboard contract", () => {
  it("ArrowDown moves focus to the next row; ArrowUp moves back", () => {
    seedRoot([DB, SCHEMA]);
    const view = render(<Tree connId="c1" />);
    const first = treeitems(view.container)[0];
    const second = treeitems(view.container)[1];

    act(() => {
      fireEvent.keyDown(first, { key: "ArrowDown" });
    });
    expect(document.activeElement).toBe(second);

    act(() => {
      fireEvent.keyDown(second, { key: "ArrowUp" });
    });
    expect(document.activeElement).toBe(first);
  });

  it("ArrowDown on the last row is a no-op; ArrowUp on the first row is a no-op", () => {
    seedRoot([DB, SCHEMA]);
    const view = render(<Tree connId="c1" />);
    const first = treeitems(view.container)[0];
    const last = treeitems(view.container)[1];

    act(() => {
      last.focus();
      fireEvent.keyDown(last, { key: "ArrowDown" });
    });
    expect(document.activeElement).toBe(last);

    act(() => {
      first.focus();
      fireEvent.keyDown(first, { key: "ArrowUp" });
    });
    expect(document.activeElement).toBe(first);
  });

  it("ArrowRight expands a collapsed container", () => {
    seedRoot();
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.keyDown(rowByLabel(view.container, "db_test"), { key: "ArrowRight" });
    });

    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(true);
  });

  it("ArrowRight on an expanded container focuses the first child", () => {
    seedRoot([DB], {
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [SCHEMA] },
          expanded: { "db:db_test": true },
          loading: {},
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.keyDown(rowByLabel(view.container, "db_test"), { key: "ArrowRight" });
    });

    expect(document.activeElement).toBe(rowByLabel(view.container, "dbo"));
  });

  it("ArrowRight on a leaf does nothing", () => {
    seedRoot([LEAF]);
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.keyDown(rowByLabel(view.container, "usp_x"), { key: "ArrowRight" });
    });

    expect(store.getState().trees["c1"].expanded["procedure:db_test:dbo:usp_x"]).toBeUndefined();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("ArrowLeft collapses an expanded container", () => {
    seedRoot([DB], {
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [SCHEMA] },
          expanded: { "db:db_test": true },
          loading: {},
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.keyDown(rowByLabel(view.container, "db_test"), { key: "ArrowLeft" });
    });

    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(false);
  });

  it("ArrowLeft on a collapsed child focuses the parent row", () => {
    seedRoot([DB], {
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [SCHEMA] },
          expanded: { "db:db_test": true },
          loading: {},
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.keyDown(rowByLabel(view.container, "dbo"), { key: "ArrowLeft" });
    });

    expect(document.activeElement).toBe(rowByLabel(view.container, "db_test"));
  });

  it("ArrowLeft on a collapsed root row is a no-op", () => {
    seedRoot();
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.keyDown(rowByLabel(view.container, "db_test"), { key: "ArrowLeft" });
    });

    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBeUndefined();
  });

  it("Enter selects the row", () => {
    seedRoot([DB]);
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.keyDown(rowByLabel(view.container, "db_test"), { key: "Enter" });
    });

    expect(store.getState().selectedNode?.id).toBe("db:db_test");
  });

  it("Space toggles a container row", () => {
    seedRoot();
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.keyDown(rowByLabel(view.container, "db_test"), { key: " " });
    });

    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(true);
  });

  it("Space selects a leaf row", () => {
    seedRoot([LEAF]);
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.keyDown(rowByLabel(view.container, "usp_x"), { key: " " });
    });

    expect(store.getState().selectedNode?.id).toBe("procedure:db_test:dbo:usp_x");
  });
});

describe("Tree — loading and error pseudo-rows", () => {
  it("an uncached expanding node shows a loading note right under its row", () => {
    seedRoot([DB], {
      trees: {
        c1: {
          nodes: { "": [DB] },
          expanded: { "db:db_test": true },
          loading: { "db:db_test": true },
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    const view = render(<Tree connId="c1" />);

    const notes = view.container.querySelectorAll(".nv-tree-note");
    expect(notes).toHaveLength(1);
    expect(notes[0].getAttribute("role")).toBeNull(); // not a treeitem
    expect(notes[0].textContent).toContain(t.tree.loading);
    // The note sits directly after the parent row.
    const ul = view.container.querySelector(".nv-tree")!;
    expect(ul.children[1]).toBe(notes[0]);
  });

  it("a loading note is suppressed while cached children exist", () => {
    seedRoot([DB], {
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [SCHEMA] },
          expanded: { "db:db_test": true },
          loading: { "db:db_test": true },
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    const view = render(<Tree connId="c1" />);

    expect(view.container.querySelectorAll(".nv-tree-note")).toHaveLength(0);
    expect(rowByLabel(view.container, "dbo")).toBeDefined(); // stale children kept
  });

  it("a failed refresh keeps stale children and adds an error note with retry", async () => {
    seedRoot([DB], {
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [SCHEMA] },
          expanded: { "db:db_test": true },
          loading: {},
          errors: { "db:db_test": "boom" },
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    invokeMock.mockResolvedValue([]);
    const view = render(<Tree connId="c1" />);

    const note = view.container.querySelector(".nv-tree-note.error");
    expect(note).not.toBeNull();
    expect(note!.textContent).toContain("boom");
    expect(rowByLabel(view.container, "dbo")).toBeDefined(); // stale children kept

    act(() => {
      fireEvent.click(note!.querySelector("button")!);
    });
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("catalog_browse", {
      id: "c1",
      parent: "db:db_test",
      includeSystem: false,
    });
  });

  it("a root-level error note retries the whole connection (session + root)", async () => {
    resetStore({
      connections: [makeConnection("c1", "Local")],
      selectedConnectionId: "c1",
      sessionsOpen: {}, // closed — retry must re-ensure the session
      trees: {
        c1: {
          nodes: {},
          expanded: {},
          loading: {},
          errors: { "": "connect boom" },
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    invokeMock.mockResolvedValue([]);
    const view = render(<Tree connId="c1" />);

    const note = view.container.querySelector(".nv-tree-note.error");
    expect(note).not.toBeNull();
    expect(note!.textContent).toContain("connect boom");

    act(() => {
      fireEvent.click(note!.querySelector("button")!);
    });
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("connection_open", { id: "c1" });
    expect(invokeMock).toHaveBeenCalledWith("catalog_browse", {
      id: "c1",
      parent: "",
      includeSystem: false,
    });
  });

  it("a root-level loading note renders when the root fetch is in flight", () => {
    resetStore({
      connections: [makeConnection("c1", "Local")],
      selectedConnectionId: "c1",
      sessionsOpen: { c1: true },
      trees: {
        c1: {
          nodes: {},
          expanded: {},
          loading: { "": true },
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
    const view = render(<Tree connId="c1" />);

    const notes = view.container.querySelectorAll(".nv-tree-note");
    expect(notes).toHaveLength(1);
    expect(notes[0].textContent).toContain(t.tree.loading);
    expect(treeitems(view.container)).toHaveLength(0);
  });
});

// --- I-2: keyboard type-ahead + path breadcrumb ---------------------------------

const ALPHA = node("table:d:dbo:Alpha", "table", "Alpha", false);
const BETA = node("table:d:dbo:Beta", "table", "Beta", false);
const GAMMA = node("table:d:dbo:Gamma", "table", "Gamma", false);

describe("findTypeAhead (I-2)", () => {
  const rows = [ALPHA, BETA, GAMMA].map((n) => ({ node: n, level: 1, parentId: "" }));

  it("finds the next match, wrapping past the end", () => {
    expect(findTypeAhead(rows, 2, "b")?.node.label).toBe("Beta");
    expect(findTypeAhead(rows, 0, "g")?.node.label).toBe("Gamma");
    expect(findTypeAhead(rows, 1, "b")?.node.label).toBe("Beta"); // wraps to itself
  });

  it("is case-insensitive", () => {
    expect(findTypeAhead(rows, 0, "B")?.node.label).toBe("Beta");
  });

  it("falls back to the first character when the full prefix has no match", () => {
    expect(findTypeAhead(rows, 0, "bz")?.node.label).toBe("Beta");
  });

  it("returns null for empty buffers, empty rows and no-match prefixes", () => {
    expect(findTypeAhead(rows, 0, "")).toBeNull();
    expect(findTypeAhead([], 0, "a")).toBeNull();
    expect(findTypeAhead(rows, 0, "zz")).toBeNull();
  });
});

describe("keyboard type-ahead (I-2)", () => {
  it("a printable key jumps focus to the next row starting with it", () => {
    seedRoot([ALPHA, BETA, GAMMA]);
    const view = render(<Tree connId="c1" />);
    const items = treeitems(view.container);
    items[0].focus();
    fireEvent.keyDown(items[0], { key: "b" });
    expect(document.activeElement).toBe(rowByLabel(view.container, "Beta"));
  });

  it("wraps past the last row and ignores case", () => {
    seedRoot([ALPHA, BETA, GAMMA]);
    const view = render(<Tree connId="c1" />);
    const items = treeitems(view.container);
    items[2].focus(); // Gamma
    fireEvent.keyDown(items[2], { key: "B" });
    expect(document.activeElement).toBe(rowByLabel(view.container, "Beta"));
  });

  it("a no-match prefix leaves focus alone; the next key starts fresh", () => {
    seedRoot([ALPHA, BETA, GAMMA]);
    const view = render(<Tree connId="c1" />);
    const items = treeitems(view.container);
    items[0].focus();
    fireEvent.keyDown(items[0], { key: "z" }); // no match → buffer resets
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: "g" }); // fresh buffer → Gamma
    expect(document.activeElement).toBe(rowByLabel(view.container, "Gamma"));
  });

  it("control-key combos and arrows do not trigger type-ahead", () => {
    seedRoot([ALPHA, BETA, GAMMA]);
    const view = render(<Tree connId="c1" />);
    const items = treeitems(view.container);
    items[0].focus();
    fireEvent.keyDown(items[0], { key: "a", ctrlKey: true });
    expect(document.activeElement).toBe(items[0]);
    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(items[1]);
  });

  // Audit #156: the buffer timeout reads Date.now() at key-event time (the
  // purity rule cannot prove that for the component-local handler). Pinned:
  // a concatenated in-window miss keeps focus via the first-char fallback;
  // after the window elapses the buffer resets and the next key starts over.
  it("the buffer expires after TYPE_AHEAD_MS and the next key starts fresh", () => {
    vi.useFakeTimers();
    try {
      seedRoot([ALPHA, BETA, GAMMA]);
      const view = render(<Tree connId="c1" />);
      const items = treeitems(view.container);
      items[0].focus();
      fireEvent.keyDown(items[0], { key: "b" }); // → Beta, buffer re-arms
      expect(document.activeElement).toBe(rowByLabel(view.container, "Beta"));
      // In-window: "ba" has no match → first-char fallback keeps Beta.
      fireEvent.keyDown(rowByLabel(view.container, "Beta"), { key: "a" });
      expect(document.activeElement).toBe(rowByLabel(view.container, "Beta"));
      // Past the window: a fresh buffer "a" wraps to Alpha.
      vi.advanceTimersByTime(601);
      fireEvent.keyDown(rowByLabel(view.container, "Beta"), { key: "a" });
      expect(document.activeElement).toBe(rowByLabel(view.container, "Alpha"));
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("path breadcrumb (I-2)", () => {
  /** Expand db → schema → table so the Users row is visible at depth 3. */
  function seedDeep(): void {
    seedRoot([DB], {
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [SCHEMA], "schema:db_test:dbo": [TABLE] },
          expanded: { "db:db_test": true, "schema:db_test:dbo": true },
          loading: {},
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
  }

  it("is hidden for a root-only selection", () => {
    seedRoot();
    const view = render(<Tree connId="c1" />);
    fireEvent.click(rowByLabel(view.container, "db_test"));
    expect(view.container.querySelector(".nv-tree-crumb")).toBeNull();
  });

  it("shows the ancestor path of a deep selection, last segment current", () => {
    seedDeep();
    const view = render(<Tree connId="c1" />);
    fireEvent.click(rowByLabel(view.container, "Users"));
    const crumb = view.container.querySelector(".nv-tree-crumb");
    expect(crumb).not.toBeNull();
    const segs = Array.from(crumb?.querySelectorAll(".nv-crumb-seg") ?? []);
    expect(segs.map((b) => b.textContent)).toEqual(["db_test", "dbo", "Users"]);
    expect(segs[2].className).toContain("current");
    expect(segs[0].className).not.toContain("current");
  });

  it("clicking a segment selects and focuses that tree row", () => {
    seedDeep();
    const view = render(<Tree connId="c1" />);
    fireEvent.click(rowByLabel(view.container, "Users"));
    const crumb = view.container.querySelector(".nv-tree-crumb") as HTMLElement;
    const segs = Array.from(crumb.querySelectorAll(".nv-crumb-seg"));
    fireEvent.click(segs[1]); // "dbo"
    expect(store.getState().selectedNode?.id).toBe("schema:db_test:dbo");
    expect(document.activeElement).toBe(rowByLabel(view.container, "dbo"));
    // The path shortened to the new selection.
    const segs2 = Array.from(
      (view.container.querySelector(".nv-tree-crumb") as HTMLElement).querySelectorAll(".nv-crumb-seg"),
    );
    expect(segs2.map((b) => b.textContent)).toEqual(["db_test", "dbo"]);
  });
});

// --- fix #12: right-click context menu ------------------------------------------

describe("tree context menu (fix #12)", () => {
  /** DB expanded with a table and a view underneath; TABLE pre-selected
   *  (same fixture as the double-click suite above). */
  function seedExpanded(): void {
    seedRoot([DB], {
      selectedNode: TABLE,
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [TABLE, VIEW] },
          expanded: { "db:db_test": true },
          loading: {},
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
  }

  it("right-click selects the row and opens a menu with Open in grid + copies", () => {
    seedExpanded();
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.contextMenu(rowByLabel(view.container, "Users"));
    });

    // Right-click selects the row (standard tree UX).
    expect(store.getState().selectedNode?.id).toBe("table:db_test:dbo:Users");

    const menu = view.container.querySelector(".nv-ctx-menu");
    expect(menu).not.toBeNull();
    const labels = Array.from(menu!.querySelectorAll(".nv-ctx-item")).map((b) => b.textContent);
    // TABLE carries children in this fixture → Expand + Refresh appear too;
    // R3.3 adds the pin toggle between Copy name and Copy SELECT TOP 100.
    expect(labels).toEqual([
      t.tree.openInGrid,
      t.tree.expand,
      t.tree.refresh,
      t.tree.copyName,
      t.tree.addToFavorites,
      t.tree.copySelectTop,
    ]);

    // "Open in grid" behaves like a double-click.
    act(() => {
      fireEvent.click(menu!.querySelectorAll(".nv-ctx-item")[0]);
    });
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
    expect(store.getState().selectedNode).toBeNull();
    const tabs = Object.values(workspace.getState().tabs);
    expect(tabs).toHaveLength(1);
    expect(isGridTab(tabs[0])).toBe(true);
    if (!isGridTab(tabs[0])) return;
    expect(tabs[0].nodeId).toBe("table:db_test:dbo:Users");
  });

  it("menu items copy name / SELECT TOP 100 and close the menu", () => {
    seedExpanded();
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.contextMenu(rowByLabel(view.container, "v_users"));
    });
    const menu = view.container.querySelector(".nv-ctx-menu") as HTMLElement;
    const items = Array.from(menu.querySelectorAll(".nv-ctx-item"));
    // [Open in grid, Expand, Refresh, Copy name, Add to favorites, Copy SELECT TOP 100]
    act(() => {
      fireEvent.click(items[3]);
    });
    expect(copyTextMock).toHaveBeenCalledWith("v_users");
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();

    act(() => {
      fireEvent.contextMenu(rowByLabel(view.container, "v_users"));
    });
    const items2 = Array.from(
      (view.container.querySelector(".nv-ctx-menu") as HTMLElement).querySelectorAll(".nv-ctx-item"),
    );
    act(() => {
      fireEvent.click(items2[5]);
    });
    expect(copyTextMock).toHaveBeenCalledWith("SELECT TOP 100 * FROM dbo.v_users");
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
  });

  it("container rows offer Collapse/Refresh when expanded; leaves only Copy name + pin", () => {
    seedExpanded(); // DB root row, expanded (children cached)
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.contextMenu(rowByLabel(view.container, "db_test"));
    });
    let menu = view.container.querySelector(".nv-ctx-menu") as HTMLElement;
    let labels = Array.from(menu.querySelectorAll(".nv-ctx-item")).map((b) => b.textContent);
    // R3.3: every row also offers the favorites pin toggle.
    expect(labels).toEqual([
      t.tree.collapse,
      t.tree.refresh,
      t.tree.copyName,
      t.tree.addToFavorites,
    ]);

    // The first item collapses the expanded node.
    act(() => {
      fireEvent.click(menu.querySelectorAll(".nv-ctx-item")[0]);
    });
    expect(store.getState().trees.c1?.expanded["db:db_test"]).toBe(false);
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();

    // A leaf (procedure) offers Copy name + the pin toggle only.
    seedRoot([LEAF]);
    const view2 = render(<Tree connId="c1" />);
    act(() => {
      fireEvent.contextMenu(rowByLabel(view2.container, "usp_x"));
    });
    menu = view2.container.querySelector(".nv-ctx-menu") as HTMLElement;
    labels = Array.from(menu.querySelectorAll(".nv-ctx-item")).map((b) => b.textContent);
    expect(labels).toEqual([t.tree.copyName, t.tree.addToFavorites]);
  });

  it("a backdrop click closes the menu without acting", () => {
    seedExpanded();
    const view = render(<Tree connId="c1" />);
    act(() => {
      fireEvent.contextMenu(rowByLabel(view.container, "Users"));
    });
    expect(view.container.querySelector(".nv-ctx-menu")).not.toBeNull();
    act(() => {
      fireEvent.click(view.container.querySelector(".nv-ctx-backdrop") as HTMLElement);
    });
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
    // No grid tab was opened by the dismissed menu.
    expect(Object.values(workspace.getState().tabs)).toHaveLength(0);
  });

  it("Escape on the menu closes it", () => {
    seedExpanded();
    const view = render(<Tree connId="c1" />);
    act(() => {
      fireEvent.contextMenu(rowByLabel(view.container, "Users"));
    });
    const menu = view.container.querySelector(".nv-ctx-menu") as HTMLElement;
    act(() => {
      fireEvent.keyDown(menu, { key: "Escape" });
    });
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
  });
});

// --- audit #54: Ctrl+C copies the focused row -------------------------------

describe("tree Ctrl+C copy (audit #54)", () => {
  it("Ctrl+C on a focused row copies its label without moving focus", () => {
    seedRoot([ALPHA, BETA, GAMMA]);
    const view = render(<Tree connId="c1" />);
    const items = treeitems(view.container);
    items[1].focus(); // Beta

    fireEvent.keyDown(items[1], { key: "c", ctrlKey: true });

    expect(copyTextMock).toHaveBeenCalledWith("Beta");
    expect(document.activeElement).toBe(items[1]);
  });

  it("uppercase C and Cmd+C copy the same way", () => {
    seedRoot([ALPHA, BETA, GAMMA]);
    const view = render(<Tree connId="c1" />);
    const items = treeitems(view.container);
    items[0].focus();

    fireEvent.keyDown(items[0], { key: "C", ctrlKey: true });
    expect(copyTextMock).toHaveBeenCalledWith("Alpha");

    fireEvent.keyDown(items[2], { key: "c", metaKey: true });
    expect(copyTextMock).toHaveBeenCalledWith("Gamma");
  });

  it("Ctrl+C is not swallowed by type-ahead: the next plain key still jumps", () => {
    seedRoot([ALPHA, BETA, GAMMA]);
    const view = render(<Tree connId="c1" />);
    const items = treeitems(view.container);
    items[0].focus();

    fireEvent.keyDown(items[0], { key: "c", ctrlKey: true }); // copy Alpha
    fireEvent.keyDown(items[0], { key: "g" }); // fresh type-ahead buffer
    expect(document.activeElement).toBe(rowByLabel(view.container, "Gamma"));
  });
});

describe("Tree — R3.3 search & favorites UI", () => {
  /** DB expanded with a table and a view underneath (rowAncestors fixture). */
  function seedDbExpanded(): void {
    seedRoot([DB], {
      selectedNode: TABLE,
      trees: {
        c1: {
          nodes: { "": [DB], "db:db_test": [TABLE, VIEW] },
          expanded: { "db:db_test": true },
          loading: {},
          errors: {},
          search: null,
          searchLoading: false,
          searchError: null,
        },
      },
    });
  }

  function favEntry(id: string, nodeId: string, label: string, kind: string): FavoriteEntry {
    return {
      id,
      connection_id: "c1",
      node_id: nodeId,
      label,
      kind,
      meta: null,
      sort_order: 0,
      created_at: 0,
      updated_at: 0,
    };
  }

  const tableHit = node("table:db_test:dbo:Users", "table", "Users", true, {
    qualified_name: "dbo.Users",
    ancestors: [DB, SCHEMA],
  });
  const columnHit = node("column:db_test:dbo:Users:Name", "column", "Name", false, {
    parent_kind: "table",
    ancestors: [DB, SCHEMA, node("table:db_test:dbo:Users", "table", "Users", true)],
  });

  /** Type into the search box and submit the form. */
  function typeAndSearch(view: HTMLElement, text: string): void {
    const input = view.querySelector<HTMLInputElement>(".nv-tree-search input")!;
    act(() => {
      fireEvent.change(input, { target: { value: text } });
      fireEvent.submit(input.closest("form")!);
    });
  }

  it("submitting the search form runs catalog_search and renders the hits with hints", async () => {
    seedRoot([DB]);
    invokeMock.mockImplementation(async (cmd: string) =>
      cmd === "catalog_search" ? [tableHit, columnHit] : [],
    );
    const view = render(<Tree connId="c1" />);

    typeAndSearch(view.container, "Users");

    await waitFor(() => {
      expect(view.container.querySelector(".nv-tree-search-panel")).not.toBeNull();
    });
    expect(invokeMock).toHaveBeenCalledWith("catalog_search", {
      id: "c1",
      pattern: "Users",
      includeSystem: false,
    });

    const panel = view.container.querySelector(".nv-tree-search-panel")!;
    expect(panel.querySelector(".nv-tree-section-count")?.textContent).toBe("2");
    const rows = Array.from(panel.querySelectorAll(".nv-tree-search-results .nv-tree-row"));
    expect(rows.map((r) => r.querySelector(".nv-tree-label")?.textContent)).toEqual([
      "Users",
      "Name",
    ]);
    // Hints: qualified name for the table hit, owning table for the column hit.
    expect(rows.map((r) => r.querySelector(".nv-tree-hit-kind")?.textContent)).toEqual([
      "dbo.Users",
      "Users",
    ]);
  });

  it("the clear button empties the input and drops the results", async () => {
    seedRoot([DB]);
    invokeMock.mockResolvedValue([]);
    const view = render(<Tree connId="c1" />);

    typeAndSearch(view.container, "Users");
    await waitFor(() => {
      expect(store.getState().trees.c1?.search).not.toBeNull();
    });

    const clearBtn = view.container.querySelector<HTMLButtonElement>(
      `button[aria-label="${t.tree.clearSearch}"]`,
    )!;
    act(() => {
      fireEvent.click(clearBtn);
    });

    expect(view.container.querySelector<HTMLInputElement>(".nv-tree-search input")!.value).toBe("");
    expect(store.getState().trees.c1?.search).toBeNull();
    expect(view.container.querySelector(".nv-tree-search-panel")).toBeNull();
  });

  it("an empty result set shows the no-matches note", async () => {
    seedRoot([DB]);
    invokeMock.mockResolvedValue([]);
    const view = render(<Tree connId="c1" />);

    typeAndSearch(view.container, "zzz");
    await waitFor(() => {
      expect(store.getState().trees.c1?.searchLoading).toBe(false);
    });

    expect(view.container.querySelector(".nv-tree-note")?.textContent).toBe(t.tree.noMatches);
    expect(view.container.querySelector(".nv-tree-search-results .nv-tree-row")).toBeNull();
  });

  it("a failed search shows the error and Retry re-runs it", async () => {
    seedRoot([DB]);
    invokeMock.mockRejectedValueOnce(new Error("search boom")).mockResolvedValue([tableHit]);
    const view = render(<Tree connId="c1" />);

    typeAndSearch(view.container, "Users");
    await waitFor(() => {
      expect(store.getState().trees.c1?.searchError).toBe("search boom");
    });
    expect(view.container.querySelector(".nv-tree-note.error")?.textContent).toContain(
      "search boom",
    );

    const retry = view.container.querySelector<HTMLButtonElement>(".nv-tree-note.error button")!;
    act(() => {
      fireEvent.click(retry);
    });

    await waitFor(() => {
      expect(store.getState().trees.c1?.searchError).toBeNull();
    });
    expect(store.getState().trees.c1?.search?.results).toEqual([tableHit]);
  });

  it("the favorites section renders a count; clicking reveals, the star unpins", async () => {
    seedRoot([DB], {
      favorites: { c1: [favEntry("f1", TABLE.id, "Users", "table")] },
    });
    invokeMock.mockResolvedValue([]);
    const view = render(<Tree connId="c1" />);

    const favs = view.container.querySelector(".nv-tree-favs")!;
    expect(favs.querySelector(".nv-tree-section-head span")?.textContent).toBe(t.tree.favorites);
    expect(favs.querySelector(".nv-tree-section-count")?.textContent).toBe("1");
    expect(favs.querySelector(".nv-tree-label")?.textContent).toBe("Users");

    // Click reveals: the favorite node becomes the selection.
    act(() => {
      fireEvent.click(favs.querySelector(".nv-tree-fav-list .nv-tree-row")!);
    });
    expect(store.getState().selectedNode?.id).toBe(TABLE.id);

    // The star unpins: favorites_delete, list empties, section disappears.
    act(() => {
      fireEvent.click(favs.querySelector(".nv-tree-fav-list button")!);
    });
    await waitFor(() => {
      expect(store.getState().favorites.c1).toEqual([]);
    });
    expect(invokeMock).toHaveBeenCalledWith("favorites_delete", { id: "f1" });
  });

  it("the star on a search hit pins it with its ancestor chain", async () => {
    seedRoot([DB]);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "catalog_search") return [tableHit];
      if (cmd === "favorites_save") return favEntry("f9", tableHit.id, "Users", "table");
      return [];
    });
    const view = render(<Tree connId="c1" />);

    typeAndSearch(view.container, "Users");
    await waitFor(() => {
      expect(store.getState().trees.c1?.search?.results).toHaveLength(1);
    });

    act(() => {
      fireEvent.click(view.container.querySelector(".nv-tree-search-results button")!);
    });

    expect(invokeMock).toHaveBeenCalledWith("favorites_save", {
      request: expect.objectContaining({
        node_id: tableHit.id,
        meta: { ancestors: [DB, SCHEMA] },
      }),
    });
  });

  it("double-clicking a table hit opens its grid tab", () => {
    seedRoot([DB], {
      trees: {
        c1: {
          nodes: { "": [DB] },
          expanded: {},
          loading: {},
          errors: {},
          search: { query: "Users", results: [tableHit] },
          searchLoading: false,
          searchError: null,
        },
      },
    });
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.doubleClick(view.container.querySelector(".nv-tree-search-results .nv-tree-row")!);
    });

    const tabs = Object.values(workspace.getState().tabs);
    expect(tabs).toHaveLength(1);
    const tab = tabs[0];
    expect(isGridTab(tab)).toBe(true);
    if (!isGridTab(tab)) return;
    expect(tab.nodeId).toBe(tableHit.id);
    expect(tab.name).toBe("Users");
  });

  it("pinning a tree row from its context menu saves the visible ancestor chain", () => {
    seedDbExpanded();
    invokeMock.mockResolvedValue(favEntry("f1", TABLE.id, "Users", "table"));
    const view = render(<Tree connId="c1" />);

    act(() => {
      fireEvent.contextMenu(rowByLabel(view.container, "Users"));
    });
    const menu = view.container.querySelector(".nv-ctx-menu")!;
    const pinItem = Array.from(menu.querySelectorAll(".nv-ctx-item")).find(
      (b) => b.textContent === t.tree.addToFavorites,
    )!;
    act(() => {
      fireEvent.click(pinItem);
    });

    // The Users row sits directly under the DB in this fixture → one ancestor.
    expect(invokeMock).toHaveBeenCalledWith("favorites_save", {
      request: expect.objectContaining({
        node_id: TABLE.id,
        meta: {
          ancestors: [{ id: "db:db_test", kind: "db", label: "db_test", has_children: true }],
        },
      }),
    });
  });
});
