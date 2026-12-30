// @vitest-environment jsdom
/**
 * AppShell layout contract (src/components/AppShell.tsx). The shell renders
 * the chrome that NEVER hides (menu bar, status bar) and drives the body
 * purely from the active mode's layout flags plus the per-mode sidebar
 * override:
 *
 * - Minimal (default): sidebar collapsed via `data-sidebar-collapsed` on
 *   `.nv-body` and `data-collapsed` on the aside; GUI fix #192 removed the
 *   edge strip — the header collapse icon (and View menu) toggle the state
 *   and persist a per-mode override on click.
 * - Normal/Advanced: sidebar expanded; unknown mode ids fall back to
 *   Minimal; built-in ids win de-duplication over customs.
 * - Custom modes reuse the same structure and may hide the sidebar.
 * - Overlays mount only while their open flag is true; loadError renders a
 *   banner; the workspace click contract clears selection only on the
 *   workspace element itself.
 * - Borderless window: the custom titlebar is the ONLY titlebar — drag
 *   region, brand (opens the palette), caption buttons driving util/window,
 *   live maximize state off resize events.
 *
 * The Tauri command layer is mocked (only `@tauri-apps/api/core` is used by
 * the store). `src/util/window` is mocked too — the titlebar's window
 * controls and maximize state go through it, and MenuBar (rendered inside
 * AppShell) shares the same mock. CommandPalette needs the jsdom
 * scrollIntoView shim (imported for side effect below).
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { act, StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AppShell, { dbOfNode } from "./AppShell";
import { store, type AppState } from "../state/store";
import { DEFAULT_SETTINGS, type UiSettings } from "../state/settings";
import { en as t } from "../i18n/en";
import { BUILTIN_MODES } from "../theme/modes";
import { defaultLayout, serializeLayout } from "../dock/layout";
import type { ConnectionSummary, UiMode } from "../api";
import {
  closeWindow,
  isWindowMaximized,
  minimizeWindow,
  onCloseRequested,
  onWindowResized,
  toggleMaximizeWindow,
} from "../util/window";
import "../test/shims";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("../util/window", () => ({
  closeWindow: vi.fn(),
  isWindowMaximized: vi.fn(async () => false),
  minimizeWindow: vi.fn(),
  onCloseRequested: vi.fn(() => () => {}),
  reloadWebview: vi.fn(),
  toggleMaximizeWindow: vi.fn(),
  onWindowResized: vi.fn(() => () => {}),
  // Fix E (E4): dockStore -> panelWindows now imports this; false keeps the
  // panel-window manager inert in jsdom.
  tauriAvailable: () => false,
}));
// M3: the editor workspace pulls in monaco via a static import chain; the
// ?worker import cannot resolve under vitest, so stub the setup module.
vi.mock("../editor/monaco-setup", () => ({
  configureMonacoWorkers: vi.fn(),
  resetMonacoWorkers: vi.fn(),
}));

/** Seed every AppState field so tests never inherit each other's state. */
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
    ...patch,
  });
}

function makeConnection(id: string, name: string): ConnectionSummary {
  return {
    id,
    name,
    engine: "mssql",
    host: "localhost",
    port: 1433,
    database: "master",
    user: "sa",
    auth_mode: "sql",
    tls: true,
    color: "#e06c75",
    note: "dev box",
    has_password: true,
    created_at: 1_700_000_000,
    updated_at: 1_700_000_000,
    config: {
      engine: "mssql",
      version: 1,
      host: "localhost",
      port: 1433,
      instance: null,
      database: "master",
      auth: { mode: "sql", user: "sa", password: "secret" },
      tls: { encrypt: true, trust_cert: true, ca_file: null },
      transport: { kind: "tcp" },
      query_timeout_secs: null,
      application_name: "Navicator",
    },
  };
}

/** Custom mode wire shape — the layout payload lives under the inner `mode`. */
function customMode(id: string, payload: unknown): UiMode {
  return { id, name: `Custom ${id}`, mode: payload, version: 1, created_at: 0 };
}

function withMode(modeId: string, extra: Partial<UiSettings> = {}): UiSettings {
  return { ...structuredClone(DEFAULT_SETTINGS), mode: modeId, ...extra };
}

beforeEach(() => {
  resetStore();
  // The window mocks persist across tests — reset them every time.
  vi.mocked(isWindowMaximized).mockResolvedValue(false);
  vi.mocked(onWindowResized).mockImplementation(() => () => {});
});

afterEach(() => {
  cleanup();
});

describe("AppShell chrome", () => {
  it("renders the menu bar and status bar unconditionally; welcome lives in a dialog, not a panel", () => {
    const view = render(<AppShell />);
    expect(view.container.querySelector(".nv-menubar")).not.toBeNull();
    expect(view.container.querySelector(".nv-statusbar")).not.toBeNull();
    // The welcome screen left the query-editor panel (it is the startup
    // dialog now); with welcomeOpen false nothing renders in its place.
    expect(view.container.querySelector(".nv-welcome")).toBeNull();
  });

  it("welcomeOpen renders the startup dialog and its X closes it", () => {
    resetStore({ welcomeOpen: true });
    const view = render(<AppShell />);
    const card = view.container.querySelector(".nv-modal-card.welcome-card");
    expect(card).not.toBeNull();
    // Two-phase close: the X starts the exit phase (still mounted), then
    // the fallback timeout (jsdom fires no animationend) finishes it.
    vi.useFakeTimers();
    try {
      fireEvent.click(card!.querySelector(".nv-slide-head .nv-icon-btn")!);
      expect(store.getState().welcomeClosing).toBe(true);
      expect(store.getState().welcomeOpen).toBe(true);
      act(() => {
        vi.advanceTimersByTime(800);
      });
      expect(store.getState().welcomeOpen).toBe(false);
      expect(view.container.querySelector(".nv-modal-card.welcome-card")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("the menu bar and status bar render in EVERY built-in mode", () => {
    for (const modeId of ["minimal", "normal", "advanced"]) {
      resetStore({ settings: withMode(modeId) });
      const view = render(<AppShell />);
      expect(view.container.querySelector(".nv-menubar"), `${modeId}: menubar`).not.toBeNull();
      expect(view.container.querySelector(".nv-statusbar"), `${modeId}: statusbar`).not.toBeNull();
      cleanup();
    }
  });
});

describe("AppShell sidebar collapse", () => {
  it("Minimal (default) renders the collapsed sidebar with NO edge strip (GUI fix #192)", () => {
    const view = render(<AppShell />);
    const body = view.container.querySelector(".nv-body")!;
    expect(body.getAttribute("data-sidebar-collapsed")).toBe("");
    const aside = view.container.querySelector("#nv-connection-list")!;
    expect(aside.getAttribute("data-collapsed")).toBe("");
    // The floating strip is gone; expansion lives in the header icon + View menu.
    expect(view.container.querySelector(".nv-edge-toggle")).toBeNull();
    const header = aside.querySelector(".nv-panel-collapse");
    expect(header).not.toBeNull();
    expect(header!.getAttribute("title")).toBe(t.sidebar.expand);
  });

  it.each(["normal", "advanced"])("the %s mode renders an expanded sidebar", (modeId) => {
    resetStore({ settings: withMode(modeId) });
    const view = render(<AppShell />);
    const body = view.container.querySelector(".nv-body")!;
    expect(body.hasAttribute("data-sidebar-collapsed")).toBe(false);
    const aside = view.container.querySelector("#nv-connection-list")!;
    expect(aside.hasAttribute("data-collapsed")).toBe(false);
    // VS-style: the floating edge toggle is GONE while expanded — collapse
    // lives in the panel header icon instead.
    expect(view.container.querySelector(".nv-edge-toggle")).toBeNull();
    const header = aside.querySelector(".nv-panel-collapse");
    expect(header).not.toBeNull();
    expect(header!.getAttribute("title")).toBe(t.sidebar.collapse);
    expect(header!.getAttribute("aria-label")).toBe(t.sidebar.collapse);
  });

  it("an unknown mode id falls back to Minimal (collapsed)", () => {
    resetStore({ settings: withMode("nope") });
    const view = render(<AppShell />);
    expect(view.container.querySelector(".nv-body")!.getAttribute("data-sidebar-collapsed")).toBe("");
  });

  it("a per-mode override beats the mode default", () => {
    // Normal defaults to expanded; the override collapses it.
    resetStore({ settings: withMode("normal", { sidebarCollapsed: { normal: true } }) });
    const view = render(<AppShell />);
    expect(view.container.querySelector(".nv-body")!.getAttribute("data-sidebar-collapsed")).toBe("");
  });

  it("a custom mode with layout.sidebar false hides the sidebar and the edge toggle", () => {
    resetStore({
      customs: [customMode("cx", { layout: { sidebar: false } })],
      settings: withMode("cx"),
    });
    const view = render(<AppShell />);
    expect(view.container.querySelector(".nv-sidebar")).toBeNull();
    expect(view.container.querySelector(".nv-edge-toggle")).toBeNull();
    // Chrome is unconditional even in custom modes.
    expect(view.container.querySelector(".nv-statusbar")).not.toBeNull();
    expect(view.container.querySelector(".nv-menubar")).not.toBeNull();
  });

  it("built-in ids win de-duplication — a custom 'advanced' cannot hide the sidebar", () => {
    resetStore({
      customs: [customMode("advanced", { layout: { sidebar: false } })],
      settings: withMode("advanced"),
    });
    const view = render(<AppShell />);
    expect(view.container.querySelector(".nv-sidebar")).not.toBeNull();
  });

  // Audit #155: the dock-rebuild effect keys on the MODE ID only. Custom
  // mode layouts re-materialize with fresh identity on every allModes()
  // call, but a same-id payload edit must NOT rebuild the dock.
  it("a same-id custom layout payload edit does not rebuild the dock", () => {
    resetStore({
      customs: [customMode("cx", { layout: { sidebar: false } })],
      settings: withMode("cx"),
    });
    const view = render(<AppShell />);
    expect(view.container.querySelector(".nv-sidebar")).toBeNull();
    act(() => {
      // Same id, new payload (advanced defaults show the sidebar).
      store.set({ customs: [customMode("cx", { layout: {} })] });
    });
    expect(view.container.querySelector(".nv-sidebar")).toBeNull(); // no rebuild
    act(() => {
      store.set({ settings: withMode("normal") });
    });
    expect(view.container.querySelector(".nv-sidebar")).not.toBeNull(); // id switch rebuilds
  });
});

describe("AppShell Stage F: session restore beats mode default", () => {
  it("a persisted session is restored EXACTLY on boot, overriding the mode default", () => {
    // Minimal mode (no inspector by default) + a saved ADVANCED session:
    // boot must rebuild the session, inspector included.
    resetStore({
      settings: withMode("minimal", { dockSession: serializeLayout(defaultLayout("advanced")) }),
    });
    const view = render(<AppShell />);
    expect(view.container.querySelector('[data-panel-id="main:inspector"]')).not.toBeNull();
  });

  it("with no session the mode default builds (minimal has no inspector)", () => {
    resetStore({ settings: withMode("minimal") });
    const view = render(<AppShell />);
    expect(view.container.querySelector('[data-panel-id="main:inspector"]')).toBeNull();
  });

  it("StrictMode double-mount does not clobber the restored session", () => {
    // React StrictMode re-runs effects on mount (dev). The boot must survive
    // the re-run: the session stays restored, NOT rebuilt from the mode.
    resetStore({
      settings: withMode("minimal", { dockSession: serializeLayout(defaultLayout("advanced")) }),
    });
    const view = render(
      <StrictMode>
        <AppShell />
      </StrictMode>,
    );
    expect(view.container.querySelector('[data-panel-id="main:inspector"]')).not.toBeNull();
  });

  it("StrictMode double-mount with no session builds the mode default once", () => {
    resetStore({ settings: withMode("minimal") });
    const view = render(
      <StrictMode>
        <AppShell />
      </StrictMode>,
    );
    expect(view.container.querySelector('[data-panel-id="main:inspector"]')).toBeNull();
  });

  it("StrictMode boot then a mode switch still rebuilds the new arrangement", () => {
    resetStore({ settings: withMode("minimal") });
    const view = render(
      <StrictMode>
        <AppShell />
      </StrictMode>,
    );
    act(() => {
      store.set({ settings: withMode("advanced") });
    });
    expect(view.container.querySelector('[data-panel-id="main:inspector"]')).not.toBeNull();
  });

  it("with no session, advanced mode builds its default (inspector present)", () => {
    resetStore({ settings: withMode("advanced") });
    const view = render(<AppShell />);
    expect(view.container.querySelector('[data-panel-id="main:inspector"]')).not.toBeNull();
  });
});

describe("AppShell sidebar collapse toggles", () => {
  it("the header expand icon in Minimal writes a per-mode override, persists it and flips the UI", async () => {
    const view = render(<AppShell />);
    await act(async () => {
      fireEvent.click(view.container.querySelector("#nv-connection-list .nv-panel-collapse")!);
    });

    // Store: override written for the ACTIVE mode only; mode default untouched.
    expect(store.getState().settings.sidebarCollapsed).toEqual({ minimal: false });
    expect(
      BUILTIN_MODES.find((m) => m.id === "minimal")!.layout.sidebarCollapsed,
    ).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("settings_set", {
      key: "ui.settings",
      value: expect.objectContaining({ mode: "minimal", sidebarCollapsed: { minimal: false } }),
    });

    // DOM flipped: expanded — and the header icon now offers collapse again.
    expect(view.container.querySelector(".nv-body")!.hasAttribute("data-sidebar-collapsed")).toBe(
      false,
    );
    expect(view.container.querySelector("#nv-connection-list")!.hasAttribute("data-collapsed")).toBe(
      false,
    );
    expect(view.container.querySelector(".nv-edge-toggle")).toBeNull();
    const header = view.container.querySelector("#nv-connection-list .nv-panel-collapse");
    expect(header!.getAttribute("title")).toBe(t.sidebar.collapse);
  });

  it("the header collapse icon collapses back (no strip returns — GUI fix #192)", async () => {
    resetStore({ settings: withMode("normal") });
    const view = render(<AppShell />);
    await act(async () => {
      fireEvent.click(view.container.querySelector(".nv-panel-collapse")!);
    });
    expect(store.getState().settings.sidebarCollapsed).toEqual({ normal: true });
    expect(view.container.querySelector(".nv-body")!.hasAttribute("data-sidebar-collapsed")).toBe(
      true,
    );
    // Collapsed: NO strip — the hidden panel's header icon is the only label.
    expect(view.container.querySelector(".nv-edge-toggle")).toBeNull();
    expect(view.container.querySelector("#nv-connection-list .nv-panel-collapse")!.getAttribute("title")).toBe(
      t.sidebar.expand,
    );
  });

  it("clicking in Normal collapses it via the header icon (default is expanded)", async () => {
    resetStore({ settings: withMode("normal") });
    const view = render(<AppShell />);
    await act(async () => {
      fireEvent.click(view.container.querySelector(".nv-panel-collapse")!);
    });
    expect(store.getState().settings.sidebarCollapsed).toEqual({ normal: true });
    expect(view.container.querySelector(".nv-body")!.hasAttribute("data-sidebar-collapsed")).toBe(
      true,
    );
    // The override belongs to the active mode only — no cross-mode leakage.
    expect(Object.keys(store.getState().settings.sidebarCollapsed)).toEqual(["normal"]);
  });

  it("expand via the header icon then collapse again round-trips the same key", async () => {
    const view = render(<AppShell />);
    await act(async () => {
      fireEvent.click(view.container.querySelector("#nv-connection-list .nv-panel-collapse")!);
    });
    expect(store.getState().settings.sidebarCollapsed).toEqual({ minimal: false });
    await act(async () => {
      fireEvent.click(view.container.querySelector(".nv-panel-collapse")!);
    });
    expect(store.getState().settings.sidebarCollapsed).toEqual({ minimal: true });
    expect(view.container.querySelector(".nv-body")!.hasAttribute("data-sidebar-collapsed")).toBe(
      true,
    );
  });
});

describe("AppShell workspace", () => {
  it("lists saved connections and selecting one opens its editor workspace", () => {
    resetStore({
      connections: [makeConnection("c1", "Dev SQL"), makeConnection("c2", "Prod SQL")],
      settings: withMode("normal"),
    });
    const view = render(<AppShell />);
    const rows = view.container.querySelectorAll(".nv-conn-row");
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector(".nv-conn-name")!.textContent).toBe("Dev SQL");
    expect(rows[1].querySelector(".nv-conn-name")!.textContent).toBe("Prod SQL");

    fireEvent.click(rows[0].querySelector(".nv-conn-main")!);
    expect(store.getState().selectedConnectionId).toBe("c1");
    // M3: the connection workspace is now the SQL editor tab pane.
    expect(view.container.querySelector(".nv-editor-workspace")).not.toBeNull();
  });

  it("renders per-connection test feedback (ok and error) in the sidebar", () => {
    resetStore({
      connections: [makeConnection("c1", "A"), makeConnection("c2", "B")],
      settings: withMode("normal"),
      testResults: { c1: { server_version: "SQL Server 2025 (RTM)", latency_ms: 12 }, c2: "boom" },
    });
    const view = render(<AppShell />);
    const rows = view.container.querySelectorAll(".nv-conn-row");
    expect(rows[0].querySelector(".nv-conn-result.ok")!.textContent).toContain("12ms");
    expect(rows[0].querySelector(".nv-conn-result.ok")!.textContent).toContain("SQL Server 2025");
    expect(rows[1].querySelector(".nv-conn-result.err")!.textContent).toContain("boom");
  });

  it("shows the empty hint when there are no connections", () => {
    const view = render(<AppShell />);
    expect(view.container.querySelector(".nv-sidebar-empty")).not.toBeNull();
  });

  it("fix #12: right-clicking a connection row opens the context menu", () => {
    resetStore({
      connections: [makeConnection("c1", "Dev SQL"), makeConnection("c2", "Prod SQL")],
      settings: withMode("normal"),
    });
    const view = render(<AppShell />);
    const rows = view.container.querySelectorAll(".nv-conn-row");

    act(() => {
      fireEvent.contextMenu(rows[1]);
    });
    // Right-click selects the connection, then the menu opens.
    expect(store.getState().selectedConnectionId).toBe("c2");
    const menu = view.container.querySelector(".nv-ctx-menu");
    expect(menu).not.toBeNull();
    const labels = Array.from(menu!.querySelectorAll(".nv-ctx-item")).map((b) => b.textContent);
    expect(labels).toEqual([
      t.connections.connect,
      t.tree.refreshConnection,
      t.connections.test,
      t.connections.edit,
      t.connections.delete,
    ]);

    // Delete arms the inline confirm for that connection.
    act(() => {
      fireEvent.click(menu!.querySelectorAll(".nv-ctx-item")[4]);
    });
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
    expect(rows[1].querySelector(".nv-confirm")).not.toBeNull();
  });

  it("fix #12: backdrop click dismisses the connection context menu", () => {
    resetStore({
      connections: [makeConnection("c1", "Dev SQL")],
      settings: withMode("normal"),
    });
    const view = render(<AppShell />);
    act(() => {
      fireEvent.contextMenu(view.container.querySelectorAll(".nv-conn-row")[0]);
    });
    expect(view.container.querySelector(".nv-ctx-menu")).not.toBeNull();
    act(() => {
      fireEvent.click(view.container.querySelector(".nv-ctx-backdrop") as HTMLElement);
    });
    expect(view.container.querySelector(".nv-ctx-menu")).toBeNull();
  });

  it("clicking empty workspace clears the selection; clicking content does not", () => {
    resetStore({ connections: [makeConnection("c1", "Dev SQL")], selectedConnectionId: "c1" });
    const view = render(<AppShell />);
    expect(view.container.querySelector(".nv-editor-workspace")).not.toBeNull();

    // Clicking inside the workspace content keeps the selection.
    fireEvent.click(view.container.querySelector(".nv-tab-bar")!);
    expect(store.getState().selectedConnectionId).toBe("c1");

    // Clicking the workspace element itself clears it.
    fireEvent.click(view.container.querySelector(".nv-workspace")!);
    expect(store.getState().selectedConnectionId).toBeNull();
    expect(view.container.querySelector(".nv-editor-workspace")).toBeNull();
    expect(view.container.querySelector(".nv-welcome")).toBeNull();
    expect(view.container.querySelector(".nv-dock-hint")).not.toBeNull();
  });

  it("loadError renders the error banner in the workspace", () => {
    resetStore({ loadError: "disk on fire" });
    const view = render(<AppShell />);
    expect(view.container.querySelector(".nv-load-error")!.textContent).toContain("disk on fire");
  });
});

describe("AppShell node-detail workspace (M2)", () => {
  const tableNode = {
    id: "table:db_test:dbo:Users",
    kind: "table",
    label: "Users",
    has_children: true,
    meta: { qualified_name: "dbo.Users" },
  };

  it("a selected tree node replaces the connection detail with its property pane", () => {
    resetStore({
      connections: [makeConnection("c1", "Dev SQL")],
      settings: withMode("normal"),
      selectedConnectionId: "c1",
      selectedNode: tableNode,
    });
    const view = render(<AppShell />);

    const detail = view.container.querySelector(".nv-node-detail");
    expect(detail).not.toBeNull();
    expect(detail!.querySelector("h2")!.textContent).toBe("Users");
    expect(detail!.querySelector(".nv-muted")!.textContent).toContain("Table · Dev SQL");
    // The qualified-name row is wire-driven from the node meta.
    expect(detail!.querySelector(".nv-detail-grid")!.textContent).toContain("dbo.Users");
  });

  it("node detail requires a selected connection too — the guard falls back to the empty dock hint", () => {
    resetStore({
      connections: [makeConnection("c1", "Dev SQL")],
      settings: withMode("normal"),
      selectedConnectionId: null,
      selectedNode: { ...tableNode, meta: {} },
    });
    const view = render(<AppShell />);

    expect(view.container.querySelector(".nv-node-detail")).toBeNull();
    expect(view.container.querySelector(".nv-welcome")).toBeNull();
    expect(view.container.querySelector(".nv-dock-hint")).not.toBeNull();
  });

  it("Advanced mode keeps the query tabs: node detail lives only in the inspector", () => {
    resetStore({
      connections: [makeConnection("c1", "Dev SQL")],
      settings: withMode("advanced"),
      selectedConnectionId: "c1",
      selectedNode: tableNode,
    });
    const view = render(<AppShell />);

    // exactly one property pane — the inspector — and the editor panel
    // keeps its tab strip instead of being covered.
    expect(view.container.querySelectorAll(".nv-node-detail")).toHaveLength(1);
    const editorPanel = view.container.querySelector('.nv-panel[data-panel-id="main:queryEditor"]');
    expect(editorPanel!.querySelector(".nv-editor-workspace")).not.toBeNull();
    expect(editorPanel!.querySelector(".nv-tab-bar")).not.toBeNull();
    expect(editorPanel!.querySelector(".nv-node-detail")).toBeNull();
  });

  it("a layout without an inspector panel falls the editor back to the property pane", () => {
    const adv = defaultLayout("advanced");
    const root = adv.root!;
    if (root.kind !== "split") throw new Error("advanced root must be a split");
    adv.root = { ...root, children: root.children.slice(0, 2), sizes: [0.24, 0.76] };
    delete adv.panels["main:inspector"];
    resetStore({
      connections: [makeConnection("c1", "Dev SQL")],
      settings: withMode("advanced", { dockSession: serializeLayout(adv) }),
      selectedConnectionId: "c1",
      selectedNode: tableNode,
    });
    const view = render(<AppShell />);

    expect(view.container.querySelectorAll(".nv-node-detail")).toHaveLength(1);
    const editorPanel = view.container.querySelector('.nv-panel[data-panel-id="main:queryEditor"]');
    expect(editorPanel!.querySelector(".nv-node-detail")).not.toBeNull();
  });
});

describe("AppShell overlays", () => {
  it("overlays mount only while their open flag is true, and unmount when cleared", () => {
    resetStore({ managerOpen: true, paletteOpen: true, settingsOpen: true, aboutOpen: true });
    const view = render(<AppShell />);
    expect(view.container.querySelector(".nv-modal-card:not(.wide)")).not.toBeNull(); // manager
    expect(view.container.querySelector(".palette-overlay")).not.toBeNull();
    expect(view.container.querySelector(".nv-modal-card.wide")).not.toBeNull(); // settings
    expect(view.container.querySelector(".about-overlay")).not.toBeNull();

    act(() => {
      store.set({ managerOpen: false, paletteOpen: false, settingsOpen: false, aboutOpen: false });
    });
    expect(view.container.querySelector(".nv-modal-card")).toBeNull();
    expect(view.container.querySelector(".palette-overlay")).toBeNull();
    expect(view.container.querySelector(".about-overlay")).toBeNull();
  });

  it("a closing overlay stays mounted until the exit phase finishes", () => {
    resetStore({ aboutOpen: true, managerOpen: true, managerClosing: true });
    const view = render(<AppShell />);
    // managerOpen stays true while closing — the element must NOT unmount.
    expect(view.container.querySelector(".nv-modal-card:not(.wide)")).not.toBeNull();
  });
});

describe("AppShell titlebar (borderless window)", () => {
  it("renders exactly one custom titlebar as the first chrome row, with a drag region", async () => {
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<AppShell />);
    });
    // Regression: the native frame is gone (decorations:false) — this must be
    // the ONLY titlebar and it must precede the menu bar.
    const bars = view.container.querySelectorAll(".nv-titlebar");
    expect(bars).toHaveLength(1);
    // The drag region is a dedicated overlay BEHIND the controls (the official
    // Tauri custom-titlebar pattern), never an attribute on the header: tauri's
    // drag.js drives the native window drag from mousedown over the region.
    expect(bars[0].hasAttribute("data-tauri-drag-region")).toBe(false);
    expect(bars[0].querySelector(".nv-titlebar-drag[data-tauri-drag-region]")).not.toBeNull();
    const app = view.container.querySelector(".nv-app")!;
    expect(app.firstElementChild).toBe(bars[0]);
    expect(view.container.querySelector(".nv-menubar")).not.toBeNull();
  });

  it("the brand opens the command palette", async () => {
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<AppShell />);
    });
    const brand = view.container.querySelector(".nv-brand")!;
    expect(brand.querySelector("svg")).not.toBeNull();
    expect(brand.textContent).toContain("Navicator");
    expect(store.getState().paletteOpen).toBe(false);
    fireEvent.click(brand);
    expect(store.getState().paletteOpen).toBe(true);
  });

  it("caption buttons drive the Tauri window API", async () => {
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<AppShell />);
    });
    await act(async () => {
      fireEvent.click(view.container.querySelector(`button[aria-label="${t.menu.minimize}"]`)!);
      fireEvent.click(view.container.querySelector(`button[aria-label="${t.menu.maximize}"]`)!);
      fireEvent.click(view.container.querySelector(`button[aria-label="${t.menu.closeWindow}"]`)!);
    });
    expect(vi.mocked(minimizeWindow)).toHaveBeenCalled();
    expect(vi.mocked(toggleMaximizeWindow)).toHaveBeenCalled();
    expect(vi.mocked(closeWindow)).toHaveBeenCalled();
  });

  it("the maximize control flips label and icon when the window is maximized", async () => {
    vi.mocked(isWindowMaximized).mockResolvedValue(true);
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<AppShell />);
    });
    const restoreBtn = view.container.querySelector(`button[aria-label="${t.menu.restore}"]`);
    expect(restoreBtn).not.toBeNull();
    expect(view.container.querySelector(`button[aria-label="${t.menu.maximize}"]`)).toBeNull();
    // The restore icon carries two shapes (overlapping windows); the
    // maximize square carries one.
    expect(restoreBtn!.querySelector("svg")!.childElementCount).toBe(2);
  });

  it("unmounting the shell unsubscribes from window resize events", async () => {
    const unsubscribe = vi.fn();
    vi.mocked(onWindowResized).mockImplementation(() => unsubscribe);
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<AppShell />);
    });
    expect(vi.mocked(onWindowResized)).toHaveBeenCalled();
    view.unmount();
    expect(unsubscribe).toHaveBeenCalled();
  });

  it("subscribes the close-flush handler once and detaches on unmount", async () => {
    const off = vi.fn();
    vi.mocked(onCloseRequested).mockImplementation(() => off);
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<AppShell />);
    });
    expect(vi.mocked(onCloseRequested)).toHaveBeenCalledTimes(1);
    // The handler must be the flush-then-close one (audit #10): it flushes
    // the dock session and awaits the editor autosave flush.
    const handler = vi.mocked(onCloseRequested).mock.calls[0][0] as () => Promise<void>;
    expect(typeof handler).toBe("function");
    view.unmount();
    expect(off).toHaveBeenCalledTimes(1);
  });
});

describe("AppShell titlebar adversarial cases", () => {
  it("caption buttons and the brand are real <button>s; the drag overlay is a plain div", async () => {
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<AppShell />);
    });
    const header = view.container.querySelector(".nv-titlebar")!;
    // drag.js only starts the native drag over NON-clickable elements, so the
    // interactive pieces must be real buttons and the overlay a plain div —
    // that is what keeps every brand/caption click intact.
    const brand = header.querySelector(".nv-brand")!;
    expect(brand.tagName).toBe("BUTTON");
    const captions = header.querySelectorAll(".nv-titlebar-btn");
    expect(captions).toHaveLength(3);
    for (const btn of captions) expect(btn.tagName).toBe("BUTTON");
    const overlay = header.querySelector(".nv-titlebar-drag")!;
    expect(overlay.tagName).toBe("DIV");
    // JSX boolean attributes render as the string "true" (drag.js reads the
    // value: bare/"true" = drag this element only).
    expect(overlay.getAttribute("data-tauri-drag-region")).toBe("true");
    expect(overlay.getAttribute("aria-hidden")).toBe("true");
  });

  it("clicking the brand while the palette is already open is idempotent", async () => {
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<AppShell />);
    });
    const brand = view.container.querySelector(".nv-brand")!;
    await act(async () => {
      fireEvent.click(brand);
      fireEvent.click(brand);
    });
    expect(store.getState().paletteOpen).toBe(true);
    expect(view.container.querySelectorAll(".palette-overlay")).toHaveLength(1);
  });

  it("opening the palette does not close an open manager", async () => {
    resetStore({ managerOpen: true });
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<AppShell />);
    });
    await act(async () => {
      fireEvent.click(view.container.querySelector(".nv-brand")!);
    });
    expect(store.getState().managerOpen).toBe(true);
    expect(store.getState().paletteOpen).toBe(true);
    expect(view.container.querySelector(".nv-modal-card:not(.wide)")).not.toBeNull();
  });

  it("resize events flip the maximize control live without a remount", async () => {
    const listeners: Array<() => void> = [];
    vi.mocked(onWindowResized).mockImplementation((cb) => {
      listeners.push(cb);
      return () => {};
    });
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<AppShell />);
    });
    expect(view.container.querySelector(`button[aria-label="${t.menu.maximize}"]`)).not.toBeNull();

    // The window gets maximized out-of-band (drag-region double-click, Win+Up,
    // taskbar): the resize handler must re-read the state and flip the control.
    vi.mocked(isWindowMaximized).mockResolvedValue(true);
    await act(async () => {
      for (const l of listeners) l();
    });
    expect(view.container.querySelector(`button[aria-label="${t.menu.restore}"]`)).not.toBeNull();
    expect(view.container.querySelector(`button[aria-label="${t.menu.maximize}"]`)).toBeNull();

    // ...and back again on the next resize.
    vi.mocked(isWindowMaximized).mockResolvedValue(false);
    await act(async () => {
      for (const l of listeners) l();
    });
    expect(view.container.querySelector(`button[aria-label="${t.menu.maximize}"]`)).not.toBeNull();
    expect(view.container.querySelector(`button[aria-label="${t.menu.restore}"]`)).toBeNull();
  });

  it("a slow maximize-state answer arriving after unmount is dropped", async () => {
    let resolveLate!: (m: boolean) => void;
    vi.mocked(isWindowMaximized).mockImplementation(
      () =>
        new Promise<boolean>((res) => {
          resolveLate = res;
        }),
    );
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<AppShell />);
    });
    view.unmount();
    // The alive-flag guard must drop this late answer; no throw, no state churn.
    expect(() => resolveLate(true)).not.toThrow();
  });

  it("two shells keep independent resize subscriptions", async () => {
    const subs: Array<ReturnType<typeof vi.fn>> = [];
    vi.mocked(onWindowResized).mockImplementation(() => {
      const un = vi.fn();
      subs.push(un);
      return un;
    });
    const a = render(<AppShell />);
    const b = render(<AppShell />);
    expect(vi.mocked(onWindowResized)).toHaveBeenCalledTimes(2);
    a.unmount();
    expect(subs[0]).toHaveBeenCalledTimes(1);
    expect(subs[1]).toHaveBeenCalledTimes(0);
    b.unmount();
    expect(subs[1]).toHaveBeenCalledTimes(1);
  });

  it("the titlebar renders identically with motion off and party time", async () => {
    resetStore({ settings: { ...structuredClone(DEFAULT_SETTINGS), motion: "off" } });
    const off = render(<AppShell />);
    const offHtml = off.container.querySelector(".nv-titlebar")!.outerHTML;
    off.unmount();

    resetStore({ settings: { ...structuredClone(DEFAULT_SETTINGS), motion: "party" } });
    const party = render(<AppShell />);
    const partyHtml = party.container.querySelector(".nv-titlebar")!.outerHTML;
    party.unmount();

    // Motion is a global concern (html[data-motion]); the titlebar chrome must
    // not accidentally gate or vary on it.
    expect(partyHtml).toBe(offHtml);
    expect(partyHtml).toContain("nv-titlebar-drag");
  });

  it("StrictMode double-mount keeps exactly one titlebar", async () => {
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(
        <StrictMode>
          <AppShell />
        </StrictMode>,
      );
    });
    expect(view.container.querySelectorAll(".nv-titlebar")).toHaveLength(1);
    expect(view.container.querySelectorAll(".nv-brand")).toHaveLength(1);
    expect(view.container.querySelectorAll(`button[aria-label="${t.menu.minimize}"]`)).toHaveLength(1);
  });
});

describe("dbOfNode (diagram default-db preference)", () => {
  it("extracts the database segment of db:, schema: and table: node ids", () => {
    expect(dbOfNode({ id: "db:TestDb" })).toBe("TestDb");
    expect(dbOfNode({ id: "schema:TestDb:dbo" })).toBe("TestDb");
    expect(dbOfNode({ id: "table:TestDb:dbo:AcademicSession" })).toBe("TestDb");
  });

  it("percent-decodes like the engine encodes (%3A first, then %25)", () => {
    expect(dbOfNode({ id: "db:My%3ADb" })).toBe("My:Db");
    expect(dbOfNode({ id: "db:My%25Db" })).toBe("My%Db");
    expect(dbOfNode({ id: "db:100%3A%25" })).toBe("100:%");
  });

  it("returns null for null nodes, non-db kinds and empty segments", () => {
    expect(dbOfNode(null)).toBeNull();
    expect(dbOfNode({ id: "connection:abc" })).toBeNull();
    expect(dbOfNode({ id: "node:abc" })).toBeNull();
    expect(dbOfNode({ id: "db:" })).toBeNull();
    expect(dbOfNode({ id: "no-colon" })).toBeNull();
  });
});
