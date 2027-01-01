/**
 * The persisted UI settings document (docs/ui-design.md, "Settings model").
 * One JSON document under the SQLite key `ui.settings`. This module is pure:
 * defaults + validation-merging of whatever comes back from storage.
 */

import { BUILTIN_THEMES, type ThemeId } from "../theme/builtin";
import { DEFAULT_FONTS, type FontSettings, type MotionPref } from "../theme/engine";
import type { Density } from "../theme/modes";
import type { TokenOverrides } from "../theme/tokens";
import type { VariantPref } from "../theme/resolve";
import { DEFAULT_MODE_ID } from "../theme/modes";
import type { OutputMode } from "../editor/outputMode";

export const SETTINGS_KEY = "ui.settings";

export interface SavedScheme {
  id: string;
  name: string;
  tokens: TokenOverrides;
  fonts?: FontSettings;
  density?: Density;
}

export interface UiSettings {
  mode: string;
  theme: {
    base: ThemeId;
    variant: VariantPref;
    schemes: SavedScheme[];
    /** Scope key (`window:<id>` / `tab:<id>`) -> token overrides. */
    overrides: Record<string, TokenOverrides>;
  };
  fonts: FontSettings;
  density: Density;
  /** Global animation level (Off / Normal / Extra / Party). */
  motion: MotionPref;
  /** Reveal engine-shipped system objects in the schema tree (mssql: `sys`,
   * `information_schema`, `is_ms_shipped`). Default off — matches the
   * backend `BrowseOptions` default. */
  showSystemObjects: boolean;
  /** Show the welcome dialog once per startup. Default on; the dialog itself
   * carries a matching opt-out checkbox (same key). */
  welcomeEnabled: boolean;
  /** Wheel-scroll horizontally-overflowing tab strips (dock groups + query
   * tab bar). Default on. */
  wheelScrollTabs: boolean;
  /** Invert the wheel-scroll direction so wheel-down scrolls the strip
   * BACKWARDS (reveals tabs to the left). Default off (fresh installs use
   * the natural direction). */
  wheelScrollInvert: boolean;
  /** M8: record every editor run in the local history (backend honors the
   * same `history.enabled` key when pruning/recording). Default on. */
  historyEnabled: boolean;
  /** M8: history keep-count the backend prunes to (default 500, 1..5000). */
  historyCap: number;
  /** Per-table opt-in for editing identity columns (M4 Stage D), keyed by
   * node id (`table:<db>:<schema>:<name>`). Absent key = identity cells are
   * read-only (the Navicat-style default with a silent no-op on edit
   * attempts). The table-tab context menu toggles this. */
  gridIdentityEditing: Record<string, boolean>;
  /** R1.8 (SSMS Tools > Options parity): editor defaults. `wordWrap` wraps
   *  long lines at the window edge (SSMS "Word wrap", default on — Monaco's
   *  own default); `autoListCompletion` gates automatic suggestions while
   *  typing (SSMS "Auto List Members", default on). */
  editor: {
    wordWrap: boolean;
    autoListCompletion: boolean;
  };
  /** R1.8: grid defaults. `defaultIdentityEditing` is the global fallback for
   *  identity-cell editing when a table has no per-table opt-in
   *  (`gridIdentityEditing`). Default off — Navicat-style read-only. */
  grid: {
    defaultIdentityEditing: boolean;
  };
  /** R1.8: results defaults. `defaultOutputMode` is the output target
   *  (R1.4 modes) for connections that never chose one explicitly. */
  results: {
    defaultOutputMode: OutputMode;
  };
  /** M5 Stage F: serialized dock arrangement of the LAST-used layout —
   * restored exactly on startup (mode-based or custom, saved or unsaved).
   * null = never persisted; fall back to the active mode's arrangement. */
  dockSession: string | null;
  /** M5 Stage F: saved per-mode arrangements ("save to mode" flow), keyed by
   * mode id -> serialized layout. A saved entry REPLACES the code default
   * when that mode is selected. Existing ui_modes rows carry no arrangement
   * and keep deriving from their flags (the migration path). */
  modeArrangements: Record<string, string>;
  /** M6 Stage C: user-dragged diagram node positions, keyed by
   * JSON.stringify([connId, database]) -> JSON of {tableId: {x, y}}.
   * Saved positions override the ELK auto-layout on load; absent = auto. */
  diagramPositions: Record<string, string>;
}

export const DEFAULT_SETTINGS: UiSettings = {
  mode: DEFAULT_MODE_ID,
  theme: {
    base: "slate",
    variant: "system",
    schemes: [],
    overrides: {},
  },
  fonts: { ...DEFAULT_FONTS },
  density: "compact",
  motion: "normal",
  showSystemObjects: false,
  welcomeEnabled: true,
  wheelScrollTabs: true,
  wheelScrollInvert: false,
  historyEnabled: true,
  historyCap: 500,
  gridIdentityEditing: {},
  editor: { wordWrap: true, autoListCompletion: true },
  grid: { defaultIdentityEditing: false },
  results: { defaultOutputMode: "grid" },
  dockSession: null,
  modeArrangements: {},
  diagramPositions: {},
};

const MOTION_LEVELS = new Set<string>(["off", "normal", "extra", "party"]);

const THEME_IDS = new Set<string>(BUILTIN_THEMES.map((t) => t.id));

/**
 * Merge a stored value (possibly from an older app version, possibly
 * malformed) onto the defaults. Never throws; unknown fields are ignored,
 * invalid ids fall back to defaults.
 */
export function mergeSettings(stored: unknown): UiSettings {
  const d = DEFAULT_SETTINGS;
  if (stored === null || stored === undefined || typeof stored !== "object") {
    return structuredClone(d);
  }
  const raw = stored as Record<string, unknown>;

  const mode = typeof raw.mode === "string" && raw.mode.length > 0 ? raw.mode : d.mode;

  const themeRaw = (raw.theme ?? {}) as Record<string, unknown>;
  const base =
    typeof themeRaw.base === "string" && THEME_IDS.has(themeRaw.base)
      ? (themeRaw.base as ThemeId)
      : d.theme.base;
  const variant: VariantPref =
    themeRaw.variant === "dark" || themeRaw.variant === "light" || themeRaw.variant === "system"
      ? themeRaw.variant
      : d.theme.variant;

  const schemes: SavedScheme[] = Array.isArray(themeRaw.schemes)
    ? themeRaw.schemes.flatMap((s) => {
        if (typeof s !== "object" || s === null) return [];
        const rec = s as Record<string, unknown>;
        if (typeof rec.id !== "string" || typeof rec.name !== "string") return [];
        const tokens =
          typeof rec.tokens === "object" && rec.tokens !== null
            ? (rec.tokens as TokenOverrides)
            : {};
        const out: SavedScheme = { id: rec.id, name: rec.name, tokens };
        if (typeof rec.fonts === "object" && rec.fonts !== null) {
          out.fonts = mergeFonts(rec.fonts as Record<string, unknown>);
        }
        if (rec.density === "compact" || rec.density === "comfortable") {
          out.density = rec.density;
        }
        return [out];
      })
    : [];

  const overrides: Record<string, TokenOverrides> = {};
  if (typeof themeRaw.overrides === "object" && themeRaw.overrides !== null) {
    for (const [scope, value] of Object.entries(themeRaw.overrides as Record<string, unknown>)) {
      if (typeof value === "object" && value !== null) {
        overrides[scope] = value as TokenOverrides;
      }
    }
  }

  // Per-table identity-editing opt-ins (M4 Stage D): same defensive merge as
  // above — only non-empty keys with boolean values survive, so a corrupt
  // record degrades to "identity read-only" instead of throwing.
  const gridIdentityEditing: Record<string, boolean> = {};
  if (typeof raw.gridIdentityEditing === "object" && raw.gridIdentityEditing !== null) {
    for (const [nodeId, value] of Object.entries(raw.gridIdentityEditing as Record<string, unknown>)) {
      if (nodeId.length > 0 && typeof value === "boolean") {
        gridIdentityEditing[nodeId] = value;
      }
    }
  }

  // M5 Stage F: session snapshot + saved mode arrangements. Only non-empty
  // strings survive — a corrupt record degrades to "no session" / "derive
  // from flags" instead of throwing.
  const dockSession =
    typeof raw.dockSession === "string" && raw.dockSession.length > 0 ? raw.dockSession : null;
  const modeArrangements: Record<string, string> = {};
  if (typeof raw.modeArrangements === "object" && raw.modeArrangements !== null) {
    for (const [modeId, value] of Object.entries(raw.modeArrangements as Record<string, unknown>)) {
      if (modeId.length > 0 && typeof value === "string" && value.length > 0) {
        modeArrangements[modeId] = value;
      }
    }
  }

  // M6 Stage C: saved diagram positions. Same defensive merge — only
  // non-empty keys with non-empty string values survive, so a corrupt record
  // degrades to "no saved positions" (ELK auto-layout) instead of throwing.
  const diagramPositions: Record<string, string> = {};
  if (typeof raw.diagramPositions === "object" && raw.diagramPositions !== null) {
    for (const [key, value] of Object.entries(raw.diagramPositions as Record<string, unknown>)) {
      if (key.length > 0 && typeof value === "string" && value.length > 0) {
        diagramPositions[key] = value;
      }
    }
  }

  // R1.8: SSMS-parity defaults groups. Only real booleans/mode strings win;
  // anything else falls back to the default, so a corrupt document degrades
  // safely. The editor defaults match Monaco/SSMS out-of-the-box behaviour.
  const editorRaw = (
    typeof raw.editor === "object" && raw.editor !== null ? raw.editor : {}
  ) as Record<string, unknown>;
  const gridRaw = (
    typeof raw.grid === "object" && raw.grid !== null ? raw.grid : {}
  ) as Record<string, unknown>;
  const resultsRaw = (
    typeof raw.results === "object" && raw.results !== null ? raw.results : {}
  ) as Record<string, unknown>;

  return {
    mode,
    dockSession,
    modeArrangements,
    diagramPositions,
    theme: { base, variant, schemes, overrides },
    fonts: mergeFonts(raw.fonts as Record<string, unknown> | undefined),
    density:
      raw.density === "compact" || raw.density === "comfortable" ? raw.density : d.density,
    motion:
      typeof raw.motion === "string" && MOTION_LEVELS.has(raw.motion)
        ? (raw.motion as MotionPref)
        : d.motion,
    // Only a real boolean wins; anything else falls back to the default
    // (off), so a corrupt stored value degrades safely.
    showSystemObjects:
      typeof raw.showSystemObjects === "boolean" ? raw.showSystemObjects : d.showSystemObjects,
    // Same defensive merge for the welcome-dialog opt-out (default ON — it
    // only stops when the user explicitly turns it off, via the dialog's
    // checkbox or the Settings panel).
    welcomeEnabled:
      typeof raw.welcomeEnabled === "boolean" ? raw.welcomeEnabled : d.welcomeEnabled,
    // Same defensive merge for the wheel-scroll toggles (scroll ON, invert
    // OFF on fresh installs). The invert key post-dates the wheel feature:
    // any REAL settings doc (has a mode) without the key predates the toggle
    // and ran INVERTED only — migrate it to inverted so the toggle shows
    // checked and the direction doesn't silently flip. Fresh installs (no
    // doc) and garbage objects keep the natural direction.
    wheelScrollTabs:
      typeof raw.wheelScrollTabs === "boolean" ? raw.wheelScrollTabs : d.wheelScrollTabs,
    wheelScrollInvert:
      typeof raw.wheelScrollInvert === "boolean"
        ? raw.wheelScrollInvert
        : typeof raw.mode === "string"
          ? true
          : d.wheelScrollInvert,
    // Same defensive merge for the M8 privacy toggle (default ON — recording
    // only stops when the user explicitly turns it off).
    historyEnabled:
      typeof raw.historyEnabled === "boolean" ? raw.historyEnabled : d.historyEnabled,
    // Keep-count: finite integers only, clamped to the backend's 1..5000.
    historyCap:
      typeof raw.historyCap === "number" && Number.isFinite(raw.historyCap)
        ? Math.min(5000, Math.max(1, Math.round(raw.historyCap)))
        : d.historyCap,
    gridIdentityEditing,
    editor: {
      wordWrap:
        typeof editorRaw.wordWrap === "boolean" ? editorRaw.wordWrap : d.editor.wordWrap,
      autoListCompletion:
        typeof editorRaw.autoListCompletion === "boolean"
          ? editorRaw.autoListCompletion
          : d.editor.autoListCompletion,
    },
    grid: {
      defaultIdentityEditing:
        typeof gridRaw.defaultIdentityEditing === "boolean"
          ? gridRaw.defaultIdentityEditing
          : d.grid.defaultIdentityEditing,
    },
    results: {
      defaultOutputMode:
        resultsRaw.defaultOutputMode === "text" || resultsRaw.defaultOutputMode === "file"
          ? (resultsRaw.defaultOutputMode as OutputMode)
          : d.results.defaultOutputMode,
    },
  };
}

function mergeFonts(raw: Record<string, unknown> | undefined): FontSettings {
  const f = { ...DEFAULT_FONTS };
  if (!raw) return f;
  if (typeof raw.ui === "string" && raw.ui.trim()) f.ui = raw.ui;
  if (typeof raw.editor === "string" && raw.editor.trim()) f.editor = raw.editor;
  if (typeof raw.editorSize === "number" && raw.editorSize >= 8 && raw.editorSize <= 48) {
    f.editorSize = raw.editorSize;
  }
  if (typeof raw.lineHeight === "number" && raw.lineHeight >= 1 && raw.lineHeight <= 3) {
    f.lineHeight = raw.lineHeight;
  }
  return f;
}
