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
 *
 * Stage C adds drag & drop re-docking:
 *
 * - Tab dragStart starts a drag; dragEnd clears it.
 * - Dragging over a docked panel host highlights the resolved zone (nine
 *   cells rendered as a live overlay; only the hovered cell is .active).
 * - A center drop merges into the target's tab group; an edge drop splits
 *   directionally; a drop on the dragged panel itself is an identity no-op.
 * - Floating panels are NOT drop targets.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import DockRenderer, { type DockRendererProps } from "./DockRenderer";
import { dockStore, useDockStore } from "./dockStore";
import { dragStore, startDrag } from "./dragStore";
import {
  closePanel,
  dropOn,
  emptyLayout,
  findNodeById,
  type DockLayout,
  FLOAT_MIN_H,
  FLOAT_MIN_W,
  type GroupNode,
  type SplitNode,
} from "./layout";
import { store } from "../state/store";
import { DEFAULT_SETTINGS } from "../state/settings";
import { en as t } from "../i18n/en";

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
  Pick<
    DockRendererProps,
    | "getLegacyId"
    | "isCollapsed"
    | "panelClassName"
    | "collapsible"
    | "onCollapse"
    | "onEmptyNewQuery"
    | "onEmptyReset"
  >
>;

function Harness(hooks: Hooks) {
  const { layout } = useDockStore();
  return (
    <DockRenderer layout={layout} renderPanel={renderPanel} {...hooks} />
  );
}

function renderDock(_layout?: DockLayout, hooks: Hooks = {}) {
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
  vi.restoreAllMocks();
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

  // Audit #50: arrow-key navigation on the dock tab strip.
  it("fix #50: ArrowRight activates the next tab and moves focus (wraps)", () => {
    const layout: DockLayout = {
      root: group("g1", ["a", "b", "c"]),
      floating: [],
      panels: { a: panel("a"), b: panel("b"), c: panel("c") },
    };
    dockStore.setLayout(layout, false);
    const view = renderDock(layout);
    const tabs = Array.from(view.container.querySelectorAll<HTMLElement>(".nv-tab"));
    // Active is "a" (first); walk right past the end to wrap.
    fireEvent.keyDown(tabs[2], { key: "ArrowRight" });
    const root = dockStore.getState().layout.root;
    expect(root && root.kind === "group" && root.active).toBe("a");
    expect(document.activeElement).toBe(tabs[0]);
  });

  it("fix #50: ArrowLeft activates the previous tab and moves focus", () => {
    const layout: DockLayout = {
      root: group("g1", ["a", "b", "c"]),
      floating: [],
      panels: { a: panel("a"), b: panel("b"), c: panel("c") },
    };
    dockStore.setLayout(layout, false);
    const view = renderDock(layout);
    const tabs = Array.from(view.container.querySelectorAll<HTMLElement>(".nv-tab"));
    fireEvent.keyDown(tabs[1], { key: "ArrowLeft" });
    const root = dockStore.getState().layout.root;
    expect(root && root.kind === "group" && root.active).toBe("a");
    expect(document.activeElement).toBe(tabs[0]);
  });

  it("fix #50: arrow keys are a no-op on a single-panel group", () => {
    const layout: DockLayout = {
      root: group("g1", ["solo"]),
      floating: [],
      panels: { solo: panel("solo") },
    };
    dockStore.setLayout(layout, false);
    const view = renderDock(layout);
    const tab = view.container.querySelector<HTMLElement>(".nv-tab")!;
    expect(() => fireEvent.keyDown(tab, { key: "ArrowRight" })).not.toThrow();
    const root = dockStore.getState().layout.root;
    expect(root && root.kind === "group" && root.active).toBe("solo");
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

describe("DockRenderer empty-workspace recovery hint", () => {
  /** Fully empty layout: the dead-end state the recovery hint must cover. */
  function emptyHooks(): Hooks {
    return { onEmptyNewQuery: vi.fn(), onEmptyReset: vi.fn() };
  }

  it("renders the hint with all three recovery actions on an empty dock", () => {
    dockStore.setLayout(emptyLayout(), false);
    const view = renderDock(emptyLayout(), emptyHooks());
    const hint = view.container.querySelector(".nv-dock-empty-hint");
    expect(hint).not.toBeNull();
    expect(hint!.textContent).toContain(t.dock.emptyAllClosed);

    const buttons = Array.from(hint!.querySelectorAll("button"));
    expect(buttons.map((b) => b.textContent)).toEqual([
      t.dock.emptyNewQuery,
      t.dock.emptyOpenPanel,
      t.dock.emptyReset,
    ]);
  });

  it("New query and Reset invoke their handlers; Open panel opens the picker", () => {
    dockStore.setLayout(emptyLayout(), false);
    const hooks = emptyHooks();
    const view = renderDock(emptyLayout(), hooks);
    const buttons = Array.from(
      view.container.querySelectorAll(".nv-dock-empty-actions button"),
    ) as HTMLButtonElement[];

    fireEvent.click(buttons[0]!);
    expect(hooks.onEmptyNewQuery).toHaveBeenCalledTimes(1);
    fireEvent.click(buttons[2]!);
    expect(hooks.onEmptyReset).toHaveBeenCalledTimes(1);
    fireEvent.click(buttons[1]!);
    expect(store.getState().panelPickerOpen).toBe(true);
  });

  it("hides New query when no connection is selected (handler omitted)", () => {
    dockStore.setLayout(emptyLayout(), false);
    const view = renderDock(emptyLayout(), { onEmptyReset: vi.fn() });
    const labels = Array.from(
      view.container.querySelectorAll(".nv-dock-empty-actions button"),
    ).map((b) => b.textContent);
    expect(labels).toEqual([t.dock.emptyOpenPanel, t.dock.emptyReset]);
  });

  it("no hint while any panel is docked or floating", () => {
    dockStore.setLayout(
      { root: group("g1", ["a"]), floating: [], panels: { a: panel("a") } },
      false,
    );
    expect(renderDock().container.querySelector(".nv-dock-empty-hint")).toBeNull();

    dockStore.setLayout({ root: null, floating: ["a"], panels: { a: panel("a") } }, false);
    expect(renderDock().container.querySelector(".nv-dock-empty-hint")).toBeNull();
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

  // Audit #75: the floating panel's chrome button docks it back.
  it("a floating panel's button docks it back into the first group", () => {
    const layout: DockLayout = {
      root: group("g1", ["a"]),
      floating: ["b"],
      panels: { a: panel("a"), b: panel("b") },
    };
    dockStore.setLayout(layout, false);
    const view = renderDock();
    const btn = view.container.querySelector(".nv-dock-floating .nv-panel-float")!;
    expect(btn.getAttribute("aria-label")).toBe("Dock panel back");
    expect(btn.getAttribute("title")).toBe("Dock panel back");

    fireEvent.click(btn);
    expect(dockStore.getState().layout.floating).toEqual([]);
    const root = dockStore.getState().layout.root;
    expect(root && root.kind === "group" && root.panels).toContain("b");
  });

  it("dock-back re-attaches the panel when nothing is docked (dead-end fix)", () => {
    const layout: DockLayout = { root: null, floating: ["b"], panels: { b: panel("b") } };
    dockStore.setLayout(layout, false);
    const view = renderDock();

    fireEvent.click(view.container.querySelector(".nv-dock-floating .nv-panel-float")!);
    const after = dockStore.getState().layout;
    expect(after.floating).toEqual([]);
    expect(after.root).toMatchObject({ kind: "group", panels: ["b"] });
  });

  it("dock-back targets the clicked panel among several floating ones", () => {
    const layout: DockLayout = {
      root: group("g1", ["a"]),
      floating: ["b", "c"],
      panels: { a: panel("a"), b: panel("b"), c: panel("c") },
    };
    dockStore.setLayout(layout, false);
    const view = renderDock();
    const btns = view.container.querySelectorAll(".nv-dock-floating .nv-panel-float");
    expect(btns).toHaveLength(2);

    fireEvent.click(btns[1]!); // panel c docks back
    expect(dockStore.getState().layout.floating).toEqual(["b"]);
  });

  it("a docked panel's button still floats (not dock-back)", () => {
    const layout: DockLayout = {
      root: group("g1", ["a"]),
      floating: [],
      panels: { a: panel("a") },
    };
    dockStore.setLayout(layout, false);
    const view = renderDock();
    const btn = view.container.querySelector(".nv-panel-float")!;
    expect(btn.getAttribute("aria-label")).toBe("Float panel");

    fireEvent.click(btn);
    expect(dockStore.getState().layout.floating).toContain("a");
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

describe("DockRenderer VS-style collapse icon", () => {
  const layout: DockLayout = {
    root: group("g1", ["a", "b"]),
    floating: [],
    panels: { a: panel("a", "Alpha"), b: panel("b", "Beta") },
  };

  it("renders the header collapse icon only for collapsible panels", () => {
    dockStore.setLayout(layout, false);
    const view = renderDock(layout, { collapsible: (id) => id === "a", onCollapse: vi.fn() });
    const a = view.container.querySelector('.nv-panel[data-panel-id="a"] .nv-panel-collapse');
    const b = view.container.querySelector('.nv-panel[data-panel-id="b"] .nv-panel-collapse');
    expect(a).not.toBeNull();
    expect(b).toBeNull();
    expect(a!.getAttribute("title")).toBe(t.sidebar.collapse);
    expect(a!.getAttribute("aria-label")).toBe(t.sidebar.collapse);
  });

  it("clicking it invokes onCollapse with the panel id", () => {
    dockStore.setLayout(layout, false);
    const onCollapse = vi.fn();
    const view = renderDock(layout, { collapsible: () => true, onCollapse });
    fireEvent.click(view.container.querySelector(".nv-panel-collapse")!);
    expect(onCollapse).toHaveBeenCalledWith("a");
  });

  it("no icon without an onCollapse handler, and none on floating panels", () => {
    dockStore.setLayout(layout, false);
    // collapsible + no handler -> nothing.
    expect(
      renderDock(layout, { collapsible: () => true }).container.querySelector(".nv-panel-collapse"),
    ).toBeNull();
    cleanup();
    // handler + collapsible, but the panel is FLOATING -> still nothing.
    dockStore.setLayout({ ...layout, root: null, floating: ["a"] }, false);
    expect(
      renderDock(layout, { collapsible: () => true, onCollapse: vi.fn() }).container.querySelector(
        ".nv-panel-collapse",
      ),
    ).toBeNull();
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

// Audit #74: keyboard resize on the split bar.
describe("DockRenderer split-bar keyboard resize (audit #74)", () => {
  function pairLayout(): DockLayout {
    return {
      root: split("s1", [group("g1", ["a"]), group("g2", ["b"])], [0.5, 0.5]),
      floating: [],
      panels: { a: panel("a"), b: panel("b") },
    };
  }
  const sizesOf = (): number[] => {
    const root = dockStore.getState().layout.root;
    return root && root.kind === "split" ? root.sizes : [];
  };

  it("the bar is focusable and labelled", () => {
    dockStore.setLayout(pairLayout(), false);
    const view = renderDock();
    const bar = view.container.querySelector(".nv-split-bar")!;
    expect(bar.getAttribute("tabindex")).toBe("0");
    expect(bar.getAttribute("role")).toBe("separator");
    expect(bar.getAttribute("aria-label")).toBe("Resize split panel");
    expect(bar.getAttribute("title")).toBe("Resize split panel");
  });

  it("ArrowRight grows / ArrowLeft shrinks the left child by one step", () => {
    dockStore.setLayout(pairLayout(), false);
    const view = renderDock();
    const bar = view.container.querySelector(".nv-split-bar")!;

    fireEvent.keyDown(bar, { key: "ArrowRight" });
    expect(sizesOf()[0]).toBeCloseTo(0.55, 6);
    expect(sizesOf()[1]).toBeCloseTo(0.45, 6);

    fireEvent.keyDown(bar, { key: "ArrowLeft" });
    expect(sizesOf()[0]).toBeCloseTo(0.5, 6);
  });

  it("repeated presses accumulate from the LIVE size, not the stale prop", () => {
    dockStore.setLayout(pairLayout(), false);
    const view = renderDock();
    const bar = view.container.querySelector(".nv-split-bar")!;

    fireEvent.keyDown(bar, { key: "ArrowRight" });
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    expect(sizesOf()[0]).toBeCloseTo(0.6, 6);
  });

  it("clamps at MIN_SPLIT and 1 - MIN_SPLIT under repeated presses", () => {
    dockStore.setLayout(pairLayout(), false);
    const view = renderDock();
    const bar = view.container.querySelector(".nv-split-bar")!;

    for (let i = 0; i < 20; i++) fireEvent.keyDown(bar, { key: "ArrowRight" });
    expect(sizesOf()[0]).toBeCloseTo(0.94, 6);
    for (let i = 0; i < 40; i++) fireEvent.keyDown(bar, { key: "ArrowLeft" });
    expect(sizesOf()[0]).toBeCloseTo(0.06, 6);
  });

  it("Enter / Backspace reset to an even split", () => {
    dockStore.setLayout(pairLayout(), false);
    const view = renderDock();
    const bar = view.container.querySelector(".nv-split-bar")!;

    fireEvent.keyDown(bar, { key: "ArrowRight" });
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    expect(sizesOf()[0]).toBeCloseTo(0.6, 6);

    fireEvent.keyDown(bar, { key: "Enter" });
    expect(sizesOf()[0]).toBeCloseTo(0.5, 6);
    expect(sizesOf()[1]).toBeCloseTo(0.5, 6);

    fireEvent.keyDown(bar, { key: "ArrowLeft" });
    fireEvent.keyDown(bar, { key: "Backspace" });
    expect(sizesOf()[0]).toBeCloseTo(0.5, 6);
  });

  it("a vertical split uses ArrowDown/ArrowUp and ignores the horizontal keys", () => {
    const vLayout: DockLayout = {
      root: {
        kind: "split",
        id: "sv",
        dir: "v",
        children: [group("g1", ["a"]), group("g2", ["b"])],
        sizes: [0.5, 0.5],
      },
      floating: [],
      panels: { a: panel("a"), b: panel("b") },
    };
    dockStore.setLayout(vLayout, false);
    const view = renderDock();
    const bar = view.container.querySelector(".nv-split-bar")!;
    expect(bar.getAttribute("aria-orientation")).toBe("horizontal");

    // Horizontal keys are no-ops on a vertical split.
    fireEvent.keyDown(bar, { key: "ArrowRight" });
    expect(sizesOf()[0]).toBe(0.5);

    fireEvent.keyDown(bar, { key: "ArrowDown" }); // grows the top child
    expect(sizesOf()[0]).toBeCloseTo(0.55, 6);
    fireEvent.keyDown(bar, { key: "ArrowUp" }); // shrinks it back
    expect(sizesOf()[0]).toBeCloseTo(0.5, 6);
  });

  it("a three-child split resets to 1/n for the resized slot", () => {
    const three: DockLayout = {
      root: split(
        "s3",
        [group("g1", ["a"]), group("g2", ["b"]), group("g3", ["c"])],
        [0.4, 0.3, 0.3],
      ),
      floating: [],
      panels: { a: panel("a"), b: panel("b"), c: panel("c") },
    };
    dockStore.setLayout(three, false);
    const view = renderDock();
    const bars = Array.from(view.container.querySelectorAll<HTMLElement>(".nv-split-bar"));
    expect(bars).toHaveLength(2);

    fireEvent.keyDown(bars[0], { key: "ArrowRight" });
    expect(sizesOf()[0]).toBeCloseTo(0.45, 6);
    fireEvent.keyDown(bars[0], { key: "Enter" });
    expect(sizesOf()[0]).toBeCloseTo(1 / 3, 6);
  });
});

describe("DockRenderer drag & drop (Stage C)", () => {
  /** Two side-by-side single-panel groups — a clean drag source/target pair. */
  function pairLayout(): DockLayout {
    return {
      root: split("s1", [group("g1", ["a"]), group("g2", ["b"])], [0.5, 0.5]),
      floating: [],
      panels: { a: panel("a"), b: panel("b") },
    };
  }

  /** jsdom rects are 0; fake a 300x300 host rect so zone math is exact. */
  function mockRect(): void {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 300,
      height: 300,
      right: 300,
      bottom: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
  }

  /** jsdom lacks window.DragEvent; fireEvent would fall back to a plain Event
   *  and drop clientX/clientY. Dispatch a real MouseEvent instead — React's
   *  delegation keys off the event type string, so onDragOver/onDrop fire. */
  function dragFire(el: Element, type: string, x: number, y: number): void {
    act(() => {
      el.dispatchEvent(
        new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }),
      );
    });
  }

  it("tab dragStart begins a drag, dragEnd clears it", () => {
    dockStore.setLayout(pairLayout(), false);
    const view = renderDock();
    const tab = view.container.querySelector('.nv-tab[data-panel-id="a"]')!;

    fireEvent.dragStart(tab);
    expect(dragStore.getState().dragging).toBe("a");

    fireEvent.dragEnd(tab);
    expect(dragStore.getState().dragging).toBeNull();
  });

  it("dragging over a host highlights the resolved zone with a nine-cell overlay", () => {
    dockStore.setLayout(pairLayout(), false);
    mockRect();
    const view = renderDock();
    act(() => {
      startDrag("a");
    });

    const hostB = view.container.querySelector('.nv-panel[data-panel-id="b"]')!;
    dragFire(hostB, "dragover", 150, 150);
    expect(dragStore.getState()).toEqual({ dragging: "a", targetId: "b", zone: "center" });

    let overlay = hostB.querySelector(".nv-drop-overlay");
    expect(overlay).not.toBeNull();
    expect(overlay!.children).toHaveLength(9);
    expect(overlay!.querySelector('[data-drop-zone="center"]')!.className).toContain("active");
    expect(overlay!.querySelector('[data-drop-zone="topLeft"]')!.className).toContain(
      "nv-drop-corner",
    );
    expect(overlay!.querySelector('[data-drop-zone="top"]')!.className).toContain("nv-drop-edge");

    // Moving to a corner re-highlights only that cell.
    dragFire(hostB, "dragover", 10, 10);
    expect(dragStore.getState().zone).toBe("topLeft");
    overlay = hostB.querySelector(".nv-drop-overlay")!;
    expect(overlay.querySelector('[data-drop-zone="topLeft"]')!.className).toContain("active");
    expect(overlay.querySelector('[data-drop-zone="center"]')!.className).not.toContain("active");
  });

  it("a center drop merges the dragged panel into the target's tab group", () => {
    dockStore.setLayout(pairLayout(), false);
    mockRect();
    const view = renderDock();
    const tab = view.container.querySelector('.nv-tab[data-panel-id="a"]')!;
    const hostB = view.container.querySelector('.nv-panel[data-panel-id="b"]')!;

    fireEvent.dragStart(tab);
    dragFire(hostB, "dragover", 150, 150);
    dragFire(hostB, "drop", 150, 150);

    // Detaching "a" prunes its group; the merge leaves ONE group ["b","a"].
    const root = dockStore.getState().layout.root;
    expect(root && root.kind === "group" && root.panels).toEqual(["b", "a"]);
    expect(root && root.kind === "group" && root.active).toBe("a");
    expect(dragStore.getState().dragging).toBeNull(); // drop ended the drag
  });

  it("an edge drop splits directionally beside the target", () => {
    dockStore.setLayout(pairLayout(), false);
    mockRect();
    const view = renderDock();
    const tab = view.container.querySelector('.nv-tab[data-panel-id="a"]')!;
    const hostB = view.container.querySelector('.nv-panel[data-panel-id="b"]')!;

    fireEvent.dragStart(tab);
    dragFire(hostB, "dragover", 150, 10); // top band
    dragFire(hostB, "drop", 150, 10);

    // dropOn("top"): the dragged panel's group is placed ABOVE the target's.
    const root = dockStore.getState().layout.root;
    expect(root && root.kind === "split" && root.children).toHaveLength(2);
    const first = root!.kind === "split" && root!.children[0];
    expect(first && first.kind === "group" && first.panels).toEqual(["a"]);
    expect(dockStore.getState().layout.panels["a"]).toBeDefined();
  });

  it("a drop on the dragged panel itself is an identity no-op", () => {
    dockStore.setLayout(pairLayout(), false);
    mockRect();
    const view = renderDock();
    const tab = view.container.querySelector('.nv-tab[data-panel-id="a"]')!;
    const hostA = view.container.querySelector('.nv-panel[data-panel-id="a"]')!;

    fireEvent.dragStart(tab);
    dragFire(hostA, "dragover", 150, 150);
    dragFire(hostA, "drop", 150, 150);

    const root = dockStore.getState().layout.root;
    expect(root && root.kind === "split" && root.children).toHaveLength(2);
    expect(dockStore.getState().layout.floating).toEqual([]);
  });

  it("floating panels are not drop targets", () => {
    dockStore.setLayout(
      { root: group("g1", ["b"]), floating: ["a"], panels: { a: panel("a"), b: panel("b") } },
      false,
    );
    mockRect();
    const view = renderDock();
    const tab = view.container.querySelector('.nv-tab[data-panel-id="b"]')!;
    const hostA = view.container.querySelector('.nv-panel[data-panel-id="a"]')!;

    fireEvent.dragStart(tab);
    dragFire(hostA, "dragover", 150, 150);
    expect(dragStore.getState().targetId).toBeNull();
    expect(hostA.querySelector(".nv-drop-overlay")).toBeNull();
  });

  it("the overlay disappears when the drag ends without a drop", () => {
    dockStore.setLayout(pairLayout(), false);
    mockRect();
    const view = renderDock();
    const tab = view.container.querySelector('.nv-tab[data-panel-id="a"]')!;
    const hostB = view.container.querySelector('.nv-panel[data-panel-id="b"]')!;

    fireEvent.dragStart(tab);
    dragFire(hostB, "dragover", 150, 150);
    expect(hostB.querySelector(".nv-drop-overlay")).not.toBeNull();

    fireEvent.dragEnd(tab);
    expect(hostB.querySelector(".nv-drop-overlay")).toBeNull();
    expect(dragStore.getState()).toEqual({ dragging: null, targetId: null, zone: null });
  });
});

describe("DockRenderer tab-strip reorder (post-v1 dock pass)", () => {
  /** Three tabs in one group, beside a second group holding one tab. */
  function triLayout(): DockLayout {
    return {
      root: split("s1", [group("g1", ["a", "b", "c"]), group("g2", ["d"])], [0.5, 0.5]),
      floating: [],
      panels: { a: panel("a"), b: panel("b"), c: panel("c"), d: panel("d") },
    };
  }

  /** jsdom rects are 0; a 300px-wide rect makes the midpoint 150, so a drop
   *  left of it lands "before" the target and right of it "after". */
  function mockRect(): void {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 300,
      height: 300,
      right: 300,
      bottom: 300,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
  }

  /** jsdom lacks window.DragEvent; dispatch a real MouseEvent so React's
   *  delegation fires onDragOver/onDrop with clientX/clientY intact. */
  function dragFire(el: Element, type: string, x: number, y: number): void {
    act(() => {
      el.dispatchEvent(
        new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y }),
      );
    });
  }

  function panelsIn(id: string): string[] | undefined {
    const n = findNodeById(dockStore.getState().layout.root, id);
    return n !== null && n.kind === "group" ? n.panels : undefined;
  }

  it("hovering a tab's left half shows an insertion hint; drop reorders within the group", () => {
    dockStore.setLayout(triLayout(), false);
    mockRect();
    const view = renderDock();
    const tabA = view.container.querySelector('.nv-tab[data-panel-id="a"]')!;
    const tabC = view.container.querySelector('.nv-tab[data-panel-id="c"]')!;

    fireEvent.dragStart(tabA);
    dragFire(tabC, "dragover", 10, 10); // left half of c → insert before c
    expect(tabC.className).toContain("nv-tab-insert-before");

    dragFire(tabC, "drop", 10, 10);
    expect(panelsIn("g1")).toEqual(["b", "a", "c"]);
    expect(dragStore.getState().dragging).toBeNull(); // drop ended the drag
    expect(tabC.className).not.toContain("nv-tab-insert"); // hint cleared
  });

  it("hovering the right half shows the after hint", () => {
    dockStore.setLayout(triLayout(), false);
    mockRect();
    const view = renderDock();
    const tabA = view.container.querySelector('.nv-tab[data-panel-id="a"]')!;
    const tabC = view.container.querySelector('.nv-tab[data-panel-id="c"]')!;

    fireEvent.dragStart(tabA);
    dragFire(tabC, "dragover", 250, 10);
    expect(tabC.className).toContain("nv-tab-insert-after");
  });

  it("dropping onto a tab of another group moves the panel into that group", () => {
    dockStore.setLayout(triLayout(), false);
    mockRect();
    const view = renderDock();
    const tabA = view.container.querySelector('.nv-tab[data-panel-id="a"]')!;
    const tabD = view.container.querySelector('.nv-tab[data-panel-id="d"]')!;

    fireEvent.dragStart(tabA);
    dragFire(tabD, "drop", 250, 10);

    expect(panelsIn("g1")).toEqual(["b", "c"]);
    expect(panelsIn("g2")).toEqual(["d", "a"]); // moveToGroup appends + activates
    const g2 = findNodeById(dockStore.getState().layout.root, "g2");
    expect(g2 !== null && g2.kind === "group" && g2.active).toBe("a");
  });

  it("dragEnd clears the hint; a self-drop leaves the order untouched", () => {
    dockStore.setLayout(triLayout(), false);
    mockRect();
    const view = renderDock();
    const tabA = view.container.querySelector('.nv-tab[data-panel-id="a"]')!;
    const tabB = view.container.querySelector('.nv-tab[data-panel-id="b"]')!;

    fireEvent.dragStart(tabA);
    dragFire(tabB, "dragover", 10, 10);
    expect(tabB.className).toContain("nv-tab-insert-before");

    fireEvent.dragEnd(tabA);
    expect(tabB.className).not.toContain("nv-tab-insert");
    expect(dragStore.getState().dragging).toBeNull();

    fireEvent.dragStart(tabA);
    dragFire(tabA, "drop", 10, 10); // drop on the dragged tab itself
    expect(panelsIn("g1")).toEqual(["a", "b", "c"]);
  });

  it("the wheel scrolls an overflowing strip horizontally (natural direction)", () => {
    dockStore.setLayout(triLayout(), false);
    mockRect();
    const view = renderDock();
    const strip = view.container.querySelector(".nv-tabstrip")!;
    Object.defineProperty(strip, "scrollWidth", { value: 400, configurable: true });
    Object.defineProperty(strip, "clientWidth", { value: 200, configurable: true });
    strip.scrollLeft = 100;

    act(() => {
      strip.dispatchEvent(new WheelEvent("wheel", { cancelable: true, bubbles: true, deltaY: 60 }));
    });
    expect(strip.scrollLeft).toBe(160); // natural: wheel-down scrolls forwards
  });
});

describe("DockRenderer type dropdown (Stage D)", () => {
  /** Two side-by-side single-panel groups — a clean retype/drop pair. */
  function pairLayout(): DockLayout {
    return {
      root: split("s1", [group("g1", ["a"]), group("g2", ["b"])], [0.5, 0.5]),
      floating: [],
      panels: { a: panel("a"), b: panel("b") },
    };
  }

  function selectOf(view: ReturnType<typeof renderDock>, panelId: string): HTMLSelectElement {
    return view.container.querySelector(
      `.nv-panel[data-panel-id="${panelId}"] .nv-panel-type`,
    )!;
  }

  it("every panel host carries a type dropdown listing all base types", () => {
    dockStore.setLayout(pairLayout(), false);
    const view = renderDock();
    const select = selectOf(view, "a");
    expect(select).toBeTruthy();
    const values = Array.from(select.options).map((o) => o.value);
    expect(values).toEqual(
      expect.arrayContaining(["connections", "tree", "queryEditor", "inspector"]),
    );
    expect(select.value).toBe("queryEditor"); // the panel's current type
  });

  it("floating panels carry the dropdown too", () => {
    dockStore.setLayout(
      { root: group("g1", ["b"]), floating: ["a"], panels: { a: panel("a"), b: panel("b") } },
      false,
    );
    const view = renderDock();
    expect(selectOf(view, "a")).toBeTruthy();
  });

  it("selecting a type converts the panel in place (engine retypePanel)", () => {
    dockStore.setLayout(pairLayout(), false);
    const view = renderDock();
    const select = selectOf(view, "a");

    fireEvent.change(select, { target: { value: "tree" } });

    const layout = dockStore.getState().layout;
    expect(layout.panels["a"].type).toBe("tree");
    expect(layout.panels["a"].title).toBe("Schema Tree"); // title follows type
    // Structure untouched — only the panel record changed.
    expect(layout.root && layout.root.kind === "split").toBe(true);
  });

  it("a tab group of 2+ registers its composite type; closing drops it", () => {
    // Merge a into b's group first via the engine, then inspect the dropdown.
    dockStore.setLayout(pairLayout(), false);
    dockStore.setLayout(dropOn(dockStore.getState().layout, "a", "b", "center"));
    const view = renderDock();
    // The merge activates the dragged panel — its host is the rendered one.
    const select = selectOf(view, "a");
    const values = Array.from(select.options).map((o) => o.value);
    // Composite named after its tabs ("b, a") is offered to every panel.
    expect(values).toContain("b, a");

    // Close panel "a": the group drops to one panel, the composite vanishes.
    act(() => {
      dockStore.setLayout(closePanel(dockStore.getState().layout, "a"));
    });
    const valuesAfter = Array.from(selectOf(view, "b").options).map((o) => o.value);
    expect(valuesAfter).not.toContain("b, a");
  });

  it("a stale composite type stays selectable on its panel", () => {
    // Panel "a" carries a composite type but its group holds only itself —
    // the derived collection would omit it; the dropdown must still offer it.
    dockStore.setLayout(
      {
        root: group("g1", ["a"]),
        floating: [],
        panels: { a: { id: "a", type: "Connections, Query Editor", title: "x" } },
      },
      false,
    );
    const view = renderDock();
    const select = selectOf(view, "a");
    expect(select.value).toBe("Connections, Query Editor");
    expect(Array.from(select.options).map((o) => o.value)).toContain("Connections, Query Editor");
  });
});

describe("DockRenderer split mirror (Stage E)", () => {
  function pairLayout(): DockLayout {
    return {
      root: split("s1", [group("g1", ["a"]), group("g2", ["b"])], [0.5, 0.5]),
      floating: [],
      panels: { a: panel("a"), b: panel("b") },
    };
  }

  /** Drag the mirror handle: pointerdown, then window pointermove/up. */
  function dragMirror(handle: Element, dx: number, dy: number): void {
    act(() => {
      fireEvent.pointerDown(handle, { clientX: 100, clientY: 100, pointerId: 7 });
      fireEvent(window, new PointerEvent("pointermove", { clientX: 100 + dx, clientY: 100 + dy }));
      fireEvent(window, new PointerEvent("pointerup", {}));
    });
  }

  it("docked panels carry the mirror handle; floating panels do not", () => {
    dockStore.setLayout(
      { root: group("g1", ["b"]), floating: ["a"], panels: { a: panel("a"), b: panel("b") } },
      false,
    );
    const view = renderDock();
    expect(
      view.container.querySelector('.nv-panel[data-panel-id="b"] .nv-mirror-handle'),
    ).not.toBeNull();
    expect(
      view.container.querySelector('.nv-panel[data-panel-id="a"] .nv-mirror-handle'),
    ).toBeNull();
  });

  it("dragging the handle outward splits into a same-type mirror", () => {
    dockStore.setLayout(pairLayout(), false);
    const view = renderDock();
    const handle = view.container
      .querySelector('.nv-panel[data-panel-id="a"] .nv-mirror-handle')!;

    dragMirror(handle, 80, 0); // right-dominant

    const layout = dockStore.getState().layout;
    const mirrorId = Object.keys(layout.panels).find((id) => id.startsWith("mirror:"));
    expect(mirrorId).toBeDefined();
    expect(layout.panels[mirrorId!].type).toBe("queryEditor"); // same live window
    expect(layout.panels[mirrorId!].title).toBe("a");
    // A new split exists holding the mirror beside the original.
    const root = layout.root!;
    expect(root.kind).toBe("split");
    const all = JSON.stringify(root);
    expect(all).toContain(mirrorId);
  });

  it("a click below the threshold mirrors right (GUI fix #192.1)", () => {
    dockStore.setLayout(pairLayout(), false);
    const view = renderDock();
    const handle = view.container
      .querySelector('.nv-panel[data-panel-id="a"] .nv-mirror-handle')!;

    dragMirror(handle, 5, 3); // below 12px — a click, not a drag

    const layout = dockStore.getState().layout;
    const mirrorId = Object.keys(layout.panels).find((id) => id.startsWith("mirror:"));
    expect(mirrorId).toBeDefined();
    expect(layout.panels[mirrorId!].type).toBe("queryEditor");
    // The click-mirror lands beside the source (a new split holds both).
    expect(JSON.stringify(layout.root)).toContain(mirrorId);
  });

  it("Enter/Space on the handle mirrors right (keyboard parity)", () => {
    dockStore.setLayout(pairLayout(), false);
    const view = renderDock();
    const handle = view.container
      .querySelector('.nv-panel[data-panel-id="a"] .nv-mirror-handle')!;

    act(() => {
      fireEvent.keyDown(handle, { key: "Enter" });
    });

    const mirrorId = Object.keys(dockStore.getState().layout.panels).find((id) =>
      id.startsWith("mirror:"),
    );
    expect(mirrorId).toBeDefined();
  });

  it("the mirror is an independent instance: close it, original stays", () => {
    dockStore.setLayout(pairLayout(), false);
    const view = renderDock();
    const handle = view.container
      .querySelector('.nv-panel[data-panel-id="a"] .nv-mirror-handle')!;
    dragMirror(handle, 0, 80); // bottom-dominant

    const layout = dockStore.getState().layout;
    const mirrorId = Object.keys(layout.panels).find((id) => id.startsWith("mirror:"))!;
    act(() => {
      dockStore.setLayout(closePanel(dockStore.getState().layout, mirrorId));
    });
    const after = dockStore.getState().layout;
    expect(after.panels[mirrorId]).toBeUndefined();
    expect(after.panels["a"]).toBeDefined();
    expect(after.panels["b"]).toBeDefined();
  });
});

describe("DockRenderer floating windows (GUI fix #192.2)", () => {
  const box = { x: 40, y: 60, w: 700, h: 500 };

  function floatLayout(): DockLayout {
    return {
      root: group("g1", ["b"]),
      floating: ["a"],
      floatBoxes: { a: { ...box } },
      panels: { a: panel("a"), b: panel("b") },
    };
  }

  /** jsdom rects are 0; fake a 1200x800 floating layer so clamp math is exact. */
  function mockLayerRect(): void {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 1200,
      height: 800,
      right: 1200,
      bottom: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
  }

  /** Press-and-drag on an element: pointerdown, then window pointermove/up. */
  function pressDrag(el: Element, dx: number, dy: number): void {
    act(() => {
      fireEvent.pointerDown(el, { clientX: 100, clientY: 100, pointerId: 9 });
      fireEvent(window, new PointerEvent("pointermove", { clientX: 100 + dx, clientY: 100 + dy }));
      fireEvent(window, new PointerEvent("pointerup", {}));
    });
  }

  it("floating panels render as positioned windows; docked ones do not", () => {
    dockStore.setLayout(floatLayout(), false);
    const view = renderDock();
    const hostA = view.container.querySelector<HTMLElement>('.nv-panel[data-panel-id="a"]')!;
    expect(hostA.classList.contains("nv-float-window")).toBe(true);
    expect(hostA.style.left).toBe("40px");
    expect(hostA.style.top).toBe("60px");
    expect(hostA.style.width).toBe("700px");
    expect(hostA.style.height).toBe("500px");
    expect(hostA.querySelector(".nv-float-resize")).not.toBeNull();
    const hostB = view.container.querySelector<HTMLElement>('.nv-panel[data-panel-id="b"]')!;
    expect(hostB.classList.contains("nv-float-window")).toBe(false);
    expect(hostB.style.left).toBe("");
    expect(hostB.querySelector(".nv-float-resize")).toBeNull();
  });

  it("dragging the header moves the window and the DOM follows the store", () => {
    dockStore.setLayout(floatLayout(), false);
    mockLayerRect();
    const view = renderDock();
    pressDrag(view.container.querySelector('.nv-panel[data-panel-id="a"] .nv-panel-head')!, 50, 40);
    expect(dockStore.getState().layout.floatBoxes?.["a"]).toEqual({ x: 90, y: 100, w: 700, h: 500 });
    const hostA = view.container.querySelector<HTMLElement>('.nv-panel[data-panel-id="a"]')!;
    expect(hostA.style.left).toBe("90px");
  });

  it("header buttons do not start a window drag (their own clicks work)", () => {
    dockStore.setLayout(floatLayout(), false);
    mockLayerRect();
    const view = renderDock();
    pressDrag(view.container.querySelector('.nv-panel[data-panel-id="a"] .nv-panel-close')!, 300, 300);
    expect(dockStore.getState().layout.floatBoxes?.["a"]).toEqual(box);
  });

  it("the resize grip grows the window; the minimum clamp holds", () => {
    dockStore.setLayout(floatLayout(), false);
    const view = renderDock();
    const grip = () =>
      view.container.querySelector('.nv-panel[data-panel-id="a"] .nv-float-resize')!;

    pressDrag(grip(), 100, 100); // 740x560 grip corner → +100/+100
    expect(dockStore.getState().layout.floatBoxes?.["a"]).toEqual({ x: 40, y: 60, w: 800, h: 600 });

    pressDrag(grip(), -640, -460); // far below minimum
    expect(dockStore.getState().layout.floatBoxes?.["a"]).toEqual({
      x: 40,
      y: 60,
      w: FLOAT_MIN_W,
      h: FLOAT_MIN_H,
    });
  });

  it("dragging clamps so the window stays reachable inside the layer", () => {
    dockStore.setLayout(floatLayout(), false);
    mockLayerRect();
    const view = renderDock();
    pressDrag(view.container.querySelector('.nv-panel[data-panel-id="a"] .nv-panel-head')!, 5000, 5000);
    const boxes = dockStore.getState().layout.floatBoxes;
    expect(boxes?.["a"]).toBeDefined();
    expect(boxes?.["a"]?.x).toBe(1200 - 80); // keep 80px visible
    expect(boxes?.["a"]?.y).toBe(800 - 32); // keep 32px visible
  });
});
