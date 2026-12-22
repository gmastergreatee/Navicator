// @vitest-environment jsdom
/**
 * Dock renderer contract (src/dock/DockRenderer.tsx) — pure view over the
 * engine tree. Stage B guarantees:
 *
 * - Splits render flex children sized by the engine's normalized fractions;
 *   a zero-size child is display:none.
 * - Split bars resize on pointer drag (engine clamps to MIN_SPLIT).
 * - Groups render a tab strip; clicking a tab activates it (dockActivate).
 * - Panel chrome: float moves the panel to the floating overlay, close
 *   removes it from the layout.
 * - Legacy hooks (id / collapsed marker / docked-only class) apply exactly
 *   as supplied; the extra class never applies to floating panels.
 * - An empty layout renders an empty dock shell, never crashes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import DockRenderer, { type DockRendererProps } from "./DockRenderer";
import { dockStore, useDockStore } from "./dockStore";
import { emptyLayout, type DockLayout, type GroupNode, type SplitNode } from "./layout";
import { store } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("../theme/engine", () => ({
  DEFAULT_FONTS: { ui: "system-ui", editor: "monospace", editorSize: 13, lineHeight: 1.5 },
  applyTokens: vi.fn(),
  applyDensity: vi.fn(),
  applyFonts: vi.fn(),
  applyMotion: vi.fn(),
  systemPrefersDark: () => true,
  watchSystemDark: () => () => undefined,
  currentVariant: (pref: string) => (pref === "light" ? "light" : "dark"),
}));

function panel(id: string, title = id) {
  return { id, type: "queryEditor", title };
}

function group(id: string, panels: string[], active?: string): GroupNode {
  return { kind: "group", id, panels, active: active ?? panels[0] };
}

function split(id: string, children: (GroupNode | SplitNode)[], sizes: number[]): SplitNode {
  return { kind: "split", id, dir: "h", children, sizes };
}

const renderPanel = () => <div className="probe">content</div>;

/** Harness: the renderer subscribes to the dock store exactly like AppShell —
 *  the test seeds dockStore, the component observes it. */
type Hooks = Partial<
  Pick<DockRendererProps, "getLegacyId" | "isCollapsed" | "panelClassName">
>;

function Harness(hooks: Hooks) {
  const { layout } = useDockStore();
  return (
    <DockRenderer layout={layout} renderPanel={renderPanel} {...hooks} />
  );
}

function renderDock(_layout: DockLayout, hooks: Hooks = {}) {
  return render(<Harness {...hooks} />);
}

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  store.set({
    settings: structuredClone(DEFAULT_SETTINGS),
    customs: [],
    connections: [],
    selectedConnectionId: null,
  });
});

afterEach(() => {
  cleanup();
});

describe("DockRenderer structure", () => {
  it("renders splits, groups, tab strips and panel hosts", () => {
    const layout: DockLayout = {
      root: split("s1", [group("g1", ["a"]), group("g2", ["b"])], [0.5, 0.5]),
      floating: [],
      panels: { a: panel("a", "Alpha"), b: panel("b", "Beta") },
    };
    dockStore.setLayout(layout, false);
    const view = renderDock(layout);

    expect(view.container.querySelectorAll(".nv-split")).toHaveLength(1);
    expect(view.container.querySelectorAll(".nv-split-bar")).toHaveLength(1);
    expect(view.container.querySelectorAll(".nv-tab")).toHaveLength(2);
    expect(view.container.querySelectorAll(".nv-panel")).toHaveLength(2);
    expect(view.container.querySelectorAll(".probe")).toHaveLength(2);
    expect(view.container.querySelector(".nv-panel")!.getAttribute("data-panel-id")).toBe("a");
  });

  it("clicking a tab activates that panel in its group", () => {
    const layout: DockLayout = {
      root: group("g1", ["a", "b"]),
      floating: [],
      panels: { a: panel("a"), b: panel("b") },
    };
    dockStore.setLayout(layout, false);
    const view = renderDock(layout);

    expect(view.container.querySelectorAll(".nv-panel")).toHaveLength(1);
    fireEvent.click(view.container.querySelectorAll(".nv-tab")[1]);

    const root = dockStore.getState().layout.root;
    expect(root && root.kind === "group" && root.active).toBe("b");
    expect(view.container.querySelectorAll(".nv-panel")).toHaveLength(1);
    expect(view.container.querySelectorAll(".nv-tab")[1].getAttribute("aria-selected")).toBe("true");
  });

  it("renders a zero-size child as display:none", () => {
    const layout: DockLayout = {
      root: split("s1", [group("g1", ["a"]), group("g2", ["b"])], [0, 1]),
      floating: [],
      panels: { a: panel("a"), b: panel("b") },
    };
    dockStore.setLayout(layout, false);
    const view = renderDock(layout);
    const child0 = view.container.querySelectorAll<HTMLElement>(".nv-split-child")[0];
    expect(child0.style.display).toBe("none");
  });

  it("an empty layout renders an empty dock shell", () => {
    dockStore.setLayout(emptyLayout(), false);
    const view = renderDock(emptyLayout());
    expect(view.container.querySelector(".nv-dock")!.getAttribute("data-layout-root")).toBe(
      "empty",
    );
    expect(view.container.querySelectorAll(".nv-panel")).toHaveLength(0);
  });
});

describe("DockRenderer chrome actions", () => {
  it("float moves the panel into the floating overlay", () => {
    const layout: DockLayout = {
      root: group("g1", ["a"]),
      floating: [],
      panels: { a: panel("a") },
    };
    dockStore.setLayout(layout, false);
    const view = renderDock(layout);

    fireEvent.click(view.container.querySelector(".nv-panel-float")!);
    expect(dockStore.getState().layout.floating).toContain("a");
    expect(view.container.querySelector(".nv-dock-floating")).not.toBeNull();
  });

  it("close removes the panel from the layout", () => {
    const layout: DockLayout = {
      root: group("g1", ["a"]),
      floating: [],
      panels: { a: panel("a") },
    };
    dockStore.setLayout(layout, false);
    const view = renderDock(layout);

    fireEvent.click(view.container.querySelector(".nv-panel-close")!);
    expect(dockStore.getState().layout.panels["a"]).toBeUndefined();
    expect(dockStore.getState().layout.root).toBeNull();
  });

  it("a floating panel with an unknown id renders no host", () => {
    const layout: DockLayout = { root: null, floating: ["ghost"], panels: {} };
    dockStore.setLayout(layout, false);
    const view = renderDock(layout);
    expect(view.container.querySelector(".nv-dock-floating")).not.toBeNull();
    expect(view.container.querySelectorAll(".nv-panel")).toHaveLength(0);
  });
});

describe("DockRenderer legacy hooks", () => {
  const layout: DockLayout = {
    root: group("g1", ["a"]),
    floating: [],
    panels: { a: panel("a") },
  };

  it("applies legacy id, collapsed marker and docked-only class", () => {
    dockStore.setLayout(layout, false);
    const view = renderDock(layout, {
      getLegacyId: (id) => (id === "a" ? "legacy-id" : undefined),
      isCollapsed: (id) => (id === "a" ? true : undefined),
      panelClassName: (id) => (id === "a" ? "legacy-class" : undefined),
    });
    const host = view.container.querySelector(".nv-panel")!;
    expect(host.id).toBe("legacy-id");
    expect(host.getAttribute("data-collapsed")).toBe("");
    expect(host.className).toContain("legacy-class");
  });

  it("never applies the docked-only class to floating panels", () => {
    dockStore.setLayout({ ...layout, root: null, floating: ["a"] }, false);
    const view = renderDock(layout, {
      getLegacyId: (id) => (id === "a" ? "legacy-id" : undefined),
      panelClassName: (id) => (id === "a" ? "legacy-class" : undefined),
    });
    const host = view.container.querySelector(".nv-panel")!;
    expect(host.id).toBe("legacy-id"); // the id anchor survives floating
    expect(host.className).not.toContain("legacy-class");
  });
});

describe("DockRenderer split-bar drag", () => {
  function dragLayout(): DockLayout {
    return {
      root: split("s1", [group("g1", ["a"]), group("g2", ["b"])], [0.5, 0.5]),
      floating: [],
      panels: { a: panel("a"), b: panel("b") },
    };
  }

  it("dragging a split bar right grows the left child", () => {
    dockStore.setLayout(dragLayout(), false);
    const view = renderDock(dragLayout());
    const bar = view.container.querySelector(".nv-split-bar")!;
    // jsdom rects are 0; fake an 800px-wide split so 200px == +0.25.
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 800,
      height: 600,
      top: 0,
      left: 0,
      right: 800,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.pointerDown(bar, { clientX: 400, pointerId: 1 });
    fireEvent(window, new PointerEvent("pointermove", { clientX: 600 }));
    fireEvent(window, new PointerEvent("pointerup", {}));

    const root = dockStore.getState().layout.root;
    expect(root && root.kind === "split" && root.sizes[0]).toBeCloseTo(0.75, 6);
    rect.mockRestore();
  });

  it("clamps to 1 - MIN_SPLIT when dragged far past the far edge", () => {
    dockStore.setLayout(dragLayout(), false);
    const view = renderDock(dragLayout());
    const bar = view.container.querySelector(".nv-split-bar")!;
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 800,
      height: 600,
      top: 0,
      left: 0,
      right: 800,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.pointerDown(bar, { clientX: 400, pointerId: 1 });
    fireEvent(window, new PointerEvent("pointermove", { clientX: 10000 }));
    fireEvent(window, new PointerEvent("pointerup", {}));

    const root = dockStore.getState().layout.root;
    expect(root && root.kind === "split" && root.sizes[0]).toBeCloseTo(0.94, 6);
    rect.mockRestore();
  });

  it("collapses the child to 0 when dragged past the near edge", () => {
    dockStore.setLayout(dragLayout(), false);
    const view = renderDock(dragLayout());
    const bar = view.container.querySelector(".nv-split-bar")!;
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 800,
      height: 600,
      top: 0,
      left: 0,
      right: 800,
      bottom: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.pointerDown(bar, { clientX: 400, pointerId: 1 });
    fireEvent(window, new PointerEvent("pointermove", { clientX: -10000 }));
    fireEvent(window, new PointerEvent("pointerup", {}));

    const root = dockStore.getState().layout.root;
    expect(root && root.kind === "split" && root.sizes[0]).toBe(0);
    rect.mockRestore();
  });

  it("a zero-total rect (unmeasured layout) starts no drag", () => {
    dockStore.setLayout(dragLayout(), false);
    const view = renderDock(dragLayout());
    const bar = view.container.querySelector(".nv-split-bar")!;

    fireEvent.pointerDown(bar, { clientX: 400, pointerId: 1 });
    fireEvent(window, new PointerEvent("pointermove", { clientX: 600 }));

    const root = dockStore.getState().layout.root;
    expect(root && root.kind === "split" && root.sizes[0]).toBe(0.5); // untouched
  });
});
