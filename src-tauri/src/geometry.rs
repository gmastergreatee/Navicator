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
/// - non-finite or non-positive width/height -> default size (position kept
///   and clamped);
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
            let ww = if g.w.is_finite() && g.w > 0.0 { g.w } else { def_w };
            let hh = if g.h.is_finite() && g.h > 0.0 { g.h } else { def_h };
            (g.x, g.y, ww, hh)
        }
        _ => (def_x, def_y, def_w, def_h),
    };
    // Clamp so at least MIN_VISIBLE px of the window stay inside the monitor.
    let min_x = monitor.x - w + MIN_VISIBLE;
    let max_x = monitor.x + monitor.w - MIN_VISIBLE;
    let min_y = monitor.y - h + MIN_VISIBLE;
    let max_y = monitor.y + monitor.h - MIN_VISIBLE;
    x = x.clamp(min_x, max_x);
    y = y.clamp(min_y, max_y);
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
}
