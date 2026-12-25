// @vitest-environment jsdom
/**
 * Shared right-click context menu shell (GUI fixes #19/#22).
 *
 * Every in-app context menu (tree, sidebar, result grid, editor tabs) renders
 * through this component so they all share one contract:
 * - a full-screen scrim; any click outside closes the menu;
 * - the menu card is clamped inside the viewport (a menu opened near the
 *   right/bottom edge flips inward instead of overflowing — fix #22);
 * - Escape closes it regardless of focus (window-level listener — fix #19).
 */

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** Keep menus at least this far from the viewport edge. */
export const MENU_EDGE_PX = 4;

/** Pure clamp: keep a `size`-sized card at (x, y) inside a vw×vh viewport. */
export function clampMenuPosition(
  x: number,
  y: number,
  sizeW: number,
  sizeH: number,
  vw: number,
  vh: number,
): { left: number; top: number } {
  const maxX = Math.max(MENU_EDGE_PX, vw - sizeW - MENU_EDGE_PX);
  const maxY = Math.max(MENU_EDGE_PX, vh - sizeH - MENU_EDGE_PX);
  return {
    left: Math.min(Math.max(MENU_EDGE_PX, x), maxX),
    top: Math.min(Math.max(MENU_EDGE_PX, y), maxY),
  };
}

export default function ContextMenu({
  x,
  y,
  onClose,
  children,
}: {
  x: number;
  y: number;
  onClose: () => void;
  children: ReactNode;
}): ReactNode {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  // Clamp after first paint using the menu's real measured size.
  useLayoutEffect(() => {
    const el = ref.current;
    if (el === null) return;
    const r = el.getBoundingClientRect();
    setPos(clampMenuPosition(x, y, r.width, r.height, window.innerWidth, window.innerHeight));
  }, [x, y]);

  // Escape closes from anywhere (fix #19) — the menu never traps focus.
  useEffect(() => {
    function onKey(e: KeyboardEvent): void {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  return (
    <>
      <div className="nv-ctx-backdrop" onClick={onClose} />
      <div
        ref={ref}
        className="nv-ctx-menu"
        style={pos === null ? { left: x, top: y, visibility: "hidden" } : { left: pos.left, top: pos.top }}
        role="menu"
      >
        {children}
      </div>
    </>
  );
}