/**
 * Store action tests. The command layer (`@tauri-apps/api/core`) and the
 * DOM-facing theme engine are mocked, so this runs in a plain node
 * environment without jsdom (vitest not installed yet — retry log #2;
 * these tests run unchanged once it is).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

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
  systemPrefersDark: () => true,
  watchSystemDark: () => () => undefined,
  currentVariant: (pref: string) => (pref === "light" ? "light" : "dark"),
}));

import type { ConnectionSummary, MssqlConfig } from "../api";
import { DEFAULT_SETTINGS } from "./settings";
import {
  WINDOW_SCOPE,
  deleteConnection,
  loadAll,
  saveConnection,
  saveScheme,
  selectConnection,
  setWindowOverride,
  startSystemWatch,
  store,
  testConnection,
} from "./store";

function mssqlConfig(overrides: Partial<MssqlConfig> = {}): MssqlConfig {
  return {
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
    ...overrides,
  };
}

function summary(id: string, name: string): ConnectionSummary {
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
    created_at: 0,
    updated_at: 0,
    config: mssqlConfig(),
  };
}

function resetStore(): void {
  invokeMock.mockReset();
  store.set({
    loaded: false,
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
    testResults: {},
    busy: false,
  });
}

describe("selection", () => {
  beforeEach(resetStore);

  it("selectConnection sets and clears the selected id", () => {
    selectConnection("c1");
    expect(store.getState().selectedConnectionId).toBe("c1");
    selectConnection(null);
    expect(store.getState().selectedConnectionId).toBeNull();
  });
});

describe("deleteConnection", () => {
  beforeEach(resetStore);

  it("clears selection and editor when it was the active row", async () => {
    store.set({
      connections: [summary("c1", "local"), summary("c2", "remote")],
      selectedConnectionId: "c1",
      editingId: "c1",
    });
    invokeMock.mockResolvedValue(undefined);
    await deleteConnection("c1");

    const s = store.getState();
    expect(s.connections).toHaveLength(1);
    expect(s.connections[0].id).toBe("c2");
    expect(s.selectedConnectionId).toBeNull();
    expect(s.editingId).toBeNull();
  });

  it("leaves other rows' selection intact", async () => {
    store.set({
      connections: [summary("c1", "local")],
      selectedConnectionId: "other",
      editingId: "other",
    });
    invokeMock.mockResolvedValue(undefined);
    await deleteConnection("c1");

    expect(store.getState().selectedConnectionId).toBe("other");
    expect(store.getState().editingId).toBe("other");
  });

  it("propagates backend errors without touching state", async () => {
    store.set({ connections: [summary("c1", "local")] });
    invokeMock.mockRejectedValue(new Error("boom"));
    let threw = false;
    try {
      await deleteConnection("c1");
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(store.getState().connections).toHaveLength(1);
  });
});

describe("testConnection", () => {
  beforeEach(resetStore);

  it("records the ConnectTest result on success", async () => {
    invokeMock.mockResolvedValue({ server_version: "MS SQL 2025", latency_ms: 5 });
    const result = await testConnection("c1");
    expect(result.latency_ms).toBe(5);
    expect(store.getState().testResults["c1"]).toEqual({
      server_version: "MS SQL 2025",
      latency_ms: 5,
    });
    expect(store.getState().busy).toBe(false);
  });

  it("records the error string on failure and rethrows", async () => {
    invokeMock.mockRejectedValue(new Error("timeout"));
    let threw = false;
    try {
      await testConnection("c1");
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(store.getState().testResults["c1"]).toBe("timeout");
    expect(store.getState().busy).toBe(false);
  });
});

describe("loadAll", () => {
  beforeEach(resetStore);

  it("populates connections, engines, customs and default settings", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "connections_list":
          return [summary("c1", "local")];
        case "engines_list":
          return [
            {
              id: "mssql",
              display_name: "SQL Server",
              capabilities: {
                sql_editor: true,
                catalog_browser: true,
                crud_grid: true,
                er_diagrams: false,
                transactions: false,
                bulk_import: false,
                batch_execution: false,
              },
            },
          ];
        case "modes_list":
          return [];
        case "settings_get":
          return null;
        default:
          throw new Error(`unexpected command: ${cmd}`);
      }
    });

    await loadAll();

    const s = store.getState();
    expect(s.loaded).toBe(true);
    expect(s.loadError).toBeNull();
    expect(s.connections).toHaveLength(1);
    expect(s.engines).toHaveLength(1);
    expect(s.settings.mode).toBe(DEFAULT_SETTINGS.mode);
  });

  it("records the load error and still marks the app loaded", async () => {
    invokeMock.mockRejectedValue(new Error("db locked"));
    await loadAll();

    const s = store.getState();
    expect(s.loaded).toBe(true);
    expect(s.loadError).toBe("db locked");
  });
});

describe("saveConnection", () => {
  beforeEach(resetStore);

  it("refreshes the list and closes the manager on success", async () => {
    store.set({ managerOpen: true, editingId: "c1" });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connections_save") return summary("c1", "renamed");
      if (cmd === "connections_list") return [summary("c1", "renamed")];
      throw new Error(`unexpected command: ${cmd}`);
    });

    await saveConnection({
      id: "c1",
      name: "renamed",
      config: mssqlConfig(),
      password: null,
      color: null,
      note: null,
    });

    const s = store.getState();
    expect(s.managerOpen).toBe(false);
    expect(s.editingId).toBeNull();
    expect(s.connections[0].name).toBe("renamed");
    expect(s.busy).toBe(false);
  });

  it("records the error under the request id and rethrows", async () => {
    invokeMock.mockRejectedValue(new Error("bad config"));
    let threw = false;
    try {
      await saveConnection({
        id: "c9",
        name: "x",
        config: mssqlConfig(),
        password: null,
        color: null,
        note: null,
      });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(store.getState().testResults["c9"]).toBe("bad config");
    expect(store.getState().busy).toBe(false);
  });
});

describe("window overrides", () => {
  beforeEach(resetStore);

  it("setWindowOverride merges into the window scope", async () => {
    invokeMock.mockResolvedValue(undefined);
    await setWindowOverride("accent", "#112233");

    const overrides = store.getState().settings.theme.overrides[WINDOW_SCOPE];
    expect(overrides?.accent).toBe("#112233");
  });

  it("setWindowOverride(token, null) clears a single token", async () => {
    invokeMock.mockResolvedValue(undefined);
    await setWindowOverride("accent", "#112233");
    await setWindowOverride("accent", null);

    const overrides = store.getState().settings.theme.overrides[WINDOW_SCOPE];
    expect(overrides?.accent).toBeUndefined();
  });

  it("overrides in other scopes are untouched (edge case)", async () => {
    store.set({
      settings: {
        ...structuredClone(DEFAULT_SETTINGS),
        theme: {
          ...structuredClone(DEFAULT_SETTINGS.theme),
          overrides: { "tab:abc": { accent: "#tabonly" } },
        },
      },
    });
    invokeMock.mockResolvedValue(undefined);
    await setWindowOverride("accent", "#112233");

    const s = store.getState().settings;
    expect(s.theme.overrides["tab:abc"].accent).toBe("#tabonly");
    expect(s.theme.overrides[WINDOW_SCOPE]?.accent).toBe("#112233");
  });
});

describe("saveScheme", () => {
  beforeEach(resetStore);

  it("snapshots the full resolved token set", async () => {
    invokeMock.mockResolvedValue(undefined);
    // Default: slate dark, no overrides -> scheme tokens == slate dark.
    await saveScheme("my scheme");

    const schemes = store.getState().settings.theme.schemes;
    expect(schemes).toHaveLength(1);
    expect(schemes[0].name).toBe("my scheme");
    expect(schemes[0].tokens.bg).toBe("#1a1d23"); // slate dark bg
    expect(Object.keys(schemes[0].tokens).length).toBe(34);
  });

  it("two schemes can coexist without collision", async () => {
    invokeMock.mockResolvedValue(undefined);
    await saveScheme("a");
    await saveScheme("b");
    const schemes = store.getState().settings.theme.schemes;
    expect(schemes).toHaveLength(2);
    expect(schemes[0].id === schemes[1].id).toBe(false);
  });
});

describe("startSystemWatch", () => {
  beforeEach(resetStore);

  it("records the OS dark preference at start", () => {
    startSystemWatch();
    expect(store.getState().prefersDark).toBe(true);
  });
});