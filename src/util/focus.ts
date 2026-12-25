/**
 * Shared dialog focus behaviour (audit #82/#83).
 *
 * - useRestoreFocus — when an overlay unmounts, focus returns to the element
 *   that had it before the overlay mounted (a11y contract: a dialog gives
 *   focus back to its trigger). Applied to every dialog overlay.
 * - trapTab — Tab/Shift+Tab wrap inside the dialog card; a focus that
 *   escaped the card is pulled back in. This is the ExportDialog fix #28
 *   pattern, now shared by Settings / ConnectionManager / CommandPalette /
 *   About so Tab cannot escape any dialog (audit #83).
 */

import { useEffect, useRef } from "react";

/** Focusable controls inside `card`, in DOM order (disabled excluded). */
export function focusablesIn(card: HTMLElement | null): HTMLElement[] {
  if (card === null) return [];
  return Array.from(
    card.querySelectorAll<HTMLElement>(
      "input, select, textarea, button, [href], [tabindex]:not([tabindex='-1'])",
    ),
  ).filter((el) => !el.hasAttribute("disabled"));
}

/** Minimal keyboard-event shape trapTab needs (React or DOM). */
export interface TrapKeyEvent {
  key: string;
  shiftKey: boolean;
  preventDefault(): void;
}

/**
 * Wrap Tab inside `card`. No-op for other keys, an empty/missing card, or a
 * Tab that already lands on the correct edge (the browser handles it).
 */
export function trapTab(e: TrapKeyEvent, card: HTMLElement | null): void {
  if (e.key !== "Tab") return;
  const items = focusablesIn(card);
  if (items.length === 0) return;
  const active = document.activeElement;
  const inside = card !== null && active !== null && card.contains(active);
  if (!inside) {
    // Focus escaped (or never entered) — pull it to the requested edge.
    e.preventDefault();
    (e.shiftKey ? items[items.length - 1] : items[0]).focus();
  } else if (e.shiftKey && active === items[0]) {
    e.preventDefault();
    items[items.length - 1].focus();
  } else if (!e.shiftKey && active === items[items.length - 1]) {
    e.preventDefault();
    items[0].focus();
  }
}

/**
 * Audit #82: restore focus to the overlay's trigger on unmount. The element
 * holding focus is captured DURING RENDER — before commit-time autofocus
 * (React's autoFocus / the dialog's own focus effects) can move it — and
 * refocused on cleanup when it is still in the DOM; if the trigger went away
 * meanwhile, the refocus is skipped (no crash).
 */
export function useRestoreFocus(): void {
  const previousRef = useRef<HTMLElement | null>(null);
  if (previousRef.current === null) {
    previousRef.current = document.activeElement as HTMLElement | null;
  }
  useEffect(() => {
    return () => {
      const previous = previousRef.current;
      if (
        previous !== null &&
        typeof previous.focus === "function" &&
        document.contains(previous)
      ) {
        previous.focus();
      }
    };
  }, []);
}