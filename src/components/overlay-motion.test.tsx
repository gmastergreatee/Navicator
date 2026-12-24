// @vitest-environment jsdom
/**
 * Hook contracts for the shared overlay behaviour (components/overlay-motion).
 *
 * useOverlayClose — two-phase close: only the overlay ROOT's own animationend
 * finishes the phase (children bubble through the same handler, and the
 * entrance animation must not close anything); finish is idempotent; a 700ms
 * timeout closes overlays when an engine swallows zero-duration animation
 * events; flipping `closing` back to false cancels the pending close (reopen
 * during exit) and resets the latch so a later cycle finishes normally.
 *
 * useEnterMotion — the motion level is captured at MOUNT time. The party
 * spring-entrance swap is keyed off this static attribute (App.css) so that
 * selecting Party time never replays the entrance of an already-open overlay.
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEnterMotion, useOverlayClose } from "./overlay-motion";

function Harness({ closing, onClose }: { closing: boolean; onClose: () => void }) {
  const party = useEnterMotion();
  const { onAnimationEnd } = useOverlayClose(closing, onClose);
  return (
    <div
      className="nv-overlay"
      data-enter={party ? "party" : undefined}
      onAnimationEnd={onAnimationEnd}
    >
      <div className="nv-slide-over" />
    </div>
  );
}

describe("useOverlayClose", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("the root's own animationend finishes the phase while closing", () => {
    const onClose = vi.fn();
    const { container } = render(<Harness closing onClose={onClose} />);
    fireEvent.animationEnd(container.querySelector(".nv-overlay")!);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("animationend is ignored while not closing (the entrance must not close)", () => {
    const onClose = vi.fn();
    const { container } = render(<Harness closing={false} onClose={onClose} />);
    fireEvent.animationEnd(container.querySelector(".nv-overlay")!);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("child animations bubbling up do not finish (only the root counts)", () => {
    const onClose = vi.fn();
    const { container } = render(<Harness closing onClose={onClose} />);
    // A party wiggle / entrance still running on the inner panel bubbles
    // animationend through the root handler — target !== currentTarget.
    fireEvent.animationEnd(container.querySelector(".nv-slide-over")!);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("the 700ms timeout closes overlays when animationend never fires", () => {
    const onClose = vi.fn();
    render(<Harness closing onClose={onClose} />);
    act(() => {
      vi.advanceTimersByTime(699);
    });
    expect(onClose).not.toHaveBeenCalled();
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("finish is idempotent (timeout and animationend may both fire)", () => {
    const onClose = vi.fn();
    const { container } = render(<Harness closing onClose={onClose} />);
    fireEvent.animationEnd(container.querySelector(".nv-overlay")!);
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("reopening during the exit cancels the pending close", () => {
    const onClose = vi.fn();
    const { rerender } = render(<Harness closing onClose={onClose} />);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    // openX() cleared the closing flag mid-exit: the timer must be gone and
    // the fresh instance must NOT be closed by the stale exit.
    rerender(<Harness closing={false} onClose={onClose} />);
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("a later exit cycle finishes normally (the latch resets per cycle)", () => {
    const onClose = vi.fn();
    const { container, rerender } = render(<Harness closing onClose={onClose} />);
    fireEvent.animationEnd(container.querySelector(".nv-overlay")!);
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(<Harness closing={false} onClose={onClose} />);
    rerender(<Harness closing onClose={onClose} />);
    fireEvent.animationEnd(container.querySelector(".nv-overlay")!);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("unmounting mid-exit clears the safety-net timer", () => {
    const onClose = vi.fn();
    const { unmount } = render(<Harness closing onClose={onClose} />);
    act(() => {
      vi.advanceTimersByTime(300);
    });
    unmount();
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("a changing onClose does not resurrect a finished phase", () => {
    const first = vi.fn();
    const { container, rerender } = render(<Harness closing onClose={first} />);
    fireEvent.animationEnd(container.querySelector(".nv-overlay")!);
    expect(first).toHaveBeenCalledTimes(1);
    // New callback identity mid-cycle (e.g. store swap): finish already ran.
    rerender(<Harness closing onClose={vi.fn()} />);
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(first).toHaveBeenCalledTimes(1);
  });
});

describe("useEnterMotion", () => {
  beforeEach(() => {
    delete document.documentElement.dataset.motion;
  });

  afterEach(() => {
    cleanup();
    delete document.documentElement.dataset.motion;
  });

  it("captures party when it was active at mount time", () => {
    document.documentElement.dataset.motion = "party";
    const { container } = render(<Harness closing={false} onClose={() => {}} />);
    expect(container.querySelector(".nv-overlay")!.getAttribute("data-enter")).toBe("party");
  });

  it("no attribute when party was not active at mount", () => {
    const { container } = render(<Harness closing={false} onClose={() => {}} />);
    expect(container.querySelector(".nv-overlay")!.hasAttribute("data-enter")).toBe(false);
  });

  it("other levels (off/normal/extra) are not party", () => {
    for (const level of ["off", "normal", "extra"]) {
      document.documentElement.dataset.motion = level;
      const { container } = render(<Harness closing={false} onClose={() => {}} />);
      expect(container.querySelector(".nv-overlay")!.hasAttribute("data-enter")).toBe(false);
      cleanup();
    }
  });

  it("selecting Party time later does NOT replay the entrance (attr stays fixed)", () => {
    const { container, rerender } = render(<Harness closing={false} onClose={() => {}} />);
    document.documentElement.dataset.motion = "party";
    rerender(<Harness closing={false} onClose={() => {}} />);
    expect(container.querySelector(".nv-overlay")!.hasAttribute("data-enter")).toBe(false);
  });

  it("leaving party keeps the captured attribute for the element's lifetime", () => {
    document.documentElement.dataset.motion = "party";
    const { container, rerender } = render(<Harness closing={false} onClose={() => {}} />);
    document.documentElement.dataset.motion = "off";
    rerender(<Harness closing={false} onClose={() => {}} />);
    expect(container.querySelector(".nv-overlay")!.getAttribute("data-enter")).toBe("party");
  });
});
