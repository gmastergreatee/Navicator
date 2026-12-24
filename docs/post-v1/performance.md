# Post-v1 Performance Pass — "super-speed" optimization

Status: 📌 noted 2026-12-20 — starts AFTER v1.0 ships (M9 done). Not a
milestone: a dedicated optimization pass that touches every existing feature.

## Directive (user, 2026-12-20)

After version 1 is done, super-optimize all existing functionality for
super-speed. Everything must feel instant: loading, scrolling, editing,
navigation. This note is the backlog and the test contract for that pass.

## Scope

### 1. Loading speed
- App startup: defer non-critical init; measure cold start before/after.
- Connections: keep connect <2s; parallelize post-connect metadata fetches
  where safe.
- Tree: <500ms; lazy-expand subtrees, cache catalog queries per session with
  invalidation on refresh.
- Workspace/tab restore: batch tab loads, render placeholders first.

### 2. Large results grids — fast smooth scrolling, zero lag
- Target: 100k+ rows scroll at ~60fps with no jank (existing perf targets:
  first page <3s, paging <300ms stay).
- Audit windowing math (ResultGrid/CrudGrid): no layout thrash inside scroll
  handlers; coalesce state updates per frame via rAF.
- Row rendering: memoize row components; scroll-only updates must not
  re-render visible rows' content.
- If DOM windowing hits its ceiling at extreme sizes, evaluate a canvas
  rendering tier — decide by measurement, not guess.

### 3. Smooth scrolling everywhere — including the editor
- Monaco editor: smooth wheel/touchpad scrolling; no jank from decorations or
  diagnostics updates while scrolling.
- Every scrollable surface (tree, grids, messages, docked panels) shares one
  scroll-feel standard.

### 4. Lerp scroll on line jumps
- When the user jumps from one line to another — Ctrl+Home/End, go-to-line,
  search-result jump, row-jump navigation in grids — animate the scroll with
  interpolation (lerp/easing) instead of an instant teleport.
- Respect the global motion setting: Off → instant jumps; Normal → short ease
  (~150–250ms); Extra Cool / Party time → longer/springier curves within
  reason.

### 5. Everything else that feels slow (audit list)
- Debounce/throttle audit on all input handlers.
- Memoization audit on hot paths (tree rows, tab bar, status bar).
- Rust side: pooling reuse, TDS read chunk sizes, avoid needless re-queries;
  CSV export streaming.
- Profile startup with real instrumentation before/after the pass.

## Test contract (user directive: tests for BOTH code and GUI)

Code level:
- Unit tests for lerp/easing math + scroll-animation state machine (start/end
  values, interruption by a new jump, cancel on user wheel input).
- Frame-scheduler tests (rAF coalescing, no double-scheduling).
- Microbenchmarks: vitest bench for JS hot paths; criterion for Rust helpers.
- Perf regression budgets asserted in CI where feasible (e.g. change/payload
  builders at N rows).

GUI level:
- Integration tests driving real scrolling (synthetic wheel/keyboard events):
  assert intermediate frames exist on lerp jumps, instant when motion is Off,
  no-jank counters via instrumentation hooks.
- Grid scroll test at 100k synthetic rows: window updates stay within frame
  budget assertions.
- Manual clean-machine perf pass documented in the close-out (same discipline
  as the M9 re-verification).

## Acceptance criteria

- 100k-row grid scrolls smoothly, no visible lag; paging stays <300ms.
- Line jumps animate when motion ≠ Off and never feel instant then.
- Editor scrolling is smooth while typing/diagnostics run.
- All existing perf targets still hold; nothing regresses.
