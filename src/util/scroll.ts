/**
 * Lerped scroll animation for line/row jumps
 * (docs/post-v1/performance.md §4 "Lerp scroll on line jumps").
 *
 * Keyboard jumps (Ctrl+Home, PageUp/PageDown, go-to-row) used to teleport
 * scrollTop instantly. These helpers animate the jump with easing, gated by
 * the global motion setting:
 *   - Off    → instant (duration 0, no frame scheduled)
 *   - Normal → short ease-out (~180ms)
 *   - Extra  → longer ease-out (~260ms)
 *   - Party  → longest, springy ease-out-back (~420ms)
 *
 * A new jump retargets the running animation from the CURRENT interpolated
 * position (interruption), and user wheel input cancels it outright
 * (`cancelScroll`). Per-element animators are tracked in a WeakMap so repeated
 * jumps on the same element never stack.
 *
 * Timing is injectable (deps) for deterministic unit tests.
 */

import type { MotionPref } from "../theme/engine";

/** Animation duration in ms for a motion level. Unknown levels behave as
 *  "normal" (the settings validator only admits the four levels anyway). */
export function motionDuration(motion: MotionPref | string | undefined): number {
  switch (motion) {
    case "off":
      return 0;
    case "extra":
      return 260;
    case "party":
      return 420;
    default:
      return 180;
  }
}

/** Cubic ease-out: fast start, gentle settle. f(0)=0, f(1)=1, monotonic. */
export function easeOutCubic(t: number): number {
  const u = 1 - t;
  return 1 - u * u * u;
}

/** Back-out spring (party level): overshoots past 1, then settles.
 *  f(0)=0, f(1)=1, monotonic-ish with one overshoot hump. */
export function easeOutBack(t: number): number {
  const c1 = 1.70158;
  const c3 = c1 + 1;
  const u = t - 1;
  return 1 + c3 * u * u * u + c1 * u * u;
}

export interface ScrollAnimDeps {
  /** Queue a frame callback; returns a handle. Defaults to rAF. */
  schedule: (cb: () => void) => number;
  /** Drop a queued frame by handle. */
  cancelFrame: (handle: number) => void;
  /** Current time in ms. Defaults to performance.now(). */
  now: () => number;
}

const defaultDeps: ScrollAnimDeps = {
  schedule: (cb) => requestAnimationFrame(cb),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
  now: () => performance.now(),
};

/**
 * Animates one element's scrollTop. One instance per element (see
 * animateScroll); `to()` retargets mid-flight from the current position.
 */
export class ScrollAnimator {
  private handle: number | null = null;
  private from = 0;
  private target = 0;
  private startAt = 0;
  private duration = 0;
  private ease: (t: number) => number = easeOutCubic;
  private settle: (() => void) | null = null;

  constructor(
    private readonly el: HTMLElement,
    private readonly deps: ScrollAnimDeps = defaultDeps,
  ) {}

  /** True while an animation is in flight. */
  get active(): boolean {
    return this.handle !== null;
  }

  /**
   * Animate scrollTop to `target`. Duration 0 (motion Off) sets it instantly.
   * Returns a promise that resolves when this animation settles — snapping
   * to the target on completion, or immediately when retargeted/cancelled
   * (the NEW animation owns the element from then on).
   */
  to(target: number, durationMs: number): Promise<void> {
    const clamped = Math.max(0, target);
    // Retarget: settle the pending promise, restart from where we are now.
    const settleOld = this.settle;
    this.settle = null;
    settleOld?.();

    if (durationMs <= 0) {
      this.stopFrame();
      this.el.scrollTop = clamped;
      return Promise.resolve();
    }
    this.from = this.el.scrollTop;
    this.target = clamped;
    this.startAt = this.deps.now();
    this.duration = durationMs;
    this.ease = durationMs >= 400 ? easeOutBack : easeOutCubic;
    this.armFrame();
    return new Promise<void>((resolve) => {
      this.settle = resolve;
    });
  }

  /** Stop mid-flight (user wheel input, result change, unmount). The pending
   *  promise resolves; scrollTop keeps its current interpolated value. */
  cancel(): void {
    this.stopFrame();
    const settle = this.settle;
    this.settle = null;
    settle?.();
  }

  private armFrame(): void {
    this.handle = this.deps.schedule(() => {
      this.handle = null;
      const elapsed = this.deps.now() - this.startAt;
      const t = this.duration <= 0 ? 1 : Math.min(1, Math.max(0, elapsed / this.duration));
      this.el.scrollTop = this.from + (this.target - this.from) * this.ease(t);
      if (t >= 1) {
        this.el.scrollTop = this.target;
        this.finish();
      } else {
        this.armFrame();
      }
    });
  }

  private stopFrame(): void {
    if (this.handle !== null) this.deps.cancelFrame(this.handle);
    this.handle = null;
  }

  private finish(): void {
    const settle = this.settle;
    this.settle = null;
    settle?.();
  }
}

// ---------------------------------------------------------------------------
// Per-element registry
// ---------------------------------------------------------------------------

const animators = new WeakMap<HTMLElement, ScrollAnimator>();

/**
 * Animate `el.scrollTop` to `target`, respecting the motion setting.
 * `motion` defaults to reading the live `html[data-motion]` attribute
 * (theme/engine.ts keeps it in sync with the store).
 */
export function animateScroll(
  el: HTMLElement,
  target: number,
  opts: { motion?: string; durationMs?: number; deps?: ScrollAnimDeps } = {},
): Promise<void> {
  const duration =
    opts.durationMs !== undefined
      ? opts.durationMs
      : motionDuration(opts.motion ?? currentMotion());
  let animator = animators.get(el);
  if (animator === undefined || opts.deps !== undefined) {
    animator = new ScrollAnimator(el, opts.deps ?? defaultDeps);
    animators.set(el, animator);
  }
  return animator.to(target, duration);
}

/** Cancel any in-flight jump animation on `el` (wheel-interrupt path). */
export function cancelScroll(el: HTMLElement): void {
  animators.get(el)?.cancel();
}

/** True while a jump animation is in flight on `el`. Scroll handlers use
 *  this to skip window updates for the intermediate positions (the final
 *  position re-fires a scroll event once the animator settles). */
export function isAnimatingScroll(el: HTMLElement): boolean {
  return animators.get(el)?.active ?? false;
}

function currentMotion(): string | undefined {
  if (typeof document === "undefined") return undefined;
  return document.documentElement.dataset.motion;
}