//! Pure rules for the unified title bar (CEF-free, unit-tested): how far the tab strip
//! is inset from the left so tabs never sit under the traffic lights, when the lights
//! are shown, and hit-testing of the draggable regions the toolbar page reports.
//!
//! The window has no title bar strip of its own: the toolbar starts at y = 0 and the
//! three window buttons float over the left end of the tab row (`mac::unify_title_bar`).

/// Inset used until the real button frames can be measured (standard macOS lights end
/// near 68 px; Chrome and Safari leave about 78-80).
pub const FALLBACK_INSET: i32 = 80;
/// Space kept between the zoom button and the first tab.
pub const GAP: i32 = 12;
const MIN_INSET: i32 = 60;
const MAX_INSET: i32 = 160;

/// Inset (CSS px = points) of the tab strip, from the right edge of the rightmost window
/// button in window coordinates. `None`, NaN, infinite or non-positive (the buttons have
/// no frame yet) gives [`FALLBACK_INSET`].
pub fn inset_for_buttons(right_edge: Option<f64>) -> i32 {
    match right_edge {
        Some(r) if r.is_finite() && r > 0.0 => {
            ((r.ceil() as i32) + GAP).clamp(MIN_INSET, MAX_INSET)
        }
        _ => FALLBACK_INSET,
    }
}

/// Height of the tab row (CSS px = points): the strip at the top of the toolbar page. The
/// tab pills, the "+" button and the three traffic lights are all centred on this row's
/// middle line; the CSS (`--strip-h`) uses the same number.
pub const TAB_ROW_HEIGHT: i32 = 44;
/// Distance from the window's left edge to the close button (points).
pub const LIGHTS_LEFT: f64 = 14.0;
/// Gap between two neighbouring lights (points).
pub const LIGHTS_SPACING: f64 = 6.0;
/// Light size assumed until the real buttons can be measured (classic macOS: 14 pt).
pub const FALLBACK_LIGHT: (f64, f64) = (14.0, 14.0);

/// Where the three traffic lights go: one row of `TAB_ROW_HEIGHT` anchored at the top of
/// the window. Pure, so the native placement and the tab strip's CSS inset come from the
/// same numbers.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LightsGeometry {
    /// Left edge of the close, minimise and zoom buttons (window coordinates, points).
    pub xs: [f64; 3],
    /// Bottom edge of every button measured up from the bottom of the tab row (AppKit's
    /// non-flipped coordinates inside a container exactly one row tall).
    pub y_in_row: f64,
    /// Centre line of the buttons, measured down from the top of the window.
    pub centre_from_top: f64,
    /// Right edge of the zoom button.
    pub right_edge: f64,
}

/// Geometry for buttons of `size` (width, height). Non-finite or non-positive sizes use
/// [`FALLBACK_LIGHT`]. The buttons are centred on the middle of the row.
pub fn lights_geometry(size: (f64, f64)) -> LightsGeometry {
    let ok = |v: f64| v.is_finite() && v > 0.0;
    let (w, h) = if ok(size.0) && ok(size.1) {
        size
    } else {
        FALLBACK_LIGHT
    };
    let row = TAB_ROW_HEIGHT as f64;
    let step = w + LIGHTS_SPACING;
    let y = ((row - h) / 2.0).max(0.0);
    LightsGeometry {
        xs: [LIGHTS_LEFT, LIGHTS_LEFT + step, LIGHTS_LEFT + 2.0 * step],
        y_in_row: y,
        centre_from_top: row - (y + h / 2.0),
        right_edge: LIGHTS_LEFT + 3.0 * w + 2.0 * LIGHTS_SPACING,
    }
}

/// Left inset (CSS px) of the tab strip for buttons of `size`: past the zoom button plus
/// [`GAP`]. Always derived from [`lights_geometry`].
pub fn strip_inset_for(size: (f64, f64)) -> i32 {
    inset_for_buttons(Some(lights_geometry(size).right_edge))
}

/// Whether the traffic lights are on screen, and what that means for the layout.
///
/// - In-window HTML fullscreen (toolbar hidden): the lights are hidden by us, so nothing
///   floats over the page, and shown again on exit.
/// - macOS fullscreen: macOS owns the lights (they are gone, then revealed with the
///   menu bar); the tab strip does not reserve space for them.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Lights {
    os_fullscreen: bool,
    chrome_hidden: bool,
}

impl Lights {
    pub fn set_os_fullscreen(&mut self, on: bool) {
        self.os_fullscreen = on;
    }

    /// The toolbar is hidden (page fullscreen in the window).
    pub fn set_chrome_hidden(&mut self, hidden: bool) {
        self.chrome_hidden = hidden;
    }

    /// Whether we must call `setHidden(true)` on the three buttons.
    pub fn hide_buttons(&self) -> bool {
        self.chrome_hidden
    }

    /// Whether the buttons are shown to the user at all.
    pub fn visible(&self) -> bool {
        !self.chrome_hidden && !self.os_fullscreen
    }

    /// Left inset to give the tab strip: `measured` when the lights are shown, else 0.
    pub fn inset(&self, measured: i32) -> i32 {
        if self.visible() { measured } else { 0 }
    }
}

/// A rectangle the page reported with `-webkit-app-region` (CSS px, window coordinates).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Region {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub draggable: bool,
}

impl Region {
    fn contains(&self, x: i32, y: i32) -> bool {
        x >= self.x && x < self.x + self.width && y >= self.y && y < self.y + self.height
    }
}

/// Whether a press at (`x`, `y`) drags the window: the last region that contains the
/// point decides (Chromium orders no-drag areas after the drag area they cut out).
pub fn is_draggable(regions: &[Region], x: i32, y: i32) -> bool {
    regions
        .iter()
        .rev()
        .find(|r| r.contains(x, y))
        .is_some_and(|r| r.draggable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inset_follows_the_zoom_button_plus_a_gap() {
        assert_eq!(inset_for_buttons(Some(68.0)), 80);
        assert_eq!(inset_for_buttons(Some(67.2)), 80);
        assert_eq!(inset_for_buttons(Some(76.0)), 88);
    }

    #[test]
    fn inset_falls_back_until_buttons_have_a_frame() {
        for bad in [
            None,
            Some(0.0),
            Some(-3.0),
            Some(f64::NAN),
            Some(f64::INFINITY),
        ] {
            assert_eq!(inset_for_buttons(bad), FALLBACK_INSET, "{bad:?}");
        }
    }

    #[test]
    fn inset_is_bounded() {
        assert_eq!(inset_for_buttons(Some(10.0)), MIN_INSET);
        assert_eq!(inset_for_buttons(Some(900.0)), MAX_INSET);
    }

    #[test]
    fn lights_reserve_space_only_when_shown() {
        let mut l = Lights::default();
        assert!(l.visible() && !l.hide_buttons());
        assert_eq!(l.inset(80), 80);

        l.set_chrome_hidden(true);
        assert!(!l.visible() && l.hide_buttons());
        assert_eq!(l.inset(80), 0);

        l.set_chrome_hidden(false);
        assert_eq!(l.inset(80), 80, "restored on exit");
    }

    #[test]
    fn macos_fullscreen_drops_the_inset_but_we_do_not_hide_the_buttons() {
        let mut l = Lights::default();
        l.set_os_fullscreen(true);
        assert_eq!(l.inset(80), 0);
        assert!(!l.hide_buttons(), "macOS manages them");
        l.set_os_fullscreen(false);
        assert_eq!(l.inset(80), 80);
    }

    #[test]
    fn html_fullscreen_inside_macos_fullscreen_restores_to_macos_state() {
        let mut l = Lights::default();
        l.set_os_fullscreen(true);
        l.set_chrome_hidden(true);
        assert!(l.hide_buttons());
        l.set_chrome_hidden(false);
        assert!(!l.hide_buttons());
        assert!(!l.visible(), "still macOS fullscreen");
    }

    fn r(x: i32, y: i32, w: i32, h: i32, d: bool) -> Region {
        Region {
            x,
            y,
            width: w,
            height: h,
            draggable: d,
        }
    }

    #[test]
    fn later_regions_win() {
        let rs = [r(0, 0, 100, 44, true), r(10, 8, 30, 36, false)];
        assert!(is_draggable(&rs, 5, 5));
        assert!(!is_draggable(&rs, 20, 20), "cut out by the no-drag rect");
        assert!(!is_draggable(&rs, 200, 5), "outside everything");
        assert!(!is_draggable(&[], 5, 5));
    }

    #[test]
    fn region_edges_are_half_open() {
        let rs = [r(0, 0, 10, 10, true)];
        assert!(is_draggable(&rs, 9, 9));
        assert!(!is_draggable(&rs, 10, 5));
    }

    #[test]
    fn lights_are_centred_on_the_tab_row() {
        for h in [12.0, 14.0, 16.0, 20.0] {
            let g = lights_geometry((h, h));
            assert!((g.centre_from_top - 22.0).abs() < 1e-9, "h={h}: {g:?}");
            assert!((g.y_in_row + h / 2.0 - 22.0).abs() < 1e-9);
        }
    }

    #[test]
    fn lights_spacing_is_constant_and_starts_at_the_left_inset() {
        let g = lights_geometry((14.0, 14.0));
        assert_eq!(g.xs[0], LIGHTS_LEFT);
        assert_eq!(g.xs[1] - g.xs[0], 14.0 + LIGHTS_SPACING);
        assert_eq!(g.xs[2] - g.xs[1], 14.0 + LIGHTS_SPACING);
        assert_eq!(g.right_edge, g.xs[2] + 14.0);
    }

    #[test]
    fn strip_inset_is_derived_from_the_same_geometry() {
        let g = lights_geometry((14.0, 14.0));
        assert_eq!(g.right_edge, 14.0 + 42.0 + 12.0);
        assert_eq!(strip_inset_for((14.0, 14.0)), 80);
        assert_eq!(
            strip_inset_for((14.0, 14.0)),
            inset_for_buttons(Some(g.right_edge))
        );
        // Bigger buttons push the first tab further right: no drift between the two.
        assert!(strip_inset_for((16.0, 16.0)) > strip_inset_for((14.0, 14.0)));
        assert_eq!(
            strip_inset_for((f64::NAN, 14.0)),
            strip_inset_for(FALLBACK_LIGHT)
        );
        assert_eq!(strip_inset_for((0.0, 0.0)), strip_inset_for(FALLBACK_LIGHT));
    }

    #[test]
    fn tallest_button_taller_than_the_row_stays_inside() {
        let g = lights_geometry((60.0, 60.0));
        assert_eq!(g.y_in_row, 0.0);
    }
}
