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