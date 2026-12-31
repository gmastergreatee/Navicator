/**
 * UI modes (docs/ui-design.md, "UI modes").
 *
 * A mode = saved combination of layout + density + feature visibility. The
 * two built-ins ship in code; custom modes live in SQLite (`ui_modes`) and
 * are merged by the app state layer.
 */

export interface ModeLayout {
  /** Dock the connections panel. Every built-in mode shows it — connecting
   * must never depend on mode — but custom modes may float it instead. */
  sidebar: boolean;
  /** Persistent status bar — visible in EVERY mode (product decision: the
   * bar is thin, informational, and never hides). */
  statusBar: boolean;
  /** Right inspector pane. */
  inspector: boolean;
  /** Always-visible editor toolbar. */
  editorToolbar: boolean;
  /** Query history / snippets panels. */
  sidePanels: boolean;
  /** Welcome-screen power-user cheat sheet (Advanced only). */
  welcomeTips: boolean;
}

export type Density = "compact" | "comfortable";

export interface UiModeDef {
  id: string;
  name: string;
  builtin: boolean;
  layout: ModeLayout;
  density: Density;
}

/** Minimal: connection list + the always-visible status bar. Everything else
 * yields to the palette. */
const minimalLayout: ModeLayout = {
  sidebar: true,
  statusBar: true,
  inspector: false,
  editorToolbar: false,
  sidePanels: false,
  welcomeTips: false,
};

/** Normal: the Navicat-style default view — connection list panel, a
 * persistent status bar at the bottom, one calm content area. No inspector,
 * no pinned toolbars, no side panels. */
const normalLayout: ModeLayout = {
  sidebar: true,
  statusBar: true,
  inspector: false,
  editorToolbar: false,
  sidePanels: false,
  welcomeTips: false,
};

/** Advanced: everything visible — the "open Blender for the first time"
 * tier. All panels pinned, plus the welcome cheat sheet. */
const advancedLayout: ModeLayout = {
  sidebar: true,
  statusBar: true,
  inspector: true,
  editorToolbar: true,
  sidePanels: true,
  welcomeTips: true,
};

/** Built-in modes, in display order. Minimal is the default. */
export const BUILTIN_MODES: UiModeDef[] = [
  { id: "minimal", name: "Minimal", builtin: true, layout: minimalLayout, density: "compact" },
  { id: "normal", name: "Normal", builtin: true, layout: normalLayout, density: "comfortable" },
  { id: "advanced", name: "Advanced", builtin: true, layout: advancedLayout, density: "comfortable" },
];

export const DEFAULT_MODE_ID = "minimal";

/** Custom modes (from the backend) projected onto the same shape.
 * NOTE: the backend wire shape is `{ id, name, mode, version, created_at }`
 * — the saved layout/density payload lives under the inner `mode` field,
 * not on the wrapper. */
export function customModeToDef(mode: {
  id: string;
  name: string;
  mode: unknown;
}): UiModeDef {
  const raw = (mode.mode ?? {}) as Partial<UiModeDef> & {
    layout?: Partial<ModeLayout>;
    density?: Density;
  };
  return {
    id: mode.id,
    name: mode.name,
    builtin: false,
    layout: { ...advancedLayout, ...(raw.layout ?? {}) },
    density: raw.density === "compact" ? "compact" : "comfortable",
  };
}

/** Built-ins + customs, de-duplicated by id (built-ins win). */
export function allModes(
  customs: Array<{ id: string; name: string; mode: unknown }>,
): UiModeDef[] {
  const byId = new Map<string, UiModeDef>();
  for (const def of BUILTIN_MODES) byId.set(def.id, def);
  for (const custom of customs) {
    const def = customModeToDef(custom);
    if (!byId.has(def.id)) byId.set(def.id, def);
  }
  return [...byId.values()];
}

export function findMode(modes: UiModeDef[], id: string): UiModeDef {
  return modes.find((m) => m.id === id) ?? BUILTIN_MODES[0];
}
