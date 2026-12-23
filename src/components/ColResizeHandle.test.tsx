// @vitest-environment jsdom
/**
 * Column resize handle contract (src/components/ColResizeHandle.tsx):
 * a pointer drag reports per-move deltas plus the parent cell's measured
 * width (0 in jsdom); pointer-up ends the drag; double-click, Enter and
 * Backspace reset; arrow keys resize in RESIZE_KEY_STEP increments; clicks
 * do not bubble to the header (which would start a sort/cell action).
 */

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import ColResizeHandle, { RESIZE_KEY_STEP } from "./ColResizeHandle";

function setup() {
  const onResize = vi.fn();
  const onReset = vi.fn();
  const view = render(
    <div className="nv-grid-th">
      <ColResizeHandle colIndex={2} label="resize" onResize={onResize} onReset={onReset} />
    </div>,
  );
  return { handle: view.container.querySelector(".nv-col-resizer") as HTMLElement, onResize, onReset };
}

afterEach(() => {
  cleanup();
});

describe("rendering", () => {
  it("renders a focusable vertical separator with an accessible label", () => {
    const { handle } = setup();
    expect(handle.getAttribute("role")).toBe("separator");
    expect(handle.getAttribute("aria-orientation")).toBe("vertical");
    expect(handle.getAttribute("aria-label")).toBe("resize");
    expect(handle.getAttribute("title")).toBe("resize");
    expect(handle.getAttribute("tabindex")).toBe("0");
  });
});

describe("pointer drag", () => {
  it("reports each move's delta from the last position with the measured width", () => {
    const { handle, onResize } = setup();
    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientX: 140, pointerId: 1 });
    expect(onResize).toHaveBeenCalledTimes(1);
    expect(onResize).toHaveBeenCalledWith(2, 40, 0); // colIndex, delta, measured
    fireEvent.pointerMove(handle, { clientX: 155, pointerId: 1 });
    expect(onResize).toHaveBeenLastCalledWith(2, 15, 0); // delta since last move
    fireEvent.pointerUp(handle, { clientX: 155, pointerId: 1 });
  });

  it("ignores moves after pointer-up", () => {
    const { handle, onResize } = setup();
    fireEvent.pointerDown(handle, { clientX: 100, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientX: 120, pointerId: 1 });
    onResize.mockClear();
    fireEvent.pointerMove(handle, { clientX: 200, pointerId: 1 });
    expect(onResize).not.toHaveBeenCalled();
  });

  it("ignores moves without a pointer-down", () => {
    const { handle, onResize } = setup();
    fireEvent.pointerMove(handle, { clientX: 150, pointerId: 1 });
    expect(onResize).not.toHaveBeenCalled();
  });
});

describe("reset interactions", () => {
  it("double-click resets without resizing", () => {
    const { handle, onResize, onReset } = setup();
    fireEvent.doubleClick(handle);
    expect(onReset).toHaveBeenCalledWith(2);
    expect(onResize).not.toHaveBeenCalled();
  });

  it("Enter and Backspace reset; arrows resize by the key step", () => {
    const { handle, onResize, onReset } = setup();
    fireEvent.keyDown(handle, { key: "Enter" });
    expect(onReset).toHaveBeenCalledWith(2);
    fireEvent.keyDown(handle, { key: "Backspace" });
    expect(onReset).toHaveBeenCalledTimes(2);
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(onResize).toHaveBeenLastCalledWith(2, RESIZE_KEY_STEP, 0);
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(onResize).toHaveBeenLastCalledWith(2, -RESIZE_KEY_STEP, 0);
  });
});

describe("event isolation", () => {
  it("clicks do not bubble to the header (no accidental sort toggles)", () => {
    const onHeaderClick = vi.fn();
    const onResize = vi.fn();
    const view = render(
      <div onClick={onHeaderClick}>
        <ColResizeHandle colIndex={0} label="resize" onResize={onResize} onReset={vi.fn()} />
      </div>,
    );
    fireEvent.click(view.container.querySelector(".nv-col-resizer") as HTMLElement);
    expect(onHeaderClick).not.toHaveBeenCalled();
  });
});
