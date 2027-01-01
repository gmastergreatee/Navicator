/**
 * Settings merge/migration tests (docs/roadmap/m1-app-shell.md acceptance:
 * "settings migration"). The stored document may be older, malformed, or
 * entirely absent — merging must never throw and must always produce a
 * complete, valid UiSettings.
 */

import { describe, expect, it } from "vitest";

import { DEFAULT_SETTINGS, mergeSettings } from "./settings";

describe("mergeSettings", () => {
  it("null, undefined and garbage inputs all yield defaults", () => {
    expect(mergeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(mergeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
    expect(mergeSettings("oops")).toEqual(DEFAULT_SETTINGS);
    expect(mergeSettings(42)).toEqual(DEFAULT_SETTINGS);
    expect(mergeSettings([])).toEqual(DEFAULT_SETTINGS);
  });

  it("defaults are deep-copied per call (no shared mutation)", () => {
    const a = mergeSettings(null);
    a.theme.schemes.push({ id: "x", name: "x", tokens: {} });
    a.theme.overrides["window:main"] = { accent: "#000000" };
    expect(DEFAULT_SETTINGS.theme.schemes).toHaveLength(0);
    expect(Object.keys(DEFAULT_SETTINGS.theme.overrides)).toHaveLength(0);
  });

  it("valid stored data round-trips", () => {
    const stored = {
      mode: "advanced",
      theme: {
        base: "harbor",
        variant: "light",
        schemes: [],
        overrides: { "window:main": { accent: "#111111" } },
      },
      fonts: { ui: "Inter", editor: "Mono", editorSize: 14, lineHeight: 1.4 },
      density: "comfortable",
    };
    const m = mergeSettings(stored);
    expect(m.mode).toBe("advanced");
    expect(m.theme.base).toBe("harbor");
    expect(m.theme.variant).toBe("light");
    expect(m.theme.overrides["window:main"].accent).toBe("#111111");
    expect(m.fonts.ui).toBe("Inter");
    expect(m.fonts.editorSize).toBe(14);
    expect(m.density).toBe("comfortable");
  });

  it("invalid theme base and variant fall back to defaults", () => {
    const m = mergeSettings({
      theme: { base: "nope", variant: "weird" },
    });
    expect(m.theme.base).toBe(DEFAULT_SETTINGS.theme.base);
    expect(m.theme.variant).toBe(DEFAULT_SETTINGS.theme.variant);
  });

  it("empty mode string falls back to the default mode", () => {
    expect(mergeSettings({ mode: "" }).mode).toBe(DEFAULT_SETTINGS.mode);
  });

  it("malformed schemes are dropped, valid ones kept", () => {
    const m = mergeSettings({
      theme: {
        schemes: [
          null,
          5,
          { id: "a" }, // no name -> dropped
          { id: "b", name: "ok" },
          { id: "c", name: "f", tokens: "not-an-object", density: "compact" },
        ],
      },
    });
    expect(m.theme.schemes).toHaveLength(2);
    expect(m.theme.schemes[0].id).toBe("b");
    expect(m.theme.schemes[0].tokens).toEqual({});
    expect(m.theme.schemes[1].id).toBe("c");
    expect(m.theme.schemes[1].tokens).toEqual({});
    expect(m.theme.schemes[1].density).toBe("compact");
  });

  it("non-object override scopes are ignored", () => {
    const m = mergeSettings({
      theme: { overrides: { "window:main": 5, "tab:x": { accent: "#222222" } } },
    });
    expect(Object.keys(m.theme.overrides)).toEqual(["tab:x"]);
    expect(m.theme.overrides["tab:x"].accent).toBe("#222222");
  });

  it("font values are clamped to sane ranges", () => {
    const m = mergeSettings({
      fonts: { editorSize: 500, lineHeight: -2, ui: "   ", editor: "x" },
    });
    expect(m.fonts.editorSize).toBe(DEFAULT_SETTINGS.fonts.editorSize);
    expect(m.fonts.lineHeight).toBe(DEFAULT_SETTINGS.fonts.lineHeight);
    expect(m.fonts.ui).toBe(DEFAULT_SETTINGS.fonts.ui);
    expect(m.fonts.editor).toBe("x");
  });

  it("unknown top-level fields are ignored", () => {
    const m = mergeSettings({ futureField: true, mode: "advanced" });
    expect(m.mode).toBe("advanced");
    expect((m as unknown as Record<string, unknown>).futureField).toBeUndefined();
  });

  it("invalid density falls back to the default", () => {
    expect(mergeSettings({ density: "huge" }).density).toBe(DEFAULT_SETTINGS.density);
  });

  it("every valid motion level round-trips", () => {
    expect(mergeSettings({ motion: "off" }).motion).toBe("off");
    expect(mergeSettings({ motion: "normal" }).motion).toBe("normal");
    expect(mergeSettings({ motion: "extra" }).motion).toBe("extra");
    expect(mergeSettings({ motion: "party" }).motion).toBe("party");
  });

  it("missing, invalid, mis-cased and non-string motion fall back to the default", () => {
    expect(mergeSettings({}).motion).toBe(DEFAULT_SETTINGS.motion);
    expect(mergeSettings({ motion: "wild" }).motion).toBe(DEFAULT_SETTINGS.motion);
    expect(mergeSettings({ motion: "NORMAL" }).motion).toBe(DEFAULT_SETTINGS.motion);
    expect(mergeSettings({ motion: null }).motion).toBe(DEFAULT_SETTINGS.motion);
    expect(mergeSettings({ motion: 42 }).motion).toBe(DEFAULT_SETTINGS.motion);
    expect(mergeSettings({ motion: ["party"] }).motion).toBe(DEFAULT_SETTINGS.motion);
  });
});

describe("mergeSettings — legacy sidebarCollapsed field", () => {
  it("an obsolete sidebarCollapsed record in stored settings is ignored", () => {
    // The field no longer exists on UiSettings; mergeSettings must not crash
    // and must not surface it (old profiles carry it).
    const m = mergeSettings({ sidebarCollapsed: { minimal: true } });
    expect((m as unknown as Record<string, unknown>).sidebarCollapsed).toBeUndefined();
  });
});

describe("mergeSettings — showSystemObjects (M2)", () => {
  it("the default is off (matches the backend BrowseOptions default)", () => {
    expect(DEFAULT_SETTINGS.showSystemObjects).toBe(false);
    expect(mergeSettings(null).showSystemObjects).toBe(false);
    expect(mergeSettings({}).showSystemObjects).toBe(false);
  });

  it("a real boolean wins in both directions", () => {
    expect(mergeSettings({ showSystemObjects: true }).showSystemObjects).toBe(true);
    expect(mergeSettings({ showSystemObjects: false }).showSystemObjects).toBe(false);
  });

  it("non-boolean garbage falls back to the default (never throws)", () => {
    expect(mergeSettings({ showSystemObjects: "yes" }).showSystemObjects).toBe(false);
    expect(mergeSettings({ showSystemObjects: "false" }).showSystemObjects).toBe(false);
    expect(mergeSettings({ showSystemObjects: 1 }).showSystemObjects).toBe(false);
    expect(mergeSettings({ showSystemObjects: 0 }).showSystemObjects).toBe(false);
    expect(mergeSettings({ showSystemObjects: null }).showSystemObjects).toBe(false);
    expect(mergeSettings({ showSystemObjects: [] }).showSystemObjects).toBe(false);
    expect(mergeSettings({ showSystemObjects: {} }).showSystemObjects).toBe(false);
  });

  it("it does not disturb the other fields of a partially valid document", () => {
    const m = mergeSettings({ mode: "advanced", showSystemObjects: true });
    expect(m.mode).toBe("advanced");
    expect(m.showSystemObjects).toBe(true);
    expect(m.motion).toBe(DEFAULT_SETTINGS.motion);
  });
});

describe("mergeSettings — gridIdentityEditing (M4 Stage D)", () => {
  it("the default is empty (every table starts identity-read-only)", () => {
    expect(DEFAULT_SETTINGS.gridIdentityEditing).toEqual({});
    expect(mergeSettings(null).gridIdentityEditing).toEqual({});
    expect(mergeSettings({}).gridIdentityEditing).toEqual({});
  });

  it("boolean opt-ins round-trip per node id", () => {
    const m = mergeSettings({
      gridIdentityEditing: { "table:db:dbo:Users": true, "table:db:dbo:Orders": false },
    });
    expect(m.gridIdentityEditing["table:db:dbo:Users"]).toBe(true);
    expect(m.gridIdentityEditing["table:db:dbo:Orders"]).toBe(false);
  });

  it("non-boolean values and empty keys are dropped, valid ones kept", () => {
    const m = mergeSettings({
      gridIdentityEditing: {
        "table:db:dbo:Users": true,
        "table:db:dbo:Bad1": "yes",
        "table:db:dbo:Bad2": 1,
        "table:db:dbo:Bad3": null,
        "": true,
      },
    });
    expect(m.gridIdentityEditing).toEqual({ "table:db:dbo:Users": true });
  });

  it("a corrupt record degrades to the empty default (never throws)", () => {
    for (const bad of ["nope", 42, null, [], true]) {
      expect(mergeSettings({ gridIdentityEditing: bad }).gridIdentityEditing).toEqual({});
    }
  });

  it("the result is a fresh object (no aliasing with DEFAULT_SETTINGS)", () => {
    const m = mergeSettings({ gridIdentityEditing: { "table:db:dbo:Users": true } });
    expect(m.gridIdentityEditing).not.toBe(DEFAULT_SETTINGS.gridIdentityEditing);
    expect(DEFAULT_SETTINGS.gridIdentityEditing).toEqual({});
  });

  it("it does not disturb the other fields of a partially valid document", () => {
    const m = mergeSettings({ mode: "advanced", gridIdentityEditing: { t: true } });
    expect(m.mode).toBe("advanced");
    expect(m.gridIdentityEditing).toEqual({ t: true });
    expect(m.showSystemObjects).toBe(false);
  });
});

describe("mergeSettings — dock session (M5 Stage F)", () => {
  it("the default is no session / no saved arrangements", () => {
    expect(DEFAULT_SETTINGS.dockSession).toBeNull();
    expect(DEFAULT_SETTINGS.modeArrangements).toEqual({});
    expect(mergeSettings(null).dockSession).toBeNull();
    expect(mergeSettings({}).modeArrangements).toEqual({});
  });

  it("a non-empty session string round-trips", () => {
    const json = '{"version":1,"root":{"kind":"group"}}';
    expect(mergeSettings({ dockSession: json }).dockSession).toBe(json);
  });

  it("empty/non-string sessions degrade to null (never throws)", () => {
    for (const bad of ["", 42, null, [], {}, true]) {
      expect(mergeSettings({ dockSession: bad }).dockSession).toBeNull();
    }
  });

  it("arrangements keep non-empty string values only", () => {
    const m = mergeSettings({
      modeArrangements: {
        normal: '{"v":1}',
        minimal: "", // empty -> dropped
        advanced: 5, // non-string -> dropped
        cx: null, // null -> dropped
        "": "x", // empty mode id -> dropped
      },
    });
    expect(m.modeArrangements).toEqual({ normal: '{"v":1}' });
  });

  it("corrupt arrangement records degrade to empty (never throws)", () => {
    for (const bad of ["nope", 42, null, [], true]) {
      expect(mergeSettings({ modeArrangements: bad }).modeArrangements).toEqual({});
    }
  });

  it("the result does not alias DEFAULT_SETTINGS and leaves other fields alone", () => {
    const m = mergeSettings({ mode: "advanced", dockSession: "{}", modeArrangements: { normal: "{}" } });
    expect(m.mode).toBe("advanced");
    expect(m.theme).toEqual(DEFAULT_SETTINGS.theme);
    m.modeArrangements["extra"] = "x";
    expect(DEFAULT_SETTINGS.modeArrangements).toEqual({});
  });
});

describe("mergeSettings — diagram positions (M6 Stage C)", () => {
  it("the default is no saved positions", () => {
    expect(DEFAULT_SETTINGS.diagramPositions).toEqual({});
    expect(mergeSettings({}).diagramPositions).toEqual({});
  });

  it("positions keep non-empty string values only", () => {
    const m = mergeSettings({
      diagramPositions: {
        '["c1","TestDb"]': '{"dbo.t":{"x":1,"y":2}}',
        empty: "", // empty -> dropped
        num: 5, // non-string -> dropped
        "": "x", // empty key -> dropped
      },
    });
    expect(m.diagramPositions).toEqual({ '["c1","TestDb"]': '{"dbo.t":{"x":1,"y":2}}' });
  });

  it("corrupt position records degrade to empty (never throws)", () => {
    for (const bad of ["nope", 42, null, [], true]) {
      expect(mergeSettings({ diagramPositions: bad }).diagramPositions).toEqual({});
    }
  });
});

describe("mergeSettings — wheel-scroll tab strips", () => {
  it("defaults: fresh install = scroll ON, invert OFF", () => {
    expect(DEFAULT_SETTINGS.wheelScrollTabs).toBe(true);
    expect(DEFAULT_SETTINGS.wheelScrollInvert).toBe(false);
    expect(mergeSettings(null).wheelScrollTabs).toBe(true);
    expect(mergeSettings(null).wheelScrollInvert).toBe(false);
  });

  it("migration: a real settings doc predating the invert key keeps invert ON", () => {
    // Old installs ran with the inverted direction only — the toggle shows
    // checked for them instead of silently flipping direction. Garbage
    // objects (no mode) and fresh installs get the natural direction.
    expect(mergeSettings({ mode: "minimal" }).wheelScrollInvert).toBe(true);
    expect(mergeSettings({ mode: "minimal", wheelScrollTabs: true }).wheelScrollInvert).toBe(true);
    expect(mergeSettings({ mode: "minimal", wheelScrollTabs: false }).wheelScrollInvert).toBe(true);
  });

  it("both toggles keep real booleans only", () => {
    expect(mergeSettings({ wheelScrollTabs: false }).wheelScrollTabs).toBe(false);
    expect(mergeSettings({ wheelScrollInvert: true }).wheelScrollInvert).toBe(true);
    expect(mergeSettings({ wheelScrollInvert: false }).wheelScrollInvert).toBe(false);
    for (const bad of ["yes", 1, 0, null, [], {}]) {
      expect(mergeSettings({ wheelScrollTabs: bad }).wheelScrollTabs).toBe(true);
      expect(mergeSettings({ wheelScrollInvert: bad }).wheelScrollInvert).toBe(false);
    }
  });
});

describe("mergeSettings — history privacy (M8)", () => {
  it("defaults: recording on, cap 500", () => {
    expect(DEFAULT_SETTINGS.historyEnabled).toBe(true);
    expect(DEFAULT_SETTINGS.historyCap).toBe(500);
    expect(mergeSettings(null).historyEnabled).toBe(true);
    expect(mergeSettings({}).historyCap).toBe(500);
  });

  it("historyEnabled keeps real booleans only", () => {
    expect(mergeSettings({ historyEnabled: false }).historyEnabled).toBe(false);
    expect(mergeSettings({ historyEnabled: true }).historyEnabled).toBe(true);
    for (const bad of ["yes", 1, 0, null, [], {}]) {
      expect(mergeSettings({ historyEnabled: bad }).historyEnabled).toBe(true);
    }
  });

  it("historyCap clamps to 1..5000 and rounds", () => {
    expect(mergeSettings({ historyCap: 100 }).historyCap).toBe(100);
    expect(mergeSettings({ historyCap: 0 }).historyCap).toBe(1);
    expect(mergeSettings({ historyCap: -5 }).historyCap).toBe(1);
    expect(mergeSettings({ historyCap: 1e9 }).historyCap).toBe(5000);
    expect(mergeSettings({ historyCap: 250.6 }).historyCap).toBe(251);
    expect(mergeSettings({ historyCap: 250.4 }).historyCap).toBe(250);
  });

  it("historyCap degrades on NaN/Infinity/non-numbers", () => {
    for (const bad of [NaN, Infinity, -Infinity, "300", null, [], {}]) {
      expect(mergeSettings({ historyCap: bad }).historyCap).toBe(500);
    }
  });
});

describe("mergeSettings — R1.8 SSMS-parity defaults", () => {
  it("defaults: word wrap on, auto list completion on, identity default off, output grid", () => {
    expect(DEFAULT_SETTINGS.editor.wordWrap).toBe(true);
    expect(DEFAULT_SETTINGS.editor.autoListCompletion).toBe(true);
    expect(DEFAULT_SETTINGS.grid.defaultIdentityEditing).toBe(false);
    expect(DEFAULT_SETTINGS.results.defaultOutputMode).toBe("grid");
    const m = mergeSettings(null);
    expect(m.editor).toEqual(DEFAULT_SETTINGS.editor);
    expect(m.grid).toEqual(DEFAULT_SETTINGS.grid);
    expect(m.results).toEqual(DEFAULT_SETTINGS.results);
  });

  it("real booleans win for both editor toggles and the grid default", () => {
    expect(
      mergeSettings({ editor: { wordWrap: false, autoListCompletion: false } }).editor,
    ).toEqual({ wordWrap: false, autoListCompletion: false });
    expect(mergeSettings({ grid: { defaultIdentityEditing: true } }).grid.defaultIdentityEditing)
      .toBe(true);
  });

  it("non-boolean values degrade to defaults (never throw)", () => {
    for (const bad of ["yes", 1, 0, null, [], {}]) {
      expect(mergeSettings({ editor: { wordWrap: bad } }).editor.wordWrap).toBe(true);
      expect(mergeSettings({ editor: { autoListCompletion: bad } }).editor.autoListCompletion)
        .toBe(true);
      expect(mergeSettings({ grid: { defaultIdentityEditing: bad } }).grid.defaultIdentityEditing)
        .toBe(false);
    }
  });

  it("only grid|text|file win for the default output mode", () => {
    expect(mergeSettings({ results: { defaultOutputMode: "text" } }).results.defaultOutputMode)
      .toBe("text");
    expect(mergeSettings({ results: { defaultOutputMode: "file" } }).results.defaultOutputMode)
      .toBe("file");
    for (const bad of ["grid-ish", "GRID", 0, null, [], {}]) {
      expect(mergeSettings({ results: { defaultOutputMode: bad } }).results.defaultOutputMode)
        .toBe("grid");
    }
  });

  it("malformed group objects (non-object groups) degrade to defaults", () => {
    for (const bad of ["editor", 42, null, [], true]) {
      const m = mergeSettings({ editor: bad, grid: bad, results: bad });
      expect(m.editor).toEqual(DEFAULT_SETTINGS.editor);
      expect(m.grid).toEqual(DEFAULT_SETTINGS.grid);
      expect(m.results).toEqual(DEFAULT_SETTINGS.results);
    }
  });

  it("new groups do not disturb pre-existing fields", () => {
    const m = mergeSettings({ mode: "minimal", wheelScrollTabs: false, historyCap: 12 });
    expect(m.mode).toBe("minimal");
    expect(m.wheelScrollTabs).toBe(false);
    expect(m.historyCap).toBe(12);
    expect(m.editor).toEqual(DEFAULT_SETTINGS.editor);
  });
});
