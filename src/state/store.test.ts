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

import type { ConnectionSummary, MssqlConfig } from "../api";
import { DEFAULT_SETTINGS } from "./settings";
import { BUILTIN_MODES } from "../theme/modes";
import {
  WINDOW_SCOPE,
  applyTheme,
  closeAbout,
  closeManager,
  closePalette,
  closeSettings,
  deleteConnection,
  loadAll,
  openAbout,
  openManager,
  openPalette,
  openSettings,
  requestCloseManager,
  requestClosePalette,
  requestCloseSettings,
  saveConnection,
  saveScheme,
  selectConnection,
  selectSidebarCollapsed,
  setMode,
  setMotion,
  setWindowOverride,
  startSystemWatch,
  store,
  testConfig,
  testConnection,
  toggleSidebarCollapsed,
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
    aboutOpen: false,
    managerClosing: false,
    paletteClosing: false,
    settingsClosing: false,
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
// Sidebar collapse (per-mode override over mode default)
// ---------------------------------------------------------------------------

describe("selectSidebarCollapsed", () => {
  beforeEach(resetStore);

  it("falls through to the mode default when no override exists", () => {
    // Minimal starts collapsed, Normal/Advanced expanded.
    expect(selectSidebarCollapsed(store.getState())).toBe(true);
    store.set({ settings: { ...store.getState().settings, mode: "normal" } });
    expect(selectSidebarCollapsed(store.getState())).toBe(false);
    store.set({ settings: { ...store.getState().settings, mode: "advanced" } });
    expect(selectSidebarCollapsed(store.getState())).toBe(false);
  });

  it("a per-mode override wins over the mode default", () => {
    store.set({
      settings: { ...store.getState().settings, sidebarCollapsed: { minimal: false } },
    });
    expect(selectSidebarCollapsed(store.getState())).toBe(false);

    store.set({
      settings: { ...store.getState().settings, mode: "normal", sidebarCollapsed: { normal: true } },
    });
    expect(selectSidebarCollapsed(store.getState())).toBe(true);
  });

  it("overrides for other modes do not leak into the active mode", () => {
    store.set({
      settings: { ...store.getState().settings, sidebarCollapsed: { normal: true } },
    });
    // Active mode is minimal (default) — its own default (collapsed) applies.
    expect(selectSidebarCollapsed(store.getState())).toBe(true);
  });

  it("an unknown active mode id falls back to Minimal (findMode)", () => {
    store.set({ settings: { ...store.getState().settings, mode: "ghost-mode" } });
    expect(selectSidebarCollapsed(store.getState())).toBe(true);
  });
});

describe("toggleSidebarCollapsed", () => {
  beforeEach(resetStore);

  it("persists a per-mode override and leaves the mode default intact", async () => {
    invokeMock.mockResolvedValue(undefined);
    // Minimal defaults to collapsed (true) -> toggling EXPANDS it, so the
    // override records the negation: false.
    await toggleSidebarCollapsed();

    expect(store.getState().settings.sidebarCollapsed["minimal"]).toBe(false);
    expect(selectSidebarCollapsed(store.getState())).toBe(false);
    // The built-in default object was never mutated.
    expect(BUILTIN_MODES[0].layout.sidebarCollapsed).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("settings_set", {
      key: "ui.settings",
      value: expect.objectContaining({
        sidebarCollapsed: { minimal: false },
      }),
    });
  });

  it("toggling twice returns to the original state", async () => {
    invokeMock.mockResolvedValue(undefined);
    await toggleSidebarCollapsed(); // collapsed -> expanded (override false)
    await toggleSidebarCollapsed(); // expanded -> collapsed (override true)
    expect(store.getState().settings.sidebarCollapsed["minimal"]).toBe(true);
    expect(selectSidebarCollapsed(store.getState())).toBe(true);
  });

  it("writes only the active mode's key", async () => {
    invokeMock.mockResolvedValue(undefined);
    store.set({ settings: { ...store.getState().settings, mode: "advanced" } });
    await toggleSidebarCollapsed();
    expect(store.getState().settings.sidebarCollapsed).toEqual({ advanced: true });
  });

  it("keeps the local change when persistence fails", async () => {
    invokeMock.mockRejectedValue(new Error("disk full"));
    await toggleSidebarCollapsed();
    // persistSettings is optimistic: the override is applied before the
    // backend write and survives a rejection (next save retries).
    expect(store.getState().settings.sidebarCollapsed["minimal"]).toBe(false);
    expect(selectSidebarCollapsed(store.getState())).toBe(false);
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