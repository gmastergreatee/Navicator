// @vitest-environment jsdom
/**
 * Node-detail pane contract (src/components/NodeDetail.tsx):
 *
 * - The property table is driven ENTIRELY by the wire `meta` (snake_case) —
 *   null → em dash, booleans → Yes/No, arrays → comma-joined, FK parallel
 *   columns render as paired `local → referenced` (missing ref → "?"),
 *   empty-string FK actions render as absent.
 * - Identity seed/increment rows appear ONLY for identity columns.
 * - Procedures/functions render no property grid but DO get the DDL section.
 * - DDL section appears only for table/view/procedure/function: lazy
 *   "Get DDL" fetch → cached view + Copy; loading text; error + retry
 *   refetch. Other kinds never show a DDL section.
 *
 * The Tauri command layer and the clipboard helper are mocked.
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import NodeDetail from "./NodeDetail";
import { store, type AppState } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import { en as t } from "../i18n/en";
import type { ConnectionSummary, TreeNode } from "../api";
import { copyText } from "../util/clipboard";
import { resetWorkspace, workspace } from "../editor/workspace";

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

function node(kind: string, label: string, meta: Record<string, unknown> = {}): TreeNode {
  return { id: `${kind}:x`, kind, label, has_children: false, meta };
}

/** Seed every AppState field so tests never inherit each other's state. */
function resetStore(patch: Partial<AppState> = {}): void {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  copyTextMock.mockClear();
  store.set({
    loaded: true,
    loadError: null,
    connections: [CONNECTION],
    engines: [],
    customs: [],
    settings: structuredClone(DEFAULT_SETTINGS),
    prefersDark: true,
    managerOpen: false,
    editingId: null,
    selectedConnectionId: "conn1",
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
    sessionsOpen: { conn1: true },
    selectedNode: null,
    nodeDdl: {},
    nodeDdlLoading: {},
    nodeDdlError: {},
    // Favorites load once per connection at bootstrap; seed the key so the
    // DDL round-trip tests below see only the commands they care about.
    favorites: { conn1: [] },
    ...patch,
  });
}

/** dt/dd pairs of the property grid, keyed by label. */
function grid(container: HTMLElement): Record<string, string> {
  const out: Record<string, string> = {};
  const dts = container.querySelectorAll(".nv-detail-grid dt");
  const dds = container.querySelectorAll(".nv-detail-grid dd");
  expect(dts.length).toBe(dds.length);
  dts.forEach((dt, i) => {
    out[dt.textContent ?? ""] = dds[i].textContent ?? "";
  });
  return out;
}

/** Flush microtasks and timers inside act() so async store updates settle. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
}

beforeEach(() => {
  resetStore();
});

afterEach(() => {
  cleanup();
});

describe("NodeDetail — header", () => {
  it("shows the node label as H2 and the kind label with the connection name", () => {
    const view = render(
      <NodeDetail connection={CONNECTION} node={node("table", "Users", { qualified_name: "dbo.Users" })} />,
    );

    expect(view.container.querySelector("h2")!.textContent).toBe("Users");
    expect(view.container.querySelector(".nv-muted")!.textContent).toBe(
      `${t.node.kindTable} · ${CONNECTION.name}`,
    );
  });

  it("an unknown kind label degrades to the raw kind name", () => {
    const view = render(<NodeDetail connection={CONNECTION} node={node("synonym", "s_x")} />);

    expect(view.container.querySelector(".nv-muted")!.textContent).toContain(
      `synonym · ${CONNECTION.name}`,
    );
  });

  // Audit #150: the pane covers the workspace, so it carries its own dismissal.

  it("audit #150: the close button clears the selected node", () => {
    const selected = node("table", "Users", { qualified_name: "dbo.Users" });
    store.set({ selectedNode: selected });
    const view = render(<NodeDetail connection={CONNECTION} node={selected} />);

    const btn = view.container.querySelector<HTMLButtonElement>(
      `button[aria-label="${t.node.closeDetail}"]`,
    )!;
    expect(btn).not.toBeNull();
    fireEvent.click(btn);

    expect(store.getState().selectedNode).toBeNull();
  });

  it("audit #150: kinds without a DDL section still get the close button", () => {
    const view = render(<NodeDetail connection={CONNECTION} node={node("synonym", "s_x")} />);

    expect(
      view.container.querySelector(`button[aria-label="${t.node.closeDetail}"]`),
    ).not.toBeNull();
  });
});

describe("NodeDetail — column properties", () => {
  it("renders the full column property table with formatted values", () => {
    const col = node("column", "Id", {
      type: "int",
      nullable: false,
      identity: true,
      identity_seed: 100,
      identity_incr: 1,
      computed: false,
      computed_definition: null,
      persisted: null,
      default: null,
    });
    const view = render(<NodeDetail connection={CONNECTION} node={col} />);

    const g = grid(view.container);
    expect(g[t.node.type]).toBe("int");
    expect(g[t.node.nullable]).toBe(t.node.no); // boolean → No
    expect(g[t.node.identity]).toBe(t.node.yes);
    expect(g[t.node.identitySeed]).toBe("100");
    expect(g[t.node.identityIncrement]).toBe("1");
    expect(g[t.node.computed]).toBe(t.node.no);
    expect(g[t.node.computedDefinition]).toBe(t.node.unknown); // null → em dash
    expect(g[t.node.persisted]).toBe(t.node.unknown);
    expect(g[t.node.defaultValue]).toBe(t.node.unknown);
  });

  it("identity seed/increment rows appear ONLY for identity columns", () => {
    const col = node("column", "Note", {
      type: "nvarchar",
      nullable: true,
      identity: false,
      identity_seed: 5,
      identity_incr: 5,
      computed: false,
      computed_definition: null,
      persisted: null,
      default: "N'a'",
    });
    const view = render(<NodeDetail connection={CONNECTION} node={col} />);

    const g = grid(view.container);
    expect(g[t.node.identitySeed]).toBeUndefined();
    expect(g[t.node.identityIncrement]).toBeUndefined();
    expect(g[t.node.defaultValue]).toBe("N'a'");
    expect(g[t.node.nullable]).toBe(t.node.yes);
  });

  it("a computed column shows its definition and persisted state", () => {
    const col = node("column", "Full", {
      type: "as_float",
      nullable: true,
      identity: false,
      identity_seed: null,
      identity_incr: null,
      computed: true,
      computed_definition: "(Price * Qty)",
      persisted: true,
      default: null,
    });
    const view = render(<NodeDetail connection={CONNECTION} node={col} />);

    const g = grid(view.container);
    expect(g[t.node.computed]).toBe(t.node.yes);
    expect(g[t.node.computedDefinition]).toBe("(Price * Qty)");
    expect(g[t.node.persisted]).toBe(t.node.yes);
  });
});

describe("NodeDetail — container kinds", () => {
  it("table/view show the qualified-name row when present", () => {
    const view = render(
      <NodeDetail connection={CONNECTION} node={node("table", "Users", { qualified_name: "dbo.Users" })} />,
    );
    const g = grid(view.container);
    expect(g[t.node.qualifiedName]).toBe("dbo.Users");
  });

  it("a table without qualified_name renders no property grid", () => {
    const view = render(<NodeDetail connection={CONNECTION} node={node("table", "Users")} />);
    expect(view.container.querySelector(".nv-detail-grid")).toBeNull();
  });

  it("a non-string qualified_name is ignored", () => {
    const view = render(
      <NodeDetail connection={CONNECTION} node={node("view", "v", { qualified_name: 42 })} />,
    );
    expect(view.container.querySelector(".nv-detail-grid")).toBeNull();
  });
});

describe("NodeDetail — index properties", () => {
  it("joins key/included column arrays and formats booleans", () => {
    const ix = node("index", "IX_Users", {
      type_desc: "NONCLUSTERED",
      is_unique: true,
      is_primary_key: false,
      is_unique_constraint: false,
      filter_definition: null,
      is_enforced: true,
      key_columns: ["Email", "TenantId"],
      included_columns: [],
    });
    const view = render(<NodeDetail connection={CONNECTION} node={ix} />);

    const g = grid(view.container);
    expect(g[t.node.typeDesc]).toBe("NONCLUSTERED");
    expect(g[t.node.unique]).toBe(t.node.yes);
    expect(g[t.node.primaryKey]).toBe(t.node.no);
    expect(g[t.node.keyColumns]).toBe("Email, TenantId");
    expect(g[t.node.includedColumns]).toBe(t.node.unknown); // empty array → em dash
    expect(g[t.node.enforced]).toBe(t.node.yes);
    expect(g[t.node.filterDefinition]).toBe(t.node.unknown);
  });
});

describe("NodeDetail — foreign key properties", () => {
  it("renders parallel columns as paired local → referenced rows", () => {
    const fk = node("fk", "FK_Orders_Users", {
      ref_schema: "dbo",
      ref_table: "Users",
      parent_cols: ["UserId", "Extra"],
      ref_cols: ["Id"],
      delete_action: "CASCADE",
      update_action: "",
    });
    const view = render(<NodeDetail connection={CONNECTION} node={fk} />);

    const g = grid(view.container);
    expect(g[t.node.refSchema]).toBe("dbo");
    expect(g[t.node.refTable]).toBe("Users");
    expect(g[`${t.node.parentColumns} → ${t.node.refColumns}`]).toBe("UserId → Id, Extra → ?");
    expect(g[t.node.deleteAction]).toBe("CASCADE");
    expect(g[t.node.updateAction]).toBe(t.node.unknown); // empty string = NO_ACTION → absent
  });

  it("missing column vectors degrade to an em dash pair", () => {
    const fk = node("fk", "FK_x", {
      ref_schema: "dbo",
      ref_table: "T",
      delete_action: "SET_NULL",
      update_action: "SET DEFAULT",
    });
    const view = render(<NodeDetail connection={CONNECTION} node={fk} />);

    const g = grid(view.container);
    expect(g[`${t.node.parentColumns} → ${t.node.refColumns}`]).toBe(t.node.unknown);
    expect(g[t.node.deleteAction]).toBe("SET_NULL");
    expect(g[t.node.updateAction]).toBe("SET DEFAULT");
  });
});

describe("NodeDetail — DDL section gating", () => {
  it("table, view, procedure and function get a DDL section", () => {
    for (const kind of ["table", "view", "procedure", "function"]) {
      resetStore();
      const view = render(<NodeDetail connection={CONNECTION} node={node(kind, "x")} />);
      expect(view.container.querySelector(".nv-ddl-section"), kind).not.toBeNull();
      cleanup();
    }
  });

  it("column, index, fk and database kinds never get a DDL section", () => {
    for (const kind of ["column", "index", "fk", "database", "schema"]) {
      resetStore();
      const view = render(<NodeDetail connection={CONNECTION} node={node(kind, "x")} />);
      expect(view.container.querySelector(".nv-ddl-section"), kind).toBeNull();
      cleanup();
    }
  });

  it("procedures/functions render no property grid but DO render the DDL section", () => {
    const view = render(
      <NodeDetail connection={CONNECTION} node={node("procedure", "usp_x")} />,
    );
    expect(view.container.querySelector(".nv-detail-grid")).toBeNull();
    expect(view.container.querySelector(".nv-ddl-section")).not.toBeNull();
  });
});

describe("NodeDetail — Open in editor (audit #70)", () => {
  beforeEach(() => {
    resetWorkspace();
  });

  /** The header "Open in editor" button, or undefined. */
  function openButton(container: HTMLElement): HTMLButtonElement | undefined {
    return Array.from(container.querySelectorAll("button")).find(
      (b) => b.getAttribute("aria-label") === t.node.openInEditor,
    );
  }

  it("appears for DDL-capable kinds only", () => {
    for (const kind of ["table", "view", "procedure", "function"]) {
      resetStore();
      const view = render(<NodeDetail connection={CONNECTION} node={node(kind, "x")} />);
      expect(openButton(view.container), kind).toBeDefined();
      cleanup();
    }
    for (const kind of ["column", "index", "fk", "database", "schema"]) {
      resetStore();
      const view = render(<NodeDetail connection={CONNECTION} node={node(kind, "x")} />);
      expect(openButton(view.container), kind).toBeUndefined();
      cleanup();
    }
  });

  it("opens a clean tab with the cached DDL, no round trip", async () => {
    const table = node("table", "Users");
    resetStore({ nodeDdl: { ["conn1\u0000table:x"]: "cached ddl" } });
    const view = render(<NodeDetail connection={CONNECTION} node={table} />);

    act(() => {
      fireEvent.click(openButton(view.container)!);
    });
    await flush();

    const tabs = Object.values(workspace.getState().tabs);
    expect(tabs).toHaveLength(1);
    expect(tabs[0].name).toBe("Users");
    expect((tabs[0] as { sqlText: string }).sqlText).toBe("cached ddl");
    expect((tabs[0] as { dirty: boolean }).dirty).toBe(false);
    // Audit #110: selectConnection bootstraps the tree root once
    // (catalog_browse); the DDL itself stays cached — no object_ddl round
    // trip, which is what this test is about.
    const cmds = invokeMock.mock.calls.map((c) => c[0]);
    expect(cmds.filter((cmd) => cmd !== "catalog_browse")).toEqual([]);
    expect(cmds).not.toContain("object_ddl");
  });

  // Audit #110: after opening, the selected node is cleared so NodeDetail
  // (which covers the tab strip) unmounts and the new tab is visible.
  it("clears the selected tree node after opening (audit #110)", async () => {
    const table = node("table", "Users");
    resetStore({
      nodeDdl: { ["conn1\u0000table:x"]: "cached ddl" },
      selectedNode: table,
    });
    const view = render(<NodeDetail connection={CONNECTION} node={table} />);

    act(() => {
      fireEvent.click(openButton(view.container)!);
    });
    await flush();

    expect(store.getState().selectedNode).toBeNull(); // selection cleared
    expect(Object.values(workspace.getState().tabs)).toHaveLength(1); // tab created
  });

  it("fetches the DDL first when nothing is cached", async () => {
    const proc = node("procedure", "usp_x");
    resetStore();
    invokeMock.mockResolvedValue("CREATE PROC usp_x AS ...");
    const view = render(<NodeDetail connection={CONNECTION} node={proc} />);

    act(() => {
      fireEvent.click(openButton(view.container)!);
    });
    await flush();

    const tabs = Object.values(workspace.getState().tabs);
    expect(tabs).toHaveLength(1);
    expect((tabs[0] as { sqlText: string }).sqlText).toBe("CREATE PROC usp_x AS ...");
    expect(invokeMock).toHaveBeenCalledWith("object_ddl", { id: "conn1", node: "procedure:x" });
  });

  it("a failed fetch opens nothing — the error surface offers retry", async () => {
    const table = node("table", "Users");
    resetStore();
    invokeMock.mockRejectedValue(new Error("ddl boom"));
    const view = render(<NodeDetail connection={CONNECTION} node={table} />);

    act(() => {
      fireEvent.click(openButton(view.container)!);
    });
    await flush();

    expect(Object.values(workspace.getState().tabs)).toHaveLength(0);
    expect(view.container.textContent).toContain("ddl boom");
  });
});

describe("NodeDetail — DDL fetch flow", () => {
  it("Get DDL fetches once, shows the text, and copies it", async () => {
    const table = node("table", "Users", { qualified_name: "dbo.Users" });
    resetStore({ selectedNode: table });
    invokeMock.mockResolvedValue("CREATE TABLE dbo.Users (...)");
    const view = render(<NodeDetail connection={CONNECTION} node={table} />);

    const getButton = view.container.querySelector(".nv-ddl-section .nv-btn")!;
    expect(getButton.textContent).toContain(t.node.getDdl);

    act(() => {
      fireEvent.click(getButton);
    });
    await flush();
    expect(view.container.querySelector(".nv-ddl-view")?.textContent).toBe(
      "CREATE TABLE dbo.Users (...)",
    );

    expect(invokeMock).toHaveBeenCalledWith("object_ddl", { id: "conn1", node: "table:x" });

    // The copy button appears and copies the cached text.
    const copyButton = Array.from(view.container.querySelectorAll(".nv-ddl-section button")).find(
      (b) => b.getAttribute("aria-label") === t.node.copyDdl,
    )!;
    act(() => {
      fireEvent.click(copyButton);
    });
    expect(copyTextMock).toHaveBeenCalledWith("CREATE TABLE dbo.Users (...)");
  });

  it("a cached DDL renders immediately without a round trip", () => {
    const table = node("table", "Users");
    resetStore({
      selectedNode: table,
      nodeDdl: { ["conn1\u0000table:x"]: "cached ddl" },
    });
    const view = render(<NodeDetail connection={CONNECTION} node={table} />);

    expect(view.container.querySelector(".nv-ddl-view")!.textContent).toBe("cached ddl");
    expect(invokeMock).not.toHaveBeenCalled();
    // No "Get DDL" button — only the copy action.
    expect(view.container.textContent).not.toContain(t.node.getDdl);
    expect(view.container.textContent).toContain(t.node.copyDdl);
  });

  it("an in-flight fetch shows the loading text", () => {
    const table = node("table", "Users");
    resetStore({
      selectedNode: table,
      nodeDdlLoading: { ["conn1\u0000table:x"]: true },
    });
    const view = render(<NodeDetail connection={CONNECTION} node={table} />);

    expect(view.container.textContent).toContain(t.node.loadingDdl);
    expect(view.container.querySelector(".nv-ddl-view")).toBeNull();
  });

  it("an error surfaces with a retry button that refetches", async () => {
    const table = node("table", "Users");
    resetStore({
      selectedNode: table,
      nodeDdlError: { ["conn1\u0000table:x"]: "ddl boom" },
    });
    invokeMock.mockResolvedValue("recovered ddl");
    const view = render(<NodeDetail connection={CONNECTION} node={table} />);

    expect(view.container.textContent).toContain("ddl boom");
    const retry = Array.from(view.container.querySelectorAll(".nv-ddl-section button")).find(
      (b) => b.textContent === t.tree.retry,
    )!;

    act(() => {
      fireEvent.click(retry);
    });
    await flush();
    expect(view.container.querySelector(".nv-ddl-view")?.textContent).toBe("recovered ddl");
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });
});
