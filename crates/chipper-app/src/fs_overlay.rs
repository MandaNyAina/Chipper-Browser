//! The native "Press Esc to exit full screen" notice (`chipper_core::fullscreen_notice`).
//!
//! A CEF Views overlay of the window (`Window::add_overlay_view`): a label button owned by
//! the browser process, outside every page, so page content can neither draw over it nor
//! fake it. Shown top-center while a page is in HTML fullscreen, for 3 s at most.

use cef::*;
use chipper_core::fullscreen_notice::NOTICE_TEXT;

const WIDTH: i32 = 360;
const HEIGHT: i32 = 44;
/// Gap below the top edge of the window content.
const TOP: i32 = 16;
/// 0xAARRGGBB.
const BACKGROUND: u32 = 0xFF1C1C1E;
const FOREGROUND: u32 = 0xFFFFFFFF;

wrap_button_delegate! {
    struct NoticeButton {}

    impl ViewDelegate {}

    impl ButtonDelegate {
        fn on_button_pressed(&self, _button: Option<&mut Button>) {}
    }
}

/// The overlay while it is up.
#[derive(Default)]
pub struct FsOverlay {
    controller: Option<OverlayController>,
}

impl FsOverlay {
    pub fn is_up(&self) -> bool {
        self.controller.is_some()
    }

    /// Shows the notice at the top center of `window` (replacing a previous one).
    /// Returns false (nothing shown, nothing left behind) if CEF refuses.
    pub fn show(&mut self, window: &Window) -> bool {
        self.hide();
        let mut delegate = NoticeButton::new();
        let Some(button) =
            label_button_create(Some(&mut delegate), Some(&CefString::from(NOTICE_TEXT)))
        else {
            return false;
        };
        button.set_enabled_text_colors(FOREGROUND);
        button.set_font_list(Some(&CefString::from("Arial, Bold 15px")));
        button.set_horizontal_alignment(HorizontalAlignment::CENTER);
        button.set_background_color(BACKGROUND);
        button.set_focusable(0);
        // A label button draws no background of its own: a panel behind it does.
        let Some(panel) = panel_create(None) else {
            return false;
        };
        panel.set_background_color(BACKGROUND);
        panel.set_to_fill_layout();
        panel.add_child_view(Some(&mut View::from(&button)));
        let mut view = View::from(&panel);
        // can_activate = 0: the overlay never takes the keyboard focus from the page.
        let Some(controller) = window.add_overlay_view(Some(&mut view), DockingMode::CUSTOM, 0)
        else {
            return false;
        };
        // Overlay bounds are in window coordinates. The window has no title bar strip of its
        // own any more (the content runs to the top edge), so this offset is normally 0.
        let frame = window.bounds_in_screen();
        let title_bar = (window.client_area_bounds_in_screen().y - frame.y).max(0);
        let w = frame.width.max(WIDTH);
        controller.set_bounds(Some(&Rect {
            x: (w - WIDTH) / 2,
            y: title_bar + TOP,
            width: WIDTH,
            height: HEIGHT,
        }));
        controller.set_visible(1);
        // Also once attached: some view styles only take it from then on.
        panel.set_background_color(BACKGROUND);
        self.controller = Some(controller);
        true
    }

    /// Removes the notice (no-op if none).
    pub fn hide(&mut self) {
        if let Some(c) = self.controller.take() {
            c.destroy();
        }
    }
}
