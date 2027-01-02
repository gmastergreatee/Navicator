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
  applyMotion: vi.fn(),
  systemPrefersDark: () => true,
  watchSystemDark: () => () => undefined,
  currentVariant: (pref: string) => (pref === "light" ? "light" : "dark"),
}));

import type { ConnectionSummary, FavoriteEntry, GroupSummary, MssqlConfig, TreeNode } from "../api";
import { DEFAULT_SETTINGS } from "./settings";
import { BUILTIN_MODES } from "../theme/modes";
import type { AppState, TreeState } from "./store";
import {
  WINDOW_SCOPE,
  applyTheme,
  assignConnection,
  batchConnectGroup,
  bootstrapConnection,
  closeAbout,
  closeManager,
  closePalette,
  closeSession,
  closeSettings,
  closeWelcome,
  clearSearch,
  requestCloseWelcome,
  deleteConnection,
  deleteGroup,
  emptyTreeState,
  loadAll,
  loadNodeDdl,
  nodeDdlKey,
  openAbout,
  openManager,
  openPalette,
  openSettings,
  refreshConnection,
  refreshNode,
  reconnectIfLost,
  requestCloseManager,
  requestClosePalette,
  requestCloseSettings,
  revealNode,
  runSearch,
  saveConnection,
  saveGroup,
  saveScheme,
  selectConnection,
  selectNode,
  setAutoListCompletion,
  setGridDefaultIdentityEditing,
  setGridIdentityEditing,
  setHistoryCap,
  setHistoryEnabled,
  setMode,
  setMotion,
  setResultsDefaultOutputMode,
  setShowSystemObjects,
  setWelcomeEnabled,
  setWordWrap,
  setWindowOverride,
  startSystemWatch,
  store,
  testConfig,
  testConnection,
  toggleNode,
  toggleFavorite,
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
    group_id: null,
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
    groups: [],
    favorites: {},
    settings: structuredClone(DEFAULT_SETTINGS),
    prefersDark: true,
    managerOpen: false,
    editingId: null,
    selectedConnectionId: null,
    paletteOpen: false,
    settingsOpen: false,
    aboutOpen: false,
    welcomeOpen: false,
    welcomeClosing: false,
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
  });
}

// --- M2 helpers -------------------------------------------------------------

function treeNode(
  id: string,
  kind: string,
  label: string,
  hasChildren: boolean,
  meta: Record<string, unknown> = {},
): TreeNode {
  return { id, kind, label, has_children: hasChildren, meta };
}

/** A controllable promise — lets tests interleave in-flight loads. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Let pending microtask/macrotask chains settle (fire-and-forget paths). */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

/** Seed one connection with a preloaded root list. `extra` overrides
 * top-level AppState fields; `treeExtra` overrides the TreeState slots
 * (nodes/expanded/loading/errors) of the seeded connection. */
function seedTree(
  connId: string,
  roots: TreeNode[],
  extra: Partial<AppState> = {},
  treeExtra: Partial<TreeState> = {},
): void {
  store.set({
    connections: [summary(connId, "local")],
    selectedConnectionId: connId,
    sessionsOpen: { [connId]: true },
    // Favorites are loaded once per connection at bootstrap; a seeded
    // connection is fully bootstrapped, so the key exists (empty list).
    favorites: { [connId]: [] },
    trees: {
      [connId]: {
        nodes: { "": roots },
        expanded: {},
        loading: {},
        errors: {},
        search: null,
        searchLoading: false,
        searchError: null,
        ...treeExtra,
      },
    },
    ...extra,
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
        case "groups_list":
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
    // Startup dialog: default settings allow it, so it opens once per launch.
    expect(s.welcomeOpen).toBe(true);
  });

  it("a stored welcomeEnabled=false keeps the startup dialog shut", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      switch (cmd) {
        case "connections_list":
          return [];
        case "engines_list":
          return [];
        case "modes_list":
          return [];
        case "groups_list":
          return [];
        case "settings_get":
          return { welcomeEnabled: false };
        default:
          throw new Error(`unexpected command: ${cmd}`);
      }
    });

    await loadAll();

    const s = store.getState();
    expect(s.settings.welcomeEnabled).toBe(false);
    expect(s.welcomeOpen).toBe(false);
  });

  it("records the load error and still marks the app loaded", async () => {
    invokeMock.mockRejectedValue(new Error("db locked"));
    await loadAll();

    const s = store.getState();
    expect(s.loaded).toBe(true);
    expect(s.loadError).toBe("db locked");
  });
});

describe("welcome dialog state", () => {
  beforeEach(resetStore);

  it("closeWelcome dismisses the dialog for this session", () => {
    store.set({ welcomeOpen: true });
    closeWelcome();
    expect(store.getState().welcomeOpen).toBe(false);
    expect(store.getState().welcomeClosing).toBe(false);
  });

  it("requestCloseWelcome starts the exit phase; a second call is a no-op", () => {
    store.set({ welcomeOpen: true });
    requestCloseWelcome();
    expect(store.getState().welcomeClosing).toBe(true);
    expect(store.getState().welcomeOpen).toBe(true);
    requestCloseWelcome(); // already closing — must not reset
    expect(store.getState().welcomeClosing).toBe(true);
  });

  it("requestCloseWelcome is a no-op when the dialog is closed", () => {
    requestCloseWelcome();
    expect(store.getState().welcomeClosing).toBe(false);
  });

  it("setWelcomeEnabled persists the opt-out", async () => {
    await setWelcomeEnabled(false);
    expect(store.getState().settings.welcomeEnabled).toBe(false);
    expect(invokeMock).toHaveBeenCalled();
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

  it("hard-closes instantly on success, cancelling an in-flight exit", async () => {
    // Mid-exit (scrim clicked, animation still playing): a successful save
    // must finish the whole close immediately — no second exit phase.
    store.set({ managerOpen: true, managerClosing: true, editingId: "c1" });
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
    expect(s.managerClosing).toBe(false);
    expect(s.editingId).toBeNull();
    expect(s.busy).toBe(false);
  });

  it("keeps the manager mounted (exit intact) when the save fails", async () => {
    store.set({ managerOpen: true, managerClosing: true, editingId: "c1" });
    invokeMock.mockRejectedValue(new Error("bad config"));
    let threw = false;
    try {
      await saveConnection({
        id: "c1",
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
    const s = store.getState();
    expect(s.managerOpen).toBe(true);
    expect(s.managerClosing).toBe(true);
    expect(s.editingId).toBe("c1");
    expect(s.busy).toBe(false);
    expect(s.testResults["c1"]).toBe("bad config");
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

// R3.1 (#21): registered server groups — save/delete/assign/batch-connect.
describe("R3.1 server groups (#21)", () => {
  beforeEach(resetStore);

  function group(id: string, name: string): GroupSummary {
    return { id, name, sort_order: 0, member_count: 0, has_credentials: false, created_at: 0, updated_at: 0 };
  }

  function grouped(id: string, name: string, groupId: string | null): ConnectionSummary {
    return { ...summary(id, name), group_id: groupId };
  }

  it("saveGroup persists and refreshes the group list", async () => {
    invokeMock.mockImplementation(async (cmd: string, args?: { request?: { id?: string | null; name?: string } }) => {
      if (cmd === "groups_save") {
        expect(args?.request).toEqual({ id: null, name: "Prod" });
        return group("g1", "Prod");
      }
      if (cmd === "groups_list") return [group("g1", "Prod")];
      throw new Error(`unexpected command: ${cmd}`);
    });

    const saved = await saveGroup({ id: null, name: "Prod" });

    expect(saved.id).toBe("g1");
    expect(store.getState().groups.map((g) => g.id)).toEqual(["g1"]);
  });

  it("deleteGroup reloads both lists so members land ungrouped", async () => {
    store.set({ connections: [grouped("c1", "A", "g1")], groups: [group("g1", "Prod")] });
    invokeMock.mockImplementation(async (cmd: string, args?: { id?: string }) => {
      if (cmd === "groups_delete") {
        expect(args).toEqual({ id: "g1" });
        return undefined;
      }
      if (cmd === "connections_list") return [grouped("c1", "A", null)];
      if (cmd === "groups_list") return [];
      throw new Error(`unexpected command: ${cmd}`);
    });

    await deleteGroup("g1");

    const s = store.getState();
    expect(s.groups).toEqual([]);
    expect(s.connections[0].group_id).toBeNull();
  });

  it("assignConnection is a no-op when the member already sits in the target group", async () => {
    store.set({ connections: [grouped("c1", "A", "g1")], groups: [group("g1", "Prod")] });
    invokeMock.mockImplementation(async (cmd: string) => {
      throw new Error(`unexpected command: ${cmd}`);
    });

    await assignConnection("c1", "g1");

    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("assignConnection moves optimistically, then reloads connections and groups", async () => {
    store.set({ connections: [grouped("c1", "A", null)], groups: [group("g1", "Prod")] });
    invokeMock.mockImplementation(
      async (cmd: string, args?: { connectionId?: string; groupId?: string | null }) => {
        if (cmd === "groups_assign") {
          expect(args).toEqual({ connectionId: "c1", groupId: "g1" });
          return undefined;
        }
        if (cmd === "connections_list") return [grouped("c1", "A", "g1")];
        if (cmd === "groups_list") return [group("g1", "Prod")];
        throw new Error(`unexpected command: ${cmd}`);
      },
    );

    await assignConnection("c1", "g1");

    expect(store.getState().connections[0].group_id).toBe("g1");
  });

  it("assignConnection reverts the optimistic move on failure", async () => {
    store.set({ connections: [grouped("c1", "A", null)], groups: [group("g1", "Prod")] });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "groups_assign") throw new Error("boom");
      throw new Error(`unexpected command: ${cmd}`);
    });

    await expect(assignConnection("c1", "g1")).rejects.toThrow("boom");
    expect(store.getState().connections[0].group_id).toBeNull();
  });

  it("batchConnectGroup folds outcomes into testResults (ok → ConnectTest, failure → error text)", async () => {
    store.set({ connections: [grouped("c1", "A", "g1"), grouped("c2", "B", "g1")] });
    invokeMock.mockImplementation(async (cmd: string, args?: { groupId?: string }) => {
      if (cmd === "groups_connect") {
        expect(args).toEqual({ groupId: "g1" });
        return [
          { connection_id: "c1", name: "A", ok: true, server_version: "16.0", latency_ms: 3, error: null },
          { connection_id: "c2", name: "B", ok: false, server_version: null, latency_ms: null, error: "login failed for B" },
        ];
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    await batchConnectGroup("g1");

    const s = store.getState();
    expect(s.testResults["c1"]).toEqual({ server_version: "16.0", latency_ms: 3 });
    expect(s.testResults["c2"]).toBe("login failed for B");
    expect(s.busy).toBe(false);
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

describe("setMotion", () => {
  beforeEach(resetStore);

  it("updates state and persists the full settings document", async () => {
    invokeMock.mockResolvedValue(undefined);
    await setMotion("party");

    expect(store.getState().settings.motion).toBe("party");
    expect(invokeMock).toHaveBeenCalledWith("settings_set", {
      key: "ui.settings",
      value: expect.objectContaining({ motion: "party" }),
    });
  });

  it("keeps the local change when persistence fails (optimistic update)", async () => {
    invokeMock.mockRejectedValue(new Error("boom"));
    await setMotion("off");
    expect(store.getState().settings.motion).toBe("off");
  });

  it("applyTheme forwards the current level to the engine", async () => {
    store.set({ settings: { ...store.getState().settings, motion: "extra" } });
    applyTheme(store.getState());

    const { applyMotion } = await import("../theme/engine");
    expect(applyMotion).toHaveBeenCalledWith("extra");
  });
});

// ---------------------------------------------------------------------------
// Overlay lifecycle (two-phase store-driven closing)
// ---------------------------------------------------------------------------

describe("overlay open/close lifecycle", () => {
  beforeEach(resetStore);

  const overlays = [
    {
      name: "manager",
      open: openManager,
      requestClose: requestCloseManager,
      close: closeManager,
      openFlag: "managerOpen",
      closingFlag: "managerClosing",
    },
    {
      name: "palette",
      open: openPalette,
      requestClose: requestClosePalette,
      close: closePalette,
      openFlag: "paletteOpen",
      closingFlag: "paletteClosing",
    },
    {
      name: "settings",
      open: openSettings,
      requestClose: requestCloseSettings,
      close: closeSettings,
      openFlag: "settingsOpen",
      closingFlag: "settingsClosing",
    },
  ] as const;

  for (const ov of overlays) {
    it(`${ov.name}: open sets the open flag and clears any closing flag`, () => {
      // Reopen during an in-flight exit cancels the exit instead of the
      // fresh instance closing.
      store.set({ [ov.openFlag]: true, [ov.closingFlag]: true });
      ov.open();
      const s = store.getState();
      expect(s[ov.openFlag]).toBe(true);
      expect(s[ov.closingFlag]).toBe(false);
    });

    it(`${ov.name}: requestClose is a no-op while closed`, () => {
      ov.requestClose();
      expect(store.getState()[ov.closingFlag]).toBe(false);
    });

    it(`${ov.name}: requestClose starts the exit phase without unmounting`, () => {
      ov.open();
      ov.requestClose();
      const s = store.getState();
      expect(s[ov.openFlag]).toBe(true); // still mounted, playing its exit
      expect(s[ov.closingFlag]).toBe(true);
    });

    it(`${ov.name}: requestClose is idempotent while already closing`, () => {
      ov.open();
      ov.requestClose();
      ov.requestClose();
      ov.requestClose();
      const s = store.getState();
      expect(s[ov.openFlag]).toBe(true);
      expect(s[ov.closingFlag]).toBe(true);
    });

    it(`${ov.name}: close finishes the phase completely`, () => {
      ov.open();
      ov.requestClose();
      ov.close();
      const s = store.getState();
      expect(s[ov.openFlag]).toBe(false);
      expect(s[ov.closingFlag]).toBe(false);
    });

    it(`${ov.name}: close on a never-opened overlay stays closed`, () => {
      ov.close();
      const s = store.getState();
      expect(s[ov.openFlag]).toBe(false);
      expect(s[ov.closingFlag]).toBe(false);
    });
  }
});

describe("manager editing id", () => {
  beforeEach(resetStore);

  it("openManager(null) opens the new-connection form", () => {
    openManager(null);
    expect(store.getState().managerOpen).toBe(true);
    expect(store.getState().editingId).toBeNull();
  });

  it("openManager(id) opens the edit form for that connection", () => {
    openManager("c1");
    expect(store.getState().managerOpen).toBe(true);
    expect(store.getState().editingId).toBe("c1");
  });

  it("closeManager clears the editing id", () => {
    openManager("c1");
    closeManager();
    expect(store.getState().editingId).toBeNull();
  });
});

describe("about dialog", () => {
  beforeEach(resetStore);

  it("openAbout / closeAbout toggle aboutOpen (no exit phase in M1)", () => {
    openAbout();
    expect(store.getState().aboutOpen).toBe(true);
    openAbout(); // idempotent
    expect(store.getState().aboutOpen).toBe(true);
    closeAbout();
    expect(store.getState().aboutOpen).toBe(false);
    closeAbout(); // idempotent
    expect(store.getState().aboutOpen).toBe(false);
  });

  it("about state is independent of the three closing flags", () => {
    store.set({ managerClosing: true, paletteClosing: true, settingsClosing: true });
    openAbout();
    const s = store.getState();
    expect(s.aboutOpen).toBe(true);
    expect(s.managerClosing).toBe(true);
    expect(s.paletteClosing).toBe(true);
    expect(s.settingsClosing).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// setMode
// ---------------------------------------------------------------------------

describe("setMode", () => {
  beforeEach(resetStore);

  it("applies the mode's own density", async () => {
    invokeMock.mockResolvedValue(undefined);
    await setMode("advanced");
    expect(store.getState().settings.mode).toBe("advanced");
    expect(store.getState().settings.density).toBe("comfortable");

    await setMode("minimal");
    expect(store.getState().settings.mode).toBe("minimal");
    expect(store.getState().settings.density).toBe("compact");
  });

  it("an unknown mode id falls back to Minimal's density", async () => {
    invokeMock.mockResolvedValue(undefined);
    await setMode("ghost-mode");
    // The id is stored as-is (custom modes may appear later); the density
    // comes from findMode's Minimal fallback.
    expect(store.getState().settings.mode).toBe("ghost-mode");
    expect(store.getState().settings.density).toBe(BUILTIN_MODES[0].density);
  });

  it("persists the merged settings document", async () => {
    invokeMock.mockResolvedValue(undefined);
    await setMode("normal");
    expect(invokeMock).toHaveBeenCalledWith("settings_set", {
      key: "ui.settings",
      value: expect.objectContaining({ mode: "normal", density: "comfortable" }),
    });
  });
});

// ---------------------------------------------------------------------------
// testConfig (unsaved form test — never touches the connection list)
// ---------------------------------------------------------------------------

describe("testConfig", () => {
  beforeEach(resetStore);

  it("returns the result and clears busy without recording it", async () => {
    invokeMock.mockResolvedValue({ server_version: "MS SQL 2025", latency_ms: 3 });
    const result = await testConfig({
      id: null,
      name: "scratch",
      config: mssqlConfig(),
      password: null,
      color: null,
      note: null,
    });
    expect(result.latency_ms).toBe(3);
    expect(store.getState().busy).toBe(false);
    expect(store.getState().testResults).toEqual({});
    expect(store.getState().connections).toHaveLength(0);
  });

  it("clears busy on failure and rethrows", async () => {
    invokeMock.mockRejectedValue(new Error("refused"));
    let threw = false;
    try {
      await testConfig({
        id: null,
        name: "scratch",
        config: mssqlConfig(),
        password: null,
        color: null,
        note: null,
      });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(store.getState().busy).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// M2: schema browser — sessions, lazy trees, selection, DDL cache
// ---------------------------------------------------------------------------

describe("M2 schema browser — node ids and helpers", () => {
  beforeEach(resetStore);

  it("emptyTreeState returns a fresh, empty TreeState every call", () => {
    const a = emptyTreeState();
    const b = emptyTreeState();
    expect(a).toEqual({ nodes: {}, expanded: {}, loading: {}, errors: {}, search: null, searchLoading: false, searchError: null });
    expect(a).not.toBe(b);
  });

  it("nodeDdlKey joins connection and node id with a NUL separator", () => {
    expect(nodeDdlKey("conn1", "db:db_x")).toBe("conn1\u0000db:db_x");
    // Real ids never contain NUL, so distinct (conn, node) pairs always
    // produce distinct keys — prefix pruning is unambiguous.
    expect(nodeDdlKey("c1", "n1")).not.toBe(nodeDdlKey("c2", "n1"));
    expect(nodeDdlKey("c1", "n1")).not.toBe(nodeDdlKey("c1", "n2"));
  });

  it("selectNode sets the workspace target and clears with null", () => {
    const node = treeNode("table:db_test:dbo:Users", "table", "Users", true);
    selectNode(node);
    expect(store.getState().selectedNode).toBe(node);
    selectNode(null);
    expect(store.getState().selectedNode).toBeNull();
  });
});

describe("M2 bootstrapConnection", () => {
  beforeEach(resetStore);

  it("opens the session once and loads the root, recording success", async () => {
    const roots = [treeNode("db:db_test", "db", "db_test", true)];
    store.set({ connections: [summary("c1", "local")] });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connection_open") return undefined;
      if (cmd === "catalog_browse") return roots;
      throw new Error(`unexpected command ${cmd}`);
    });

    await bootstrapConnection("c1");

    expect(invokeMock).toHaveBeenCalledWith("connection_open", { id: "c1" });
    expect(invokeMock).toHaveBeenCalledWith("catalog_browse", {
      id: "c1",
      parent: "",
      includeSystem: false,
    });
    const s = store.getState();
    expect(s.sessionsOpen["c1"]).toBe(true);
    expect(s.trees["c1"].nodes[""]).toEqual(roots);
    expect(s.trees["c1"].loading[""]).toBe(false);
    expect(s.trees["c1"].errors[""]).toBeNull();
  });

  it("is idempotent: an open session with a cached root triggers no calls", async () => {
    const roots = [treeNode("db:db_test", "db", "db_test", true)];
    seedTree("c1", roots);
    invokeMock.mockResolvedValue(undefined);

    await bootstrapConnection("c1");

    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("re-ensures a missing session but does not refetch a cached root", async () => {
    const roots = [treeNode("db:db_test", "db", "db_test", true)];
    seedTree("c1", roots, { sessionsOpen: {} });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connection_open") return undefined;
      throw new Error(`unexpected command ${cmd}`);
    });

    await bootstrapConnection("c1");

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("connection_open", { id: "c1" });
    expect(store.getState().trees["c1"].nodes[""]).toEqual(roots);
  });

  it("connect failure lands in the root error slot and never throws", async () => {
    store.set({ connections: [summary("c1", "local")] });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connection_open") throw new Error("connect boom");
      throw new Error(`unexpected command ${cmd}`);
    });

    await expect(bootstrapConnection("c1")).resolves.toBeUndefined();

    const s = store.getState();
    expect(s.sessionsOpen["c1"]).toBeUndefined();
    expect(s.trees["c1"].errors[""]).toBe("connect boom");
    expect(s.trees["c1"].nodes[""]).toBeUndefined();
  });
});

describe("M2 reconnectIfLost (#169)", () => {
  beforeEach(resetStore);

  it("alive session: probes it and changes nothing", async () => {
    const roots = [treeNode("db:db_test", "db", "db_test", true)];
    seedTree("c1", roots);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connection_ping") return undefined;
      throw new Error(`unexpected command ${cmd}`);
    });

    await reconnectIfLost();

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("connection_ping", { id: "c1" });
    const s = store.getState();
    expect(s.sessionsOpen["c1"]).toBe(true);
    expect(s.trees["c1"].nodes[""]).toEqual(roots);
  });

  it("dead session: clears the stale state and re-bootstraps", async () => {
    const roots = [treeNode("db:db_test", "db", "db_test", true)];
    seedTree("c1", roots);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connection_ping") throw new Error("connection reset");
      if (cmd === "connection_open") return undefined;
      if (cmd === "catalog_browse") return roots;
      throw new Error(`unexpected command ${cmd}`);
    });

    await reconnectIfLost();

    expect(invokeMock).toHaveBeenCalledWith("connection_open", { id: "c1" });
    const s = store.getState();
    expect(s.sessionsOpen["c1"]).toBe(true);
    expect(s.trees["c1"].nodes[""]).toEqual(roots);
    expect(s.trees["c1"].errors[""]).toBeNull();
  });

  it("no open sessions: no calls at all", async () => {
    store.set({ sessionsOpen: {} });
    invokeMock.mockResolvedValue(undefined);

    await reconnectIfLost();

    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("a stale false flag is not probed", async () => {
    store.set({ sessionsOpen: { c1: false } });
    invokeMock.mockResolvedValue(undefined);

    await reconnectIfLost();

    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("close during the probe wins: the connection is not resurrected", async () => {
    const roots = [treeNode("db:db_test", "db", "db_test", true)];
    seedTree("c1", roots);
    const gate = deferred<void>();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "connection_ping") return gate.promise;
      throw new Error(`unexpected command ${cmd}`);
    });

    const probe = reconnectIfLost();
    await settle();
    // User closes the connection while the probe is still in flight.
    await closeSession("c1");
    gate.resolve();
    await probe;

    // ping + closeSession's own close — but no reopen of any kind.
    expect(
      invokeMock.mock.calls.filter(([cmd]) => cmd === "connection_open"),
    ).toHaveLength(0);
    const s = store.getState();
    expect(s.sessionsOpen["c1"]).toBeUndefined();
    expect(s.trees["c1"]).toBeUndefined();
  });

  it("re-bootstrap failure lands in the root error slot and never throws", async () => {
    const roots = [treeNode("db:db_test", "db", "db_test", true)];
    seedTree("c1", roots);
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connection_ping") throw new Error("connection reset");
      if (cmd === "connection_open") throw new Error("connect boom");
      throw new Error(`unexpected command ${cmd}`);
    });

    await expect(reconnectIfLost()).resolves.toBeUndefined();

    const s = store.getState();
    expect(s.sessionsOpen["c1"]).toBe(false);
    expect(s.trees["c1"].errors[""]).toBe("connect boom");
    expect(s.trees["c1"].nodes[""]).toBeUndefined();
  });

  it("concurrent probes for one connection coalesce into a single ping", async () => {
    const roots = [treeNode("db:db_test", "db", "db_test", true)];
    seedTree("c1", roots);
    const gate = deferred<void>();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "connection_ping") return gate.promise;
      throw new Error(`unexpected command ${cmd}`);
    });

    const first = reconnectIfLost();
    const second = reconnectIfLost();
    await settle();
    expect(
      invokeMock.mock.calls.filter(([cmd]) => cmd === "connection_ping"),
    ).toHaveLength(1);
    gate.resolve();
    await Promise.all([first, second]);
    expect(
      invokeMock.mock.calls.filter(([cmd]) => cmd === "connection_ping"),
    ).toHaveLength(1);
  });

  it("probes every open session and revives only the dead ones", async () => {
    const roots = [treeNode("db:db_test", "db", "db_test", true)];
    store.set({
      connections: [summary("c1", "a"), summary("c2", "b")],
      selectedConnectionId: "c1",
      sessionsOpen: { c1: true, c2: true },
      trees: {
        c1: { nodes: { "": roots }, expanded: {}, loading: {}, errors: {}, search: null, searchLoading: false, searchError: null },
        c2: { nodes: { "": roots }, expanded: {}, loading: {}, errors: {}, search: null, searchLoading: false, searchError: null },
      },
    });
    invokeMock.mockImplementation(async (cmd: string, args: { id?: string }) => {
      if (cmd === "connection_ping") {
        if (args?.id === "c2") throw new Error("connection reset");
        return undefined;
      }
      if (cmd === "connection_open") return undefined;
      if (cmd === "catalog_browse") return roots;
      throw new Error(`unexpected command ${cmd}`);
    });

    await reconnectIfLost();

    expect(
      invokeMock.mock.calls.filter(([cmd]) => cmd === "connection_ping"),
    ).toHaveLength(2);
    expect(
      invokeMock.mock.calls.filter(([cmd]) => cmd === "connection_open"),
    ).toHaveLength(1);
    const s = store.getState();
    expect(s.sessionsOpen["c1"]).toBe(true);
    expect(s.sessionsOpen["c2"]).toBe(true);
    expect(s.trees["c1"].nodes[""]).toEqual(roots);
    expect(s.trees["c2"].nodes[""]).toEqual(roots);
  });
});

describe("M2 selectConnection auto-bootstrap", () => {
  beforeEach(resetStore);

  it("selecting a connection opens its session and loads the root", async () => {
    const roots = [treeNode("db:db_test", "db", "db_test", true)];
    store.set({ connections: [summary("c1", "local"), summary("c2", "other")] });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connection_open") return undefined;
      if (cmd === "catalog_browse") return roots;
      throw new Error(`unexpected command ${cmd}`);
    });

    selectConnection("c1");
    await settle();

    expect(store.getState().selectedConnectionId).toBe("c1");
    expect(store.getState().selectedNode).toBeNull();
    expect(store.getState().sessionsOpen["c1"]).toBe(true);
    expect(store.getState().trees["c1"].nodes[""]).toEqual(roots);
  });

  it("re-selecting the same connection does not refetch", async () => {
    const roots = [treeNode("db:db_test", "db", "db_test", true)];
    store.set({ connections: [summary("c1", "local")] });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connection_open") return undefined;
      if (cmd === "catalog_browse") return roots;
      if (cmd === "favorites_list") return []; // bootstrap fires it once
      throw new Error(`unexpected command ${cmd}`);
    });

    selectConnection("c1");
    await settle();
    const afterFirst = invokeMock.mock.calls.length;

    selectConnection("c1");
    await settle();

    expect(invokeMock.mock.calls.length).toBe(afterFirst);
  });

  it("selecting null clears selection without bootstrapping", () => {
    seedTree("c1", [treeNode("db:db_test", "db", "db_test", true)], {
      selectedNode: treeNode("table:db_test:dbo:Users", "table", "Users", true),
    });
    invokeMock.mockResolvedValue(undefined);

    selectConnection(null);

    expect(store.getState().selectedConnectionId).toBeNull();
    expect(store.getState().selectedNode).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("M2 toggleNode", () => {
  beforeEach(resetStore);

  it("expanding lazily fetches children once and records them", async () => {
    const db = treeNode("db:db_test", "db", "db_test", true);
    seedTree("c1", [db]);
    const children = [treeNode("table:db_test:dbo:Users", "table", "Users", true)];
    invokeMock.mockResolvedValue(children);

    toggleNode("c1", db);

    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(true);
    await settle();
    expect(invokeMock).toHaveBeenCalledWith("catalog_browse", {
      id: "c1",
      parent: "db:db_test",
      includeSystem: false,
    });
    expect(store.getState().trees["c1"].nodes["db:db_test"]).toEqual(children);
    expect(store.getState().trees["c1"].loading["db:db_test"]).toBe(false);
  });

  it("collapse only flips the flag — no fetch, cached children kept", async () => {
    const db = treeNode("db:db_test", "db", "db_test", true);
    seedTree(
      "c1",
      [db],
      {},
      {
        expanded: { "db:db_test": true },
        nodes: { "": [db], "db:db_test": [treeNode("table:t", "table", "Users", true)] },
      },
    );
    invokeMock.mockResolvedValue([]);

    toggleNode("c1", db);

    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(false);
    expect(store.getState().trees["c1"].nodes["db:db_test"]).toHaveLength(1);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("re-expanding reuses the cache — the second expand fetches nothing", async () => {
    const db = treeNode("db:db_test", "db", "db_test", true);
    seedTree("c1", [db]);
    invokeMock.mockResolvedValue([]);

    toggleNode("c1", db); // expand → fetch
    await settle();
    toggleNode("c1", db); // collapse
    toggleNode("c1", db); // re-expand → cached, no fetch

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(true);
  });

  it("a leaf node is a no-op", () => {
    const leaf = treeNode("procedure:db_test:dbo:usp_x", "procedure", "usp_x", false);
    seedTree("c1", [leaf]);
    invokeMock.mockResolvedValue([]);

    toggleNode("c1", leaf);

    expect(store.getState().trees["c1"].expanded["procedure:db_test:dbo:usp_x"]).toBeUndefined();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("an unknown connection id is a no-op (no crash, no calls)", () => {
    invokeMock.mockResolvedValue([]);
    toggleNode("ghost", treeNode("db:x", "db", "x", true));
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("M2 stale-generation guard", () => {
  beforeEach(resetStore);

  it("an older in-flight load resolving after a newer one is discarded", async () => {
    const db = treeNode("db:db_test", "db", "db_test", true);
    seedTree("c1", [db]);
    const stale = deferred<TreeNode[]>();
    const fresh = deferred<TreeNode[]>();
    invokeMock
      .mockImplementationOnce(() => stale.promise)
      .mockImplementationOnce(() => fresh.promise);

    void refreshNode("c1", "db:db_test"); // gen 1 → stale promise
    void refreshNode("c1", "db:db_test"); // gen 2 → fresh promise
    expect(invokeMock).toHaveBeenCalledTimes(2);

    fresh.resolve([treeNode("table:new", "table", "fresh", true)]);
    await settle();
    stale.resolve([treeNode("table:old", "table", "stale", true)]);
    await settle();

    // The newer generation's result wins; the older one is dropped.
    expect(store.getState().trees["c1"].nodes["db:db_test"]).toEqual([
      treeNode("table:new", "table", "fresh", true),
    ]);
    expect(store.getState().trees["c1"].loading["db:db_test"]).toBe(false);
  });

  it("concurrent loads of DIFFERENT parents on one connection both apply", async () => {
    const a = treeNode("schema:db_test:dbo", "schema", "dbo", true);
    const b = treeNode("schema:db_test:guest", "schema", "guest", true);
    seedTree("c1", [a, b]);
    invokeMock
      .mockImplementationOnce(async () => [treeNode("table:x", "table", "X", true)])
      .mockImplementationOnce(async () => [treeNode("table:y", "table", "Y", true)]);

    await Promise.all([refreshNode("c1", "schema:db_test:dbo"), refreshNode("c1", "schema:db_test:guest")]);

    expect(store.getState().trees["c1"].nodes["schema:db_test:dbo"]).toHaveLength(1);
    expect(store.getState().trees["c1"].nodes["schema:db_test:guest"]).toHaveLength(1);
  });
});

describe("M2 refreshNode", () => {
  beforeEach(resetStore);

  it("replaces the parent's children and keeps expansion state", async () => {
    const db = treeNode("db:db_test", "db", "db_test", true);
    const oldChild = treeNode("table:db_test:dbo:Old", "table", "Old", true);
    const newChild = treeNode("table:db_test:dbo:New", "table", "New", true);
    seedTree(
      "c1",
      [db],
      {},
      {
        expanded: { "db:db_test": true },
        nodes: { "": [db], "db:db_test": [oldChild] },
      },
    );
    invokeMock.mockResolvedValue([newChild]);

    await refreshNode("c1", "db:db_test");

    expect(store.getState().trees["c1"].nodes["db:db_test"]).toEqual([newChild]);
    expect(store.getState().trees["c1"].expanded["db:db_test"]).toBe(true);
    expect(store.getState().trees["c1"].errors["db:db_test"]).toBeNull();
  });

  it("a failed refresh keeps stale children and surfaces the error", async () => {
    const db = treeNode("db:db_test", "db", "db_test", true);
    const oldChild = treeNode("table:db_test:dbo:Old", "table", "Old", true);
    seedTree("c1", [db], {}, { nodes: { "": [db], "db:db_test": [oldChild] } });
    invokeMock.mockRejectedValue(new Error("refresh boom"));

    await refreshNode("c1", "db:db_test");

    expect(store.getState().trees["c1"].nodes["db:db_test"]).toEqual([oldChild]);
    expect(store.getState().trees["c1"].errors["db:db_test"]).toBe("refresh boom");
    expect(store.getState().trees["c1"].loading["db:db_test"]).toBe(false);
  });

  it("with no tree slot for the connection it is a silent no-op", async () => {
    store.set({ connections: [summary("c1", "local")] });
    invokeMock.mockResolvedValue([]);

    await refreshNode("c1", "");

    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("M2 refreshConnection", () => {
  beforeEach(resetStore);

  it("resets the tree, re-ensures a closed session, and reloads the root", async () => {
    const db = treeNode("db:db_test", "db", "db_test", true);
    const freshRoot = [treeNode("db:db_test", "db", "db_test", true)];
    seedTree(
      "c1",
      [db],
      { sessionsOpen: {} },
      {
        expanded: { "db:db_test": true },
        nodes: { "": [db], "db:db_test": [treeNode("table:gone", "table", "Gone", true)] },
      },
    );
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connection_open") return undefined;
      if (cmd === "catalog_browse") return freshRoot;
      throw new Error(`unexpected command ${cmd}`);
    });

    await refreshConnection("c1");

    expect(invokeMock).toHaveBeenCalledWith("connection_open", { id: "c1" });
    const s = store.getState();
    expect(s.sessionsOpen["c1"]).toBe(true);
    expect(s.trees["c1"].nodes[""]).toEqual(freshRoot);
    expect(s.trees["c1"].expanded).toEqual({}); // full reset — no resurrection
    expect(s.trees["c1"].nodes["db:db_test"]).toBeUndefined();
  });

  it("session failure during refresh lands in the root error slot", async () => {
    seedTree("c1", [treeNode("db:db_test", "db", "db_test", true)], { sessionsOpen: {} });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connection_open") throw new Error("connect boom");
      throw new Error(`unexpected command ${cmd}`);
    });

    await refreshConnection("c1");

    expect(store.getState().trees["c1"].errors[""]).toBe("connect boom");
    expect(store.getState().trees["c1"].nodes[""]).toBeUndefined();
    expect(store.getState().sessionsOpen["c1"]).toBeUndefined();
  });
});

describe("M2 closeSession", () => {
  beforeEach(resetStore);

  it("tears down local state and closes the backend session", async () => {
    const db = treeNode("db:db_test", "db", "db_test", true);
    seedTree("c1", [db], {
      selectedConnectionId: "c1",
      selectedNode: treeNode("table:db_test:dbo:Users", "table", "Users", true),
      nodeDdl: { "c1\u0000table:db_test:dbo:Users": "CREATE TABLE ..." },
      nodeDdlLoading: { "c1\u0000table:db_test:dbo:Users": true },
      nodeDdlError: { "c1\u0000table:db_test:dbo:Users": "old error" },
    });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connection_close") return undefined;
      throw new Error(`unexpected command ${cmd}`);
    });

    await closeSession("c1");

    const s = store.getState();
    expect(s.sessionsOpen["c1"]).toBeUndefined();
    expect(s.trees["c1"]).toBeUndefined();
    expect(Object.keys(s.nodeDdl)).toHaveLength(0);
    expect(Object.keys(s.nodeDdlLoading)).toHaveLength(0);
    expect(Object.keys(s.nodeDdlError)).toHaveLength(0);
    expect(s.selectedNode).toBeNull();
    expect(invokeMock).toHaveBeenCalledWith("connection_close", { id: "c1" });
  });

  it("is idempotent: a closed session triggers no backend call", async () => {
    seedTree("c1", [treeNode("db:db_test", "db", "db_test", true)], { sessionsOpen: {} });
    invokeMock.mockResolvedValue(undefined);

    await closeSession("c1");
    await closeSession("c1");

    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("backend failure is tolerated — local state is already cleared", async () => {
    seedTree("c1", [treeNode("db:db_test", "db", "db_test", true)]);
    invokeMock.mockRejectedValue(new Error("close boom"));

    await expect(closeSession("c1")).resolves.toBeUndefined();

    expect(store.getState().trees["c1"]).toBeUndefined();
    expect(store.getState().sessionsOpen["c1"]).toBeUndefined();
  });

  it("kills in-flight loads: a late resolve does not resurrect the tree", async () => {
    const db = treeNode("db:db_test", "db", "db_test", true);
    seedTree("c1", [db]);
    const inflight = deferred<TreeNode[]>();
    invokeMock
      .mockImplementationOnce(() => inflight.promise) // catalog_browse (child load)
      .mockImplementationOnce(async () => undefined); // connection_close

    toggleNode("c1", db); // starts the in-flight child load
    await closeSession("c1");
    inflight.resolve([treeNode("table:late", "table", "Late", true)]);
    await settle();

    // The killed generation must not write anything back.
    expect(store.getState().trees["c1"]).toBeUndefined();
  });

  it("leaves another connection's state untouched", async () => {
    seedTree("c1", [treeNode("db:a", "db", "a", true)], {
      connections: [summary("c1", "a"), summary("c2", "b")],
      sessionsOpen: { c1: true, c2: true },
      trees: {
        c1: { nodes: { "": [] }, expanded: {}, loading: {}, errors: {}, search: null, searchLoading: false, searchError: null },
        c2: { nodes: { "": [] }, expanded: {}, loading: {}, errors: {}, search: null, searchLoading: false, searchError: null },
      },
      nodeDdl: { "c1\u0000n1": "ddl one", "c2\u0000n2": "ddl two" },
    });
    invokeMock.mockResolvedValue(undefined);

    await closeSession("c1");

    const s = store.getState();
    expect(s.trees["c2"]).toBeDefined();
    expect(s.sessionsOpen["c2"]).toBe(true);
    expect(s.nodeDdl["c2\u0000n2"]).toBe("ddl two");
    expect(s.nodeDdl["c1\u0000n1"]).toBeUndefined();
  });
});

describe("M2 deleteConnection teardown", () => {
  beforeEach(resetStore);

  it("removes the connection and all of its session/tree/DDL state", async () => {
    const db = treeNode("db:db_test", "db", "db_test", true);
    seedTree("c1", [db], {
      connections: [summary("c1", "a"), summary("c2", "b")],
      selectedConnectionId: "c1",
      selectedNode: treeNode("table:t", "table", "T", true),
      nodeDdl: { "c1\u0000n1": "ddl one", "c2\u0000n2": "ddl two" },
    });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connections_delete" || cmd === "connection_close") return undefined;
      throw new Error(`unexpected command ${cmd}`);
    });

    await deleteConnection("c1");

    const s = store.getState();
    expect(s.connections.map((c) => c.id)).toEqual(["c2"]);
    expect(s.selectedConnectionId).toBeNull();
    expect(s.selectedNode).toBeNull();
    expect(s.sessionsOpen["c1"]).toBeUndefined();
    expect(s.trees["c1"]).toBeUndefined();
    expect(s.nodeDdl["c1\u0000n1"]).toBeUndefined();
    expect(s.nodeDdl["c2\u0000n2"]).toBe("ddl two");
    expect(invokeMock).toHaveBeenCalledWith("connection_close", { id: "c1" });
  });

  it("killing in-flight loads prevents a late write after delete", async () => {
    const db = treeNode("db:db_test", "db", "db_test", true);
    seedTree("c1", [db], { connections: [summary("c1", "a")] });
    const inflight = deferred<TreeNode[]>();
    invokeMock
      .mockImplementationOnce(() => inflight.promise) // catalog_browse (child load)
      .mockImplementationOnce(async () => undefined) // connections_delete
      .mockImplementationOnce(async () => undefined); // connection_close

    toggleNode("c1", db); // in-flight child load, then delete mid-flight
    await deleteConnection("c1");
    inflight.resolve([treeNode("table:late", "table", "Late", true)]);
    await settle();

    expect(store.getState().trees["c1"]).toBeUndefined();
    expect(store.getState().connections).toHaveLength(0);
  });
});

describe("M2 loadNodeDdl", () => {
  beforeEach(resetStore);

  const node = treeNode("table:db_test:dbo:Users", "table", "Users", true);

  it("returns the cached text without a round trip", async () => {
    seedTree("c1", [node], { nodeDdl: { "c1\u0000table:db_test:dbo:Users": "cached ddl" } });
    invokeMock.mockResolvedValue("fresh ddl");

    await expect(loadNodeDdl("c1", node)).resolves.toBe("cached ddl");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("a concurrent caller gets null while the first fetch is in flight", async () => {
    seedTree("c1", [node]);
    const inflight = deferred<string>();
    invokeMock.mockImplementationOnce(() => inflight.promise);

    const first = loadNodeDdl("c1", node);
    expect(store.getState().nodeDdlLoading["c1\u0000table:db_test:dbo:Users"]).toBe(true);
    await expect(loadNodeDdl("c1", node)).resolves.toBeNull(); // in flight → null

    inflight.resolve("CREATE TABLE dbo.Users (...)");
    await expect(first).resolves.toBe("CREATE TABLE dbo.Users (...)");
    expect(store.getState().nodeDdl["c1\u0000table:db_test:dbo:Users"]).toBe(
      "CREATE TABLE dbo.Users (...)",
    );
    expect(store.getState().nodeDdlLoading["c1\u0000table:db_test:dbo:Users"]).toBeUndefined();
    expect(store.getState().nodeDdlError["c1\u0000table:db_test:dbo:Users"]).toBeNull();
  });

  it("a failure returns null and records the error text", async () => {
    seedTree("c1", [node]);
    invokeMock.mockRejectedValue(new Error("ddl boom"));

    await expect(loadNodeDdl("c1", node)).resolves.toBeNull();

    expect(store.getState().nodeDdlError["c1\u0000table:db_test:dbo:Users"]).toBe("ddl boom");
    expect(store.getState().nodeDdlLoading["c1\u0000table:db_test:dbo:Users"]).toBeUndefined();
  });

  it("a connection deleted mid-flight drops the cached result but still returns the text", async () => {
    seedTree("c1", [node], { connections: [summary("c1", "a")] });
    const inflight = deferred<string>();
    invokeMock
      .mockImplementationOnce(() => inflight.promise) // object_ddl
      .mockImplementationOnce(async () => undefined) // connections_delete
      .mockImplementationOnce(async () => undefined); // connection_close

    const pending = loadNodeDdl("c1", node);
    await deleteConnection("c1");
    inflight.resolve("CREATE TABLE ...");
    await expect(pending).resolves.toBe("CREATE TABLE ...");

    expect(store.getState().nodeDdl["c1\u0000table:db_test:dbo:Users"]).toBeUndefined();
    expect(store.getState().nodeDdlLoading["c1\u0000table:db_test:dbo:Users"]).toBeUndefined();
  });
});

describe("M2 setShowSystemObjects", () => {
  beforeEach(resetStore);

  it("persists the preference optimistically", async () => {
    invokeMock.mockResolvedValue(undefined);

    await setShowSystemObjects(true);

    expect(store.getState().settings.showSystemObjects).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("settings_set", {
      key: "ui.settings",
      value: expect.objectContaining({ showSystemObjects: true }),
    });
  });

  it("keeps the local value even when persistence fails", async () => {
    invokeMock.mockRejectedValue(new Error("save boom"));

    await setShowSystemObjects(true);

    expect(store.getState().settings.showSystemObjects).toBe(true);
  });

  it("the preference is passed through to catalog_browse on refresh", async () => {
    seedTree("c1", [treeNode("db:db_test", "db", "db_test", true)]);
    store.set({ settings: { ...store.getState().settings, showSystemObjects: true } });
    invokeMock.mockResolvedValue([]);

    await refreshConnection("c1");

    expect(invokeMock).toHaveBeenCalledWith("catalog_browse", {
      id: "c1",
      parent: "",
      includeSystem: true,
    });
  });

  it("defaults to includeSystem false on refresh", async () => {
    seedTree("c1", [treeNode("db:db_test", "db", "db_test", true)]);
    invokeMock.mockResolvedValue([]);

    await refreshConnection("c1");

    expect(invokeMock).toHaveBeenCalledWith("catalog_browse", {
      id: "c1",
      parent: "",
      includeSystem: false,
    });
  });
});

describe("M8 history privacy settings", () => {
  beforeEach(resetStore);

  it("setHistoryEnabled persists the UI setting and mirrors the flat backend key", async () => {
    invokeMock.mockResolvedValue(undefined);

    await setHistoryEnabled(false);

    expect(store.getState().settings.historyEnabled).toBe(false);
    expect(invokeMock).toHaveBeenCalledWith("settings_set", {
      key: "ui.settings",
      value: expect.objectContaining({ historyEnabled: false }),
    });
    expect(invokeMock).toHaveBeenCalledWith("settings_set", {
      key: "history.enabled",
      value: false,
    });
  });

  it("a failing mirror does not lose the local setting", async () => {
    invokeMock.mockImplementation(async (_cmd: string, args?: { key?: string }) => {
      if (args?.key === "history.enabled") throw new Error("mirror boom");
      return undefined;
    });

    await setHistoryEnabled(true);

    expect(store.getState().settings.historyEnabled).toBe(true);
  });

  it("setHistoryCap clamps to 1..5000, rounds, and mirrors the flat key", async () => {
    invokeMock.mockResolvedValue(undefined);

    await setHistoryCap(99999);
    expect(store.getState().settings.historyCap).toBe(5000);
    expect(invokeMock).toHaveBeenCalledWith("settings_set", {
      key: "history.cap",
      value: 5000,
    });

    await setHistoryCap(0);
    expect(store.getState().settings.historyCap).toBe(1);

    await setHistoryCap(250.6);
    expect(store.getState().settings.historyCap).toBe(251);
  });

  it("fix #59: setHistoryCap(NaN) keeps the current cap instead of persisting NaN", async () => {
    invokeMock.mockResolvedValue(undefined);
    await setHistoryCap(300);
    expect(store.getState().settings.historyCap).toBe(300);

    await setHistoryCap(NaN);
    expect(store.getState().settings.historyCap).toBe(300);
    // The last mirror call still carries the valid cap, never NaN.
    const mirrors = invokeMock.mock.calls.filter(
      (c) => c[0] === "settings_set" && c[1]?.key === "history.cap",
    );
    expect(mirrors.length).toBeGreaterThan(0);
    expect(mirrors[mirrors.length - 1][1]).toEqual({ key: "history.cap", value: 300 });
  });

  it("a failing cap mirror does not lose the local setting", async () => {
    invokeMock.mockImplementation(async (_cmd: string, args?: { key?: string }) => {
      if (args?.key === "history.cap") throw new Error("mirror boom");
      return undefined;
    });

    await setHistoryCap(120);

    expect(store.getState().settings.historyCap).toBe(120);
  });
});

describe("M4 Stage D setGridIdentityEditing", () => {
  beforeEach(resetStore);

  it("turning on records the node id and persists it", async () => {
    invokeMock.mockResolvedValue(undefined);

    await setGridIdentityEditing("table:db_test:dbo:Users", true);

    expect(store.getState().settings.gridIdentityEditing["table:db_test:dbo:Users"]).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("settings_set", {
      key: "ui.settings",
      value: expect.objectContaining({
        gridIdentityEditing: { "table:db_test:dbo:Users": true },
      }),
    });
  });

  it("turning off stores an explicit false (wins over the app-level default)", async () => {
    invokeMock.mockResolvedValue(undefined);
    await setGridIdentityEditing("table:db_test:dbo:Users", true);
    await setGridIdentityEditing("table:db_test:dbo:Orders", true);

    await setGridIdentityEditing("table:db_test:dbo:Users", false);

    // R1.8: absent would mean "follow settings.grid.defaultIdentityEditing",
    // so the off-flip must persist an explicit false instead.
    expect(store.getState().settings.gridIdentityEditing["table:db_test:dbo:Users"]).toBe(false);
    // The other table keeps its opt-in — toggles are per-table.
    expect(store.getState().settings.gridIdentityEditing["table:db_test:dbo:Orders"]).toBe(true);
  });

  it("turning off an absent node records an explicit false", async () => {
    invokeMock.mockResolvedValue(undefined);

    await setGridIdentityEditing("table:db_test:dbo:Ghost", false);

    expect(store.getState().settings.gridIdentityEditing["table:db_test:dbo:Ghost"]).toBe(false);
  });

  it("keeps the local value even when persistence fails", async () => {
    invokeMock.mockRejectedValue(new Error("save boom"));

    await setGridIdentityEditing("table:db_test:dbo:Users", true);

    expect(store.getState().settings.gridIdentityEditing["table:db_test:dbo:Users"]).toBe(true);
  });

  it("other settings fields survive the toggle untouched", async () => {
    invokeMock.mockResolvedValue(undefined);
    await setShowSystemObjects(true);

    await setGridIdentityEditing("table:db_test:dbo:Users", true);

    expect(store.getState().settings.showSystemObjects).toBe(true);
  });
});

describe("R1.8 defaults setters", () => {
  beforeEach(resetStore);

  it("setWordWrap persists the editor.wordWrap flag", async () => {
    invokeMock.mockResolvedValue(undefined);

    await setWordWrap(false);

    expect(store.getState().settings.editor.wordWrap).toBe(false);
    expect(invokeMock).toHaveBeenCalledWith("settings_set", {
      key: "ui.settings",
      value: expect.objectContaining({
        editor: { wordWrap: false, autoListCompletion: true },
      }),
    });
  });

  it("setAutoListCompletion persists the editor.autoListCompletion flag", async () => {
    invokeMock.mockResolvedValue(undefined);

    await setAutoListCompletion(false);

    expect(store.getState().settings.editor.autoListCompletion).toBe(false);
    expect(store.getState().settings.editor.wordWrap).toBe(true); // sibling untouched
  });

  it("setGridDefaultIdentityEditing persists the grid default", async () => {
    invokeMock.mockResolvedValue(undefined);

    await setGridDefaultIdentityEditing(true);

    expect(store.getState().settings.grid.defaultIdentityEditing).toBe(true);
    // The per-table record is untouched — defaults are global only.
    expect(store.getState().settings.gridIdentityEditing).toEqual({});
  });

  it("setResultsDefaultOutputMode persists the results default", async () => {
    invokeMock.mockResolvedValue(undefined);

    await setResultsDefaultOutputMode("text");

    expect(store.getState().settings.results.defaultOutputMode).toBe("text");
  });

  it("toggles keep the local value even when persistence fails", async () => {
    invokeMock.mockRejectedValue(new Error("save boom"));

    await setWordWrap(false);
    await setAutoListCompletion(false);
    await setGridDefaultIdentityEditing(true);
    await setResultsDefaultOutputMode("file");

    const s = store.getState().settings;
    expect(s.editor.wordWrap).toBe(false);
    expect(s.editor.autoListCompletion).toBe(false);
    expect(s.grid.defaultIdentityEditing).toBe(true);
    expect(s.results.defaultOutputMode).toBe("file");
  });
});

describe("R3.3 search & favorites", () => {
  beforeEach(resetStore);

  const db = treeNode("db:db_test", "db", "db_test", true);
  const schema = treeNode("schema:db_test:dbo", "schema", "dbo", true);
  const table = treeNode("table:db_test:dbo:Users", "table", "Users", true, {
    qualified_name: "dbo.Users",
  });

  function fav(id: string, nodeId: string, label = "Users", kind = "table"): FavoriteEntry {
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

  it("runSearch trims the pattern and stores the results", async () => {
    seedTree("c1", [db]);
    invokeMock.mockResolvedValue([table]);

    await runSearch("c1", "  Users  ");

    expect(invokeMock).toHaveBeenCalledWith("catalog_search", {
      id: "c1",
      pattern: "Users",
      includeSystem: false,
    });
    const tree = store.getState().trees["c1"];
    expect(tree?.search).toEqual({ query: "Users", results: [table] });
    expect(tree?.searchLoading).toBe(false);
    expect(tree?.searchError).toBeNull();
  });

  it("a blank pattern clears an active search without a round trip", async () => {
    seedTree("c1", [db], {}, { search: { query: "old", results: [table] } });

    await runSearch("c1", "   ");

    expect(invokeMock).not.toHaveBeenCalled();
    const tree = store.getState().trees["c1"];
    expect(tree?.search).toBeNull();
    expect(tree?.searchLoading).toBe(false);
    expect(tree?.searchError).toBeNull();
  });

  it("a stale search result is discarded when a newer search starts", async () => {
    seedTree("c1", [db]);
    const first = deferred<TreeNode[]>();
    invokeMock
      .mockImplementationOnce(() => first.promise) // first search
      .mockResolvedValue([table]); // second search

    const p1 = runSearch("c1", "old");
    const p2 = runSearch("c1", "new");
    first.resolve([db]); // the stale result lands last
    await Promise.all([p1, p2]);

    const tree = store.getState().trees["c1"];
    expect(tree?.search?.query).toBe("new");
    expect(tree?.search?.results).toEqual([table]);
    expect(tree?.searchLoading).toBe(false);
  });

  it("clearing a search while one is in flight discards the late results (#82)", async () => {
    seedTree("c1", [db]);
    const first = deferred<TreeNode[]>();
    invokeMock.mockImplementationOnce(() => first.promise);

    const p = runSearch("c1", "Atten");
    clearSearch("c1"); // user clears before results land
    first.resolve([table]); // stale result arrives after the clear
    await p;

    const tree = store.getState().trees["c1"];
    expect(tree?.search).toBeNull();
    expect(tree?.searchLoading).toBe(false);
  });

  it("a search failure records the error text", async () => {
    seedTree("c1", [db]);
    invokeMock.mockRejectedValue(new Error("search boom"));

    await runSearch("c1", "Users");

    const tree = store.getState().trees["c1"];
    expect(tree?.searchError).toBe("search boom");
    expect(tree?.searchLoading).toBe(false);
    expect(tree?.search).toEqual({ query: "Users", results: [] });
  });

  it("clearSearch drops the results but keeps cached children", () => {
    seedTree("c1", [db], {}, {
      search: { query: "Users", results: [table] },
      expanded: { "db:db_test": true },
    });

    clearSearch("c1");

    const tree = store.getState().trees["c1"];
    expect(tree?.search).toBeNull();
    expect(tree?.searchLoading).toBe(false);
    expect(tree?.searchError).toBeNull();
    expect(tree?.nodes[""]).toEqual([db]);
    expect(tree?.expanded["db:db_test"]).toBe(true);
  });

  it("bootstrap loads favorites exactly once per connection", async () => {
    store.set({ connections: [summary("c1", "a")], selectedConnectionId: "c1" });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connection_open") return undefined;
      if (cmd === "favorites_list") return [];
      if (cmd === "catalog_browse") return [db];
      throw new Error(`unexpected command ${cmd}`);
    });

    await bootstrapConnection("c1");
    await settle(); // the fire-and-forget favorites load resolves
    await bootstrapConnection("c1"); // re-bootstrap must not refetch
    await settle();

    const favCalls = invokeMock.mock.calls.filter((call) => call[0] === "favorites_list");
    expect(favCalls).toHaveLength(1);
    expect(store.getState().favorites["c1"]).toEqual([]);
  });

  it("toggleFavorite saves a new pin with its ancestor chain", async () => {
    seedTree("c1", [db]);
    invokeMock.mockResolvedValue(fav("f1", table.id));

    await toggleFavorite("c1", table, [db, schema]);

    expect(invokeMock).toHaveBeenCalledWith("favorites_save", {
      request: {
        id: null,
        connection_id: "c1",
        node_id: table.id,
        label: "Users",
        kind: "table",
        meta: { ancestors: [db, schema] },
      },
    });
    expect(store.getState().favorites["c1"]).toEqual([fav("f1", table.id)]);
  });

  it("toggleFavorite without ancestors stores null meta", async () => {
    seedTree("c1", [db]);
    invokeMock.mockResolvedValue(fav("f1", table.id));

    await toggleFavorite("c1", table);

    expect(invokeMock).toHaveBeenCalledWith("favorites_save", {
      request: expect.objectContaining({ meta: null }),
    });
  });

  it("toggleFavorite removes an existing pin", async () => {
    seedTree("c1", [db], { favorites: { c1: [fav("f1", table.id)] } });

    await toggleFavorite("c1", table);

    expect(invokeMock).toHaveBeenCalledWith("favorites_delete", { id: "f1" });
    expect(store.getState().favorites["c1"]).toEqual([]);
  });

  it("a saved pin replaces an existing entry for the same node (no duplicate)", async () => {
    seedTree("c1", [db]);
    invokeMock.mockImplementation(async () => {
      // A concurrent toggle landed the same node while this save was in
      // flight; the post-save upsert must replace it, not append a duplicate.
      store.set({ favorites: { c1: [fav("f1", table.id)] } });
      return fav("f2", table.id);
    });

    await toggleFavorite("c1", table, [db]);

    const list = store.getState().favorites["c1"];
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe("f2");
  });

  it("revealNode loads uncached ancestors, expands them, and selects the node", async () => {
    seedTree("c1", [db]);
    invokeMock.mockImplementation(async (cmd: string, args: { parent: string }) => {
      if (cmd === "catalog_browse" && args.parent === db.id) return [schema];
      if (cmd === "catalog_browse" && args.parent === schema.id) return [table];
      throw new Error(`unexpected command ${cmd}`);
    });

    await revealNode("c1", { ...table, meta: { ancestors: [db, schema] } });

    expect(invokeMock).toHaveBeenCalledWith("catalog_browse", {
      id: "c1",
      parent: db.id,
      includeSystem: false,
    });
    expect(invokeMock).toHaveBeenCalledWith("catalog_browse", {
      id: "c1",
      parent: schema.id,
      includeSystem: false,
    });
    const tree = store.getState().trees["c1"];
    expect(tree?.expanded[db.id]).toBe(true);
    expect(tree?.expanded[schema.id]).toBe(true);
    expect(store.getState().selectedNode?.id).toBe(table.id);
  });

  it("revealNode skips loading cached ancestors", async () => {
    seedTree("c1", [db], {}, {
      nodes: { "": [db], "db:db_test": [schema], "schema:db_test:dbo": [table] },
    });
    invokeMock.mockResolvedValue([]);

    await revealNode("c1", { ...table, meta: { ancestors: [db, schema] } });

    expect(invokeMock).not.toHaveBeenCalled();
    const tree = store.getState().trees["c1"];
    expect(tree?.expanded[db.id]).toBe(true);
    expect(tree?.expanded[schema.id]).toBe(true);
    expect(store.getState().selectedNode?.id).toBe(table.id);
  });

  it("a node without ancestors is only selected", async () => {
    seedTree("c1", [db]);
    invokeMock.mockResolvedValue([]);

    await revealNode("c1", table);

    expect(invokeMock).not.toHaveBeenCalled();
    expect(store.getState().selectedNode?.id).toBe(table.id);
  });
});
