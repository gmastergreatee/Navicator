/**
 * Mode contract tests (docs/ui-design.md, "UI modes"):
 * - three built-ins in display order, Minimal default;
 * - the connection list (sidebar) is visible in EVERY built-in mode —
 *   connecting must never depend on the active mode;
 * - the status bar is visible in EVERY built-in mode (product decision);
 * - layout visibility grows monotonically Minimal ⊆ Normal ⊆ Advanced;
 * - Minimal starts with the sidebar collapsed, others expanded;
 * - custom modes inherit Advanced defaults, merge partial layouts, and
 *   built-ins win id collisions.
 */

import { describe, expect, it } from "vitest";
import {
  BUILTIN_MODES,
  DEFAULT_MODE_ID,
  allModes,
  customModeToDef,
  findMode,
} from "./modes";

describe("built-in modes", () => {
  it("ships exactly Minimal, Normal, Advanced in that order", () => {
    expect(BUILTIN_MODES.map((m) => m.id)).toEqual(["minimal", "normal", "advanced"]);
    expect(BUILTIN_MODES.every((m) => m.builtin)).toBe(true);
  });

  it("defaults to an id that exists among the built-ins", () => {
    expect(BUILTIN_MODES.some((m) => m.id === DEFAULT_MODE_ID)).toBe(true);
  });

  it("shows the connection list in every built-in mode", () => {
    for (const m of BUILTIN_MODES) {
      expect(m.layout.sidebar, `mode ${m.id} hides the sidebar`).toBe(true);
    }
  });

  it("shows the status bar in every built-in mode", () => {
    for (const m of BUILTIN_MODES) {
      expect(m.layout.statusBar, `mode ${m.id} hides the status bar`).toBe(true);
    }
  });

  it("starts Minimal with the sidebar collapsed and the loud modes expanded", () => {
    expect(BUILTIN_MODES[0].layout.sidebarCollapsed).toBe(true);
    expect(BUILTIN_MODES[1].layout.sidebarCollapsed).toBe(false);
    expect(BUILTIN_MODES[2].layout.sidebarCollapsed).toBe(false);
  });

  it("keeps layout visibility monotonic: Minimal ⊆ Normal ⊆ Advanced", () => {
    const [minimal, normal, advanced] = BUILTIN_MODES;
    // Visibility flags only — `sidebarCollapsed` is an inverted default-state
    // knob (true = collapsed), checked separately above.
    const visibilityFlags: Array<keyof typeof minimal.layout> = [
      "sidebar",
      "statusBar",
      "inspector",
      "editorToolbar",
      "sidePanels",
      "welcomeTips",
    ];
    for (const flag of visibilityFlags) {
      if (minimal.layout[flag]) expect(normal.layout[flag], `normal.${flag}`).toBe(true);
      if (normal.layout[flag]) expect(advanced.layout[flag], `advanced.${flag}`).toBe(true);
    }
    // And the tiers actually differ — otherwise the presets are a fiction.
    expect(normal.layout.inspector).toBe(false);
    expect(advanced.layout.inspector).toBe(true);
    expect(advanced.layout.editorToolbar).toBe(true);
    expect(advanced.layout.sidePanels).toBe(true);
    expect(advanced.layout.welcomeTips).toBe(true);
    expect(normal.layout.welcomeTips).toBe(false);
  });

  it("gives Minimal compact density and the loud modes comfortable", () => {
    expect(BUILTIN_MODES[0].density).toBe("compact");
    expect(BUILTIN_MODES[1].density).toBe("comfortable");
    expect(BUILTIN_MODES[2].density).toBe("comfortable");
  });
});

describe("custom modes", () => {
  it("inherits Advanced defaults when the stored layout is absent", () => {
    const def = customModeToDef({ id: "x", name: "X", mode: {} });
    expect(def.builtin).toBe(false);
    expect(def.layout).toEqual(BUILTIN_MODES[2].layout);
    expect(def.density).toBe("comfortable");
  });

  it("merges a partial layout over the defaults without mutating them", () => {
    const def = customModeToDef({
      id: "x",
      name: "X",
      mode: { layout: { inspector: false }, density: "compact" },
    });
    expect(def.layout.inspector).toBe(false);
    expect(def.layout.sidebar).toBe(true);
    expect(def.layout.statusBar).toBe(true);
    expect(def.density).toBe("compact");
    // The shared default object must not have been mutated.
    expect(BUILTIN_MODES[2].layout.inspector).toBe(true);
  });

  it("treats junk density and junk mode payloads as comfortable defaults", () => {
    expect(customModeToDef({ id: "x", name: "X", mode: { density: "plaid" } }).density).toBe(
      "comfortable",
    );
    expect(customModeToDef({ id: "x", name: "X", mode: null }).layout.sidebar).toBe(true);
    expect(customModeToDef({ id: "x", name: "X", mode: undefined }).layout.sidebar).toBe(true);
  });

  it("de-duplicates by id with built-ins winning", () => {
    const modes = allModes([{ id: "advanced", name: "Impostor", mode: {} }]);
    expect(modes.map((m) => m.id)).toEqual(["minimal", "normal", "advanced"]);
    expect(modes.find((m) => m.id === "advanced")?.name).toBe("Advanced");
    expect(modes).toHaveLength(3);
  });

  it("appends custom modes after the built-ins", () => {
    const modes = allModes([{ id: "c1", name: "C1", mode: {} }]);
    expect(modes.map((m) => m.id)).toEqual(["minimal", "normal", "advanced", "c1"]);
  });
});

describe("findMode", () => {
  it("falls back to the first built-in for unknown ids", () => {
    expect(findMode(BUILTIN_MODES, "nope").id).toBe(DEFAULT_MODE_ID);
  });

  it("finds built-ins and customs alike", () => {
    const modes = allModes([{ id: "c1", name: "C1", mode: {} }]);
    expect(findMode(modes, "normal").id).toBe("normal");
    expect(findMode(modes, "c1").id).toBe("c1");
  });
});
