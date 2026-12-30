/**
 * Wheel-to-horizontal scrolling for overflow-prone strips (the dock tab strip
 * and the editor query tab bar) — post-v1 dock pass, user report: "the mouse
 * wheel must scroll the tab strips horizontally when they overflow".
 *
 * React 17+ attaches its root wheel listeners passively, so preventDefault()
 * inside onWheel is a silent no-op; the native listener installed here is
 * explicitly non-passive. Only a PURE vertical wheel over a strip that
 * actually overflows horizontally is intercepted — trackpad deltaX keeps the
 * browser's native horizontal scrolling, and a non-overflowing strip chains
 * the wheel to whatever sits behind it untouched.
 */
import { useEffect, type RefObject } from "react";

/** Chrome/WebView2 report pixels; Firefox deltaMode 1 reports lines (~16px). */
function toPixels(delta: number, deltaMode: number): number {
  return deltaMode === 1 ? delta * 16 : delta;
}

export function useWheelHorizontalScroll(
  ref: RefObject<HTMLElement | null>,
  enabled = true,
  invert = false,
): void {
  useEffect(() => {
    const el = ref.current;
    if (el === null || !enabled) return;
    const onWheel = (e: WheelEvent): void => {
      if (e.shiftKey) return; // shift+wheel = native horizontal scroll
      if (el.scrollWidth <= el.clientWidth) return; // no overflow → chain
      const dy = toPixels(e.deltaY, e.deltaMode);
      if (dy === 0 || Math.abs(e.deltaX) > Math.abs(dy)) return; // trackpad x is native
      // Direction is a user setting: inverted scrolls BACKWARDS (wheel-down
      // reveals tabs to the left); natural follows the page-scroll direction.
      el.scrollLeft += invert ? -dy : dy;
      e.preventDefault();
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [ref, enabled, invert]);
}

/** Adjust the strip's scrollLeft so `tab` is fully visible (no-op when it
 *  already is). Uses client rects, so there are no positioned-ancestor
 *  assumptions about offsetLeft. */
export function scrollTabIntoView(strip: HTMLElement, tab: HTMLElement): void {
  const s = strip.getBoundingClientRect();
  const r = tab.getBoundingClientRect();
  if (r.width === 0) return; // detached / jsdom zero-rect
  if (r.left < s.left) strip.scrollLeft += r.left - s.left;
  else if (r.right > s.right) strip.scrollLeft += r.right - s.right;
}