/**
 * Test-environment shims for APIs jsdom does not implement (jsdom gaps, not
 * app behaviour — every engine used in production has these).
 *
 * Wired globally through `test.setupFiles` in vite.config.ts, which runs
 * BEFORE every test module — including before react-dom is imported. That
 * ordering matters for the AnimationEvent shim below: react-dom feature-
 * detects it at module load, once per test file's module graph. The guards
 * make this file a no-op in node-environment tests and on repeated loads.
 */

// CommandPalette keeps the active row in view via scrollIntoView; jsdom
// lacks Element.prototype.scrollIntoView entirely even though lib.dom
// declares it. No layout exists in jsdom, so the no-op is the faithful
// stand-in. (The check uses `typeof`, not `in`: TS narrows a declared
// `in`-member's false branch to `never`, which would poison the assignment.)
if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = function scrollIntoView(): void {
    // no-op
  };
}

// jsdom implements no AnimationEvent at all. React DOM (>=19) checks
// `"AnimationEvent" in window` when it registers its event listeners: with
// the constructor absent it drops the unprefixed animation names from its
// vendor-prefix map and — because jsdom's CSSStyleDeclaration still exposes
// `WebkitAnimation` — listens for "webkitAnimationEnd" instead of
// "animationend". Every onAnimationEnd test then silently no-ops. Defining
// the constructor here (setupFiles guarantee: runs before react-dom loads)
// makes the gate keep the standard names. The class is a faithful stand-in:
// Event plus the readonly animationName / elapsedTime / pseudoElement
// fields lib.dom declares. (Same `typeof`-not-`in` reasoning as above.)
if (typeof window !== "undefined" && typeof window.AnimationEvent === "undefined") {
  class AnimationEventShim extends Event {
    readonly animationName: string;
    readonly elapsedTime: number;
    readonly pseudoElement: string;
    constructor(
      type: string,
      init: EventInit & {
        animationName?: string;
        elapsedTime?: number;
        pseudoElement?: string;
      } = {},
    ) {
      super(type, init);
      this.animationName = init.animationName ?? "";
      this.elapsedTime = init.elapsedTime ?? 0;
      this.pseudoElement = init.pseudoElement ?? "";
    }
  }
  window.AnimationEvent = AnimationEventShim;
}

// React Flow parses the viewport CSS transform via `new window.DOMMatrixReadOnly`
// on every node-internals update (@xyflow/system). jsdom implements no DOMMatrix
// at all, so mounting React Flow in tests throws a TypeError without this shim.
// jsdom's getComputedStyle yields "" for `transform`, and the real
// DOMMatrixReadOnly("") is the identity — so the faithful stand-in parses
// `matrix(a, b, c, d, e, f)` (CSS order: m11=a, m12=b, m21=c, m22=d) and
// stays identity otherwise. Same `typeof`-not-`in` reasoning as above.
if (typeof window !== "undefined" && typeof window.DOMMatrixReadOnly === "undefined") {
  class DOMMatrixReadOnlyShim {
    readonly m22: number;
    constructor(init?: string) {
      const m = /^matrix\(([^)]*)\)/.exec(init ?? "");
      const parts = m ? m[1].split(",").map(Number.parseFloat) : [];
      this.m22 = parts.length >= 4 && Number.isFinite(parts[3]) ? (parts[3] as number) : 1;
    }
  }
  window.DOMMatrixReadOnly = DOMMatrixReadOnlyShim as unknown as typeof DOMMatrixReadOnly;
}

// React Flow's useResizeHandler constructs a ResizeObserver unconditionally
// on mount (@xyflow/react) — unlike @xyflow/system, no feature guard. jsdom
// has none, so every React Flow mount throws without this shim. The shim is
// the faithful no-op: observe/unobserve/disconnect track nothing and never
// fire; tests never depend on resize events.
if (typeof window !== "undefined" && typeof window.ResizeObserver === "undefined") {
  class ResizeObserverShim {
    observe(): void {
      // no-op
    }
    unobserve(): void {
      // no-op
    }
    disconnect(): void {
      // no-op
    }
  }
  window.ResizeObserver = ResizeObserverShim as unknown as typeof ResizeObserver;
}

// Audit #14 follow-up: RTL's asyncUtilTimeout (default 1000ms) starves under
// the full suite's parallel CPU load � React commits drift past the deadline
// and healthy assertions flake in whichever file happens to be slowest that
// run (observed rotating across ResultGrid/DiagramPanel/NodeDetail/History).
// Give every waitFor/findBy a 5s budget; tests that need more set their own.
// This MUST stay a dynamic import: a static one hoists above the shims and
// react-dom would feature-detect AnimationEvent before the shim installs it
// (see the header note).
const { configure } = await import("@testing-library/react");
configure({ asyncUtilTimeout: 5000 });

export {};
