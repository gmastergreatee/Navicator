// @vitest-environment jsdom
/**
 * AppShell layout contract (src/components/AppShell.tsx). The shell renders
 * the chrome that NEVER hides (menu bar, status bar) and drives the body
 * purely from the active mode's layout flags plus the per-mode sidebar
 * override:
 *
 * - Minimal (default): sidebar collapsed via `data-sidebar-collapsed` on
 *   `.nv-body` and `data-collapsed` on the aside; the edge toggle is the
 *   only affordance and persists a per-mode override on click.
 * - Normal/Advanced: sidebar expanded; unknown mode ids fall back to
 *   Minimal; built-in ids win de-duplication over customs.
 * - Custom modes reuse the same structure and may hide the sidebar.
 * - Overlays mount only while their open flag is true; loadError renders a
 *   banner; the workspace click contract clears selection only on the
 *   workspace element itself.
 *
 * The Tauri command layer is mocked (only `@tauri-apps/api/core` is used by
 * the store); `src/util/window` degrades to no-ops outside Tauri on its own,
 * so no window mock is needed here. CommandPalette needs the jsdom
 * scrollIntoView shim (imported for side effect below).
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import AppShell from "./AppShell";
import { store, type AppState } from "../state/store";
import { DEFAULT_SETTINGS, type UiSettings } from "../state/settings";
import { en as t } from "../i18n/en";
import { BUILTIN_MODES } from "../theme/modes";
import type { ConnectionSummary, UiMode } from "../api";
import "../test/shims";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));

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
    managerClosing: false,
    paletteClosing: false,
    settingsClosing: false,
    testResults: {},
    busy: false,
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
});

afterEach(() => {
  cleanup();
});

describe("AppShell chrome", () => {
  it("renders the menu bar and status bar unconditionally, plus the welcome screen", () => {
    const view = render(<AppShell />);
    expect(view.container.querySelector(".nv-menubar")).not.toBeNull();
    expect(view.container.querySelector(".nv-statusbar")).not.toBeNull();
    expect(view.container.querySelector(".nv-welcome")).not.toBeNull();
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
  it("Minimal (default) renders the collapsed sidebar with the edge toggle ready to expand", () => {
    const view = render(<AppShell />);
    const body = view.container.querySelector(".nv-body")!;
    expect(body.getAttribute("data-sidebar-collapsed")).toBe("");
    const aside = view.container.querySelector("#nv-connection-list")!;
    expect(aside.getAttribute("data-collapsed")).toBe("");
    const toggle = view.container.querySelector(".nv-edge-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe("nv-connection-list");
    expect(toggle.getAttribute("title")).toBe(t.sidebar.expand);
    expect(toggle.getAttribute("aria-label")).toBe(t.sidebar.expand);
  });

  it.each(["normal", "advanced"])("the %s mode renders an expanded sidebar", (modeId) => {
    resetStore({ settings: withMode(modeId) });
    const view = render(<AppShell />);
    const body = view.container.querySelector(".nv-body")!;
    expect(body.hasAttribute("data-sidebar-collapsed")).toBe(false);
    const aside = view.container.querySelector("#nv-connection-list")!;
    expect(aside.hasAttribute("data-collapsed")).toBe(false);
    const toggle = view.container.querySelector(".nv-edge-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("title")).toBe(t.sidebar.collapse);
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
});

describe("AppShell edge toggle", () => {
  it("clicking in Minimal writes a per-mode override, persists it and flips the UI", async () => {
    const view = render(<AppShell />);
    await act(async () => {
      fireEvent.click(view.container.querySelector(".nv-edge-toggle")!);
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

    // DOM flipped: expanded, toggle now offers collapse.
    expect(view.container.querySelector(".nv-body")!.hasAttribute("data-sidebar-collapsed")).toBe(
      false,
    );
    expect(view.container.querySelector("#nv-connection-list")!.hasAttribute("data-collapsed")).toBe(
      false,
    );
    const toggle = view.container.querySelector(".nv-edge-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("title")).toBe(t.sidebar.collapse);
  });

  it("clicking in Normal collapses it via a per-mode override (default is expanded)", async () => {
    resetStore({ settings: withMode("normal") });
    const view = render(<AppShell />);
    await act(async () => {
      fireEvent.click(view.container.querySelector(".nv-edge-toggle")!);
    });
    expect(store.getState().settings.sidebarCollapsed).toEqual({ normal: true });
    expect(view.container.querySelector(".nv-body")!.hasAttribute("data-sidebar-collapsed")).toBe(
      true,
    );
    // The override belongs to the active mode only — no cross-mode leakage.
    expect(Object.keys(store.getState().settings.sidebarCollapsed)).toEqual(["normal"]);
  });

  it("a second click toggles back and overwrites the same key", async () => {
    const view = render(<AppShell />);
    const toggle = () => view.container.querySelector(".nv-edge-toggle")!;
    await act(async () => {
      fireEvent.click(toggle());
    });
    expect(store.getState().settings.sidebarCollapsed).toEqual({ minimal: false });
    await act(async () => {
      fireEvent.click(toggle());
    });
    expect(store.getState().settings.sidebarCollapsed).toEqual({ minimal: true });
    expect(view.container.querySelector(".nv-body")!.hasAttribute("data-sidebar-collapsed")).toBe(
      true,
    );
  });
});

describe("AppShell workspace", () => {
  it("lists saved connections and selecting one opens its detail", () => {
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
    expect(view.container.querySelector(".nv-detail")!.querySelector("h2")!.textContent).toBe(
      "Dev SQL",
    );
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

  it("clicking empty workspace clears the selection; clicking content does not", () => {
    resetStore({ connections: [makeConnection("c1", "Dev SQL")], selectedConnectionId: "c1" });
    const view = render(<AppShell />);
    expect(view.container.querySelector(".nv-detail")).not.toBeNull();

    // Clicking inside the workspace content keeps the selection.
    fireEvent.click(view.container.querySelector(".nv-detail h2")!);
    expect(store.getState().selectedConnectionId).toBe("c1");

    // Clicking the workspace element itself clears it.
    fireEvent.click(view.container.querySelector(".nv-workspace")!);
    expect(store.getState().selectedConnectionId).toBeNull();
    expect(view.container.querySelector(".nv-detail")).toBeNull();
    expect(view.container.querySelector(".nv-welcome")).not.toBeNull();
  });

  it("loadError renders the error banner in the workspace", () => {
    resetStore({ loadError: "disk on fire" });
    const view = render(<AppShell />);
    expect(view.container.querySelector(".nv-load-error")!.textContent).toContain("disk on fire");
  });
});

describe("AppShell overlays", () => {
  it("overlays mount only while their open flag is true, and unmount when cleared", () => {
    resetStore({ managerOpen: true, paletteOpen: true, settingsOpen: true, aboutOpen: true });
    const view = render(<AppShell />);
    expect(view.container.querySelector(".nv-slide-over:not(.wide)")).not.toBeNull(); // manager
    expect(view.container.querySelector(".palette-overlay")).not.toBeNull();
    expect(view.container.querySelector(".nv-slide-over.wide")).not.toBeNull(); // settings
    expect(view.container.querySelector(".about-overlay")).not.toBeNull();

    act(() => {
      store.set({ managerOpen: false, paletteOpen: false, settingsOpen: false, aboutOpen: false });
    });
    expect(view.container.querySelector(".nv-slide-over")).toBeNull();
    expect(view.container.querySelector(".palette-overlay")).toBeNull();
    expect(view.container.querySelector(".about-overlay")).toBeNull();
  });

  it("a closing overlay stays mounted until the exit phase finishes", () => {
    resetStore({ aboutOpen: true, managerOpen: true, managerClosing: true });
    const view = render(<AppShell />);
    // managerOpen stays true while closing — the element must NOT unmount.
    expect(view.container.querySelector(".nv-slide-over:not(.wide)")).not.toBeNull();
  });
});

describe("AppShell titlebar", () => {
  it("brand, search, database and settings buttons open their targets", () => {
    const view = render(<AppShell />);
    const titlebar = view.container.querySelector(".nv-titlebar")!;

    // Brand button opens the palette.
    fireEvent.click(titlebar.querySelector(".nv-brand")!);
    expect(store.getState().paletteOpen).toBe(true);
    expect(view.container.querySelector(".palette-overlay")).not.toBeNull();
    expect(titlebar.querySelector(".nv-brand-name")!.textContent).toBe(t.app.name);

    act(() => {
      store.set({ paletteOpen: false });
    });
    expect(view.container.querySelector(".palette-overlay")).toBeNull();

    const buttons = Array.from(titlebar.querySelectorAll("button.nv-icon-btn"));
    expect(buttons.map((b) => b.getAttribute("title"))).toEqual([
      t.palette.placeholder,
      t.connections.title,
      t.settings.title,
    ]);

    // Search button opens the palette.
    fireEvent.click(buttons[0]);
    expect(store.getState().paletteOpen).toBe(true);

    act(() => {
      store.set({ paletteOpen: false });
    });

    // Database button opens the connection manager for a NEW connection.
    fireEvent.click(buttons[1]);
    expect(store.getState().managerOpen).toBe(true);
    expect(store.getState().editingId).toBeNull();
    expect(view.container.querySelector(".nv-slide-over:not(.wide)")).not.toBeNull();

    act(() => {
      store.set({ managerOpen: false });
    });

    // Settings button opens the settings panel.
    fireEvent.click(buttons[2]);
    expect(store.getState().settingsOpen).toBe(true);
    expect(view.container.querySelector(".nv-slide-over.wide")).not.toBeNull();
  });
});