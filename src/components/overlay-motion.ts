/**
 * Shared overlay behaviour: two-phase close + mount-time motion capture.
 *
 * useOverlayClose — overlays unmount only AFTER their exit animation has
 * played. The closing phase is driven by the store (`requestCloseX()` sets
 * `xClosing`, which keeps `xOpen` true so the element stays mounted and plays
 * its exit animation; App.css styles the exit via `[data-closing]`). This
 * component reports when the exit animation ends (with a timeout fallback for
 * engines that swallow zero-duration animation events — motion "off" zeroes
 * every duration) and calls `onClose`, which finishes the phase in the store.
 * Because the flag lives in the store, reopening during the exit (openX
 * clears the closing flag) cancels it cleanly instead of closing the fresh
 * instance — the reason this is not local component state.
 *
 * useEnterMotion — captures the motion level at mount time. The party
 * level's spring entrance keyframes are gated on this static data-enter
 * attribute (see App.css) instead of the live html[data-motion], because
 * changing an element's computed animation-name RESTARTS it: keying the
 * swap off the live level replays the entrance on overlays that were
 * already open when the user selects Party time. The attribute is fixed
 * for the element's lifetime, so toggling the level never replays anything.
 */

import { useCallback, useEffect, useRef, useState, type AnimationEvent } from "react";

/**
 * Safety net for finish(): every animation duration in the app tops out at
 * 500ms (the "extra" level), so 700ms guarantees the overlay closes even
 * if an engine never fires animationend. finish is idempotent, so the
 * timeout and the animation-end path may both fire.
 */
const EXIT_FALLBACK_MS = 700;

export function useOverlayClose(closing: boolean, onClose: () => void) {
  const doneRef = useRef(false);

  // Once-per-exit latch: reset when leaving the closing phase so a later
  // reopen + close cycle finishes normally.
  useEffect(() => {
    if (!closing) doneRef.current = false;
  }, [closing]);

  const finish = useCallback(() => {
    if (doneRef.current) return;
    doneRef.current = true;
    onClose();
  }, [onClose]);

  // Safety net: if animationend never fires, close anyway.
  useEffect(() => {
    if (!closing) return;
    const id = window.setTimeout(finish, EXIT_FALLBACK_MS);
    return () => window.clearTimeout(id);
  }, [closing, finish]);

  /**
   * Only the overlay root's own exit animation counts: child animations
   * (entrances still running, party wiggles) bubble through here too, and
   * the root's ENTRANCE animation must not close the overlay either —
   * hence the `closing` guard.
   */
  const onAnimationEnd = useCallback(
    (event: AnimationEvent) => {
      if (!closing) return;
      if (event.target === event.currentTarget) finish();
    },
    [closing, finish],
  );

  return { onAnimationEnd };
}

/**
 * True only if Party time was already active when the element mounted.
 * Stable for the element's lifetime (useState initializer).
 */
export function useEnterMotion(): boolean {
  const [partyAtMount] = useState(
    () => document.documentElement.dataset.motion === "party",
  );
  return partyAtMount;
}
