//! Fullscreen plumbing for page browsers (Task 6), wired in `crate::client`:
//!
//! - [`on_fullscreen_mode_change`] (tab `DisplayHandler`): a page entered or left HTML
//!   fullscreen (`<video>`, `element.requestFullscreen()`, also from a cross-origin
//!   `<iframe allow="fullscreen">`). With the Alloy style CEF leaves the OS window alone;
//!   the `TabManager` hides the toolbar so the tab fills the window
//!   ([`crate::fullscreen_plan`]).
//! - [`keyboard_handler`] (toolbar and tabs): Escape leaves a page's HTML fullscreen
//!   (Alloy does not do it by itself); F11 and Ctrl+Cmd+F toggle the user's OS
//!   fullscreen whichever view has the keyboard focus. `Window::set_accelerator` cannot
//!   express Cmd, so both keys are handled here, before the page sees them.
//! - Cmd+T (same handler): a new home tab, like the toolbar's "+".
//! - Cmd+W (both kinds, same handler): closes the active tab (`window::close_active_tab`),
//!   never the window.
//! - [`on_render_process_terminated`] (tab `RequestHandler`): a crashed renderer no longer
//!   holds a fullscreen.
//!
//! The set of browsers in HTML fullscreen is kept here, outside the `Shell` RefCell, so
//! the key handler can decide synchronously whether it consumes Escape.

use crate::client::Kind;
use crate::fullscreen_plan::{KeyAction, KeyKind, key_action};
use crate::window::tabs_task;
use cef::*;
use std::cell::RefCell;
use std::collections::HashSet;

thread_local! {
    /// Browser ids whose page is in HTML fullscreen (as reported by CEF).
    static HTML_FS: RefCell<HashSet<i32>> = RefCell::new(HashSet::new());
}

fn page_in_html_fullscreen(browser_id: i32) -> bool {
    HTML_FS.with(|s| s.borrow().contains(&browser_id))
}

/// `DisplayHandler::on_fullscreen_mode_change` of a tab browser (UI thread).
pub fn on_fullscreen_mode_change(browser_id: i32, fullscreen: bool) {
    HTML_FS.with(|s| {
        let mut s = s.borrow_mut();
        if fullscreen {
            s.insert(browser_id);
        } else {
            s.remove(&browser_id);
        }
    });
    crate::selftest_hook!(on_html_fullscreen(browser_id, fullscreen));
    tabs_task(move |t| t.on_html_fullscreen(browser_id, fullscreen));
}

/// `RequestHandler::on_render_process_terminated` of a tab browser (UI thread).
pub fn on_render_process_terminated(browser_id: i32) {
    HTML_FS.with(|s| s.borrow_mut().remove(&browser_id));
    crate::selftest_hook!(on_render_terminated(browser_id));
    tabs_task(move |t| t.on_render_crashed(browser_id));
}

/// The browser is gone (`on_before_close`).
pub fn forget(browser_id: i32) {
    HTML_FS.with(|s| s.borrow_mut().remove(&browser_id));
}

fn key_kind(t: KeyEventType) -> KeyKind {
    match t {
        KeyEventType::RAWKEYDOWN => KeyKind::RawKeyDown,
        KeyEventType::KEYDOWN => KeyKind::KeyDown,
        KeyEventType::KEYUP => KeyKind::KeyUp,
        _ => KeyKind::Char,
    }
}

/// Keyboard handler for the toolbar or the tabs.
pub fn keyboard_handler(kind: Kind) -> KeyboardHandler {
    ShellKeyboard::new(kind)
}

wrap_keyboard_handler! {
    struct ShellKeyboard { kind: Kind }

    impl KeyboardHandler {
        fn on_pre_key_event(
            &self,
            browser: Option<&mut Browser>,
            event: Option<&KeyEvent>,
            _os_event: *mut u8,
            _is_keyboard_shortcut: Option<&mut i32>,
        ) -> i32 {
            let (Some(browser), Some(e)) = (browser, event) else {
                return 0;
            };
            let id = browser.identifier();
            let in_fs = self.kind == Kind::Tab && page_in_html_fullscreen(id);
            let action = key_action(key_kind(e.type_), e.windows_key_code, e.modifiers, in_fs);
            if action.is_some() {
                crate::selftest_hook!(on_fullscreen_key(self.kind, id, e.windows_key_code, e.modifiers, action));
            }
            match action {
                Some(KeyAction::ExitHtmlFullscreen) => {
                    // will_cause_resize = 1: the page goes back to its normal size; CEF then
                    // calls on_fullscreen_mode_change(0) and the toolbar comes back.
                    if let Some(host) = browser.host() {
                        host.exit_fullscreen(1);
                    }
                    1
                }
                Some(KeyAction::ToggleOsFullscreen) => {
                    tabs_task(|t| t.toggle_os_fullscreen());
                    1
                }
                Some(KeyAction::CloseTab) => {
                    // Whichever view has the focus; the menu item "Close Tab" (same key)
                    // never sees the event, and never performs `performClose:`.
                    crate::window::close_active_tab();
                    1
                }
                Some(KeyAction::NewTab) => {
                    tabs_task(|t| {
                        t.new_home_tab();
                    });
                    1
                }
                None => 0,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::fullscreen_plan::{KeyKind, flags, vk};
    use cef::sys::cef_event_flags_t as F;

    #[test]
    fn flags_match_cef_constants() {
        assert_eq!(flags::SHIFT, F::EVENTFLAG_SHIFT_DOWN.0);
        assert_eq!(flags::CONTROL, F::EVENTFLAG_CONTROL_DOWN.0);
        assert_eq!(flags::ALT, F::EVENTFLAG_ALT_DOWN.0);
        assert_eq!(flags::COMMAND, F::EVENTFLAG_COMMAND_DOWN.0);
        assert_eq!(flags::IS_REPEAT, F::EVENTFLAG_IS_REPEAT.0);
        assert_eq!((vk::ESCAPE, vk::F, vk::F11, vk::W), (27, 70, 122, 87));
    }

    #[test]
    fn key_kinds_map_from_cef() {
        use cef::KeyEventType as T;
        assert_eq!(super::key_kind(T::RAWKEYDOWN), KeyKind::RawKeyDown);
        assert_eq!(super::key_kind(T::KEYDOWN), KeyKind::KeyDown);
        assert_eq!(super::key_kind(T::KEYUP), KeyKind::KeyUp);
        assert_eq!(super::key_kind(T::CHAR), KeyKind::Char);
    }
}
