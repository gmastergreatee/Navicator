// @vitest-environment jsdom
/**
 * Connection manager contract (src/components/ConnectionManager.tsx), issue
 * I-5: per-engine field presets applied on engine change (SQL Server →
 * Windows auth + TLS, Postgres → SSL + default port; unknown engines keep
 * their fields) and test-on-save (a checked footer checkbox makes Save run
 * the connection test first; a failing test blocks the save and surfaces the
 * error, a passing one proceeds). The Tauri command layer is mocked; the
 * store is real (reset per test like AppShell.test).
 */

import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ConnectionManager from "./ConnectionManager";
import { store, type AppState } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import { en as t } from "../i18n/en";
import type { Capabilities, ConnectionSummary, EngineInfo, GroupSummary, MssqlConfig } from "../api";
import { CONFIG_SCHEMA_VERSION } from "../api";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

function resetStore(patch: Partial<AppState> = {}): void {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  store.set({
    loaded: true,
    loadError: null,
    connections: [],
    engines: [],
    customs: [],
    settings: structuredClone(DEFAULT_SETTINGS),
    prefersDark: true,
    managerOpen: true,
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

const DEFAULT_ROUTES: Record<string, unknown> = {
  connections_list: [],
  connections_save: { id: "c1", name: "x" },
  connections_test_config: { server_version: "16.0", latency_ms: 3 },
};

/** Route invokes by command name; Error values and `{reject: v}` markers reject. */
function setup(patch: Partial<AppState> = {}, routes: Record<string, unknown> = DEFAULT_ROUTES): void {
  resetStore(patch);
  invokeMock.mockImplementation((cmd: string, _args?: Record<string, unknown>) => {
    const v = routes[cmd];
    if (v instanceof Error) return Promise.reject(v);
    // Audit #116: non-Error rejection payloads (the backend can reject with a
    // bare string) need the marker form — a plain string would just resolve.
    if (typeof v === "object" && v !== null && "reject" in v) {
      return Promise.reject((v as { reject: unknown }).reject);
    }
    return Promise.resolve(v);
  });
}

/** Shared fixtures (audit #116 moved them to module scope for reuse). */
const EDIT_CONFIG = {
  engine: "mssql",
  version: CONFIG_SCHEMA_VERSION,
  host: "srv",
  port: 1433,
  instance: null,
  database: "Db",
  auth: { mode: "sql", user: "u", password: null },
  tls: { encrypt: true, trust_cert: false, ca_file: null },
  transport: { kind: "tcp" },
  query_timeout_secs: null,
  application_name: "Navicator",
} as unknown as MssqlConfig;

const CONN = {
  id: "c1",
  name: "LiveDb",
  engine: "mssql",
  host: "srv",
  port: 1433,
  database: "Db",
  user: "u",
  auth_mode: "sql",
  tls: true,
  color: null,
  note: null,
  has_password: false,
  group_id: null,
  created_at: 0,
  updated_at: 0,
  config: EDIT_CONFIG,
} as unknown as ConnectionSummary;

const ALL_CAPS: Capabilities = {
  sql_editor: true,
  catalog_browser: true,
  crud_grid: true,
  er_diagrams: true,
  transactions: true,
  bulk_import: true,
  batch_execution: true,
};

function engineInfo(id: string, name: string): EngineInfo {
  return { id, display_name: name, capabilities: ALL_CAPS };
}

function mount() {
  const onClose = vi.fn();
  const view = render(<ConnectionManager onClose={onClose} />);
  return { view, onClose };
}

type View = ReturnType<typeof mount>["view"];

function authRadios(view: View): HTMLInputElement[] {
  return [...view.container.querySelectorAll<HTMLInputElement>('input[name="auth"]')];
}

function portInput(view: View): HTMLInputElement {
  return view.container.querySelector<HTMLInputElement>(
    `input[placeholder="${t.form.portPlaceholder}"]`,
  )!;
}

/** Fill the two locally-required fields (name + host). */
function fillRequired(view: View): void {
  fireEvent.change(view.container.querySelector<HTMLInputElement>("input")!, {
    target: { value: "dev" },
  });
  fireEvent.change(view.container.querySelector<HTMLInputElement>(".nv-field-row input")!, {
    target: { value: "localhost" },
  });
}

function clickSave(view: View): void {
  fireEvent.click(
    [...view.container.querySelectorAll("button")].find((b) =>
      b.textContent?.includes(t.connections.save),
    )!,
  );
}

function checkTestOnSave(view: View): void {
  fireEvent.click(view.container.querySelector<HTMLInputElement>(".nv-test-save input")!);
}

function cmds(): string[] {
  return invokeMock.mock.calls.map((c) => c[0] as string);
}

beforeEach(() => {
  setup();
});

afterEach(() => {
  cleanup();
});

describe("modal semantics (audit #76)", () => {
  it("the manager dialog card is modal and labelled", () => {
    const { view } = mount();
    const card = view.container.querySelector(".nv-modal-card") as HTMLElement;
    expect(card.getAttribute("role")).toBe("dialog");
    expect(card.getAttribute("aria-modal")).toBe("true");
    expect(card.getAttribute("aria-label")).toBe(t.connections.add);
  });
});

describe("audit #130: catalog-driven literals", () => {
  it("an empty engine list falls back to the catalog SQL Server option", () => {
    // Default setup has engines: [] — the fallback <option> must use the
    // catalog label, not a hardcoded string.
    const { view } = mount();
    const selects = [...view.container.querySelectorAll("select")];
    const engineSel = selects.find((s) =>
      [...s.options].some((o) => o.value === "mssql"),
    );
    expect(engineSel).toBeTruthy();
    const fallback = [...engineSel!.options].find((o) => o.value === "mssql");
    expect(fallback?.textContent).toBe(t.form.engineFallback);
  });

  it("a blank name hits the catalog 'unsaved' fallback on Test (Save validation blocks it)", async () => {
    setup({ engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    // Only host is filled — the name stays blank, so localErrors blocks
    // Save; the Test path calls formRequest() directly and must use the
    // catalog fallback, not a hardcoded string.
    fireEvent.change(view.container.querySelector(".nv-field-row input")!, {
      target: { value: "localhost" },
    });
    fireEvent.click(
      [...view.container.querySelectorAll("button")].find((b) =>
        b.textContent?.includes(t.connections.test),
      )!,
    );
    await waitFor(() => expect(cmds()).toContain("connections_test_config"));
    const tested = invokeMock.mock.calls.find((c) => c[0] === "connections_test_config");
    expect((tested?.[1] as { request: { name: string } }).request.name).toBe(
      t.form.unsavedName,
    );
  });
});

describe("per-engine field presets (I-5)", () => {
  it("seeds the form with the SQL Server preset (Windows auth, TLS on)", () => {
    setup({ engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    const radios = authRadios(view);
    expect(radios[0].checked).toBe(true); // windows
    expect(radios[1].checked).toBe(false);
    expect(
      [...view.container.querySelectorAll<HTMLInputElement>("input[type=checkbox]")].filter(
        (c) => c.checked,
      ).length,
    ).toBeGreaterThanOrEqual(2); // encrypt + trustCert
  });

  it("switching to Postgres applies its preset (SQL auth, SSL, port 5432)", () => {
    setup({
      engines: [engineInfo("mssql", "SQL Server"), engineInfo("postgres", "PostgreSQL")],
    });
    const { view } = mount();
    fireEvent.change(view.container.querySelector("select")!, { target: { value: "postgres" } });
    expect(portInput(view).value).toBe("5432");
    expect(authRadios(view)[1].checked).toBe(true); // sql
    expect(view.container.querySelector("select")!.value).toBe("postgres");
  });

  it("switching back to SQL Server re-applies the Windows-auth preset", () => {
    setup({
      engines: [engineInfo("mssql", "SQL Server"), engineInfo("postgres", "PostgreSQL")],
    });
    const { view } = mount();
    const select = view.container.querySelector("select")!;
    fireEvent.change(select, { target: { value: "postgres" } });
    fireEvent.change(select, { target: { value: "mssql" } });
    expect(authRadios(view)[0].checked).toBe(true); // windows again
  });

  it("an engine without a preset keeps all current field values", () => {
    setup({ engines: [engineInfo("mssql", "SQL Server"), engineInfo("oracle", "Oracle")] });
    const { view } = mount();
    fireEvent.change(portInput(view), { target: { value: "1521" } });
    fireEvent.change(view.container.querySelector("select")!, { target: { value: "oracle" } });
    expect(portInput(view).value).toBe("1521"); // untouched
    expect(authRadios(view)[0].checked).toBe(true); // still windows
  });
});

describe("test-on-save (I-5)", () => {
  it("runs the test first and saves when it passes", async () => {
    setup({ engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    fillRequired(view);
    checkTestOnSave(view);
    clickSave(view);
    await waitFor(() => expect(cmds()).toContain("connections_save"));
    expect(cmds().indexOf("connections_test_config")).toBeLessThan(cmds().indexOf("connections_save"));
    expect(view.container.querySelector(".nv-conn-result.ok")?.textContent).toContain("16.0");
  });

  it("a failing test blocks the save and surfaces the error", async () => {
    setup(
      { engines: [engineInfo("mssql", "SQL Server")] },
      { ...DEFAULT_ROUTES, connections_test_config: new Error("login failed for user 'sa'") },
    );
    const { view } = mount();
    fillRequired(view);
    checkTestOnSave(view);
    clickSave(view);
    await waitFor(() =>
      expect(view.container.querySelector(".nv-conn-result.err")?.textContent).toContain(
        "login failed for user 'sa'",
      ),
    );
    expect(cmds().filter((c) => c === "connections_save")).toHaveLength(0);
  });

  it("without the checkbox, save skips the test entirely", async () => {
    setup({ engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    fillRequired(view);
    clickSave(view);
    await waitFor(() => expect(cmds()).toContain("connections_save"));
    expect(cmds().filter((c) => c === "connections_test_config")).toHaveLength(0);
    expect(cmds().filter((c) => c === "connections_save")).toHaveLength(1);
  });

  it("validation errors block before any test or save", () => {
    setup({ engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    checkTestOnSave(view); // name + host still empty → local validation fails
    clickSave(view);
    expect(cmds()).toHaveLength(0);
    expect(view.container.querySelector(".nv-conn-result.err")?.textContent).toContain(t.form.name);
  });

  it("the checkbox resets when the manager re-targets another connection", () => {
    setup({ engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    checkTestOnSave(view);
    expect(view.container.querySelector<HTMLInputElement>(".nv-test-save input")!.checked).toBe(true);
    act(() => {
      store.set({ editingId: "c1" });
    });
    expect(view.container.querySelector<HTMLInputElement>(".nv-test-save input")!.checked).toBe(false);
  });

  // Audit #154: the exhaustive-deps "unnecessary dep" flag on state.editingId
  // was investigated and kept (see the disable comment in the component).
  // Re-targeting between two real connections must reload the form.
  it("re-targeting another connection reloads the form fields", () => {
    const CONN2 = { ...CONN, id: "c2", name: "SecondDb" } as unknown as ConnectionSummary;
    setup({ connections: [CONN, CONN2], engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    const nameInput = (): HTMLInputElement => view.container.querySelector<HTMLInputElement>("input")!;
    expect(nameInput().value).toBe(""); // new-connection form
    act(() => {
      store.set({ editingId: "c1" });
    });
    expect(nameInput().value).toBe("LiveDb");
    act(() => {
      store.set({ editingId: "c2" });
    });
    expect(nameInput().value).toBe("SecondDb");
  });

  // Audit #159: the retarget reset runs during render now — every derived
  // flag (test-on-save checkbox included) must clear on a re-target between
  // two REAL connections (memo genuinely re-runs, identity compare fires).
  it("re-targeting between real connections clears derived flags", () => {
    const CONN2 = { ...CONN, id: "c2", name: "SecondDb" } as unknown as ConnectionSummary;
    setup({ connections: [CONN, CONN2], engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    checkTestOnSave(view);
    expect(view.container.querySelector<HTMLInputElement>(".nv-test-save input")!.checked).toBe(true);
    act(() => {
      store.set({ editingId: "c1" });
    });
    expect(view.container.querySelector<HTMLInputElement>(".nv-test-save input")!.checked).toBe(false);
  });
});

describe("integer-only port/timeout (GUI fix #18)", () => {
  function timeoutInput(view: View): HTMLInputElement {
    const label = [...view.container.querySelectorAll("span")].find(
      (s) => s.textContent === t.form.queryTimeout,
    )!;
    return label.parentElement!.querySelector("input")!;
  }

  it("a decimal port fails validation with the port error and no backend call", () => {
    setup({ engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    fillRequired(view);
    fireEvent.change(portInput(view), { target: { value: "1433.5" } });
    clickSave(view);
    expect(cmds()).toHaveLength(0);
    expect(view.container.querySelector(".nv-conn-result.err")?.textContent).toContain(t.form.port);
  });

  it("a decimal query timeout fails validation with the timeout error", () => {
    setup({ engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    fillRequired(view);
    fireEvent.change(timeoutInput(view), { target: { value: "30.5" } });
    clickSave(view);
    expect(cmds()).toHaveLength(0);
    expect(view.container.querySelector(".nv-conn-result.err")?.textContent).toContain(
      t.form.queryTimeout,
    );
  });

  it("integer port + timeout save with integer payload values", async () => {
    setup({ engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    fillRequired(view);
    fireEvent.change(portInput(view), { target: { value: "1433" } });
    fireEvent.change(timeoutInput(view), { target: { value: "30" } });
    clickSave(view);
    await waitFor(() => expect(cmds()).toContain("connections_save"));
    const saved = invokeMock.mock.calls.find((c) => c[0] === "connections_save");
    const cfg = (
      saved?.[1] as {
        request?: { config?: { port?: number | null; query_timeout_secs?: number | null } };
      }
    )?.request?.config;
    expect(cfg?.port).toBe(1433);
    expect(cfg?.query_timeout_secs).toBe(30);
  });

  it("zero timeout still fails (> 0 required)", () => {
    setup({ engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    fillRequired(view);
    fireEvent.change(timeoutInput(view), { target: { value: "0" } });
    clickSave(view);
    expect(cmds()).toHaveLength(0);
    expect(view.container.querySelector(".nv-conn-result.err")?.textContent).toContain(
      t.form.queryTimeout,
    );
  });
});

describe("duplicate connection (audit #85)", () => {
  const dupButton = (view: View): HTMLButtonElement | undefined =>
    [...view.container.querySelectorAll<HTMLButtonElement>(".nv-slide-foot button")].find(
      (b) => b.textContent?.trim() === t.connections.duplicate,
    );

  it("shows only when editing an existing connection", () => {
    setup({ connections: [CONN], editingId: "c1", engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    expect(dupButton(view)).not.toBeUndefined();
  });

  it("is hidden on a new-connection form", () => {
    setup({ connections: [CONN], editingId: null, engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    expect(dupButton(view)).toBeUndefined();
  });

  it("clones the form into a new connection under a '(copy)' name", async () => {
    setup({ connections: [CONN], editingId: "c1", engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    expect(view.container.querySelector("h2")!.textContent).toBe(t.connections.edit);
    fireEvent.click(dupButton(view)!);
    expect(view.container.querySelector("h2")!.textContent).toBe(t.connections.add);
    expect(view.container.querySelector<HTMLInputElement>("input")!.value).toBe("LiveDb (copy)");
    expect(view.container.querySelector<HTMLInputElement>(".nv-field-row input")!.value).toBe("srv");
    clickSave(view);
    await waitFor(() => expect(cmds()).toContain("connections_save"));
    const saved = invokeMock.mock.calls.find((c) => c[0] === "connections_save")?.[1] as {
      request?: { id?: string | null; name?: string; config?: { host?: string } };
    };
    expect(saved.request?.id).toBeNull();
    expect(saved.request?.name).toBe("LiveDb (copy)");
    expect(saved.request?.config?.host).toBe("srv");
  });

  it("the duplicate button hides while duplicating (already in new mode)", () => {
    setup({ connections: [CONN], editingId: "c1", engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    fireEvent.click(dupButton(view)!);
    expect(view.container.querySelector<HTMLInputElement>("input")!.value).toBe("LiveDb (copy)");
    expect(dupButton(view)).toBeUndefined();
  });
});

// Audit #116: the footer delete ran `deleteConnection(...).then(requestClose)`
// with no catch — a backend failure was an unhandled rejection: no feedback,
// dialog stayed open silently. The failure must surface in the error list.
describe("delete failure feedback (audit #116)", () => {
  const deleteButtons = (view: View): HTMLButtonElement[] =>
    [...view.container.querySelectorAll<HTMLButtonElement>(".nv-confirm.inline button")].filter(
      (b) => b.textContent?.trim() === t.connections.delete,
    );

  it("a rejected delete surfaces the error and keeps the dialog open", async () => {
    setup(
      { connections: [CONN], editingId: "c1", engines: [engineInfo("mssql", "SQL Server")] },
      { ...DEFAULT_ROUTES, connections_delete: new Error("disk gone") },
    );
    const { view } = mount();
    expect(deleteButtons(view)).toHaveLength(1); // un-armed: one entry button
    fireEvent.click(deleteButtons(view)[0]); // arm — entry swaps for the confirm
    expect(view.container.textContent).toContain(t.connections.deleteConfirm);
    expect(deleteButtons(view)).toHaveLength(1); // still one: the confirm button
    fireEvent.click(deleteButtons(view)[0]); // confirm
    await waitFor(() => expect(view.container.textContent).toContain("disk gone"));
    expect(store.getState().managerClosing).toBe(false); // stayed open
    expect(view.container.querySelector(".nv-conn-result.err")).not.toBeNull();
  });

  it("a string rejection surfaces verbatim (non-Error payloads)", async () => {
    setup(
      { connections: [CONN], editingId: "c1", engines: [engineInfo("mssql", "SQL Server")] },
      { ...DEFAULT_ROUTES, connections_delete: { reject: "locked by another window" } },
    );
    const { view } = mount();
    fireEvent.click(deleteButtons(view)[0]);
    fireEvent.click(deleteButtons(view)[0]);
    await waitFor(() =>
      expect(view.container.textContent).toContain("locked by another window"),
    );
    expect(store.getState().managerClosing).toBe(false);
  });

  it("a successful delete still closes the manager", async () => {
    setup({ connections: [CONN], editingId: "c1", engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    fireEvent.click(deleteButtons(view)[0]);
    fireEvent.click(deleteButtons(view)[0]);
    await waitFor(() => expect(cmds()).toContain("connections_delete"));
    await waitFor(() => expect(store.getState().managerClosing).toBe(true));
    expect(view.container.textContent).not.toContain("disk gone");
  });
});

describe("focus trap + restore (audit #82/#83)", () => {
  const focusables = (container: HTMLElement): HTMLElement[] =>
    [...container.querySelectorAll<HTMLElement>(
      ".nv-modal-card input, .nv-modal-card select, .nv-modal-card textarea, .nv-modal-card button, .nv-modal-card [href], .nv-modal-card [tabindex]:not([tabindex='-1'])",
    )].filter((el) => !el.hasAttribute("disabled"));

  it("Tab on the last control wraps focus to the first", () => {
    const { view } = mount();
    const items = focusables(view.container);
    (items[items.length - 1] as HTMLElement).focus();
    fireEvent.keyDown(view.container.querySelector(".nv-modal-overlay")!, { key: "Tab" });
    expect(document.activeElement).toBe(items[0]);
  });

  it("unmounting restores focus to the trigger element", () => {
    const trigger = document.createElement("button");
    document.body.appendChild(trigger);
    trigger.focus();
    const { view } = mount();
    view.unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});

// R3.1 (#21): the group select in the connection form.
describe("server group select (R3.1 #21)", () => {
  function group(id: string, name: string): GroupSummary {
    return { id, name, sort_order: 0, member_count: 0, has_credentials: false, created_at: 0, updated_at: 0 };
  }

  /** The group <select> — found by its label so engine/field reordering can't break it. */
  function groupSelect(view: View): HTMLSelectElement {
    const label = [...view.container.querySelectorAll("label.nv-field")].find(
      (l) => l.querySelector("span")?.textContent === t.connections.group,
    );
    return label!.querySelector("select")!;
  }

  function savedRequest(): { group_id?: string | null } {
    const call = invokeMock.mock.calls.find((c) => c[0] === "connections_save");
    return (call?.[1] as { request?: { group_id?: string | null } })?.request ?? {};
  }

  it("offers the registered groups and defaults to ungrouped", () => {
    setup({ groups: [group("g1", "Prod"), group("g2", "Dev")], engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    const select = groupSelect(view);
    expect(select.value).toBe("");
    expect([...select.options].map((o) => o.textContent)).toEqual([
      t.connections.groupNone,
      "Prod",
      "Dev",
    ]);
  });

  it("selecting a group saves its id on the connection", async () => {
    setup({ groups: [group("g1", "Prod")], engines: [engineInfo("mssql", "SQL Server")] });
    const { view } = mount();
    fillRequired(view);
    fireEvent.change(groupSelect(view), { target: { value: "g1" } });
    clickSave(view);
    await waitFor(() => expect(cmds()).toContain("connections_save"));
    expect(savedRequest().group_id).toBe("g1");
  });

  it("editing a grouped connection preselects its group", () => {
    setup({
      connections: [{ ...CONN, group_id: "g1" }],
      editingId: "c1",
      groups: [group("g1", "Prod")],
      engines: [engineInfo("mssql", "SQL Server")],
    });
    const { view } = mount();
    expect(groupSelect(view).value).toBe("g1");
  });

  it("a stale group selection displays as ungrouped and saves null", async () => {
    setup({
      connections: [{ ...CONN, group_id: "ghost" }],
      editingId: "c1",
      groups: [],
      engines: [engineInfo("mssql", "SQL Server")],
    });
    const { view } = mount();
    expect(groupSelect(view).value).toBe("");
    fillRequired(view);
    clickSave(view);
    await waitFor(() => expect(cmds()).toContain("connections_save"));
    expect(savedRequest().group_id).toBeNull();
  });
});
