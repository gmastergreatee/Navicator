// @vitest-environment jsdom
/**
 * wheelScroll contract (src/util/wheelScroll.ts): a PURE vertical wheel over a
 * horizontally-overflowing strip scrolls it horizontally and stops the chain;
 * every other combination (no overflow, shift+wheel, trackpad deltaX, zero
 * delta) is left to the browser. scrollTabIntoView pins the scroll math for
 * the "active tab stays in view" requirement.
 */
import { useRef, type ReactElement } from "react";
import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { scrollTabIntoView, useWheelHorizontalScroll } from "./wheelScroll";

/** Render a strip div and fake its overflow geometry. */
function mountStrip(
  scrollWidth: number,
  clientWidth: number,
  opts: { enabled?: boolean; invert?: boolean } = {},
): HTMLDivElement {
  const { enabled = true, invert = false } = opts;
  function Strip(): ReactElement {
    const r = useRef<HTMLDivElement>(null);
    useWheelHorizontalScroll(r, enabled, invert);
    return <div ref={r} />;
  }
  const view = render(<Strip />);
  const el = view.container.querySelector("div")!;
  Object.defineProperty(el, "scrollWidth", { value: scrollWidth, configurable: true });
  Object.defineProperty(el, "clientWidth", { value: clientWidth, configurable: true });
  return el;
}

function wheel(el: HTMLElement, init: WheelEventInit): boolean {
  const ev = new WheelEvent("wheel", { cancelable: true, bubbles: true, ...init });
  el.dispatchEvent(ev);
  return ev.defaultPrevented;
}

describe("useWheelHorizontalScroll", () => {
  it("natural direction: wheel-down scrolls the strip forwards", () => {
    const el = mountStrip(500, 200);
    const prevented = wheel(el, { deltaY: 120 });
    expect(el.scrollLeft).toBe(120);
    expect(prevented).toBe(true);
  });

  it("invert: wheel-down scrolls the strip BACKWARDS", () => {
    const el = mountStrip(500, 200, { invert: true });
    el.scrollLeft = 200;
    const prevented = wheel(el, { deltaY: 120 });
    expect(el.scrollLeft).toBe(80); // wheel-down reveals tabs to the LEFT
    expect(prevented).toBe(true);
  });

  it("a non-overflowing strip chains the wheel untouched", () => {
    const el = mountStrip(200, 200);
    const prevented = wheel(el, { deltaY: 120 });
    expect(el.scrollLeft).toBe(0);
    expect(prevented).toBe(false);
  });

  it("shift+wheel is native — never intercepted", () => {
    const el = mountStrip(500, 200);
    const prevented = wheel(el, { deltaY: 120, shiftKey: true });
    expect(el.scrollLeft).toBe(0);
    expect(prevented).toBe(false);
  });

  it("trackpad deltaX (>= |deltaY|) stays native", () => {
    const el = mountStrip(500, 200);
    const prevented = wheel(el, { deltaX: 80, deltaY: 40 });
    expect(el.scrollLeft).toBe(0);
    expect(prevented).toBe(false);
  });

  it("deltaMode 1 (line units) is normalized to ~16px per line", () => {
    const el = mountStrip(500, 200);
    wheel(el, { deltaY: 3, deltaMode: 1 });
    expect(el.scrollLeft).toBe(48);
  });

  it("zero delta is a no-op even when overflowing", () => {
    const el = mountStrip(500, 200);
    const prevented = wheel(el, { deltaY: 0 });
    expect(el.scrollLeft).toBe(0);
    expect(prevented).toBe(false);
  });

  it("disabled: the wheel is never intercepted", () => {
    const el = mountStrip(500, 200, { enabled: false });
    el.scrollLeft = 200;
    const prevented = wheel(el, { deltaY: 120 });
    expect(el.scrollLeft).toBe(200);
    expect(prevented).toBe(false);
  });
});

describe("scrollTabIntoView", () => {
  function rect(left: number, width: number): DOMRect {
    return {
      left,
      right: left + width,
      top: 0,
      bottom: 20,
      width,
      height: 20,
      x: left,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
  }

  it("scrolls a tab that sits left of the strip into view", () => {
    const strip = document.createElement("div");
    const tab = document.createElement("div");
    strip.scrollLeft = 100; // already scrolled past the tab's position
    vi.spyOn(strip, "getBoundingClientRect").mockReturnValue(rect(0, 100));
    vi.spyOn(tab, "getBoundingClientRect").mockReturnValue(rect(-40, 50));
    scrollTabIntoView(strip, tab);
    expect(strip.scrollLeft).toBe(60); // pull back by 40 so the tab shows
  });

  it("scrolls a tab that overflows the right edge into view", () => {
    const strip = document.createElement("div");
    const tab = document.createElement("div");
    vi.spyOn(strip, "getBoundingClientRect").mockReturnValue(rect(0, 100));
    vi.spyOn(tab, "getBoundingClientRect").mockReturnValue(rect(80, 60));
    scrollTabIntoView(strip, tab);
    expect(strip.scrollLeft).toBe(40);
  });

  it("a visible tab is left alone", () => {
    const strip = document.createElement("div");
    const tab = document.createElement("div");
    vi.spyOn(strip, "getBoundingClientRect").mockReturnValue(rect(0, 100));
    vi.spyOn(tab, "getBoundingClientRect").mockReturnValue(rect(20, 30));
    scrollTabIntoView(strip, tab);
    expect(strip.scrollLeft).toBe(0);
  });

  it("a zero-width (jsdom/detached) tab is a no-op", () => {
    const strip = document.createElement("div");
    const tab = document.createElement("div");
    scrollTabIntoView(strip, tab);
    expect(strip.scrollLeft).toBe(0);
  });
});