/**
 * Horizontal split handle (issue I-3): the drag boundary between the query
 * editor and its results pane. Same pointer-capture contract as
 * ColResizeHandle — every move reports the CUMULATIVE vertical delta from
 * pointer-down plus the target pane's measured height captured at
 * pointer-down (its next element sibling), so the caller can derive an
 * absolute target height without racing React state. Delta is boundary
 * movement: positive when the boundary moves DOWN, which shrinks the pane
 * (the pane sits below the boundary); the caller subtracts it. Double-click
 * (or Enter / Backspace while focused) resets to the natural flex sizing;
 * arrow keys step ±SPLIT_KEY_STEP px for keyboard users.
 */

import { useRef, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";

export interface SplitHandleProps {
  /** Accessible label for the separator (i18n string). */
  label: string;
  /** Boundary movement since the last move (positive = DOWN, which shrinks
   *  the pane below it); `startPx` is the next sibling's measured height at
   *  pointer-down (0 when unavailable). The caller subtracts it from the
   *  current height. */
  onResize: (cumulativeDeltaPx: number, startPx: number) => void;
  /** Reset to natural (unset) sizing. */
  onReset: () => void;
}

/** Keyboard resize step in px. */
export const SPLIT_KEY_STEP = 8;

export default function SplitHandle({ label, onResize, onReset }: SplitHandleProps) {
  const drag = useRef<{ lastY: number; measured: number } | null>(null);

  function measuredHeight(el: HTMLElement): number {
    const target = el.nextElementSibling;
    if (!(target instanceof HTMLElement)) return 0;
    const h = target.getBoundingClientRect().height;
    return Number.isFinite(h) ? h : 0;
  }

  function onPointerDown(e: PointerEvent<HTMLSpanElement>): void {
    e.preventDefault();
    e.stopPropagation();
    drag.current = { lastY: e.clientY, measured: measuredHeight(e.currentTarget) };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // jsdom / exotic webviews without pointer capture: plain move events
      // still reach the element while the pointer is over it.
    }
    // Fallback end-of-drag: works with or without capture, fires once.
    window.addEventListener(
      "pointerup",
      () => {
        drag.current = null;
      },
      { once: true },
    );
  }

  function onPointerMove(e: PointerEvent<HTMLSpanElement>): void {
    const d = drag.current;
    if (d === null) return;
    const dy = e.clientY - d.lastY;
    if (dy === 0) return;
    d.lastY = e.clientY;
    onResize(dy, d.measured);
  }

  function endDrag(e: PointerEvent<HTMLSpanElement>): void {
    if (drag.current === null) return;
    drag.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Same as above — nothing to release.
    }
  }

  function onKeyDown(e: KeyboardEvent<HTMLSpanElement>): void {
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      // Boundary movement: ArrowUp moves it up (-step) and grows the results
      // pane; ArrowDown moves it down (+step) and shrinks. The caller turns
      // movement into a height change by subtracting it.
      onResize(e.key === "ArrowUp" ? -SPLIT_KEY_STEP : SPLIT_KEY_STEP, measuredHeight(e.currentTarget));
    } else if (e.key === "Enter" || e.key === "Backspace") {
      e.preventDefault();
      e.stopPropagation();
      onReset();
    }
  }

  return (
    <span
      className="nv-split-handle"
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      title={label}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={(e: MouseEvent<HTMLSpanElement>) => {
        e.stopPropagation();
        onReset();
      }}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={onKeyDown}
    />
  );
}
