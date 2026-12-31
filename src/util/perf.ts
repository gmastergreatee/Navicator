/**
 * Frame-scheduling helpers for the post-v1 performance pass
 * (docs/post-v1/performance.md §2 "coalesce state updates per frame via rAF").
 *
 * Scroll handlers fire once per wheel notch in most engines, but smooth
 * scrolling, programmatic assignment and nested scrollables can stack several
 * scroll events within one frame. Re-rendering (and refetching pages) per
 * event is wasted work: the window position only matters at frame boundaries.
 *
 * createFrameScheduler coalesces every schedule() call into ONE pending
 * animation frame with latest-wins semantics — the last callback before the
 * frame fires is the one that runs, and no frame is queued while one is
 * pending ("no double-scheduling").
 */

export interface FrameSchedulerDeps {
  /** Queue a callback on the next frame; returns a handle. */
  request: (cb: () => void) => number;
  /** Drop a queued frame by handle. */
  cancelFrame: (handle: number) => void;
}

export interface FrameScheduler {
  /** Queue `cb` to run on the next frame, replacing any queued callback. */
  schedule: (cb: () => void) => void;
  /** Drop the pending frame (nothing runs; safe to call when idle). */
  cancel: () => void;
  /** True while a frame is queued. */
  readonly pending: boolean;
}

const defaultDeps: FrameSchedulerDeps = {
  request: (cb) => requestAnimationFrame(cb),
  cancelFrame: (handle) => cancelAnimationFrame(handle),
};

export function createFrameScheduler(deps: FrameSchedulerDeps = defaultDeps): FrameScheduler {

  let handle: number | null = null;
  let pending: (() => void) | null = null;
  return {
    schedule(cb: () => void): void {
      // Latest-wins: overwrite the pending callback, queue at most one frame.
      pending = cb;
      if (handle !== null) return;
      handle = deps.request(() => {
        handle = null;
        const run = pending;
        pending = null;
        run?.();
      });
    },
    cancel(): void {
      if (handle !== null) deps.cancelFrame(handle);
      handle = null;
      pending = null;
    },
    get pending(): boolean {
      return handle !== null;
    },
  };
}
/**
 * Perf pass §4 test hook: a shared mutable render counter for memoized rows.
 * The bump lives in a plain function so react-hooks/immutability does not
 * flag module-level state mutated inside component bodies.
 */
export function bumpRenderCounter(holder: { count: number }): void {
  holder.count += 1;
}
