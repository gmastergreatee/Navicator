/**
 * Drag store contract (src/dock/dragStore.ts) — Stage C state + geometry:
 *
 * - zoneAt maps a pointer over a target rect to one of nine zones via a 3x3
 *   grid; middle band pairs are edges, band pairs are corners, the middle
 *   cell is the merge center. A zero-size rect resolves to "center".
 * - startDrag begins a drag (clearing any previous target), setDropTarget
 *   tracks hover, endDrag resets everything; every transition notifies
 *   subscribers exactly once.
 */

import { beforeEach, describe, expect, it } from "vitest";
import {
  dragStore,
  endDrag,
  setDropTarget,
  startDrag,
  zoneAt,
  type DragState,
} from "./dragStore";
import type { DockZone } from "./layout";

function rect(left = 0, top = 0, width = 300, height = 300): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

function zone(x: number, y: number): DockZone {
  return zoneAt(rect(), x, y);
}

beforeEach(() => {
  endDrag();
});

describe("zoneAt", () => {
  it("maps the middle cell to the merge center", () => {
    expect(zone(150, 150)).toBe("center");
    // Boundaries: fx/fy exactly 1/3 or 2/3 belong to the middle band.
    expect(zone(100, 150)).toBe("center");
    expect(zone(200, 150)).toBe("center");
    expect(zone(150, 100)).toBe("center");
  });

  it("maps band-pair edges", () => {
    expect(zone(150, 10)).toBe("top");
    expect(zone(150, 290)).toBe("bottom");
    expect(zone(10, 150)).toBe("left");
    expect(zone(290, 150)).toBe("right");
  });

  it("maps band pairs to corners", () => {
    expect(zone(10, 10)).toBe("topLeft");
    expect(zone(290, 10)).toBe("topRight");
    expect(zone(10, 290)).toBe("bottomLeft");
    expect(zone(290, 290)).toBe("bottomRight");
  });

  it("respects an offset rect", () => {
    expect(zoneAt(rect(100, 50), 250, 200)).toBe("center"); // middle of 300x300 at (100,50)
    expect(zoneAt(rect(100, 50), 105, 55)).toBe("topLeft");
    expect(zoneAt(rect(100, 50), 395, 345)).toBe("bottomRight");
  });

  it("zero or negative-size rects resolve to center (unmeasured layout)", () => {
    expect(zoneAt(rect(0, 0, 0, 300), 5, 5)).toBe("center");
    expect(zoneAt(rect(0, 0, 300, 0), 5, 5)).toBe("center");
    expect(zoneAt(rect(0, 0, -10, -10), 5, 5)).toBe("center");
  });
});

describe("drag state", () => {
  it("startDrag begins a drag and clears any previous target", () => {
    startDrag("a");
    setDropTarget("b", "center");
    expect(dragStore.getState()).toEqual({
      dragging: "a",
      targetId: "b",
      zone: "center",
    } satisfies DragState);

    startDrag("c"); // a new drag resets target/zone
    expect(dragStore.getState()).toEqual({
      dragging: "c",
      targetId: null,
      zone: null,
    });
  });

  it("setDropTarget tracks the hover zone", () => {
    startDrag("a");
    setDropTarget("b", "topLeft");
    expect(dragStore.getState().zone).toBe("topLeft");
    setDropTarget("c", "center");
    expect(dragStore.getState()).toEqual({
      dragging: "a",
      targetId: "c",
      zone: "center",
    });
  });

  it("endDrag resets everything", () => {
    startDrag("a");
    setDropTarget("b", "right");
    endDrag();
    expect(dragStore.getState()).toEqual({ dragging: null, targetId: null, zone: null });
  });

  it("every transition notifies subscribers exactly once", () => {
    let calls = 0;
    const unsubscribe = dragStore.subscribe(() => {
      calls++;
    });
    startDrag("a");
    expect(calls).toBe(1);
    setDropTarget("b", "center");
    expect(calls).toBe(2);
    endDrag();
    expect(calls).toBe(3);
    unsubscribe();
    startDrag("a");
    expect(calls).toBe(3);
  });
});
