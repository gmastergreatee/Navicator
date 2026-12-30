/**
 * Contract test for src/App.css — the stylesheet IS the motion contract.
 *
 * The CSS is not decoration. Every duration derives from the --nv-motion-*
 * variables so the Settings switch (off | normal | extra | party) scales or
 * zeroes the whole system from one place; party entrances swap keyframes via
 * the mount-time data-enter attribute (never replaying overlays that were
 * already open); exits run `forwards` on the same duration so the
 * animationend-driven unmount in components/overlay-motion.ts is seamless;
 * motion "off" hard-stops even the infinite loops. These assertions pin that
 * contract: a stray hardcoded duration, a renamed keyframe, or a
 * replay-prone selector must fail here.
 *
 * The stylesheet is read through Vite's ?raw loader (the repo has no
 * @types/node, so no node:fs). Comments are masked before structural checks
 * so prose can never satisfy a rule — and so the "700ms" mention inside the
 * exit-phase comment is provably a comment, not a live value.
 */
import css from "./App.css?raw";
import hookSource from "./components/overlay-motion?raw";
import { describe, expect, it } from "vitest";

const ENTRANCE_KEYFRAMES = [
  "nv-fade-in",
  "nv-slide-in",
  "nv-palette-in",
  "nv-rise-in",
  "nv-item-in",
  "nv-pop-in",
  "nv-pulse",
  "nv-wiggle",
  "nv-spring-in",
  "nv-pop-spring",
];
const EXIT_KEYFRAMES = ["nv-fade-out", "nv-slide-out", "nv-palette-out", "nv-modal-out"];
const SPRING_EASE = "cubic-bezier\\(0\\.34,\\s*1\\.56,\\s*0\\.64,\\s*1\\)";

/**
 * Mask every `/* ... *\/` comment to spaces, newlines preserved: assertions
 * below see only real CSS, and the line structure stays intact for debugging.
 * (No CSS string in this file contains `/*`, and comments never nest.)
 */
function maskComments(source: string): string {
  let out = "";
  let inComment = false;
  for (let i = 0; i < source.length; i += 1) {
    const pair = source[i] + source[i + 1];
    if (!inComment && pair === "/*") {
      inComment = true;
      out += "  ";
      i += 1;
    } else if (inComment && pair === "*/") {
      inComment = false;
      out += "  ";
      i += 1;
    } else {
      out += inComment && source[i] !== "\n" ? " " : source[i];
    }
  }
  return out;
}

/**
 * Full rule text (selector through the matching close brace). `selectorText`
 * must be the complete rule-opening line INCLUDING the opening brace, e.g.
 * `"\n.nv-overlay {"`. The leading newline anchors the match to a top-level
 * rule start — never a nested or suffixed selector — and the brace keeps the
 * anchor unique even when another rule shares the selector prefix (e.g. the
 * hard-stop rule `html[data-motion="off"] *` shares the off block's prefix).
 * The duplicate check turns any future ambiguity into a loud failure instead
 * of a silent first-match.
 */
function ruleBlock(source: string, selectorText: string): string {
  const at = source.indexOf(selectorText);
  if (at === -1) throw new Error(`selector not found: ${selectorText}`);
  if (source.indexOf(selectorText, at + selectorText.length) !== -1)
    throw new Error(`ambiguous selector, appears more than once: ${selectorText}`);
  let depth = 0;
  for (let i = at + selectorText.length - 1; i < source.length; i += 1) {
    // the anchor's last character is the rule's opening brace
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(at, i + 1);
    }
  }
  throw new Error(`unbalanced braces after: ${selectorText}`);
}

const stripped = maskComments(css);

describe("App.css: every raw time token is a variable or a zero literal", () => {
  it("appears only on --nv-* definitions or as 0ms (comments masked)", () => {
    const offenders: string[] = [];
    for (const line of stripped.split("\n")) {
      const tokens = line.match(/\b\d+(?:ms|s)\b/g);
      if (tokens === null) continue;
      for (const token of tokens) {
        const isNvDefinition = new RegExp(`--nv-[a-z-]+\\s*:\\s*${token}`).test(line);
        const isZeroLiteral = token === "0ms";
        if (!isNvDefinition && !isZeroLiteral) offenders.push(line.trim());
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("App.css: motion levels", () => {
  it("root defines the normal-level defaults everything else scales from", () => {
    const root = ruleBlock(stripped, "\n:root {");
    expect(root).toMatch(/--nv-motion-duration:\s*160ms;/);
    expect(root).toMatch(/--nv-motion-slow:\s*320ms;/);
    expect(root).toMatch(/--nv-motion-stagger:\s*26ms;/);
    expect(root).toMatch(/--nv-motion-ease:\s*cubic-bezier\(0\.33,\s*1,\s*0\.68,\s*1\);/);
    expect(root).toMatch(/--nv-motion-pulse:\s*1400ms;/);
    expect(root).toMatch(/--nv-motion-wiggle:\s*450ms;/);
    expect(root).toMatch(
      /--nv-transition:\s*var\(--nv-motion-duration\)\s+var\(--nv-motion-ease\);/,
    );
  });

  it("off zeroes the system", () => {
    const block = ruleBlock(stripped, '\nhtml[data-motion="off"] {');
    expect(block).toMatch(/--nv-motion-duration:\s*0ms;/);
    expect(block).toMatch(/--nv-motion-slow:\s*0ms;/);
    expect(block).toMatch(/--nv-motion-stagger:\s*0ms;/);
  });

  it("extra and party slow down, then go springy", () => {
    const extra = ruleBlock(stripped, '\nhtml[data-motion="extra"] {');
    expect(extra).toMatch(/--nv-motion-duration:\s*280ms;/);
    expect(extra).toMatch(/--nv-motion-slow:\s*500ms;/);
    expect(extra).toMatch(/--nv-motion-stagger:\s*42ms;/);
    expect(extra).toMatch(new RegExp(`--nv-motion-ease:\\s*${SPRING_EASE};`));

    const party = ruleBlock(stripped, '\nhtml[data-motion="party"] {');
    expect(party).toMatch(/--nv-motion-duration:\s*220ms;/);
    expect(party).toMatch(/--nv-motion-slow:\s*420ms;/);
    expect(party).toMatch(/--nv-motion-stagger:\s*48ms;/);
    expect(party).toMatch(new RegExp(`--nv-motion-ease:\\s*${SPRING_EASE};`));
  });

  it("normal has no override block — it lives on the :root defaults", () => {
    expect(stripped).not.toMatch(/html\[data-motion="normal"\s*\{/);
  });

  it("off hard-stops everything, including the infinite loops", () => {
    expect(stripped).toMatch(
      /html\[data-motion="off"\]\s*\*,\s*html\[data-motion="off"\]\s*\*::before,\s*html\[data-motion="off"\]\s*\*::after\s*\{\s*transition-duration:\s*0ms !important;\s*animation-duration:\s*0ms !important;\s*transition-delay:\s*0ms !important;\s*animation-delay:\s*0ms !important;\s*animation-iteration-count:\s*1 !important;\s*\}/,
    );
  });

  it("OS reduce-motion zeroes Off/Normal but yields to explicit Extra/Party", () => {
    expect(stripped).toMatch(
      /@media \(prefers-reduced-motion:\s*reduce\)\s*\{\s*html:not\(\[data-motion="extra"\]\):not\(\[data-motion="party"\]\)\s*\*,\s*html:not\(\[data-motion="extra"\]\):not\(\[data-motion="party"\]\)\s*\*::before,\s*html:not\(\[data-motion="extra"\]\):not\(\[data-motion="party"\]\)\s*\*::after\s*\{\s*transition-duration:\s*0ms !important;\s*animation-duration:\s*0ms !important;\s*animation-iteration-count:\s*1 !important;\s*\}\s*\}/,
    );
  });
});

describe("App.css: keyframes and shorthands", () => {
  it("the keyframe set is exactly ten entrances plus four exits, no duplicates", () => {
    const names = [...stripped.matchAll(/@keyframes\s+([\w-]+)\s*\{/g)].map((m) => m[1]);
    expect(names).toHaveLength(ENTRANCE_KEYFRAMES.length + EXIT_KEYFRAMES.length);
    expect(new Set(names)).toEqual(new Set([...ENTRANCE_KEYFRAMES, ...EXIT_KEYFRAMES]));
  });

  it("every animation shorthand names a defined keyframe and takes a var duration", () => {
    // (?<![-\w]) skips custom-property names like --nv-transition.
    const declarations = [...stripped.matchAll(/(?<![-\w])animation:\s*([^;}]+);/g)].map(
      (m) => m[1].trim(),
    );
    // Entrance/exit shorthands across every overlay surface, including the
    // modal popup pair (card entrance + card exit), the status-bar busy
    // dot pulse (audit #99), and the panel-picker card entrance (custom-
    // layout recovery).
    expect(declarations).toHaveLength(19);
    for (const declaration of declarations) {
      const [name, duration] = declaration.split(/\s+/);
      expect([...ENTRANCE_KEYFRAMES, ...EXIT_KEYFRAMES]).toContain(name);
      expect(duration).toMatch(/^var\(--nv-motion-/);
    }
  });

  it("every transition entry takes a var duration", () => {
    const declarations = [...stripped.matchAll(/(?<![-\w])transition:\s*([^;]+);/g)].map(
      (m) => m[1],
    );
    // Eight chrome transitions (menu items, icon buttons, sidebar rail, ...)
    // plus the titlebar brand hover transition, plus the two M2 tree
    // transitions (row hover background, caret rotation), plus the M4
    // review-row hover/dim transition. Every entry must name a var duration
    // so motion levels can scale or kill them globally. (GUI fix #192:
    // removing the edge strip dropped one chrome transition.)
    expect(declarations).toHaveLength(12);
    for (const declaration of declarations) {
      for (const entry of declaration.split(",")) {
        const parts = entry.trim().split(/\s+/);
        expect(parts.length).toBeGreaterThanOrEqual(2);
        expect(parts[1]).toMatch(/^var\(--nv-(?:motion-[a-z]+|transition)\)/);
      }
    }
  });

  it("each overlay root and panel carries its entrance animation", () => {
    expect(ruleBlock(stripped, "\n.nv-overlay {")).toMatch(
      /animation:\s*nv-fade-in\s+var\(--nv-motion-duration\)/,
    );
    expect(ruleBlock(stripped, "\n.nv-about-card {")).toMatch(
      /animation:\s*nv-pop-in\s+var\(--nv-motion-slow\)/,
    );
    expect(ruleBlock(stripped, "\n.nv-slide-over {")).toMatch(
      /animation:\s*nv-slide-in\s+var\(--nv-motion-slow\)/,
    );
    expect(ruleBlock(stripped, "\n.nv-modal-card {")).toMatch(
      /animation:\s*nv-pop-in\s+var\(--nv-motion-slow\)/,
    );
    expect(ruleBlock(stripped, "\n.nv-palette {")).toMatch(
      /animation:\s*nv-palette-in\s+var\(--nv-motion-slow\)/,
    );
  });

  it("modal popups center their card instead of docking to a side", () => {
    const overlay = ruleBlock(stripped, "\n.nv-modal-overlay {");
    expect(overlay).toMatch(/align-items:\s*center;/);
    expect(overlay).toMatch(/justify-content:\s*center;/);
  });
});

describe("App.css: centered overlays outrank the .nv-overlay side-dock default", () => {
  /**
   * Audit #102/#103/#146/#147: `.nv-overlay` docks slide-overs to the right
   * (justify-content:flex-end). A centered overlay root must therefore WIN the
   * cascade — by appearing after `.nv-overlay` in source order, or by a
   * compound selector whose specificity (0,2,0) beats the plain class
   * (0,1,0). The old single-class `.export-overlay`/`.import-overlay` rules
   * sat BEFORE `.nv-overlay` and lost the equal-specificity tie, pinning both
   * dialogs to the right edge at every window size.
   */
  it("the export and import overlays center via compound selectors", () => {
    for (const selector of ["\n.nv-overlay.export-overlay {", "\n.nv-overlay.import-overlay {"]) {
      const rule = ruleBlock(stripped, selector);
      expect(rule).toMatch(/align-items:\s*center;/);
      expect(rule).toMatch(/justify-content:\s*center;/);
    }
  });

  it("no centered overlay rule loses to .nv-overlay on order AND specificity", () => {
    const nvAt = stripped.indexOf("\n.nv-overlay {");
    expect(nvAt).toBeGreaterThan(-1);
    const offenders: string[] = [];
    for (const m of stripped.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = m[1].trim().replace(/\s+/g, " ");
      // Only overlay ROOT rules (a token ending in "overlay"), never the
      // [data-closing] exit rules or descendant selectors.
      if (!/(^|\s)\.?[\w-]*overlay(\s*\{|$)/.test(`${selector} {`)) continue;
      if (!/justify-content:\s*center/.test(m[2])) continue;
      const classes = selector.match(/\.[\w-]+/g) ?? [];
      const afterInSource = stripped.indexOf(selector) > nvAt;
      if (classes.length < 2 && !afterInSource) offenders.push(selector);
    }
    expect(offenders).toEqual([]);
  });

  it(".nv-overlay itself still docks slide-overs to the right edge", () => {
    expect(ruleBlock(stripped, "\n.nv-overlay {")).toMatch(
      /justify-content:\s*flex-end;/,
    );
  });
});

describe("App.css: narrow inspector detail (audit #114)", () => {
  /**
   * At a 460×330 window the inspector dock slot narrows below the fixed
   * 140px label column + 40px card padding, and the value column (a bare
   * `1fr`, whose auto minimum is min-content) was clipped. The fix pins:
   * a minmax(0,1fr) value track at every width, wrapping values, a wrapping
   * action row, and a <=420px panel-width container query that tightens the
   * card and shrinks the label column.
   */
  it("the value column is minmax(0, 1fr) so long values cannot clip", () => {
    expect(ruleBlock(stripped, "\n.nv-detail-grid {")).toMatch(
      /grid-template-columns:\s*140px minmax\(0, 1fr\);/,
    );
  });

  it("values wrap and the action row wraps", () => {
    expect(ruleBlock(stripped, "\n.nv-detail-grid dd {")).toMatch(
      /overflow-wrap:\s*anywhere;/,
    );
    expect(ruleBlock(stripped, "\n.nv-detail-actions {")).toMatch(
      /flex-wrap:\s*wrap;/,
    );
  });

  it("a <=420px panel container query tightens the card and shrinks the label column", () => {
    const at = stripped.indexOf("@container (max-width: 420px)");
    expect(at).toBeGreaterThan(-1);
    let depth = 0;
    let end = -1;
    for (let i = at; i < stripped.length; i += 1) {
      if (stripped[i] === "{") depth += 1;
      else if (stripped[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    expect(end).toBeGreaterThan(at);
    const block = stripped.slice(at, end + 1);
    expect(block).toMatch(/\.nv-detail \{[^}]*padding:\s*12px;/);
    expect(block).toMatch(
      /grid-template-columns:\s*minmax\(72px, 104px\) minmax\(0, 1fr\);/,
    );
    // The container block must come after the top-level rules so its
    // equal-specificity overrides win the cascade.
    expect(at).toBeGreaterThan(stripped.indexOf("\n.nv-detail {"));
  });

  it("a <=220px panel container query stacks the grid into one fluid column", () => {
    const at = stripped.indexOf("@container (max-width: 220px)");
    expect(at).toBeGreaterThan(-1);
    let depth = 0;
    let end = -1;
    for (let i = at; i < stripped.length; i += 1) {
      if (stripped[i] === "{") depth += 1;
      else if (stripped[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    expect(end).toBeGreaterThan(at);
    const block = stripped.slice(at, end + 1);
    expect(block).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\);/);
    expect(block).toMatch(/\.nv-detail-grid dt \{[^}]*margin-top:\s*6px;/);
    // The stacked tier must come after the 420px tier (narrower wins).
    expect(at).toBeGreaterThan(stripped.indexOf("@container (max-width: 420px)"));
  });
});

describe("App.css: party swaps and exit phase", () => {
  it("exactly five animation-name overrides exist, all gated on data-enter=\"party\"", () => {
    const rules = [...stripped.matchAll(/([^{}]+)\{\s*animation-name:\s*([\w-]+);\s*\}/g)];
    expect(rules).toHaveLength(5);
    const swaps = rules.map((m) => [m[1].trim().replace(/\s+/g, " "), m[2]]);
    expect(swaps).toEqual([
      ['.nv-slide-over[data-enter="party"]', "nv-spring-in"],
      ['.nv-modal-card[data-enter="party"]', "nv-pop-spring"],
      ['.nv-palette[data-enter="party"]', "nv-pop-spring"],
      ['.nv-about-card[data-enter="party"]', "nv-pop-spring"],
      ['.nv-welcome[data-enter="party"] > *', "nv-pop-spring"],
    ]);
  });

  it("exit rules come after the party swaps so they win every tie", () => {
    expect(stripped.indexOf(".nv-overlay[data-closing]")).toBeGreaterThan(
      stripped.indexOf('[data-enter="party"]'),
    );
  });

  it("the overlay root exits with nv-fade-out forwards and blocks pointer events", () => {
    expect(stripped).toMatch(
      /\.nv-overlay\[data-closing\]\s*\{\s*animation:\s*nv-fade-out\s+var\(--nv-motion-duration\)\s+ease-in\s+forwards;\s*pointer-events:\s*none;\s*\}/,
    );
  });

  it("slide-over, palette and modal-card exit with their own keyframes, forwards", () => {
    expect(stripped).toMatch(
      /\.nv-overlay\[data-closing\]\s+\.nv-slide-over\s*\{\s*animation:\s*nv-slide-out\s+var\(--nv-motion-duration\)\s+var\(--nv-motion-ease\)\s+forwards;\s*\}/,
    );
    expect(stripped).toMatch(
      /\.nv-overlay\[data-closing\]\s+\.nv-palette\s*\{\s*animation:\s*nv-palette-out\s+var\(--nv-motion-duration\)\s+var\(--nv-motion-ease\)\s+forwards;\s*\}/,
    );
    expect(stripped).toMatch(
      /\.nv-overlay\[data-closing\]\s+\.nv-modal-card\s*\{\s*animation:\s*nv-modal-out\s+var\(--nv-motion-duration\)\s+var\(--nv-motion-ease\)\s+forwards;\s*\}/,
    );
  });

  it("each exit keyframe is referenced by exactly one animation shorthand", () => {
    for (const name of EXIT_KEYFRAMES) {
      const uses = [...stripped.matchAll(new RegExp(`(?<![-\\w])animation:\\s*${name}\\b`, "g"))];
      expect(uses).toHaveLength(1);
    }
  });
});

describe("App.css: sidebar width has one source of truth", () => {
  it("the root defines --nv-sidebar-w and nothing hardcodes the width", () => {
    expect(ruleBlock(stripped, "\n:root {")).toMatch(/--nv-sidebar-w:\s*260px;/);
    expect(stripped).not.toMatch(/width:\s*260px/);
  });

  it("the rail and its inner wrapper ride the variable", () => {
    const rail = ruleBlock(stripped, "\n.nv-sidebar {");
    expect(rail).toMatch(/width:\s*var\(--nv-sidebar-w\);/);
    expect(rail).toMatch(/transition:\s*width\s+var\(--nv-motion-slow\)/);
    expect(ruleBlock(stripped, "\n.nv-sidebar-inner {")).toMatch(/width:\s*var\(--nv-sidebar-w\);/);
  });

  it("collapse zeroes the rail width (GUI fix #192: the edge strip is gone)", () => {
    const collapsedRail = ruleBlock(
      stripped,
      "\n.nv-body[data-sidebar-collapsed] .nv-sidebar {",
    );
    expect(collapsedRail).toMatch(/width:\s*0;/);
    expect(collapsedRail).toMatch(/border-right-width:\s*0;/);
    expect(stripped).not.toMatch(/\.nv-edge-toggle\b/);
  });

  it("the other 260px in the file is the palette's max-height, not a width", () => {
    expect(stripped).toMatch(/max-height:\s*260px/);
  });
});

describe("App.css: the exit timeout contract", () => {
  it("the documented fallback outlives every finite animation and matches the hook", () => {
    const hookFallback = /EXIT_FALLBACK_MS = (\d+)/.exec(hookSource);
    expect(hookFallback).not.toBeNull();
    const fallbackMs = Number(hookFallback?.[1]);

    // The stylesheet documents the same constant — and only in a comment.
    const documented = /(\d+)ms\s+timeout in the hook/.exec(css);
    expect(documented).not.toBeNull();
    expect(Number(documented?.[1])).toBe(fallbackMs);
    expect(stripped).not.toMatch(/700ms/);

    // Every finite entrance/exit duration across all four levels (the
    // duration and slow channels; pulse and wiggle are infinite loops)
    // stays under the fallback, so an overlay whose animationend never
    // fires still closes on time.
    const finite = [...stripped.matchAll(/--nv-motion-(?:duration|slow):\s*(\d+)ms;/g)].map(
      (m) => Number(m[1]),
    );
    expect(finite).toHaveLength(8);
    expect(Math.max(...finite)).toBeLessThan(fallbackMs);
  });
});

describe("App.css: tree row actions reveal on keyboard focus (audit #107)", () => {
  /**
   * Row actions used to appear only on hover/selection; a focused
   * (roving-tabindex) row kept them display:none. The reveal selector must
   * cover hover, selection, :focus-visible and :focus-within in ONE rule.
   */
  it("the reveal rule covers hover, selected, focus-visible and focus-within", () => {
    expect(stripped).toMatch(
      /\.nv-tree-row:hover\s+\.nv-tree-actions,\s*\.nv-tree-row\.selected\s+\.nv-tree-actions,\s*\.nv-tree-row:focus-visible\s+\.nv-tree-actions,\s*\.nv-tree-row:focus-within\s+\.nv-tree-actions\s*\{\s*display:\s*flex;\s*\}/,
    );
  });
});

describe("App.css: the tree-actions hover reveal is layout-neutral (hover-height fix)", () => {
  /**
   * Hovering a tree row used to grow it ~22px -> ~34px: the revealed
   * .nv-icon-btn children are 28px (--nv-control-h) while the row's height
   * is set by the caret's 16px footprint (22px minus -3px margins, fix #6).
   * The reveal buttons must therefore carry the SAME caret geometry —
   * 22px control with -3px vertical margins — so hover never changes the
   * row's box. A regression here re-introduces the layout jump.
   */
  it("the action buttons match the caret footprint (22px - 3px margins)", () => {
    const rule = ruleBlock(stripped, "\n.nv-tree-actions .nv-icon-btn {");
    expect(rule).toMatch(/width:\s*22px;/);
    expect(rule).toMatch(/height:\s*22px;/);
    expect(rule).toMatch(/margin:\s*-3px 0;/);
  });

  it("the actions container stays a neutral flex slot (display:none, no sizing)", () => {
    const base = ruleBlock(stripped, "\n.nv-tree-actions {");
    expect(base).toMatch(/display:\s*none;/);
    expect(base).toMatch(/flex:\s*0 0 auto;/);
  });

  it("no other :hover rule changes a box size (width/height/padding/margin)", () => {
    // The whole hover audit: every :hover rule may touch color/background/
    // transform only — width/height/padding/margin changes are what grow
    // rows on hover. Transform is excluded (translateY lift, not size).
    const offenders: string[] = [];
    for (const m of stripped.matchAll(/([^{}]*:hover[^{}]*)\{([^{}]*)\}/g)) {
      const selector = m[1].trim().replace(/\s+/g, " ");
      for (const _prop of m[2].matchAll(/(width|height|padding|margin)\s*:/g)) {
        offenders.push(selector);
        break;
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe("App.css: the fixed-viewport shell (audit #106)", () => {
  /**
   * The app is a fixed-viewport shell: every pane owns its own scroller and
   * the document must never scroll. Wheel chaining over a pane that reached
   * its end used to scroll the whole window; overscroll-behavior:contain
   * keeps the chain inside inner scrollers. Both properties must live on the
   * shared html/body/#root rule (the "#root {" anchor is unique — only the
   * grouped rule targets it).
   */
  it("html/body/#root clip overflow and contain overscroll chaining", () => {
    const root = ruleBlock(stripped, "\n#root {");
    expect(root).toMatch(/height:\s*100%;/);
    expect(root).toMatch(/overflow:\s*hidden;/);
    expect(root).toMatch(/overscroll-behavior:\s*contain;/);
  });
});

describe("App.css: the import wizard scrolls as one body region (audit #138)", () => {
  /**
   * At a 460×330 window the old per-fieldset `overflow:auto` crushed every
   * fieldset to its min-content and the footer overlapped the Delimiter row.
   * The fix gives the wizard one scrollable `.import-body` between a pinned
   * header (title + step pills) and a pinned footer.
   */
  it("the body region scrolls and shrinks; header and footer are pinned", () => {
    const body = ruleBlock(stripped, "\n.import-wizard-card > .import-body {");
    expect(body).toMatch(/overflow:\s*auto;/);
    expect(body).toMatch(/min-height:\s*0;/);
    expect(body).toMatch(/flex:\s*1 1 auto;/);
    const pinned = ruleBlock(stripped, "\n.import-wizard-card > .nv-slide-foot {");
    expect(pinned).toMatch(/flex:\s*0 0 auto;/);
    const title = ruleBlock(stripped, "\n.import-wizard-card > .import-wizard-title {");
    expect(title).toMatch(/flex:\s*0 0 auto;/);
    const steps = ruleBlock(stripped, "\n.import-wizard-card > .import-steps {");
    expect(steps).toMatch(/flex:\s*0 0 auto;/);
  });

  it("the old per-fieldset overflow rule is gone", () => {
    expect(stripped).not.toMatch(/\.import-wizard-card > fieldset \{/);
  });
});

describe("App.css: the drop overlay is scoped to the target panel", () => {
  /**
   * .nv-drop-overlay is position:absolute; inset:0 and renders INSIDE the
   * drop-target .nv-panel — its containing block must be the panel itself,
   * so .nv-panel establishes a positioning context. Without `position:
   * relative` the overlay escapes to the nearest positioned ancestor and
   * paints full-window instead of on the target panel (user report).
   */
  it(".nv-panel establishes a positioning context for the overlay", () => {
    const panel = ruleBlock(stripped, "\n.nv-panel {");
    expect(panel).toMatch(/position:\s*relative;/);
  });

  it("the overlay stays absolute and pointer-transparent over the panel", () => {
    const overlay = ruleBlock(stripped, "\n.nv-drop-overlay {");
    expect(overlay).toMatch(/position:\s*absolute;/);
    expect(overlay).toMatch(/inset:\s*0;/);
    expect(overlay).toMatch(/pointer-events:\s*none;/);
  });
});
