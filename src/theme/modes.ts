/**
 * UI modes (docs/ui-design.md, "UI modes").
 *
 * A mode = saved combination of layout + density + feature visibility. The
 * two built-ins ship in code; custom modes live in SQLite (`ui_modes`) and
 * are merged by the app state layer.
 */

export interface ModeLayout {
  /** Sidebar (connection list) visible. */
  sidebar: boolean;
  /** Persistent status bar. */
  statusBar: boolean;
  /** Right inspector pane. */
  inspector: boolean;
  /** Always-visible editor toolbar. */
  editorToolbar: boolean;
  /** Query history / snippets panels. */
  sidePanels: boolean;
}

export type Density = "compact" | "comfortable";

export interface UiModeDef {
  id: string;
  name: string;
  builtin: boolean;
  layout: ModeLayout;
  density: Density;
}

const minimalLayout: ModeLayout = {
  sidebar: false,
  statusBar: false,
  inspector: false,
  editorToolbar: false,
  sidePanels: false,
};

const advancedLayout: ModeLayout = {
  sidebar: true,
  statusBar: true,
  inspector: true,
  editorToolbar: true,
  sidePanels: true,
};

/** Built-in modes, in display order. Minimal is the default. */
export const BUILTIN_MODES: UiModeDef[] = [
  { id: "minimal", name: "Minimal", builtin: true, layout: minimalLayout, density: "compact" },
  { id: "advanced", name: "Advanced", builtin: true, layout: advancedLayout, density: "comfortable" },
];

export const DEFAULT_MODE_ID = "minimal";

/** Custom modes (from the backend) projected onto the same shape. */
export function customModeToDef(mode: {
  id: string;
  name: string;
  mode: unknown;
}): UiModeDef {
  const raw = (mode ?? {}) as Partial<UiModeDef> & {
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