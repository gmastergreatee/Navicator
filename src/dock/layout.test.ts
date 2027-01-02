/**
 * M5 Stage A — dock engine tests. Pure reducer: invariants after every
 * operation, plus the adversarial cases from the stage plan (drop-on-self,
 * duplicate ids, empty layouts, close-last-panel, size normalization).
 */

import { describe, expect, it } from "vitest";
import {
  BASE_PANEL_TYPES,
  DockError,
  MIN_SPLIT,
  PANEL_ID,
  type DockLayout,
  activate,
  closePanel,
  cornerEdge,
  defaultLayout,
  deserializeLayout,
  dockFloating,
  dockToEmptyRoot,
  dropOn,
  emptyLayout,
  ensurePanel,
  findNodeById,
  findPanelOfType,
  floatPanel,
  defaultFloatBox,
  getFloatBox,
  moveFloatBox,
  isBasePanelType,
  moveToGroup,
  panelTypeCollection,
  resizeSplit,
  reorderPanel,
  retypePanel,
  serializeLayout,
  splitMirror,
  typeTitle,
} from "./layout";

/** Every operation must preserve these invariants. */
function expectValid(layout: DockLayout) {
  const panelIds: string[] = [];
  const walk = (node: DockLayout["root"]): void => {
    if (!node) return;
    if (node.kind === "group") {
      expect(node.panels.length).toBeGreaterThan(0);
      expect(node.panels).toContain(node.active);
      panelIds.push(...node.panels);
      return;
    }
    expect(node.children.length).toBeGreaterThanOrEqual(2);
    expect(node.dir === "h" || node.dir === "v").toBe(true);
    expect(node.sizes.length).toBe(node.children.length);
    const sum = node.sizes.reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 9);
    node.children.forEach(walk);
  };
  walk(layout.root);
  for (const id of Object.keys(layout.panels)) {
    const inTree = panelIds.filter((p) => p === id).length;
    const floating = layout.floating.filter((f) => f === id).length;
    expect(inTree + floating).toBe(1);
  }
  for (const f of layout.floating) expect(layout.panels[f]).toBeTruthy();
}

function normalLayout(): DockLayout {
  return defaultLayout("normal");
}

describe("defaultLayout", () => {
  it("builds a valid layout for every built-in mode", () => {
    for (const mode of ["minimal", "normal", "advanced"] as const) {
      const layout = defaultLayout(mode);
      expectValid(layout);
      expect(Object.keys(layout.panels)).toHaveLength(mode === "advanced" ? 4 : 3);
      // M6 Stage B: the diagram panel joins BASE_PANEL_TYPES but NOT the
      // built-in arrangements — it is retyped in place on demand. M8 Stage B/C:
      // history/snippets/queryLog are opt-in via ensurePanel — same, not in
      // defaults. R2.1: planViewer is opt-in the same way. R2.4: queryStore too.
      const expectedPresent: Record<string, boolean> = {
        connections: true,
        tree: true,
        queryEditor: true,
        inspector: mode === "advanced",
        diagram: false,
        history: false,
        snippets: false,
        queryLog: false,
        templateExplorer: false,
        planViewer: false,
        queryStore: false,
        indexes: false,
        stats: false,
        tuning: false,
        sessions: false,
        slowQueries: false,
        objectDetails: false,
      };
      for (const t of BASE_PANEL_TYPES) {
        const has = Object.values(layout.panels).some((p) => p.type === t);
        expect(has).toBe(expectedPresent[t]);
      }
    }
  });

  it("minimal starts with the connections panel visible (no collapse)", () => {
    const layout = defaultLayout("minimal");
    const root = layout.root!;
    expect(root.kind).toBe("split");
    if (root.kind === "split") expect(root.sizes[0]).toBeCloseTo(0.24, 6);
  });

  it("advanced has three columns", () => {
    const root = defaultLayout("advanced").root!;
    expect(root.kind === "split" && root.children).toHaveLength(3);
  });
});

describe("emptyLayout", () => {
  it("is empty and valid", () => {
    const layout = emptyLayout();
    expect(layout.root).toBeNull();
    expect(layout.floating).toEqual([]);
    expect(layout.panels).toEqual({});
    expectValid(layout);
  });
});

describe("activate", () => {
  it("switches the active tab and is a no-op when already active", () => {
    const layout = normalLayout();
    const g = findNodeById(layout.root, "g:sidebar")!;
    expect(g.kind === "group" && g.active).toBe("main:connections");
    const next = activate(layout, "main:tree");
    const g2 = findNodeById(next.root, "g:sidebar")!;
    expect(g2.kind === "group" && g2.active).toBe("main:tree");
    expect(activate(next, "main:tree")).toBe(next); // no-op identity
    expectValid(next);
  });

  it("throws on an unknown panel", () => {
    expect(() => activate(normalLayout(), "nope")).toThrow(DockError);
  });
});

describe("findPanelOfType", () => {
  it("finds the docked panel by base type", () => {
    const layout = normalLayout();
    expect(findPanelOfType(layout, "queryEditor")).toBe(PANEL_ID.queryEditor);
    expect(findPanelOfType(layout, "connections")).toBe(PANEL_ID.connections);
  });

  it("matches only the FIRST segment of a composite type (what renders)", () => {
    // Retype the workspace panel to the composite "history, queryEditor": it
    // renders history, so it is NOT the queryEditor host.
    let layout = normalLayout();
    layout = retypePanel(layout, PANEL_ID.queryEditor, "history, queryEditor");
    expect(findPanelOfType(layout, "queryEditor")).toBeNull();
    expect(findPanelOfType(layout, "history")).toBe(PANEL_ID.queryEditor);
  });

  it("finds floating panels when none is docked", () => {
    const layout = floatPanel(normalLayout(), PANEL_ID.queryEditor);
    expectValid(layout);
    expect(findPanelOfType(layout, "queryEditor")).toBe(PANEL_ID.queryEditor);
  });

  it("prefers tree order over the floating list", () => {
    // main:queryEditor floats; the docked extra panel wins.
    let layout = floatPanel(normalLayout(), PANEL_ID.queryEditor);
    layout = ensurePanel(layout, "extra:qe", "queryEditor", "Query Editor 2");
    expectValid(layout);
    expect(findPanelOfType(layout, "queryEditor")).toBe("extra:qe");
  });

  it("returns null on empty layouts and unknown types", () => {
    expect(findPanelOfType(emptyLayout(), "queryEditor")).toBeNull();
    expect(findPanelOfType(normalLayout(), "nope")).toBeNull();
  });
});

describe("closePanel", () => {
  it("removes the panel from a multi-tab group", () => {
    let layout = normalLayout();
    layout = dropOn(layout, "main:tree", "main:connections", "center");
    expectValid(layout);
    layout = closePanel(layout, "main:tree");
    expect(layout.panels["main:tree"]).toBeUndefined();
    expectValid(layout);
  });

  it("collapses the whole tree when the last panel closes", () => {
    let layout = normalLayout();
    for (const id of ["main:tree", "main:queryEditor"]) {
      layout = closePanel(layout, id);
    }
    layout = closePanel(layout, "main:connections");
    expect(layout.root).toBeNull();
    expect(layout.floating).toEqual([]);
    expect(Object.keys(layout.panels)).toHaveLength(0);
    expectValid(layout);
  });

  it("removes a floating panel from the float list", () => {
    let layout = floatPanel(normalLayout(), "main:queryEditor");
    expectValid(layout);
    layout = closePanel(layout, "main:queryEditor");
    expect(layout.floating).toEqual([]);
    expect(layout.panels["main:queryEditor"]).toBeUndefined();
    expectValid(layout);
  });
});

describe("moveToGroup", () => {
  it("merges a panel into another group and activates it", () => {
    const layout = normalLayout();
    const next = moveToGroup(layout, "main:tree", "g:editor");
    const g = findNodeById(next.root, "g:editor")!;
    expect(g.kind === "group" && g.panels).toContain("main:tree");
    expect(g.kind === "group" && g.active).toBe("main:tree");
    expectValid(next);
  });

  it("throws for a non-group target", () => {
    expect(() => moveToGroup(normalLayout(), "main:tree", "s:root")).toThrow(DockError);
  });
});

describe("reorderPanel", () => {
  /** A three-tab group — the smallest strip where before/after differ. */
  function tabLayout(): DockLayout {
    return {
      root: { kind: "group", id: "g1", panels: ["a", "b", "c"], active: "a" },
      floating: [],
      panels: {
        a: { id: "a", type: "tree", title: "A" },
        b: { id: "b", type: "tree", title: "B" },
        c: { id: "c", type: "tree", title: "C" },
      },
    };
  }

  it("inserts before and after the target tab within the group", () => {
    const before = reorderPanel(tabLayout(), "a", "c", true);
    const g = findNodeById(before.root, "g1")!;
    expect(g.kind === "group" && g.panels).toEqual(["b", "a", "c"]);
    expect(g.kind === "group" && g.active).toBe("a"); // selection survives
    expectValid(before);

    const after = reorderPanel(tabLayout(), "c", "a", false);
    const g2 = findNodeById(after.root, "g1")!;
    expect(g2.kind === "group" && g2.panels).toEqual(["a", "c", "b"]);
    expectValid(after);
  });

  it("a self-drop is identity; an unknown panel throws", () => {
    const layout = tabLayout();
    expect(reorderPanel(layout, "b", "b", true)).toBe(layout);
    expect(() => reorderPanel(layout, "nope", "b", true)).toThrow(DockError);
    expect(() => reorderPanel(layout, "b", "nope", true)).toThrow(DockError);
  });

  it("a cross-group target moves the panel into that group", () => {
    const next = reorderPanel(normalLayout(), "main:tree", "main:queryEditor", true);
    const g = findNodeById(next.root, "g:editor")!;
    expect(g.kind === "group" && g.panels).toContain("main:tree");
    expect(g.kind === "group" && g.active).toBe("main:tree");
    expectValid(next);
  });

  it("a floating panel has no strip — identity", () => {
    const layout = floatPanel(normalLayout(), "main:tree");
    expect(reorderPanel(layout, "main:tree", "main:queryEditor", true)).toBe(layout);
  });
});

describe("dropOn", () => {
  it("merges into the target group (center)", () => {
    const layout = defaultLayout("advanced");
    const next = dropOn(layout, "main:inspector", "main:connections", "center");
    const g = findNodeById(next.root, "g:sidebar")!;
    expect(g.kind === "group" && g.panels).toContain("main:inspector");
    expectValid(next);
  });

  it("splits beside the target (edges, all four)", () => {
    for (const zone of ["top", "bottom", "left", "right"] as const) {
      const next = dropOn(normalLayout(), "main:queryEditor", "main:tree", zone);
      expectValid(next);
      // The dragged panel now lives in its own group.
      const groups = collectGroups(next.root);
      const own = groups.find((g) => g.panels.includes("main:queryEditor"));
      expect(own?.panels).toEqual(["main:queryEditor"]);
    }
  });

  it("resolves corners to dominant edges", () => {
    expect(cornerEdge("topLeft")).toBe("top");
    expect(cornerEdge("bottomRight")).toBe("bottom");
    expect(cornerEdge("topRight")).toBe("top");
    expect(cornerEdge("bottomLeft")).toBe("bottom");
    const next = dropOn(normalLayout(), "main:queryEditor", "main:tree", "topRight");
    expectValid(next);
  });

  it("drop on self is a no-op (identity)", () => {
    const layout = normalLayout();
    expect(dropOn(layout, "main:tree", "main:tree", "center")).toBe(layout);
    expect(dropOn(layout, "main:tree", "main:tree", "left")).toBe(layout);
  });

  it("throws on unknown ids", () => {
    const layout = normalLayout();
    expect(() => dropOn(layout, "ghost", "main:tree", "center")).toThrow(DockError);
    expect(() => dropOn(layout, "main:tree", "ghost", "center")).toThrow(DockError);
  });

  it("re-docks a floating panel", () => {
    let layout = floatPanel(normalLayout(), "main:queryEditor");
    expectValid(layout);
    layout = dockFloating(layout, "main:queryEditor", "main:connections", "center");
    expect(layout.floating).toEqual([]);
    const g = findNodeById(layout.root, "g:sidebar")!;
    expect(g.kind === "group" && g.panels).toContain("main:queryEditor");
    expectValid(layout);
  });

  it("dockFloating throws when the panel is docked", () => {
    expect(() => dockFloating(normalLayout(), "main:queryEditor", "main:tree", "center")).toThrow(
      DockError,
    );
  });
});

describe("dockToEmptyRoot (dockBack dead-end fix)", () => {
  it("re-attaches a floating panel as the root when the tree is empty", () => {
    // The real dead-end: float every panel, then dock one back — dockFloating
    // has no target, so the engine re-attaches it as the fresh root group.
    let layout = normalLayout();
    for (const id of [PANEL_ID.connections, PANEL_ID.tree, PANEL_ID.queryEditor]) {
      layout = floatPanel(layout, id);
    }
    expect(layout.root).toBeNull();
    expect(layout.floating).toHaveLength(3);
    const next = dockToEmptyRoot(layout, PANEL_ID.tree);
    expect(next.root).toMatchObject({ kind: "group", panels: [PANEL_ID.tree] });
    expect(next.floating).toEqual([PANEL_ID.connections, PANEL_ID.queryEditor]);
    expect(next.panels[PANEL_ID.tree]).toBeDefined();
    expectValid(next);
  });

  it("is a no-op (same reference) when the tree is non-empty", () => {
    const layout = floatPanel(normalLayout(), PANEL_ID.queryEditor);
    expect(dockToEmptyRoot(layout, PANEL_ID.queryEditor)).toBe(layout);
    expect(layout.root).not.toBeNull();
  });

  it("throws for docked and unknown panels", () => {
    const layout = normalLayout();
    expect(() => dockToEmptyRoot(layout, PANEL_ID.tree)).toThrow(DockError); // docked
    expect(() => dockToEmptyRoot(layout, "ghost")).toThrow(DockError); // unknown
  });
});

describe("splitMirror", () => {
  it("creates an adjacent mirror of the same type", () => {
    const layout = normalLayout();
    const next = splitMirror(layout, "main:queryEditor", "right", "main:queryEditor:2");
    expect(next.panels["main:queryEditor:2"].type).toBe("queryEditor");
    expectValid(next);
    // The mirror is a sibling of the original's group.
    const groups = collectGroups(next.root);
    const mirrorGroup = groups.find((g) => g.panels.includes("main:queryEditor:2"));
    expect(mirrorGroup?.panels).toEqual(["main:queryEditor:2"]);
  });

  it("throws on duplicate id or undocked panel", () => {
    const layout = normalLayout();
    expect(() => splitMirror(layout, "main:queryEditor", "right", "main:queryEditor")).toThrow(
      DockError,
    );
    expect(() => splitMirror(layout, "ghost", "right", "x")).toThrow(DockError);
  });
});

describe("floatPanel", () => {
  it("floats and re-floats idempotently", () => {
    const layout = floatPanel(normalLayout(), "main:queryEditor");
    expect(layout.floating).toEqual(["main:queryEditor"]);
    expect(layout.panels["main:queryEditor"]).toBeTruthy();
    expectValid(layout);
    expect(floatPanel(layout, "main:queryEditor")).toBe(layout);
  });
});

describe("float window geometry (GUI fix #192.2)", () => {
  it("floatPanel gives the panel a cascade default window box", () => {
    const layout = floatPanel(normalLayout(), "main:queryEditor");
    expect(layout.floatBoxes?.["main:queryEditor"]).toEqual(defaultFloatBox(0));
    expect(getFloatBox(layout, "main:queryEditor")).toEqual(defaultFloatBox(0));
    expectValid(layout);
  });

  it("successive floats cascade to distinct default boxes", () => {
    let layout = floatPanel(normalLayout(), "main:connections");
    layout = floatPanel(layout, "main:tree");
    expect(layout.floatBoxes?.["main:connections"]).toEqual(defaultFloatBox(0));
    expect(layout.floatBoxes?.["main:tree"]).toEqual(defaultFloatBox(1));
    expect(getFloatBox(layout, "main:tree").x).toBeGreaterThan(
      getFloatBox(layout, "main:connections").x,
    );
  });

  it("getFloatBox falls back to the cascade default when no box is stored", () => {
    // Old persisted sessions deserialize without floatBoxes — geometry must
    // still resolve deterministically (no crash, no NaN positioning).
    const layout = floatPanel(normalLayout(), "main:tree");
    const legacy: DockLayout = {
      root: layout.root,
      floating: ["main:tree"],
      panels: layout.panels,
    };
    expect(getFloatBox(legacy, "main:tree")).toEqual(defaultFloatBox(0));
  });

  it("moveFloatBox stores and overwrites the window box", () => {
    let layout = floatPanel(normalLayout(), "main:tree");
    layout = moveFloatBox(layout, "main:tree", { x: 40, y: 60, w: 700, h: 500 });
    expect(layout.floatBoxes?.["main:tree"]).toEqual({ x: 40, y: 60, w: 700, h: 500 });
    expect(getFloatBox(layout, "main:tree")).toEqual({ x: 40, y: 60, w: 700, h: 500 });
    // Overwrite replaces the whole box.
    layout = moveFloatBox(layout, "main:tree", { x: 10, y: 20, w: 300, h: 200 });
    expect(getFloatBox(layout, "main:tree")).toEqual({ x: 10, y: 20, w: 300, h: 200 });
    expectValid(layout);
  });

  it("moveFloatBox throws on unknown or docked panels", () => {
    const layout = normalLayout();
    expect(() => moveFloatBox(layout, "ghost", defaultFloatBox(0))).toThrow(DockError);
    expect(() => moveFloatBox(layout, "main:tree", defaultFloatBox(0))).toThrow(DockError);
    expect(layout.floatBoxes).toBeUndefined(); // untouched on failure
  });

  it("closing a floating panel drops its box; re-docking drops it too", () => {
    let layout = floatPanel(defaultLayout("advanced"), "main:tree");
    layout = floatPanel(layout, "main:inspector");
    layout = closePanel(layout, "main:tree");
    expect(layout.floatBoxes?.["main:tree"]).toBeUndefined();
    expect(layout.floatBoxes?.["main:inspector"]).toBeTruthy();
    // Re-dock the remaining floating panel: its box goes with it.
    layout = dropOn(layout, "main:inspector", "main:connections", "center");
    expect(layout.floatBoxes?.["main:inspector"]).toBeUndefined();
    expectValid(layout);
  });

  it("detaching one panel keeps the others' boxes (detach preserves geometry)", () => {
    let layout = floatPanel(normalLayout(), "main:connections");
    layout = floatPanel(layout, "main:tree");
    layout = moveFloatBox(layout, "main:connections", { x: 5, y: 7, w: 400, h: 300 });
    // dropOn detaches the dragged panel first — the OTHER floating panel's
    // stored box must survive the detach.
    layout = dropOn(layout, "main:connections", "main:queryEditor", "center");
    expect(layout.floatBoxes?.["main:tree"]).toEqual(defaultFloatBox(1));
    expect(layout.floatBoxes?.["main:connections"]).toBeUndefined();
  });
});

describe("retypePanel", () => {
  it("changes the type and refreshes the title", () => {
    const next = retypePanel(normalLayout(), "main:tree", "queryEditor");
    expect(next.panels["main:tree"].type).toBe("queryEditor");
    expect(next.panels["main:tree"].title).toBe("Query Editor");
    expectValid(next);
  });

  it("keeps an explicit title when given", () => {
    const next = retypePanel(normalLayout(), "main:tree", "queryEditor", "My Query");
    expect(next.panels["main:tree"].title).toBe("My Query");
  });

  it("retypes to the M6 diagram panel with its human title", () => {
    expect(isBasePanelType("diagram")).toBe(true);
    const next = retypePanel(normalLayout(), "main:tree", "diagram");
    expect(next.panels["main:tree"].type).toBe("diagram");
    expect(next.panels["main:tree"].title).toBe("ER Diagram");
    expect(panelTypeCollection(normalLayout())).toContain("diagram");
    expectValid(next);
  });
});

describe("type dropdown collection", () => {
  it("offers exactly the base types, no tab-group composites", () => {
    const layout = normalLayout();
    // The built-in sidebar group (connections+tree) used to contribute a
    // composite entry; the dropdown now lists base types only.
    expect(panelTypeCollection(layout)).toEqual([...BASE_PANEL_TYPES]);
    expect(panelTypeCollection(layout)).not.toContain("Connections, Schema Tree");
    expect(new Set(panelTypeCollection(layout)).size).toBe(panelTypeCollection(layout).length);
    // Merging panels into a tab group never adds a composite option either.
    const adv = defaultLayout("advanced");
    const merged = dropOn(adv, "main:queryEditor", "main:inspector", "center");
    expect(panelTypeCollection(merged)).toEqual([...BASE_PANEL_TYPES]);
  });

  it("a legacy composite type stays retypeable via its first segment", () => {
    // Panels persisted with a composite name still render by first segment;
    // retypePanel accepts any string, so conversion back to a base type works.
    const layout = retypePanel(normalLayout(), "main:tree", "Connections, Schema Tree");
    expect(layout.panels["main:tree"].type).toBe("Connections, Schema Tree");
    expect(layout.panels["main:tree"].title).toBe("Connections, Schema Tree");
    const back = retypePanel(layout, "main:tree", "tree");
    expect(back.panels["main:tree"].type).toBe("tree");
  });
});

describe("resizeSplit", () => {
  it("clamps to MIN_SPLIT and re-normalizes", () => {
    const next = resizeSplit(normalLayout(), "s:root", 0, 0.99);
    const root = next.root!;
    expect(root.kind === "split" && root.sizes[0]).toBeCloseTo(1 - MIN_SPLIT, 9);
    expectValid(next);
    const tiny = resizeSplit(normalLayout(), "s:root", 0, 0.001);
    const r = tiny.root!;
    expect(r.kind === "split" && r.sizes[0]).toBeCloseTo(MIN_SPLIT, 9);
    expectValid(tiny);
    // In-range values pass through untouched.
    const mid = resizeSplit(normalLayout(), "s:root", 0, 0.5);
    const m = mid.root!;
    expect(m.kind === "split" && m.sizes[0]).toBeCloseTo(0.5, 9);
  });

  it("explicit zero collapses the slot and redistributes the rest (adversarial)", () => {
    const two = resizeSplit(normalLayout(), "s:root", 0, 0);
    const r2 = two.root!;
    expect(r2.kind === "split" && r2.sizes).toEqual([0, 1]);
    expectValid(two);

    const three = resizeSplit(defaultLayout("advanced"), "s:root", 1, 0);
    const r3 = three.root!;
    expect(r3.kind === "split" && r3.sizes[1]).toBe(0);
    expect(r3.kind === "split" && r3.sizes[0] + r3.sizes[2]).toBeCloseTo(1, 9);
    expectValid(three);
  });

  it("a three-child resize moves ONLY the dragged boundary (user report)", () => {
    /**
     * Advanced mode is [sidebar, editor, inspector] = [0.22, 0.56, 0.22].
     * Widening the inspector (dragging the editor|inspector bar left) must NOT
     * touch the Connections sidebar — the old proportional redistribution made
     * the sidebar shrink too ("the Connections panel changes in a weird way").
     */
    const layout = defaultLayout("advanced");
    const growEditor = resizeSplit(layout, "s:root", 1, 0.7);
    expect(growEditor.root && growEditor.root.kind === "split").toBe(true);
    const g = growEditor.root as Extract<DockLayout["root"], { kind: "split" }>;
    expect(g.sizes[0]).toBe(0.22); // sidebar untouched — the whole point
    expect(g.sizes[1]).toBeCloseTo(0.7, 9);
    expect(g.sizes[2]).toBeCloseTo(0.08, 9);
    expectValid(growEditor);

    // The inverse: shrink the editor to widen the inspector; sidebar fixed.
    const widenInspector = resizeSplit(layout, "s:root", 1, 0.3);
    const w = widenInspector.root as Extract<DockLayout["root"], { kind: "split" }>;
    expect(w.sizes[0]).toBe(0.22);
    expect(w.sizes[1]).toBeCloseTo(0.3, 9);
    expect(w.sizes[2]).toBeCloseTo(0.48, 9);
    expectValid(widenInspector);

    // Overshoot: the neighbour clamps at MIN_SPLIT and the dragged slot gives
    // the deficit back — the 1-sum invariant holds exactly.
    const overshoot = resizeSplit(layout, "s:root", 1, 0.95);
    const r = overshoot.root!;
    expect(r.kind === "split" && r.sizes[1]).toBeCloseTo(0.72, 9);
    expect(r.kind === "split" && r.sizes[2]).toBe(MIN_SPLIT);
    expect(r.kind === "split" && r.sizes[0]).toBe(0.22);
    expectValid(overshoot);
  });

  it("throws on non-split id or bad index", () => {
    expect(() => resizeSplit(normalLayout(), "g:sidebar", 0, 0.5)).toThrow(DockError);
    expect(() => resizeSplit(normalLayout(), "s:root", 5, 0.5)).toThrow(DockError);
  });
});

describe("serialize / deserialize", () => {
  it("round-trips a mutated layout", () => {
    let layout = dropOn(normalLayout(), "main:queryEditor", "main:tree", "right");
    layout = floatPanel(layout, "main:connections");
    const json = serializeLayout(layout);
    const back = deserializeLayout(json, emptyLayout());
    expect(back).toEqual(layout);
    expectValid(back);
  });

  it("float geometry survives serialization; v1 payloads keep working", () => {
    let layout = floatPanel(normalLayout(), "main:tree");
    layout = moveFloatBox(layout, "main:tree", { x: 123, y: 45, w: 640, h: 480 });
    const back = deserializeLayout(serializeLayout(layout), emptyLayout());
    expect(back.floatBoxes?.["main:tree"]).toEqual({ x: 123, y: 45, w: 640, h: 480 });
    // v1 payload (no floatBoxes key at all) deserializes with geometry absent —
    // getFloatBox then falls back to the cascade default.
    const v1 = JSON.stringify({
      v: 1,
      root: null,
      floating: ["main:tree"],
      panels: { "main:tree": { id: "main:tree", type: "tree", title: "Schema Tree" } },
    });
    const legacy = deserializeLayout(v1, emptyLayout());
    expect(legacy.floatBoxes).toBeUndefined();
    expect(getFloatBox(legacy, "main:tree")).toEqual(defaultFloatBox(0));
  });

  it("malformed or stale float boxes are dropped, not trusted", () => {
    const base = {
      v: 1,
      root: null,
      floating: ["p", "q"],
      panels: {
        p: { id: "p", type: "tree", title: "t" },
        q: { id: "q", type: "tree", title: "t" },
      },
    };
    const back = deserializeLayout(
      JSON.stringify({
        ...base,
        floatBoxes: {
          p: { x: 1, y: 2, w: 3, h: 4 }, // valid
          q: { x: "nope", y: 2, w: 3, h: 4 }, // bad coordinate
          ghost: { x: 0, y: 0, w: 10, h: 10 }, // stale: not floating
        },
      }),
      emptyLayout(),
    );
    expect(back.floatBoxes).toEqual({ p: { x: 1, y: 2, w: 3, h: 4 } });
    // A non-object floatBoxes payload is ignored entirely.
    const junk = deserializeLayout(
      JSON.stringify({ ...base, floatBoxes: "nope" }),
      emptyLayout(),
    );
    expect(junk.floatBoxes).toBeUndefined();
  });

  it("falls back on malformed input", () => {
    const fallback = normalLayout();
    for (const bad of [
      "",
      "not json",
      JSON.stringify({ v: 2, root: null, floating: [], panels: {} }),
      JSON.stringify({ v: 1, root: { kind: "group", id: "g", panels: ["ghost"], active: "ghost" }, floating: [], panels: {} }),
      JSON.stringify({
        v: 1,
        root: { kind: "split", id: "s", dir: "x", children: [
          { kind: "group", id: "a", panels: ["p"], active: "p" },
          { kind: "group", id: "b", panels: ["p"], active: "p" },
        ], sizes: [0.5, 0.5] }, floating: [], panels: { p: { id: "p", type: "tree", title: "t" } },
      }),
      JSON.stringify({
        v: 1,
        root: { kind: "split", id: "s", dir: "h", children: [
          { kind: "group", id: "a", panels: ["p"], active: "p" },
          { kind: "group", id: "b", panels: ["q"], active: "q" },
        ], sizes: [0.5, -1] },
        floating: [],
        panels: { p: { id: "p", type: "tree", title: "t" }, q: { id: "q", type: "tree", title: "t" } },
      }),
      JSON.stringify({ v: 1, root: null, floating: ["ghost"], panels: {} }),
      JSON.stringify({ v: 1, root: null, floating: ["p", "p"], panels: { p: { id: "p", type: "tree", title: "t" } } }),
    ]) {
      expect(deserializeLayout(bad, fallback)).toBe(fallback);
    }
  });
});

describe("type helpers", () => {
  it("isBasePanelType matches the base list", () => {
    expect(isBasePanelType("connections")).toBe(true);
    expect(isBasePanelType("Connections, Query Editor")).toBe(false);
  });

  it("typeTitle maps every base type and composites to human labels", () => {
    expect(typeTitle("queryLog")).toBe("Query Log");
    expect(typeTitle("connections, queryLog")).toBe("Connections, Query Log");
    for (const type of [...BASE_PANEL_TYPES, "queryLog"]) {
      expect(typeTitle(type)).not.toBe(type);
    }
  });
});

describe("ensurePanel (M8 Stage B opt-in panels)", () => {
  it("tabs the panel into the editor group and makes it active", () => {
    const layout = normalLayout();
    const next = ensurePanel(layout, "main:history", "history", "Query History");
    expectValid(next);
    expect(next.panels["main:history"]).toEqual({
      id: "main:history",
      type: "history",
      title: "Query History",
    });
    const groups = collectGroups(next.root);
    const g = groups.find((x) => x.panels.includes("main:history"));
    expect(g).toBeDefined();
    expect(g!.panels).toContain("main:queryEditor");
  });

  it("activates the new panel in its group", () => {
    const layout = normalLayout();
    const next = ensurePanel(layout, PANEL_ID.snippets, "snippets", "Snippets");
    const walk = (node: DockLayout["root"]): void => {
      if (!node || node.kind !== "group") {
        if (node && node.kind === "split") node.children.forEach(walk);
        return;
      }
      if (node.panels.includes("main:snippets")) expect(node.active).toBe("main:snippets");
    };
    walk(next.root);
  });

  it("is idempotent — a second call returns the very same layout", () => {
    const layout = normalLayout();
    const once = ensurePanel(layout, "main:history", "history", "Query History");
    const twice = ensurePanel(once, "main:history", "history", "Query History");
    expect(twice).toBe(once);
  });

  it("leaves a floating panel floating (still idempotent)", () => {
    const layout = floatPanel(normalLayout(), PANEL_ID.tree);
    const next = ensurePanel(layout, PANEL_ID.tree, "tree", "Schema Tree");
    expect(next).toBe(layout);
    expect(next.floating).toContain(PANEL_ID.tree);
  });

  it("falls back to the tree group when the editor anchor is closed", () => {
    const layout = closePanel(normalLayout(), PANEL_ID.queryEditor);
    const next = ensurePanel(layout, "main:history", "history", "Query History");
    expectValid(next);
    const groups = collectGroups(next.root);
    const g = groups.find((x) => x.panels.includes("main:history"));
    expect(g).toBeDefined();
    expect(g!.panels).toContain("main:tree");
  });

  it("splits beside the root when no anchor group exists at all", () => {
    // Float everything: no docked group remains as an anchor.
    let layout = normalLayout();
    for (const id of Object.keys(layout.panels)) layout = floatPanel(layout, id);
    const next = ensurePanel(layout, "main:snippets", "snippets", "Snippets");
    expectValid(next);
    expect(next.panels["main:snippets"]).toBeTruthy();
    expect(next.floating).not.toContain("main:snippets");
  });

  it("becomes the root group of an empty layout", () => {
    const next = ensurePanel(emptyLayout(), "main:history", "history", "Query History");
    expectValid(next);
    expect(next.root!.kind).toBe("group");
    expect(next.floating).toEqual([]);
  });
});

// --- helpers -------------------------------------------------------------

function collectGroups(root: DockLayout["root"]): { panels: string[] }[] {
  const out: { panels: string[] }[] = [];
  const walk = (node: DockLayout["root"]): void => {
    if (!node) return;
    if (node.kind === "group") out.push({ panels: node.panels });
    else node.children.forEach(walk);
  };
  walk(root);
  return out;
}
