/**
 * Unit tests for the frame scheduler + lerp scroll animator
 * (docs/post-v1/performance.md test contract: "Unit tests for lerp/easing
 * math + scroll-animation state machine (start/end values, interruption by a
 * new jump, cancel on user wheel input). Frame-scheduler tests (rAF
 * coalescing, no double-scheduling).").
 *
 * Timing is fully injected — no real rAF or clock dependencies.
 */

import { describe, it, expect } from "vitest";
import { createFrameScheduler } from "./perf";
import {
  animateScroll,
  cancelScroll,
  easeOutBack,
  easeOutCubic,
  motionDuration,
  ScrollAnimator,
} from "./scroll";

// --- test harness: a manually-drivable fake frame queue + clock ------------

function fakeFrameQueue() {
  let nextHandle = 1;
  const queued = new Map<number, () => void>();
  let time = 0;
  return {
    deps: {
      schedule: (cb: () => void) => {
        const h = nextHandle++;
        queued.set(h, cb);
        return h;
      },
      cancelFrame: (h: number) => {
        queued.delete(h);
      },
      now: () => time,
    },
    /** Run every queued frame that is due within `advanceMs`. */
    tick(advanceMs: number): void {
      time += advanceMs;
      const due = [...queued.entries()];
      queued.clear();
      for (const [, cb] of due) cb();
    },
    get pending(): number {
      return queued.size;
    },
  };
}

function fakeElement(initial = 0) {
  return { scrollTop: initial } as HTMLElement & { scrollTop: number };
}

// --- motion duration policy -------------------------------------------------

describe("motionDuration", () => {
  it("Off is instant", () => {
    expect(motionDuration("off")).toBe(0);
  });
  it("Normal is a short ease (150-250ms per the spec)", () => {
    expect(motionDuration("normal")).toBeGreaterThanOrEqual(150);
    expect(motionDuration("normal")).toBeLessThanOrEqual(250);
  });
  it("Extra and Party are longer than Normal", () => {
    expect(motionDuration("extra")).toBeGreaterThan(motionDuration("normal"));
    expect(motionDuration("party")).toBeGreaterThan(motionDuration("extra"));
  });
  it("undefined/unknown levels fall back to the normal duration", () => {
    expect(motionDuration(undefined)).toBe(motionDuration("normal"));
    expect(motionDuration("bogus")).toBe(motionDuration("normal"));
  });
});

// --- easing math -------------------------------------------------------------

describe("easing", () => {
  it("easeOutCubic pins 0 and 1", () => {
    expect(easeOutCubic(0)).toBe(0);
    expect(easeOutCubic(1)).toBe(1);
  });
  it("easeOutCubic is monotonic and never overshoots", () => {
    let prev = -1;
    for (let i = 0; i <= 100; i++) {
      const v = easeOutCubic(i / 100);
      expect(v).toBeGreaterThanOrEqual(prev);
      expect(v).toBeGreaterThanOrEqual(0);
      expect(v).toBeLessThanOrEqual(1);
      prev = v;
    }
  });
  it("easeOutCubic decelerates (first half covers more than half the distance)", () => {
    expect(easeOutCubic(0.5)).toBeGreaterThan(0.5);
  });
  it("easeOutBack pins 0 and 1", () => {
    expect(easeOutBack(0)).toBeCloseTo(0, 10);
    expect(easeOutBack(1)).toBeCloseTo(1, 10);
  });
  it("easeOutBack overshoots past 1 mid-flight (the party spring)", () => {
    let max = 0;
    for (let i = 0; i <= 100; i++) max = Math.max(max, easeOutBack(i / 100));
    expect(max).toBeGreaterThan(1);
  });
});

// --- frame scheduler ---------------------------------------------------------

describe("createFrameScheduler", () => {
  const schedDeps = (q: ReturnType<typeof fakeFrameQueue>) => ({
    request: q.deps.schedule,
    cancelFrame: q.deps.cancelFrame,
  });

  it("coalesces repeated schedules into one frame, latest wins", () => {
    const q = fakeFrameQueue();
    const s = createFrameScheduler(schedDeps(q));
    const ran: string[] = [];
    s.schedule(() => ran.push("first"));
    s.schedule(() => ran.push("second"));
    s.schedule(() => ran.push("third"));
    expect(q.pending).toBe(1); // no double-scheduling
    q.tick(16);
    expect(ran).toEqual(["third"]);
    expect(s.pending).toBe(false);
  });

  it("runs the callback of the frame queued after a completed one", () => {
    const q = fakeFrameQueue();
    const s = createFrameScheduler(schedDeps(q));
    const ran: string[] = [];
    s.schedule(() => ran.push("a"));
    q.tick(16);
    s.schedule(() => ran.push("b"));
    q.tick(16);
    expect(ran).toEqual(["a", "b"]);
  });

  it("cancel drops the pending frame and is safe when idle", () => {
    const q = fakeFrameQueue();
    const s = createFrameScheduler(schedDeps(q));
    let ran = 0;
    s.schedule(() => ran++);
    s.cancel();
    expect(q.pending).toBe(0);
    q.tick(16);
    expect(ran).toBe(0);
    s.cancel(); // idle cancel: no throw
    expect(s.pending).toBe(false);
  });
});

// --- animator state machine ----------------------------------------------------

describe("ScrollAnimator", () => {
  it("animates start → end with intermediate frames and snaps on completion", async () => {
    const q = fakeFrameQueue();
    const el = fakeElement(0);
    const a = new ScrollAnimator(el, q.deps);
    const done = a.to(1000, 200);
    q.tick(100); // half way
    expect(el.scrollTop).toBeGreaterThan(0);
    expect(el.scrollTop).toBeLessThan(1000);
    q.tick(200); // past the end
    expect(el.scrollTop).toBe(1000);
    await done;
    expect(a.active).toBe(false);
  });

  it("zero duration sets the target instantly with no frame queued", async () => {
    const q = fakeFrameQueue();
    const el = fakeElement(50);
    const a = new ScrollAnimator(el, q.deps);
    await a.to(900, 0);
    expect(el.scrollTop).toBe(900);
    expect(q.pending).toBe(0);
  });

  it("a new jump interrupts: restarts from the CURRENT interpolated position", async () => {
    const q = fakeFrameQueue();
    const el = fakeElement(0);
    const a = new ScrollAnimator(el, q.deps);
    const first = a.to(1000, 200);
    q.tick(100);
    const mid = el.scrollTop;
    expect(mid).toBeGreaterThan(0);
    const second = a.to(2000, 200);
    q.tick(200);
    // The second animation started from `mid`, not 0: at full duration it
    // lands exactly on the new target.
    expect(el.scrollTop).toBe(2000);
    await Promise.all([first, second]);
  });

  it("cancel stops mid-flight and keeps the current position", async () => {
    const q = fakeFrameQueue();
    const el = fakeElement(0);
    const a = new ScrollAnimator(el, q.deps);
    const done = a.to(1000, 200);
    q.tick(100);
    const at = el.scrollTop;
    a.cancel();
    q.tick(500); // nothing must move afterwards
    expect(el.scrollTop).toBe(at);
    expect(q.pending).toBe(0);
    await done; // resolves on cancel, not on the (dead) timeline
    expect(a.active).toBe(false);
  });

  it("negative targets clamp to 0", async () => {
    const q = fakeFrameQueue();
    const el = fakeElement(300);
    const a = new ScrollAnimator(el, q.deps);
    await a.to(-50, 0);
    expect(el.scrollTop).toBe(0);
  });

  it("party-length durations use the springy curve (overshoot)", async () => {
    const q = fakeFrameQueue();
    const el = fakeElement(0);
    const a = new ScrollAnimator(el, q.deps);
    const done = a.to(100, 420);
    let max = 0;
    for (let i = 0; i < 40; i++) {
      q.tick(12);
      max = Math.max(max, el.scrollTop);
    }
    expect(max).toBeGreaterThan(100); // overshoot past the target
    q.tick(1000);
    expect(el.scrollTop).toBe(100);
    await done;
  });
});

// --- per-element registry ------------------------------------------------------

describe("animateScroll / cancelScroll", () => {
  it("respects motion Off: instant, no frames", async () => {
    const q = fakeFrameQueue();
    const el = fakeElement(0);
    await animateScroll(el, 500, { motion: "off", deps: q.deps });
    expect(el.scrollTop).toBe(500);
    expect(q.pending).toBe(0);
  });

  it("repeated jumps on one element share a single animator (no stacking)", async () => {
    const q = fakeFrameQueue();
    const el = fakeElement(0);
    const p1 = animateScroll(el, 400, { durationMs: 200, deps: q.deps });
    q.tick(100);
    const p2 = animateScroll(el, 800, { durationMs: 200, deps: q.deps });
    q.tick(200);
    expect(el.scrollTop).toBe(800);
    await Promise.all([p1, p2]);
    expect(q.pending).toBe(0);
  });

  it("cancelScroll halts an in-flight animation (wheel-interrupt path)", async () => {
    const q = fakeFrameQueue();
    const el = fakeElement(0);
    const done = animateScroll(el, 1000, { durationMs: 200, deps: q.deps });
    q.tick(100);
    const at = el.scrollTop;
    cancelScroll(el);
    q.tick(500);
    expect(el.scrollTop).toBe(at);
    await done;
    // A later jump still works on the same element.
    await animateScroll(el, 300, { durationMs: 0, deps: q.deps });
    expect(el.scrollTop).toBe(300);
  });

  it("cancelScroll on an element that never animated is a no-op", () => {
    cancelScroll(fakeElement());
  });
});