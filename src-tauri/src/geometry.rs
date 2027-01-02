//! M9 — window geometry persistence.
//!
//! Contract (user decision 2026-12-23): the window remembers its position and
//! size between sessions; on the first launch (or when the saved geometry is
//! missing/unusable) it opens at the TOP-RIGHT of the primary monitor's work
//! area so other applications behind it stay visible.
//!
//! All geometry math lives in the pure functions below so it is unit-testable
//! without a window; [`lib.rs`] only feeds it monitor rectangles and applies
//! the result. Coordinates are LOGICAL pixels (Tauri window API units);
//! monitors are converted from physical pixels before being passed in.

/// Axis-aligned rectangle in logical pixels.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// Geometry as stored in `ui_settings` under key `window.geometry`.
#[derive(Debug, Clone, Copy, serde::Deserialize, serde::Serialize)]
pub struct SavedGeometry {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// Default top-right placement margin, in logical pixels.
pub const MARGIN: f64 = 16.0;
/// Minimum pixels of a restored window kept on-screen (anti-loss clamp).
pub const MIN_VISIBLE: f64 = 100.0;
/// Minimum usable restored window size (logical pixels). A window minimized
/// when the app was closed persists a tiny `outer_size` (e.g. 176x37); sizes
/// below this are treated as invalid and fall back to the default size while
/// keeping the saved position. Issue #74.
pub const MIN_WIN_W: f64 = 320.0;
pub const MIN_WIN_H: f64 = 200.0;

/// Top-right default: right edge flush with the monitor's right edge minus the
/// margin, top edge at the monitor's top plus the margin. If the window is
/// wider than the monitor, the left edge is clamped to the monitor's left
/// edge (the window hangs off the right, never off the left).
pub fn top_right_default(monitor: Rect, win_w: f64, win_h: f64) -> (f64, f64) {
    let x = monitor.x + monitor.w - win_w - MARGIN;
    let x = if win_w > monitor.w { monitor.x } else { x };
    // Top-aligned; if the window is taller than the monitor, hang off the
    // bottom instead of pushing the top edge below the monitor's top.
    let y = if monitor.y + monitor.h - win_h > monitor.y + MARGIN {
        monitor.y + MARGIN
    } else {
        monitor.y
    };
    (x, y)
}

/// Validate a saved geometry against the primary monitor's work area.
///
/// Rules:
/// - non-finite, non-positive, or sub-minimum ([`MIN_WIN_W`]/[`MIN_WIN_H`])
///   width/height -> default size (position kept and clamped);
/// - the saved rectangle must keep at least [`MIN_VISIBLE`] pixels inside the
///   monitor on every edge (a window saved on a now-unplugged monitor is
///   pulled back on-screen rather than lost);
/// - fully-contained rectangles pass through unchanged.
///
/// Returns `(x, y, w, h)` in logical pixels.
pub fn sanitize(saved: Option<SavedGeometry>, monitor: Rect, def_w: f64, def_h: f64) -> (f64, f64, f64, f64) {
    let (def_x, def_y) = top_right_default(monitor, def_w, def_h);
    let (mut x, mut y, w, h) = match saved {
        Some(g) if g.x.is_finite() && g.y.is_finite() => {
            // Position is trusted (clamped below); only invalid sizes fall back
            // to the default size while keeping the saved position.
            // Issue #74: a window minimized at close time persists a tiny
            // outer_size — treat sizes below MIN_WIN_* as invalid too.
            let ww = if g.w.is_finite() && g.w >= MIN_WIN_W { g.w } else { def_w };
            let hh = if g.h.is_finite() && g.h >= MIN_WIN_H { g.h } else { def_h };
            (g.x, g.y, ww, hh)
        }
        _ => (def_x, def_y, def_w, def_h),
    };
    // Clamp so at least MIN_VISIBLE px of the window stay inside the monitor.
    // The range [monitor.x - w + MIN, monitor.x + monitor.w - MIN] inverts
    // (lo > hi, which `f64::clamp` panics on) whenever monitor.w + w <
    // 2*MIN_VISIBLE — a degenerate/zero-size monitor rect (monitor not ready
    // yet) against any small window. Anchor the axis to the monitor origin in
    // that case: the window hangs off the far edge, matching the
    // top_right_default convention.
    let clamp_axis = |v: f64, lo: f64, hi: f64, origin: f64| -> f64 {
        if lo > hi {
            origin
        } else {
            v.clamp(lo, hi)
        }
    };
    x = clamp_axis(x, monitor.x - w + MIN_VISIBLE, monitor.x + monitor.w - MIN_VISIBLE, monitor.x);
    y = clamp_axis(y, monitor.y - h + MIN_VISIBLE, monitor.y + monitor.h - MIN_VISIBLE, monitor.y);
    (x, y, w, h)
}

#[cfg(test)]
mod tests {
    use super::*;

    const MON: Rect = Rect { x: 0.0, y: 0.0, w: 1920.0, h: 1040.0 };

    #[test]
    fn top_right_default_aligns_right_and_top_edges() {
        let (x, y) = top_right_default(MON, 1280.0, 800.0);
        assert!((x - (1920.0 - 1280.0 - MARGIN)).abs() < 1e-9);
        assert!((y - MARGIN).abs() < 1e-9);
    }

    #[test]
    fn top_right_default_hangs_off_right_when_window_wider_than_monitor() {
        let (x, y) = top_right_default(MON, 2400.0, 800.0);
        assert!((x - MON.x).abs() < 1e-9);
        assert!((y - MARGIN).abs() < 1e-9);
    }

    #[test]
    fn top_right_default_hangs_off_bottom_when_window_taller_than_monitor() {
        let (x, y) = top_right_default(MON, 1280.0, 2000.0);
        assert!((y - MON.y).abs() < 1e-9);
        assert!((x - (MON.x + MON.w - 1280.0 - MARGIN)).abs() < 1e-9);
    }

    #[test]
    fn sanitize_none_falls_back_to_top_right_default() {
        let (x, y, w, h) = sanitize(None, MON, 1280.0, 800.0);
        let (dx, dy) = top_right_default(MON, 1280.0, 800.0);
        assert_eq!((x, y, w, h), (dx, dy, 1280.0, 800.0));
    }

    #[test]
    fn sanitize_fully_contained_passes_through() {
        let g = SavedGeometry { x: 300.0, y: 100.0, w: 1280.0, h: 800.0 };
        assert_eq!(sanitize(Some(g), MON, 1280.0, 800.0), (300.0, 100.0, 1280.0, 800.0));
    }

    #[test]
    fn sanitize_pulls_offscreen_window_back_to_min_visible() {
        // Saved on a monitor that no longer exists: far right and below.
        let g = SavedGeometry { x: 5000.0, y: 4000.0, w: 800.0, h: 600.0 };
        let (x, y, w, h) = sanitize(Some(g), MON, 1280.0, 800.0);
        assert_eq!((w, h), (800.0, 600.0));
        assert!((x - (MON.w - MIN_VISIBLE)).abs() < 1e-9);
        assert!((y - (MON.h - MIN_VISIBLE)).abs() < 1e-9);
    }

    #[test]
    fn sanitize_negative_position_is_clamped() {
        let g = SavedGeometry { x: -9000.0, y: -9000.0, w: 800.0, h: 600.0 };
        let (x, y, _, _) = sanitize(Some(g), MON, 1280.0, 800.0);
        assert!((x - (MON.x - 800.0 + MIN_VISIBLE)).abs() < 1e-9);
        assert!((y - (MON.y - 600.0 + MIN_VISIBLE)).abs() < 1e-9);
    }

    #[test]
    fn sanitize_zero_and_negative_size_use_default_size() {
        let g = SavedGeometry { x: 300.0, y: 100.0, w: 0.0, h: -5.0 };
        let (x, y, w, h) = sanitize(Some(g), MON, 1280.0, 800.0);
        assert_eq!((w, h), (1280.0, 800.0));
        assert_eq!((x, y), (300.0, 100.0));
    }

    #[test]
    fn sanitize_nan_size_and_position_use_default_placement() {
        let g = SavedGeometry { x: f64::NAN, y: 100.0, w: f64::NAN, h: 800.0 };
        let (x, y, w, h) = sanitize(Some(g), MON, 1280.0, 800.0);
        let (dx, dy) = top_right_default(MON, 1280.0, 800.0);
        assert_eq!((x, y, w, h), (dx, dy, 1280.0, 800.0));
    }

    #[test]
    fn sanitize_offset_monitor_keeps_relative_bounds() {
        let mon = Rect { x: -1920.0, y: -200.0, w: 1280.0, h: 1024.0 };
        let g = SavedGeometry { x: -1900.0, y: -150.0, w: 900.0, h: 700.0 };
        let (x, y, _, _) = sanitize(Some(g), mon, 1280.0, 800.0);
        // Contained: passes through unchanged.
        assert_eq!((x, y), (-1900.0, -150.0));
    }

    #[test]
    fn sanitize_degenerate_monitor_anchors_to_origin_without_panicking() {
        // Negative-size monitor rect (failed monitor query) inverts the clamp
        // range on both axes (monitor.w + w < 2*MIN_VISIBLE); f64::clamp would
        // panic. Both axes anchor to the monitor origin instead.
        let mon = Rect { x: 0.0, y: 0.0, w: -500.0, h: -500.0 };
        let g = SavedGeometry { x: 500.0, y: 400.0, w: 400.0, h: 300.0 };
        let (x, y, w, h) = sanitize(Some(g), mon, 1280.0, 800.0);
        assert_eq!((w, h), (400.0, 300.0), "size is preserved");
        assert_eq!((x, y), (mon.x, mon.y), "anchored to the monitor origin");
    }

    #[test]
    fn sanitize_single_degenerate_axis_anchors_only_that_axis() {
        // Negative width inverts x only; the healthy y axis passes through
        // the ordinary clamp untouched.
        let mon = Rect { x: 0.0, y: 0.0, w: -500.0, h: 1000.0 };
        let g = SavedGeometry { x: 500.0, y: 400.0, w: 400.0, h: 300.0 };
        let (x, y, _, _) = sanitize(Some(g), mon, 1280.0, 800.0);
        assert_eq!(x, mon.x, "inverted axis anchors to origin");
        assert_eq!(y, 400.0, "normal axis passes through untouched");
    }

    #[test]
    fn sanitize_tiny_saved_size_falls_back_to_default() {
        // Issue #74: a window minimized when the app was closed persists a
        // tiny outer_size (e.g. 176x37); the restored window must be usable.
        let g = SavedGeometry { x: 300.0, y: 100.0, w: 176.0, h: 37.0 };
        let (x, y, w, h) = sanitize(Some(g), MON, 1280.0, 800.0);
        assert_eq!((w, h), (1280.0, 800.0), "tiny size falls back to default");
        assert_eq!((x, y), (300.0, 100.0), "position is kept");
    }

    #[test]
    fn sanitize_size_at_minimum_passes_through() {
        let g = SavedGeometry { x: 300.0, y: 100.0, w: MIN_WIN_W, h: MIN_WIN_H };
        let (x, y, w, h) = sanitize(Some(g), MON, 1280.0, 800.0);
        assert_eq!((x, y, w, h), (300.0, 100.0, MIN_WIN_W, MIN_WIN_H));
    }

    #[test]
    fn sanitize_oversized_window_on_normal_monitor_is_clamped_not_anchored() {
        // The inversion needs monitor.w + w < 2*MIN_VISIBLE; a 3000px window
        // on a 1920px monitor does NOT invert — the ordinary clamp applies
        // (x is inside the range, so it passes through unchanged).
        let g = SavedGeometry { x: 500.0, y: 400.0, w: 3000.0, h: 2000.0 };
        let (x, y, w, h) = sanitize(Some(g), MON, 1280.0, 800.0);
        assert_eq!((x, y, w, h), (500.0, 400.0, 3000.0, 2000.0));
        // Far-off position is pulled back to the MIN_VISIBLE edge as usual.
        let g2 = SavedGeometry { x: 5000.0, y: 0.0, w: 3000.0, h: 800.0 };
        let (x2, _, _, _) = sanitize(Some(g2), MON, 1280.0, 800.0);
        assert!((x2 - (MON.x + MON.w - MIN_VISIBLE)).abs() < 1e-9);
    }
}
