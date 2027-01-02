// @vitest-environment jsdom
/**
 * App root contract (src/App.tsx): global keyboard shortcuts — Ctrl/Cmd+K and
 * Ctrl/Cmd+P open the command palette, Ctrl/Cmd+N opens the connection manager
 * for a NEW connection, Escape closes ONLY the topmost overlay (audit #101):
 * stacking is the AppShell DOM order — Import > About > Settings > Palette >
 * Manager — skipping overlays already in their exit phase (About has no exit
 * phase in M1 and closes at once).
 * The boot splash renders until loadAll settles; shortcut wiring is active
 * from the first render regardless of boot state.
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

const listenMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/event", () => ({
  listen: (...a: unknown[]) => listenMock(...a),
}));

// GUI fix #16: observe the Ctrl+R reload without touching the other window
// helpers AppShell/MenuBar import from the same module.
const reloadMock = vi.hoisted(() => vi.fn());
vi.mock("./util/window", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./util/window")>();
  return { ...actual, reloadWebview: reloadMock };
});

// jsdom has no window.matchMedia — the real engine would throw at boot.
vi.mock("./theme/engine", () => ({
  DEFAULT_FONTS: { ui: "system-ui", editor: "monospace", editorSize: 13, lineHeight: 1.5 },
  applyTokens: vi.fn(),
  applyDensity: vi.fn(),
  applyFonts: vi.fn(),
  applyMotion: vi.fn(),
  systemPrefersDark: () => true,
  watchSystemDark: () => () => undefined,
  currentVariant: (pref: string) => (pref === "light" ? "light" : "dark"),
}));

import App from "./App";
import { store } from "./state/store";
import type { ConnectionSummary } from "./api";
import { DEFAULT_SETTINGS } from "./state/settings";
import { newTab, resetWorkspace, workspace } from "./editor/workspace";
import { resetActiveEditor, setActiveEditor } from "./editor/activeEditor";
import type { editor } from "monaco-editor";

/** Seed every AppState field so tests never inherit each other's state. */
function resetStore(): void {
  store.set({
    loaded: false, // boot phase; loadAll flips it in the flush below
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
    // loadAll (booted by App's effect) opens the welcome dialog by default —
    // reset it or the modal guard swallows every Ctrl+W/S chord.
    welcomeOpen: false,
    welcomeClosing: false,
    panelPickerOpen: false,
    managerClosing: false,
    paletteClosing: false,
    settingsClosing: false,
    importOpen: false,
    importClosing: false,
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

beforeEach(() => {
  invokeMock.mockReset();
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
        // Opt the welcome dialog out: it is the startup-only overlay, and
        // its modal guard would swallow every Ctrl+W/S chord in the tests
        // that never expect it (loadAll opens it by default otherwise).
        return { welcomeEnabled: false };
      default:
        return null;
    }
  });
  listenMock.mockReset();
  listenMock.mockResolvedValue(vi.fn());
  resetActiveEditor();
  resetStore();
});

afterEach(cleanup);

/** Flush microtasks/timers inside act() so boot and effects settle. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

/** Minimal ConnectionSummary for store-seeding tests. */
function conn(id: string) {
  return {
    id,
    name: `conn-${id}`,
    engine: "mssql",
    host: null,
    port: null,
    database: null,
    user: null,
    auth_mode: "password",
    tls: false,
    color: null,
    note: null,
    has_password: true,
    group_id: null,
    created_at: 0,
    updated_at: 0,
    config: {} as ConnectionSummary["config"],
  };
}

describe("global keyboard shortcuts", () => {
  it("Ctrl+K opens the palette (fresh open clears any exit phase)", async () => {
    render(<App />);
    await flush();
    act(() => {
      store.set({ paletteClosing: true }); // a stale exit must not stick
    });

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });

    expect(store.getState().paletteOpen).toBe(true);
    expect(store.getState().paletteClosing).toBe(false);
  });

  it("Ctrl+P opens the palette too (M3 Stage F global binding)", async () => {
    render(<App />);
    await flush();

    fireEvent.keyDown(window, { key: "p", ctrlKey: true });

    expect(store.getState().paletteOpen).toBe(true);
  });

  it("meta+K works (macOS keyboards route through metaKey)", async () => {
    render(<App />);
    await flush();

    fireEvent.keyDown(window, { key: "k", metaKey: true });

    expect(store.getState().paletteOpen).toBe(true);
  });

  it("the shortcut is case-insensitive (uppercase K still opens)", async () => {
    render(<App />);
    await flush();

    fireEvent.keyDown(window, { key: "K", ctrlKey: true });

    expect(store.getState().paletteOpen).toBe(true);
  });

  it("Ctrl+N opens the manager for a NEW connection (editingId stays null)", async () => {
    render(<App />);
    await flush();

    fireEvent.keyDown(window, { key: "n", ctrlKey: true });

    expect(store.getState().managerOpen).toBe(true);
    expect(store.getState().editingId).toBeNull();
  });

  it("Ctrl+R reloads the webview (GUI fix #16: View > Reload's advertised key)", async () => {
    render(<App />);
    await flush();
    reloadMock.mockClear();

    fireEvent.keyDown(window, { key: "r", ctrlKey: true });

    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it("Ctrl+, opens Preferences (GUI fix #17: Edit menu's advertised key)", async () => {
    render(<App />);
    await flush();

    fireEvent.keyDown(window, { key: ",", ctrlKey: true });

    expect(store.getState().settingsOpen).toBe(true);
    expect(store.getState().settingsClosing).toBe(false);
  });

  it("Ctrl+Shift+R is NOT reload (only the plain combo is bound)", async () => {
    render(<App />);
    await flush();
    reloadMock.mockClear();

    fireEvent.keyDown(window, { key: "R", ctrlKey: true, shiftKey: true });

    expect(reloadMock).not.toHaveBeenCalled();
  });

  it("Escape closes ONLY the topmost overlay — About outranks Settings/Palette/Manager (audit #101)", async () => {
    render(<App />);
    await flush();
    act(() => {
      store.set({ paletteOpen: true, managerOpen: true, settingsOpen: true, aboutOpen: true });
    });

    fireEvent.keyDown(window, { key: "Escape" });

    const s = store.getState();
    // About is topmost (import closed): no exit phase — closes immediately.
    expect(s.aboutOpen).toBe(false);
    // Everything below stays fully open — no exit phases started.
    expect(s.paletteClosing).toBe(false);
    expect(s.managerClosing).toBe(false);
    expect(s.settingsClosing).toBe(false);

    // Repeated Escape unwinds one level at a time: settings, palette, manager.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(store.getState().settingsClosing).toBe(true);
    expect(store.getState().paletteClosing).toBe(false);
    expect(store.getState().managerClosing).toBe(false);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(store.getState().paletteClosing).toBe(true);
    expect(store.getState().managerClosing).toBe(false);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(store.getState().managerClosing).toBe(true);
  });

  it("the panel picker outranks everything — Escape closes it first", async () => {
    render(<App />);
    await flush();
    act(() => {
      store.set({ panelPickerOpen: true, aboutOpen: true, settingsOpen: true });
    });

    fireEvent.keyDown(window, { key: "Escape" });

    const s = store.getState();
    // The picker is the visually topmost overlay (rendered last): no exit
    // phase — it closes immediately, everything below stays untouched.
    expect(s.panelPickerOpen).toBe(false);
    expect(s.aboutOpen).toBe(true);
    expect(s.settingsClosing).toBe(false);
  });

  it("the import wizard outranks everything — Escape closes it first (audit #101)", async () => {
    render(<App />);
    await flush();
    act(() => {
      store.set({
        connections: [conn("conn1")],
        selectedConnectionId: "conn1",
        importOpen: true,
        aboutOpen: true,
      });
    });

    fireEvent.keyDown(window, { key: "Escape" });
    expect(store.getState().importClosing).toBe(true);
    expect(store.getState().aboutOpen).toBe(true); // untouched underneath

    // The exiting wizard no longer blocks: the next Escape unwinds About.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(store.getState().aboutOpen).toBe(false);
    expect(store.getState().importClosing).toBe(true); // stays as-is
  });

  it("importOpen without a selected connection is not mounted — Escape skips it", async () => {
    render(<App />);
    await flush();
    act(() => {
      store.set({ importOpen: true, aboutOpen: true, selectedConnectionId: null });
    });

    fireEvent.keyDown(window, { key: "Escape" });
    expect(store.getState().aboutOpen).toBe(false);
    expect(store.getState().importClosing).toBe(false); // the wizard never rendered
  });

  it("an overlay already exiting is skipped — Escape reaches the next one down", async () => {
    render(<App />);
    await flush();
    act(() => {
      store.set({ paletteOpen: true, paletteClosing: true, managerOpen: true });
    });

    fireEvent.keyDown(window, { key: "Escape" });
    expect(store.getState().managerClosing).toBe(true);
    expect(store.getState().paletteClosing).toBe(true); // untouched, still exiting
  });

  it("Escape with nothing open is a harmless no-op", async () => {
    render(<App />);
    await flush();

    fireEvent.keyDown(window, { key: "Escape" });

    const s = store.getState();
    expect(s.paletteOpen).toBe(false);
    expect(s.managerOpen).toBe(false);
    expect(s.settingsOpen).toBe(false);
    expect(s.aboutOpen).toBe(false);
  });

  // Audit #150: NodeDetail covers the whole workspace — Escape dismisses it.

  it("Escape dismisses the node detail pane when no overlay is open (#150)", async () => {
    render(<App />);
    await flush();
    act(() => {
      store.set({
        selectedNode: { id: "table:db:dbo:T", kind: "table", label: "T", has_children: false, meta: {} },
      });
    });

    fireEvent.keyDown(window, { key: "Escape" });

    expect(store.getState().selectedNode).toBeNull();
  });

  it("an open overlay outranks the node detail — Escape keeps the node (#150)", async () => {
    render(<App />);
    await flush();
    act(() => {
      store.set({
        aboutOpen: true,
        selectedNode: { id: "table:db:dbo:T", kind: "table", label: "T", has_children: false, meta: {} },
      });
    });

    fireEvent.keyDown(window, { key: "Escape" });

    const s = store.getState();
    expect(s.aboutOpen).toBe(false);
    expect(s.selectedNode).not.toBeNull();
  });

  it("unrelated keys leave every overlay untouched", async () => {
    render(<App />);
    await flush();

    fireEvent.keyDown(window, { key: "a", ctrlKey: false });
    fireEvent.keyDown(window, { key: "Enter" });

    const s = store.getState();
    expect(s.paletteOpen).toBe(false);
    expect(s.managerOpen).toBe(false);
  });

  it("Ctrl+Tab cycles the selected connection's editor tabs (GUI fix #39)", async () => {
    resetWorkspace();
    render(<App />);
    await flush();
    const a = newTab("c1");
    const b = newTab("c1");
    act(() => {
      workspace.set({ activeByConnection: { c1: a.id } });
      store.set({ selectedConnectionId: "c1" });
    });

    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    expect(workspace.getState().activeByConnection["c1"]).toBe(b.id);
    // Wraps around at the end.
    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    expect(workspace.getState().activeByConnection["c1"]).toBe(a.id);
    // Ctrl+Shift+Tab walks back.
    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true, shiftKey: true });
    expect(workspace.getState().activeByConnection["c1"]).toBe(b.id);
  });

  it("Ctrl+Tab is a no-op with one tab, no selection, or no tabs", async () => {
    resetWorkspace();
    render(<App />);
    await flush();
    const only = newTab("c1");
    act(() => {
      workspace.set({ activeByConnection: { c1: only.id } });
      store.set({ selectedConnectionId: "c1" });
    });
    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    expect(workspace.getState().activeByConnection["c1"]).toBe(only.id);

    // Two tabs exist but none selected: nothing cycles.
    const x = newTab("c2");
    const y = newTab("c2");
    act(() => {
      workspace.set({ activeByConnection: { c2: x.id } });
      store.set({ selectedConnectionId: null });
    });
    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });
    expect(workspace.getState().activeByConnection["c2"]).toBe(x.id);
    expect(y.id).not.toBe(x.id);
  });

  it("Ctrl+Tab cycles ONLY the focused panel's tabs (Fix H extension)", async () => {
    resetWorkspace();
    render(<App />);
    await flush();
    const a = newTab("c1");
    const b = newTab("c1");
    act(() => {
      workspace.set({
        activeByConnection: { c1: a.id },
        activeByPanel: { p1: a.id, p2: a.id },
      });
      store.set({ selectedConnectionId: "c1" });
    });

    // Focus inside panel p1 — the cycle must advance p1's own selection
    // and leave p2's override untouched.
    const p1 = document.createElement("div");
    p1.className = "nv-panel";
    p1.setAttribute("data-panel-id", "p1");
    p1.tabIndex = 0;
    document.body.appendChild(p1);
    p1.focus();
    fireEvent.keyDown(window, { key: "Tab", ctrlKey: true });

    expect(workspace.getState().activeByPanel["p1"]).toBe(b.id);
    expect(workspace.getState().activeByPanel["p2"]).toBe(a.id);
    // The connection-level mirror still tracks the cycle (external consumers).
    expect(workspace.getState().activeByConnection["c1"]).toBe(b.id);
    p1.remove();
  });

  // Audit #47: Ctrl+W closes the active tab globally (not just in Monaco).
  it("Ctrl+W closes the active clean tab from outside the editor", async () => {
    resetWorkspace();
    render(<App />);
    await flush();
    const tab = newTab("c1");
    act(() => {
      workspace.set({ activeByConnection: { c1: tab.id } });
      setActiveEditor({} as editor.IStandaloneCodeEditor, "c1", tab.id);
    });

    fireEvent.keyDown(window, { key: "w", ctrlKey: true });

    await flush(); // closeTab removes the tab after awaiting the save chain
    expect(workspace.getState().tabs[tab.id]).toBeUndefined();
  });

  it("Ctrl+W on a dirty tab routes through the close-request confirm", async () => {
    resetWorkspace();
    render(<App />);
    await flush();
    const tab = newTab("c1");
    act(() => {
      workspace.set({
        activeByConnection: { c1: tab.id },
        tabs: { ...workspace.getState().tabs, [tab.id]: { ...tab, dirty: true } },
      });
      setActiveEditor({} as editor.IStandaloneCodeEditor, "c1", tab.id);
    });
    const seen: string[] = [];
    const onEv = (e: Event): void => {
      const detail = (e as CustomEvent).detail as { tabId: string } | undefined;
      seen.push(detail?.tabId ?? "");
    };
    window.addEventListener("nv-editor-close-request", onEv);

    fireEvent.keyDown(window, { key: "w", ctrlKey: true });

    window.removeEventListener("nv-editor-close-request", onEv);
    expect(seen).toEqual([tab.id]); // confirm requested, tab NOT closed yet
    expect(workspace.getState().tabs[tab.id]).toBeDefined();
  });

  it("Ctrl+W with no editor registered still closes via the workspace fallback (#104)", async () => {
    resetWorkspace();
    render(<App />);
    await flush();
    const tab = newTab("c1");
    act(() => {
      workspace.set({ activeByConnection: { c1: tab.id } });
    });

    expect(() => fireEvent.keyDown(window, { key: "W", ctrlKey: true })).not.toThrow();
    await flush(); // closeTab deletes after awaiting the save chain
    expect(workspace.getState().tabs[tab.id]).toBeUndefined();
  });

  // Audit #51: Ctrl+S saves the active tab globally (not just in Monaco).
  it("Ctrl+S saves the active tab from outside the editor", async () => {
    // Delegate to the default implementation so boot calls keep working.
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) =>
      cmd === "editor_tab_save" ? { id: "srv-1" } : base(cmd, args),
    );
    resetWorkspace();
    render(<App />);
    await flush();
    const tab = newTab("c1");
    act(() => {
      workspace.set({
        activeByConnection: { c1: tab.id },
        tabs: { ...workspace.getState().tabs, [tab.id]: { ...tab, dirty: true } },
      });
      setActiveEditor({} as editor.IStandaloneCodeEditor, "c1", tab.id);
    });

    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    await flush();

    expect(invokeMock.mock.calls.some((c) => c[0] === "editor_tab_save")).toBe(true);
    expect(workspace.getState().tabs[tab.id]?.dirty).toBe(false);
  });

  it("Ctrl+S with no editor registered still saves via the workspace fallback (#104)", async () => {
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation(async (cmd: string, args?: unknown) =>
      cmd === "editor_tab_save" ? { id: "srv-1" } : base(cmd, args),
    );
    resetWorkspace();
    render(<App />);
    await flush();
    const tab = newTab("c1");
    act(() => {
      workspace.set({
        activeByConnection: { c1: tab.id },
        tabs: { ...workspace.getState().tabs, [tab.id]: { ...tab, dirty: true } },
      });
    });

    expect(() => fireEvent.keyDown(window, { key: "S", ctrlKey: true })).not.toThrow();
    await flush();
    expect(invokeMock.mock.calls.some((c) => c[0] === "editor_tab_save")).toBe(true);
    expect(workspace.getState().tabs[tab.id]?.dirty).toBe(false);
  });

  // Audit #105: the editor-tab chords must not fire behind a modal overlay.
  describe("modal overlays own the keyboard (audit #105)", () => {
    /** Seed a clean active editor tab and return it. */
    async function seedTab(): Promise<ReturnType<typeof newTab>> {
      resetWorkspace();
      render(<App />);
      await flush();
      const tab = newTab("c1");
      act(() => {
        workspace.set({ activeByConnection: { c1: tab.id } });
        setActiveEditor({} as editor.IStandaloneCodeEditor, "c1", tab.id);
      });
      return tab;
    }

    it("Settings open — Ctrl+W leaves the tab behind the dialog alone", async () => {
      const tab = await seedTab();
      act(() => {
        store.set({ settingsOpen: true });
      });

      fireEvent.keyDown(window, { key: "w", ctrlKey: true });
      await flush();

      expect(workspace.getState().tabs[tab.id]).toBeDefined();
    });

    it("Settings open — Ctrl+S does not save the tab behind the dialog", async () => {
      const tab = await seedTab();
      act(() => {
        workspace.set({
          tabs: { ...workspace.getState().tabs, [tab.id]: { ...tab, dirty: true } },
        });
        store.set({ settingsOpen: true });
      });

      fireEvent.keyDown(window, { key: "s", ctrlKey: true });
      await flush();

      expect(invokeMock.mock.calls.some((c) => c[0] === "editor_tab_save")).toBe(false);
      expect(workspace.getState().tabs[tab.id]?.dirty).toBe(true);
    });

    it("Manager open — Ctrl+W is guarded", async () => {
      const tab = await seedTab();
      act(() => {
        store.set({ managerOpen: true });
      });

      fireEvent.keyDown(window, { key: "w", ctrlKey: true });
      await flush();

      expect(workspace.getState().tabs[tab.id]).toBeDefined();
    });

    it("Palette open — Ctrl+W is guarded", async () => {
      const tab = await seedTab();
      act(() => {
        store.set({ paletteOpen: true });
      });

      fireEvent.keyDown(window, { key: "w", ctrlKey: true });
      await flush();

      expect(workspace.getState().tabs[tab.id]).toBeDefined();
    });

    it("About open — Ctrl+S is guarded", async () => {
      const tab = await seedTab();
      act(() => {
        workspace.set({
          tabs: { ...workspace.getState().tabs, [tab.id]: { ...tab, dirty: true } },
        });
        store.set({ aboutOpen: true });
      });

      fireEvent.keyDown(window, { key: "s", ctrlKey: true });
      await flush();

      expect(invokeMock.mock.calls.some((c) => c[0] === "editor_tab_save")).toBe(false);
    });

    it("mounted Import wizard — Ctrl+W is guarded (unmounted one is not)", async () => {
      const tab = await seedTab();
      act(() => {
        store.set({
          connections: [conn("conn1")],
          selectedConnectionId: "conn1",
          importOpen: true,
        });
      });

      fireEvent.keyDown(window, { key: "w", ctrlKey: true });
      await flush();

      expect(workspace.getState().tabs[tab.id]).toBeDefined();

      // Same state minus the selected connection: the wizard never renders,
      // so the chord must fall through and close the tab.
      act(() => {
        store.set({ selectedConnectionId: null });
        workspace.set({ activeByConnection: { c1: tab.id } });
      });
      fireEvent.keyDown(window, { key: "w", ctrlKey: true });
      await flush();
      expect(workspace.getState().tabs[tab.id]).toBeUndefined();
    });

    it("an exiting overlay does NOT guard — the chord reaches the tab", async () => {
      const tab = await seedTab();
      act(() => {
        store.set({ settingsOpen: true, settingsClosing: true });
      });

      fireEvent.keyDown(window, { key: "w", ctrlKey: true });
      await flush();

      expect(workspace.getState().tabs[tab.id]).toBeUndefined();
    });

    it("no overlay — the chord still closes/saves as before", async () => {
      const tab = await seedTab();

      fireEvent.keyDown(window, { key: "w", ctrlKey: true });
      await flush();

      expect(workspace.getState().tabs[tab.id]).toBeUndefined();
    });
  });
});

describe("boot screen", () => {
  it("renders the splash until loadAll settles, then hands over to the shell", async () => {
    const view = render(<App />);
    expect(view.container.querySelector(".nv-boot")).not.toBeNull();

    await flush();

    expect(store.getState().loaded).toBe(true);
    expect(store.getState().loadError).toBeNull();
    expect(view.container.querySelector(".nv-boot")).toBeNull();
  });

  it("a failed boot surfaces the error instead of hanging on the splash", async () => {
    invokeMock.mockImplementation(async () => {
      throw new Error("config db missing");
    });
    render(<App />);
    await flush();

    expect(store.getState().loaded).toBe(true);
    expect(store.getState().loadError).toBe("config db missing");
  });
});

describe("#169 visibility reconnect", () => {
  /** Point `document.visibilityState` at a value and fire the event. */
  function setVisibility(state: string): void {
    Object.defineProperty(document, "visibilityState", {
      value: state,
      configurable: true,
    });
    fireEvent(document, new Event("visibilitychange"));
  }

  it("hidden→visible probes the open sessions; hidden alone does not", async () => {
    render(<App />);
    await flush();
    act(() => {
      store.set({ sessionsOpen: { c1: true } });
    });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connection_ping") return undefined;
      return null;
    });

    setVisibility("hidden");
    await flush();
    expect(
      invokeMock.mock.calls.some((c) => c[0] === "connection_ping"),
    ).toBe(false);

    setVisibility("visible");
    await flush();
    expect(invokeMock).toHaveBeenCalledWith("connection_ping", { id: "c1" });
  });

  it("a dead session is revived through the full chain", async () => {
    render(<App />);
    await flush();
    act(() => {
      store.set({
        sessionsOpen: { c1: true },
        trees: {
          c1: {
            nodes: { "": [] },
            expanded: {},
            loading: {},
            errors: {},
            search: null,
            searchLoading: false,
            searchError: null,
          },
        },
      });
    });
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "connection_ping") throw new Error("connection reset");
      if (cmd === "connection_open") return undefined;
      if (cmd === "catalog_browse") return [];
      return null;
    });

    setVisibility("visible");
    await flush();

    expect(invokeMock).toHaveBeenCalledWith("connection_open", { id: "c1" });
    expect(store.getState().sessionsOpen["c1"]).toBe(true);
    expect(store.getState().trees["c1"].errors[""]).toBeNull();
  });
});
