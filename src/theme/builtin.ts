/**
 * The six built-in base color themes (docs/ui-design.md, "Base color themes"),
 * each in dark + light variants. All original palettes tuned for long editing
 * sessions; built-ins are never mutated (editing creates a derived custom
 * theme later).
 */

import type { TokenMap } from "./tokens";

export type ThemeId =
  | "slate"
  | "obsidian"
  | "harbor"
  | "paper"
  | "contrast"
  | "solarized";

export interface BuiltinTheme {
  id: ThemeId;
  name: string;
  character: string;
  dark: TokenMap;
  light: TokenMap;
}

const slateDark: TokenMap = {
  bg: "#1a1d23", bgRaised: "#22262e", bgSunken: "#14161b",
  border: "#2e3440", borderStrong: "#3d4552",
  text: "#e6e9ef", textMuted: "#9aa3b2", textFaint: "#6b7484",
  accent: "#4f8cff", accentHover: "#6b9eff", accentText: "#ffffff",
  success: "#3fb950", warning: "#d29922", danger: "#f85149", info: "#58a6ff",
  editorBg: "#14161b", editorSelection: "rgba(79,140,255,0.25)", editorCaret: "#e6e9ef",
  syntaxKeyword: "#ff7b72", syntaxString: "#a5d6ff", syntaxNumber: "#79c0ff",
  syntaxComment: "#8b949e", syntaxType: "#ffa657", syntaxFunction: "#d2a8ff",
  syntaxVariable: "#e6e9ef", syntaxOperator: "#ff7b72",
  gridHeaderBg: "#22262e", gridRowAlt: "#191c22", gridCellEdited: "#2d3348",
  gridSelection: "rgba(79,140,255,0.18)", gridNull: "#6b7484",
  scrollbar: "#3d4552", scrollbarHover: "#4a5464", focusRing: "#4f8cff",
};

const slateLight: TokenMap = {
  bg: "#f6f7f9", bgRaised: "#ffffff", bgSunken: "#eceef1",
  border: "#d8dce2", borderStrong: "#b9c0cb",
  text: "#1f2430", textMuted: "#5b6472", textFaint: "#8a93a2",
  accent: "#2f6feb", accentHover: "#2558c9", accentText: "#ffffff",
  success: "#1a7f37", warning: "#9a6700", danger: "#cf222e", info: "#0969da",
  editorBg: "#ffffff", editorSelection: "rgba(47,111,235,0.16)", editorCaret: "#1f2430",
  syntaxKeyword: "#cf222e", syntaxString: "#0a3069", syntaxNumber: "#0550ae",
  syntaxComment: "#6e7781", syntaxType: "#953800", syntaxFunction: "#8250df",
  syntaxVariable: "#1f2430", syntaxOperator: "#cf222e",
  gridHeaderBg: "#eceef1", gridRowAlt: "#f0f2f5", gridCellEdited: "#dbe4f0",
  gridSelection: "rgba(47,111,235,0.14)", gridNull: "#8a93a2",
  scrollbar: "#b9c0cb", scrollbarHover: "#a3abb8", focusRing: "#2f6feb",
};

const obsidianDark: TokenMap = {
  bg: "#0b0b0c", bgRaised: "#141416", bgSunken: "#09090a",
  border: "#232326", borderStrong: "#333338",
  text: "#ececec", textMuted: "#a0a0a6", textFaint: "#74747c",
  accent: "#e8a33d", accentHover: "#f2b95c", accentText: "#1a1206",
  success: "#4ac26b", warning: "#e0b352", danger: "#e5534b", info: "#6cb6ff",
  editorBg: "#0b0b0c", editorSelection: "rgba(232,163,61,0.22)", editorCaret: "#ececec",
  syntaxKeyword: "#e8a33d", syntaxString: "#8ddb8c", syntaxNumber: "#6cb6ff",
  syntaxComment: "#74747c", syntaxType: "#ffa657", syntaxFunction: "#dcbdfa",
  syntaxVariable: "#ececec", syntaxOperator: "#ffab70",
  gridHeaderBg: "#141416", gridRowAlt: "#101012", gridCellEdited: "#2a2417",
  gridSelection: "rgba(232,163,61,0.18)", gridNull: "#74747c",
  scrollbar: "#333338", scrollbarHover: "#44444a", focusRing: "#e8a33d",
};

const obsidianLight: TokenMap = {
  bg: "#faf9f7", bgRaised: "#ffffff", bgSunken: "#f1efec",
  border: "#e2dfda", borderStrong: "#c9c5bd",
  text: "#21201d", textMuted: "#6b675f", textFaint: "#96918a",
  accent: "#b26a00", accentHover: "#8f5500", accentText: "#ffffff",
  success: "#1f883d", warning: "#9a6700", danger: "#d1242f", info: "#0969da",
  editorBg: "#ffffff", editorSelection: "rgba(178,106,0,0.16)", editorCaret: "#21201d",
  syntaxKeyword: "#b26a00", syntaxString: "#1a7f37", syntaxNumber: "#0550ae",
  syntaxComment: "#6b675f", syntaxType: "#953800", syntaxFunction: "#8250df",
  syntaxVariable: "#21201d", syntaxOperator: "#b26a00",
  gridHeaderBg: "#f1efec", gridRowAlt: "#f5f3f0", gridCellEdited: "#f3e8d8",
  gridSelection: "rgba(178,106,0,0.14)", gridNull: "#96918a",
  scrollbar: "#c9c5bd", scrollbarHover: "#b4afa6", focusRing: "#b26a00",
};

const harborDark: TokenMap = {
  bg: "#0d1b21", bgRaised: "#13262e", bgSunken: "#0a151a",
  border: "#1e3944", borderStrong: "#2b4d5a",
  text: "#dce9ec", textMuted: "#8fb0b9", textFaint: "#648590",
  accent: "#30c7dd", accentHover: "#5ad7e8", accentText: "#062a30",
  success: "#3fd089", warning: "#e3b341", danger: "#f47067", info: "#53a8f2",
  editorBg: "#0a151a", editorSelection: "rgba(48,199,221,0.20)", editorCaret: "#dce9ec",
  syntaxKeyword: "#c792ea", syntaxString: "#9be6a5", syntaxNumber: "#82d2ff",
  syntaxComment: "#5f7d88", syntaxType: "#4dd0e1", syntaxFunction: "#82aaff",
  syntaxVariable: "#dce9ec", syntaxOperator: "#89ddff",
  gridHeaderBg: "#13262e", gridRowAlt: "#0f1e26", gridCellEdited: "#1d3a45",
  gridSelection: "rgba(48,199,221,0.16)", gridNull: "#648590",
  scrollbar: "#2b4d5a", scrollbarHover: "#386070", focusRing: "#30c7dd",
};

const harborLight: TokenMap = {
  bg: "#f2f7f8", bgRaised: "#ffffff", bgSunken: "#e6eef0",
  border: "#d3e0e3", borderStrong: "#b6c9cd",
  text: "#14262c", textMuted: "#4c6670", textFaint: "#7a929b",
  accent: "#0e7c8a", accentHover: "#0a5f6b", accentText: "#ffffff",
  success: "#1a7f37", warning: "#9a6700", danger: "#cf222e", info: "#0969da",
  editorBg: "#ffffff", editorSelection: "rgba(14,124,138,0.15)", editorCaret: "#14262c",
  syntaxKeyword: "#cf222e", syntaxString: "#1a7f37", syntaxNumber: "#0550ae",
  syntaxComment: "#6b7f87", syntaxType: "#0e7c8a", syntaxFunction: "#8250df",
  syntaxVariable: "#14262c", syntaxOperator: "#cf222e",
  gridHeaderBg: "#e6eef0", gridRowAlt: "#eaf1f2", gridCellEdited: "#d9ecef",
  gridSelection: "rgba(14,124,138,0.13)", gridNull: "#7a929b",
  scrollbar: "#b6c9cd", scrollbarHover: "#9fb5ba", focusRing: "#0e7c8a",
};

const paperDark: TokenMap = {
  bg: "#1c1917", bgRaised: "#262220", bgSunken: "#151312",
  border: "#37312d", borderStrong: "#4a423c",
  text: "#eae5df", textMuted: "#a89f94", textFaint: "#7d7469",
  accent: "#d97757", accentHover: "#e58e6f", accentText: "#2a1208",
  success: "#46a758", warning: "#d4a72c", danger: "#e5484d", info: "#5b9bd5",
  editorBg: "#151312", editorSelection: "rgba(217,119,87,0.22)", editorCaret: "#eae5df",
  syntaxKeyword: "#e88e6d", syntaxString: "#a3be8c", syntaxNumber: "#e0af68",
  syntaxComment: "#7d7469", syntaxType: "#dfa38a", syntaxFunction: "#c792ea",
  syntaxVariable: "#eae5df", syntaxOperator: "#e88e6d",
  gridHeaderBg: "#262220", gridRowAlt: "#201d1b", gridCellEdited: "#3a2e26",
  gridSelection: "rgba(217,119,87,0.18)", gridNull: "#7d7469",
  scrollbar: "#4a423c", scrollbarHover: "#5a5048", focusRing: "#d97757",
};

const paperLight: TokenMap = {
  bg: "#faf6f1", bgRaised: "#fffdf9", bgSunken: "#f1ebe3",
  border: "#e3d9cc", borderStrong: "#cfc2b1",
  text: "#26201a", textMuted: "#6b5d4f", textFaint: "#97897a",
  accent: "#bc4b18", accentHover: "#9a3d12", accentText: "#ffffff",
  success: "#1f7a3d", warning: "#9a6700", danger: "#cf222e", info: "#0969da",
  editorBg: "#fffdf9", editorSelection: "rgba(188,75,24,0.14)", editorCaret: "#26201a",
  syntaxKeyword: "#bc4b18", syntaxString: "#3f7d3f", syntaxNumber: "#8a6100",
  syntaxComment: "#8a7c6c", syntaxType: "#9c5226", syntaxFunction: "#8250df",
  syntaxVariable: "#26201a", syntaxOperator: "#bc4b18",
  gridHeaderBg: "#f1ebe3", gridRowAlt: "#f5efe7", gridCellEdited: "#f2e3d2",
  gridSelection: "rgba(188,75,24,0.12)", gridNull: "#97897a",
  scrollbar: "#cfc2b1", scrollbarHover: "#c0ae97", focusRing: "#bc4b18",
};

const contrastDark: TokenMap = {
  bg: "#000000", bgRaised: "#0a0a0a", bgSunken: "#050505",
  border: "#757575", borderStrong: "#9e9e9e",
  text: "#ffffff", textMuted: "#cfcfcf", textFaint: "#a8a8a8",
  accent: "#79b8ff", accentHover: "#a3d1ff", accentText: "#000000",
  success: "#56d364", warning: "#f2cc60", danger: "#ff7b72", info: "#79c0ff",
  editorBg: "#000000", editorSelection: "rgba(121,184,255,0.25)", editorCaret: "#ffffff",
  syntaxKeyword: "#ff7b72", syntaxString: "#a5d6ff", syntaxNumber: "#79c0ff",
  syntaxComment: "#b0b0b0", syntaxType: "#ffa657", syntaxFunction: "#d2a8ff",
  syntaxVariable: "#ffffff", syntaxOperator: "#ff7b72",
  gridHeaderBg: "#0f0f0f", gridRowAlt: "#080808", gridCellEdited: "#12283c",
  gridSelection: "rgba(121,184,255,0.25)", gridNull: "#a8a8a8",
  scrollbar: "#757575", scrollbarHover: "#9e9e9e", focusRing: "#79b8ff",
};

const contrastLight: TokenMap = {
  bg: "#ffffff", bgRaised: "#ffffff", bgSunken: "#f0f0f0",
  border: "#595959", borderStrong: "#333333",
  text: "#000000", textMuted: "#454545", textFaint: "#666666",
  accent: "#0349b4", accentHover: "#023a8f", accentText: "#ffffff",
  success: "#116329", warning: "#7a5c00", danger: "#c1121f", info: "#0550ae",
  editorBg: "#ffffff", editorSelection: "rgba(3,73,180,0.20)", editorCaret: "#000000",
  syntaxKeyword: "#b31217", syntaxString: "#0a3069", syntaxNumber: "#0550ae",
  syntaxComment: "#595959", syntaxType: "#7a3e00", syntaxFunction: "#632c9b",
  syntaxVariable: "#000000", syntaxOperator: "#b31217",
  gridHeaderBg: "#ececec", gridRowAlt: "#f5f5f5", gridCellEdited: "#d6e4f5",
  gridSelection: "rgba(3,73,180,0.16)", gridNull: "#666666",
  scrollbar: "#595959", scrollbarHover: "#454545", focusRing: "#0349b4",
};

const solarizedDark: TokenMap = {
  bg: "#002b36", bgRaised: "#073642", bgSunken: "#00212b",
  border: "#0e3742", borderStrong: "#144d5e",
  text: "#eee8d5", textMuted: "#93a1a1", textFaint: "#657b83",
  accent: "#268bd2", accentHover: "#43a0e8", accentText: "#fdf6e3",
  success: "#859900", warning: "#b58900", danger: "#dc322f", info: "#2aa1b4",
  editorBg: "#002b36", editorSelection: "rgba(38,139,210,0.25)", editorCaret: "#eee8d5",
  syntaxKeyword: "#859900", syntaxString: "#2aa1b4", syntaxNumber: "#d33682",
  syntaxComment: "#586e75", syntaxType: "#b58900", syntaxFunction: "#268bd2",
  syntaxVariable: "#eee8d5", syntaxOperator: "#cb4b16",
  gridHeaderBg: "#073642", gridRowAlt: "#00252e", gridCellEdited: "#0c3542",
  gridSelection: "rgba(38,139,210,0.25)", gridNull: "#586e75",
  scrollbar: "#0e3742", scrollbarHover: "#174554", focusRing: "#268bd2",
};

const solarizedLight: TokenMap = {
  bg: "#fdf6e3", bgRaised: "#eee8d5", bgSunken: "#f5efdc",
  border: "#e3dbc4", borderStrong: "#d6cab0",
  text: "#073642", textMuted: "#586e75", textFaint: "#93a1a1",
  accent: "#268bd2", accentHover: "#1c74b0", accentText: "#fdf6e3",
  success: "#859900", warning: "#b58900", danger: "#dc322f", info: "#2aa1b4",
  editorBg: "#fdf6e3", editorSelection: "rgba(38,139,210,0.22)", editorCaret: "#073642",
  syntaxKeyword: "#859900", syntaxString: "#2aa1b4", syntaxNumber: "#d33682",
  syntaxComment: "#93a1a1", syntaxType: "#b58900", syntaxFunction: "#268bd2",
  syntaxVariable: "#073642", syntaxOperator: "#cb4b16",
  gridHeaderBg: "#eee8d5", gridRowAlt: "#f8f2df", gridCellEdited: "#e6dcc0",
  gridSelection: "rgba(38,139,210,0.22)", gridNull: "#93a1a1",
  scrollbar: "#d6cab0", scrollbarHover: "#c8bb99", focusRing: "#268bd2",
};

export const BUILTIN_THEMES: BuiltinTheme[] = [
  { id: "slate", name: "Slate", character: "Neutral cool gray, blue accent", dark: slateDark, light: slateLight },
  { id: "obsidian", name: "Obsidian", character: "Near-black, amber accent", dark: obsidianDark, light: obsidianLight },
  { id: "harbor", name: "Harbor", character: "Deep teal-navy, cyan accent", dark: harborDark, light: harborLight },
  { id: "paper", name: "Paper", character: "Warm off-white, ink text", dark: paperDark, light: paperLight },
  { id: "contrast", name: "Contrast", character: "High-contrast, accessibility-tuned", dark: contrastDark, light: contrastLight },
  { id: "solarized", name: "Solarized", character: "Classic low-contrast dual palette", dark: solarizedDark, light: solarizedLight },
];

export function getBuiltinTheme(id: string): BuiltinTheme {
  return BUILTIN_THEMES.find((t) => t.id === id) ?? BUILTIN_THEMES[0];
}
