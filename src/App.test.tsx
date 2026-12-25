// @vitest-environment jsdom
/**
 * App root contract (src/App.tsx): global keyboard shortcuts — Ctrl/Cmd+K and
 * Ctrl/Cmd+P open the command palette, Ctrl/Cmd+N opens the connection manager
 * for a NEW connection, Escape asks every open overlay to close through its
 * store-driven exit phase (About has no exit phase in M1 and closes at once).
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
      case "settings_get":
        return null; // mergeSettings(null) → defaults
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

  it("Escape closes every open overlay through its exit phase; About closes at once", async () => {
    render(<App />);
    await flush();
    act(() => {
      store.set({ paletteOpen: true, managerOpen: true, settingsOpen: true, aboutOpen: true });
    });

    fireEvent.keyDown(window, { key: "Escape" });

    const s = store.getState();
    // Exit phase: open stays true so the element plays its exit animation.
    expect(s.paletteClosing).toBe(true);
    expect(s.managerClosing).toBe(true);
    expect(s.settingsClosing).toBe(true);
    // About has no exit phase (M1) — it closes immediately.
    expect(s.aboutOpen).toBe(false);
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

  it("Ctrl+W with no editor registered is a harmless no-op", async () => {
    resetWorkspace();
    render(<App />);
    await flush();
    const tab = newTab("c1");
    act(() => {
      workspace.set({ activeByConnection: { c1: tab.id } });
    });

    expect(() => fireEvent.keyDown(window, { key: "W", ctrlKey: true })).not.toThrow();
    expect(workspace.getState().tabs[tab.id]).toBeDefined();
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

  it("Ctrl+S with no editor registered is a harmless no-op", async () => {
    resetWorkspace();
    render(<App />);
    await flush();
    const tab = newTab("c1");
    act(() => {
      workspace.set({ activeByConnection: { c1: tab.id } });
    });

    expect(() => fireEvent.keyDown(window, { key: "S", ctrlKey: true })).not.toThrow();
    expect(invokeMock.mock.calls.some((c) => c[0] === "editor_tab_save")).toBe(false);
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
