/**
 * Column resize handle for grid headers (issue I-1). Sits at the right edge
 * of a header cell; dragging resizes that column, double-click (or Enter /
 * Backspace while focused) resets it to the fluid default, and the arrow keys
 * resize in 8px steps for keyboard users. The drag state is pointer-capture
 * based so fast drags leaving the cell keep tracking; every move reports the
 * CUMULATIVE delta from pointer-down plus the cell's measured width, so the
 * caller can derive an absolute target width without racing React state.
 */

import { useRef, type KeyboardEvent, type MouseEvent, type PointerEvent } from "react";

export interface ColResizeHandleProps {
  colIndex: number;
  /** Accessible label for the separator (i18n string). */
  label: string;
  /** Cumulative horizontal delta (px) since pointer-down; `measuredPx` is the
   *  header cell's width captured at pointer-down (0 when unavailable). */
  onResize: (colIndex: number, cumulativeDeltaPx: number, measuredPx: number) => void;
  /** Reset this column to the fluid default width. */
  onReset: (colIndex: number) => void;
}

/** Keyboard resize step in px. */
export const RESIZE_KEY_STEP = 8;

export default function ColResizeHandle({ colIndex, label, onResize, onReset }: ColResizeHandleProps) {
  const drag = useRef<{ lastX: number; measured: number } | null>(null);

  function measuredWidth(el: HTMLElement): number {
    const parent = el.parentElement;
    if (parent === null) return 0;
    const w = parent.getBoundingClientRect().width;
    return Number.isFinite(w) ? w : 0;
  }

  function onPointerDown(e: PointerEvent<HTMLSpanElement>): void {
    e.preventDefault();
    e.stopPropagation();
    drag.current = { lastX: e.clientX, measured: measuredWidth(e.currentTarget) };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // jsdom / exotic webviews without pointer capture: plain move events
      // still reach the element while the pointer is over it.
    }
    // Fallback end-of-drag: works with or without capture, fires once.
    window.addEventListener("pointerup", () => {
      drag.current = null;
    }, { once: true });
  }

  function onPointerMove(e: PointerEvent<HTMLSpanElement>): void {
    const d = drag.current;
    if (d === null) return;
    const dx = e.clientX - d.lastX;
    if (dx === 0) return;
    d.lastX = e.clientX;
    onResize(colIndex, dx, d.measured);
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
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      e.stopPropagation();
      onResize(colIndex, e.key === "ArrowRight" ? RESIZE_KEY_STEP : -RESIZE_KEY_STEP, measuredWidth(e.currentTarget));
    } else if (e.key === "Enter" || e.key === "Backspace") {
      e.preventDefault();
      e.stopPropagation();
      onReset(colIndex);
    }
  }

  return (
    <span
      className="nv-col-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      title={label}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onDoubleClick={(e: MouseEvent<HTMLSpanElement>) => {
        e.stopPropagation();
        onReset(colIndex);
      }}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={onKeyDown}
    />
  );
}
