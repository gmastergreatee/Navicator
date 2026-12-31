// @vitest-environment jsdom
/**
 * Split handle contract (src/components/SplitHandle.tsx): a pointer drag
 * reports per-move cumulative deltas plus the next sibling's measured height
 * (0 in jsdom); pointer-up ends the drag; double-click, Enter and Backspace
 * reset; ArrowUp grows (−SPLIT_KEY_STEP boundary movement) and ArrowDown
 * shrinks; clicks do not bubble to the container.
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import SplitHandle, { SPLIT_KEY_STEP } from "./SplitHandle";

function setup() {
  const onResize = vi.fn();
  const onReset = vi.fn();
  const view = render(
    <div>
      <SplitHandle label="resize" onResize={onResize} onReset={onReset} />
      <div className="pane" />
    </div>,
  );
  return { handle: view.container.querySelector(".nv-split-handle") as HTMLElement, onResize, onReset };
}

afterEach(() => {
  cleanup();
});

describe("rendering", () => {
  it("renders a focusable horizontal separator with an accessible label", () => {
    const { handle } = setup();
    expect(handle.getAttribute("role")).toBe("separator");
    expect(handle.getAttribute("aria-orientation")).toBe("horizontal");
    expect(handle.getAttribute("aria-label")).toBe("resize");
    expect(handle.getAttribute("title")).toBe("resize");
    expect(handle.getAttribute("tabindex")).toBe("0");
  });
});

describe("pointer drag", () => {
  it("reports each move's delta from the last position with the measured height", () => {
    const { handle, onResize } = setup();
    fireEvent.pointerDown(handle, { clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientY: 140, pointerId: 1 });
    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize).toHaveBeenCalledWith(40, 0); // delta, measured (0 in jsdom)
    fireEvent.pointerMove(handle, { clientY: 155, pointerId: 1 });
    expect(onResize).toHaveBeenLastCalledWith(15, 0); // delta since last move
    fireEvent.pointerUp(handle, { clientY: 155, pointerId: 1 });
  });

  it("ignores moves after pointer-up", () => {
    const { handle, onResize } = setup();
    fireEvent.pointerDown(handle, { clientY: 100, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientY: 120, pointerId: 1 });
    onResize.mockClear();
    fireEvent.pointerMove(handle, { clientY: 200, pointerId: 1 });
    expect(onResize).not.toHaveBeenCalled();
  });

  it("ignores moves without a pointer-down", () => {
    const { handle, onResize } = setup();
    fireEvent.pointerMove(handle, { clientY: 150, pointerId: 1 });
    expect(onResize).not.toHaveBeenCalled();
  });
});

describe("reset interactions", () => {
  it("double-click resets without resizing", () => {
    const { handle, onResize, onReset } = setup();
    fireEvent.doubleClick(handle);
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onResize).not.toHaveBeenCalled();
  });

  it("Enter and Backspace reset; ArrowUp grows, ArrowDown shrinks by the key step", () => {
    const { handle, onResize, onReset } = setup();
    fireEvent.keyDown(handle, { key: "Enter" });
    expect(onReset).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(handle, { key: "Backspace" });
    expect(onReset).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(onResize).toHaveBeenLastCalledWith(-SPLIT_KEY_STEP, 0);
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(onResize).toHaveBeenLastCalledWith(SPLIT_KEY_STEP, 0);
  });
});

describe("event isolation", () => {
  it("clicks do not bubble to the container", () => {
    const onContainerClick = vi.fn();
    const view = render(
      <div onClick={onContainerClick}>
        <SplitHandle label="resize" onResize={vi.fn()} onReset={vi.fn()} />
      </div>,
    );
    fireEvent.click(view.container.querySelector(".nv-split-handle") as HTMLElement);
    expect(onContainerClick).not.toHaveBeenCalled();
  });
});
