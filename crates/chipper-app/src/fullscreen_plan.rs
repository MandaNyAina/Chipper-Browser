//! Pure (CEF-free) interpretation of the fullscreen reducer for the shell
//! (`chipper_core::fullscreen`). [`Controller`] owns the reducer state plus what the
//! window layer needs on top of it: which OS-fullscreen change we asked for ourselves
//! (to tell our own `Window::set_fullscreen` echo from the native macOS route: green
//! button, Mission Control, the system menu) and the window bounds saved before OS
//! fullscreen. It turns reducer [`Effect`]s into a [`Step`] plan that the thin CEF layer
//! (`crate::tabs::TabManager::run_steps`) executes in order.
//! [`key_action`] maps a key event to the fullscreen shortcut it triggers.

use chipper_core::fullscreen::{Effect, Event, State, TabId, reduce};

/// Window rectangle in screen DIP (same meaning as CEF's `Rect`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Bounds {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// One action for the CEF layer, executed in order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// `browser.host().exit_fullscreen(0)` on this tab's browser.
    ExitHtmlFullscreen(TabId),
    /// `hidden: true`: hide the toolbar so the active tab fills the window content area;
    /// `false`: show it again. Then relayout the window and give the keyboard focus back
    /// to the active tab.
    Chrome { hidden: bool },
    /// `Window::set_fullscreen(on)`.
    SetWindowFullscreen(bool),
    /// `Window::set_bounds` (bounds saved before OS fullscreen, restored after it).
    SetWindowBounds(Bounds),
}

/// Fullscreen bookkeeping of the shell. One per window.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Controller {
    state: State,
    /// OS-fullscreen state we asked the window for, until its transition completes.
    pending_os: Option<bool>,
    /// Window bounds before OS fullscreen, restored when it ends.
    saved_bounds: Option<Bounds>,
}

impl Controller {
    pub fn new() -> Self {
        Self::default()
    }

    /// Reducer state (read-only).
    pub fn state(&self) -> &State {
        &self.state
    }

    /// Window bounds saved for the end of OS fullscreen, if any.
    pub fn saved_bounds(&self) -> Option<Bounds> {
        self.saved_bounds
    }

    /// True while `tab` holds an HTML fullscreen shown in the window.
    pub fn is_html_fullscreen(&self, tab: TabId) -> bool {
        self.state.html_fullscreen_tab == Some(tab)
    }

    /// Feeds a tab or user event (`HtmlEnter`, `HtmlLeave`, `TabActivated`, `TabClosed`,
    /// `TabCrashed`, `UserOsToggle`). `window_bounds` are the current window bounds, saved
    /// if the plan enters OS fullscreen. Window echoes go through
    /// [`Controller::transition_completed`] instead.
    pub fn event(&mut self, event: Event, window_bounds: Bounds) -> Vec<Step> {
        let fx = self.reduce(event);
        self.plan(fx, window_bounds)
    }

    /// The window starts an OS-fullscreen transition (`is_completed == 0`). Entering from
    /// windowed mode by a route we did not start (green button): save the bounds now.
    pub fn transition_started(&mut self, is_fullscreen: bool, window_bounds: Bounds) {
        if is_fullscreen && !self.state.os_fullscreen && self.saved_bounds.is_none() {
            self.saved_bounds = Some(window_bounds);
        }
    }

    /// The window finished an OS-fullscreen transition; `is_fullscreen` is its new state.
    ///
    /// - Echo of our own request: fed to the reducer as `OsFullscreenChanged`.
    /// - A state other than the one we asked for while a request is pending (the window
    ///   finished an earlier transition): the request is issued again.
    /// - No request pending (green button, Mission Control): the native route is the
    ///   user's own toggle. Entering is first fed as `UserOsToggle` (its
    ///   `SetOsFullscreen` effect is dropped: the window is already there), so the reducer
    ///   never reverts it, even during an HTML fullscreen.
    ///
    /// Leaving OS fullscreen restores the bounds saved before it (CEF otherwise keeps the
    /// screen size, spike report risk 2).
    pub fn transition_completed(&mut self, is_fullscreen: bool) -> Vec<Step> {
        let on = is_fullscreen;
        match self.pending_os {
            Some(asked) if asked != on => return vec![Step::SetWindowFullscreen(asked)],
            Some(_) => self.pending_os = None,
            None => {
                if on && !self.state.user_os_fullscreen {
                    let _window_already_there = self.reduce(Event::UserOsToggle);
                }
            }
        }
        let fx = self.reduce(Event::OsFullscreenChanged(on));
        let mut steps = self.plan(fx, Bounds::default());
        if !on
            && self.pending_os.is_none()
            && let Some(b) = self.saved_bounds.take()
        {
            steps.push(Step::SetWindowBounds(b));
        }
        steps
    }

    fn reduce(&mut self, event: Event) -> Vec<Effect> {
        let (state, fx) = reduce(self.state.clone(), event);
        self.state = state;
        fx
    }

    fn plan(&mut self, fx: Vec<Effect>, window_bounds: Bounds) -> Vec<Step> {
        fx.into_iter()
            .filter_map(|e| match e {
                Effect::LayoutInWindow(hidden) => Some(Step::Chrome { hidden }),
                Effect::ExitHtmlFullscreen(tab) => Some(Step::ExitHtmlFullscreen(tab)),
                Effect::SetOsFullscreen(on) => self.request_os(on, window_bounds),
                Effect::RevertOsFullscreen => self.request_os(false, window_bounds),
            })
            .collect()
    }

    /// Asks the window for OS fullscreen `on`, unless it is (or is about to be) there.
    fn request_os(&mut self, on: bool, window_bounds: Bounds) -> Option<Step> {
        let target = self.pending_os.unwrap_or(self.state.os_fullscreen);
        if target == on {
            return None;
        }
        if on && !self.state.os_fullscreen && self.saved_bounds.is_none() {
            self.saved_bounds = Some(window_bounds);
        }
        self.pending_os = Some(on);
        Some(Step::SetWindowFullscreen(on))
    }
}

/// Shortcut triggered by a key event (fullscreen keys and Cmd+W).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyAction {
    /// Escape while the page is in HTML fullscreen: `host.exit_fullscreen(1)`.
    ExitHtmlFullscreen,
    /// F11 or Ctrl+Cmd+F: the user's OS-fullscreen toggle.
    ToggleOsFullscreen,
    /// Cmd+W: close the active tab (never the window; the last tab becomes a blank one).
    CloseTab,
    /// Cmd+T: a new tab on the home page, like the toolbar's "+".
    NewTab,
}

/// Key event kinds, mirroring `cef_key_event_type_t` (checked by a test in
/// `crate::handlers::display`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyKind {
    RawKeyDown,
    KeyDown,
    KeyUp,
    Char,
}

/// `EVENTFLAG_*` values of `cef_event_flags_t` (checked by a test in
/// `crate::handlers::display`).
pub mod flags {
    pub const SHIFT: u32 = 1 << 1;
    pub const CONTROL: u32 = 1 << 2;
    pub const ALT: u32 = 1 << 3;
    pub const COMMAND: u32 = 1 << 7;
    pub const IS_REPEAT: u32 = 1 << 13;
}

/// Windows virtual key codes (`windows_key_code`).
pub mod vk {
    pub const ESCAPE: i32 = 0x1B;
    pub const F: i32 = 0x46;
    pub const F11: i32 = 0x7A;
    pub const W: i32 = 0x57;
    pub const T: i32 = 0x54;
}

/// Maps a key event to a shortcut. Only key-down events act (`RawKeyDown`,
/// or `KeyDown` on platforms that send it), never auto-repeats.
/// - Escape (any modifiers) → [`KeyAction::ExitHtmlFullscreen`], only while
///   `page_in_html_fullscreen` (otherwise the page gets it; Escape never leaves OS
///   fullscreen).
/// - F11 without Ctrl/Alt/Cmd/Shift, or exactly Ctrl+Cmd+F → [`KeyAction::ToggleOsFullscreen`].
/// - Exactly Cmd+W → [`KeyAction::CloseTab`]; exactly Cmd+T → [`KeyAction::NewTab`].
pub fn key_action(
    kind: KeyKind,
    code: i32,
    modifiers: u32,
    page_in_html_fullscreen: bool,
) -> Option<KeyAction> {
    if !matches!(kind, KeyKind::RawKeyDown | KeyKind::KeyDown) || modifiers & flags::IS_REPEAT != 0
    {
        return None;
    }
    let mods = modifiers & (flags::SHIFT | flags::CONTROL | flags::ALT | flags::COMMAND);
    match code {
        vk::ESCAPE if page_in_html_fullscreen => Some(KeyAction::ExitHtmlFullscreen),
        vk::F11 if mods == 0 => Some(KeyAction::ToggleOsFullscreen),
        vk::F if mods == flags::CONTROL | flags::COMMAND => Some(KeyAction::ToggleOsFullscreen),
        vk::W if mods == flags::COMMAND => Some(KeyAction::CloseTab),
        vk::T if mods == flags::COMMAND => Some(KeyAction::NewTab),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Step::*;

    const WIN: Bounds = Bounds {
        x: 120,
        y: 80,
        width: 1280,
        height: 800,
    };
    const SCREEN: Bounds = Bounds {
        x: 0,
        y: 0,
        width: 1728,
        height: 1117,
    };

    fn active(tab: TabId) -> Controller {
        let mut c = Controller::new();
        assert_eq!(c.event(Event::TabActivated(tab), WIN), vec![]);
        c
    }

    #[test]
    fn html_enter_hides_chrome_and_leave_shows_it() {
        let mut c = active(1);
        assert_eq!(
            c.event(Event::HtmlEnter(1), WIN),
            vec![Chrome { hidden: true }]
        );
        assert!(c.is_html_fullscreen(1));
        // A second enter from the same tab changes nothing.
        assert_eq!(c.event(Event::HtmlEnter(1), WIN), vec![]);
        assert_eq!(
            c.event(Event::HtmlLeave(1), WIN),
            vec![Chrome { hidden: false }]
        );
        assert!(!c.is_html_fullscreen(1));
        assert_eq!(c.event(Event::HtmlLeave(1), WIN), vec![]);
        // HTML fullscreen never touches the OS window.
        assert!(!c.state().os_fullscreen);
        assert_eq!(c.saved_bounds(), None);
    }

    #[test]
    fn enter_from_a_hidden_tab_is_refused() {
        let mut c = active(1);
        assert_eq!(
            c.event(Event::HtmlEnter(2), WIN),
            vec![ExitHtmlFullscreen(2)]
        );
        assert!(!c.is_html_fullscreen(2));
        // Without any TabActivated the first enter is refused too (contract of the core).
        let mut fresh = Controller::new();
        assert_eq!(
            fresh.event(Event::HtmlEnter(1), WIN),
            vec![ExitHtmlFullscreen(1)]
        );
    }

    #[test]
    fn switching_tab_exits_the_old_page_then_shows_chrome() {
        let mut c = active(1);
        c.event(Event::HtmlEnter(1), WIN);
        assert_eq!(
            c.event(Event::TabActivated(2), WIN),
            vec![ExitHtmlFullscreen(1), Chrome { hidden: false }]
        );
        // The old page's own leave echo is ignored.
        assert_eq!(c.event(Event::HtmlLeave(1), WIN), vec![]);
        assert_eq!(c.state().active_tab, Some(2));
    }

    #[test]
    fn closing_or_crashing_the_fullscreen_tab_shows_chrome() {
        let mut c = active(1);
        c.event(Event::HtmlEnter(1), WIN);
        assert_eq!(
            c.event(Event::TabClosed(1), WIN),
            vec![Chrome { hidden: false }]
        );
        assert_eq!(c.state().active_tab, None);

        let mut c = active(3);
        c.event(Event::HtmlEnter(3), WIN);
        assert_eq!(
            c.event(Event::TabCrashed(3), WIN),
            vec![Chrome { hidden: false }]
        );
        assert_eq!(c.state().active_tab, Some(3));
        // Closing another tab changes nothing.
        let mut c = active(1);
        c.event(Event::HtmlEnter(1), WIN);
        assert_eq!(c.event(Event::TabClosed(2), WIN), vec![]);
        assert!(c.is_html_fullscreen(1));
    }

    #[test]
    fn f11_on_saves_bounds_and_off_restores_them_after_the_echo() {
        let mut c = active(1);
        assert_eq!(
            c.event(Event::UserOsToggle, WIN),
            vec![SetWindowFullscreen(true)]
        );
        assert_eq!(c.saved_bounds(), Some(WIN));
        // The macOS transition starts with the window already reporting fullscreen; the
        // bounds saved before the call are kept.
        c.transition_started(true, SCREEN);
        assert_eq!(c.saved_bounds(), Some(WIN));
        assert_eq!(c.transition_completed(true), vec![]);
        assert!(c.state().os_fullscreen && c.state().user_os_fullscreen);

        assert_eq!(
            c.event(Event::UserOsToggle, SCREEN),
            vec![SetWindowFullscreen(false)]
        );
        c.transition_started(false, SCREEN);
        assert_eq!(c.transition_completed(false), vec![SetWindowBounds(WIN)]);
        assert_eq!(c.saved_bounds(), None);
        assert!(!c.state().os_fullscreen && !c.state().user_os_fullscreen);
    }

    #[test]
    fn video_inside_f11_keeps_os_fullscreen() {
        let mut c = active(1);
        c.event(Event::UserOsToggle, WIN);
        c.transition_started(true, SCREEN);
        c.transition_completed(true);
        assert_eq!(
            c.event(Event::HtmlEnter(1), SCREEN),
            vec![Chrome { hidden: true }]
        );
        assert_eq!(
            c.event(Event::HtmlLeave(1), SCREEN),
            vec![Chrome { hidden: false }]
        );
        assert!(c.state().os_fullscreen && c.state().user_os_fullscreen);
        assert_eq!(c.saved_bounds(), Some(WIN));
    }

    #[test]
    fn f11_during_video_toggles_os_and_keeps_the_video_in_window() {
        let mut c = active(1);
        c.event(Event::HtmlEnter(1), WIN);
        assert_eq!(
            c.event(Event::UserOsToggle, WIN),
            vec![SetWindowFullscreen(true)]
        );
        c.transition_started(true, SCREEN);
        // Our own echo: no revert although an HTML fullscreen is active.
        assert_eq!(c.transition_completed(true), vec![]);
        assert!(c.is_html_fullscreen(1) && c.state().os_fullscreen);
    }

    #[test]
    fn green_button_entry_is_a_user_request_even_during_video() {
        // Windowed, no video: the native route becomes a user OS fullscreen.
        let mut c = active(1);
        c.transition_started(true, WIN);
        assert_eq!(c.saved_bounds(), Some(WIN));
        assert_eq!(c.transition_completed(true), vec![]);
        assert!(c.state().user_os_fullscreen);
        // F11 then leaves it.
        assert_eq!(
            c.event(Event::UserOsToggle, SCREEN),
            vec![SetWindowFullscreen(false)]
        );
        assert_eq!(c.transition_completed(false), vec![SetWindowBounds(WIN)]);

        // During a video: the bare reducer would revert; the controller treats the
        // native route as the user's toggle first, so nothing is reverted.
        let mut c = active(1);
        c.event(Event::HtmlEnter(1), WIN);
        c.transition_started(true, WIN);
        assert_eq!(c.transition_completed(true), vec![]);
        assert!(c.state().user_os_fullscreen && c.is_html_fullscreen(1));
    }

    #[test]
    fn green_button_exit_restores_the_saved_bounds() {
        let mut c = active(1);
        c.event(Event::UserOsToggle, WIN);
        c.transition_started(true, SCREEN);
        c.transition_completed(true);
        // Native exit (not asked by us).
        c.transition_started(false, SCREEN);
        assert_eq!(c.transition_completed(false), vec![SetWindowBounds(WIN)]);
        assert!(!c.state().user_os_fullscreen && !c.state().os_fullscreen);
        // The next F11 enters again (state is consistent).
        assert_eq!(
            c.event(Event::UserOsToggle, WIN),
            vec![SetWindowFullscreen(true)]
        );
    }

    #[test]
    fn toggle_while_a_transition_is_pending_targets_the_pending_state() {
        let mut c = active(1);
        assert_eq!(
            c.event(Event::UserOsToggle, WIN),
            vec![SetWindowFullscreen(true)]
        );
        // Second press before the echo: leave again.
        assert_eq!(
            c.event(Event::UserOsToggle, WIN),
            vec![SetWindowFullscreen(false)]
        );
        // The first echo (on) arrives: it does not match the pending request (off), so
        // it is reconciled as the window's real state; the off request is still due.
        assert_eq!(
            c.transition_completed(true),
            vec![SetWindowFullscreen(false)]
        );
        assert_eq!(c.transition_completed(false), vec![SetWindowBounds(WIN)]);
        assert!(!c.state().os_fullscreen && !c.state().user_os_fullscreen);
    }

    #[test]
    fn revert_effect_leaves_os_fullscreen() {
        // The reducer's RevertOsFullscreen is still interpreted (window off, bounds back)
        // even though the controller never lets the native route trigger it.
        let mut c = Controller {
            state: State {
                html_fullscreen_tab: Some(1),
                user_os_fullscreen: false,
                os_fullscreen: false,
                active_tab: Some(1),
            },
            pending_os: Some(true),
            saved_bounds: Some(WIN),
        };
        // Our pending "on" echo arrives while user_os_fullscreen is false (impossible via
        // UserOsToggle, forced here): the reducer reverts.
        assert_eq!(
            c.transition_completed(true),
            vec![SetWindowFullscreen(false)]
        );
        assert_eq!(c.transition_completed(false), vec![SetWindowBounds(WIN)]);
    }

    #[test]
    fn exit_without_saved_bounds_restores_nothing() {
        let mut c = active(1);
        assert_eq!(c.transition_completed(false), vec![]);
    }

    #[test]
    fn keys() {
        use KeyAction::*;
        use KeyKind::*;
        use flags::*;
        // Escape only during HTML fullscreen, any modifiers, key-down only.
        assert_eq!(
            key_action(RawKeyDown, vk::ESCAPE, 0, true),
            Some(ExitHtmlFullscreen)
        );
        assert_eq!(
            key_action(KeyDown, vk::ESCAPE, SHIFT, true),
            Some(ExitHtmlFullscreen)
        );
        assert_eq!(key_action(RawKeyDown, vk::ESCAPE, 0, false), None);
        assert_eq!(key_action(KeyUp, vk::ESCAPE, 0, true), None);
        assert_eq!(key_action(Char, vk::ESCAPE, 0, true), None);
        // F11 plain (with or without HTML fullscreen).
        assert_eq!(
            key_action(RawKeyDown, vk::F11, 0, false),
            Some(ToggleOsFullscreen)
        );
        assert_eq!(
            key_action(RawKeyDown, vk::F11, 0, true),
            Some(ToggleOsFullscreen)
        );
        for m in [SHIFT, CONTROL, ALT, COMMAND] {
            assert_eq!(key_action(RawKeyDown, vk::F11, m, false), None, "{m}");
        }
        assert_eq!(key_action(RawKeyDown, vk::F11, IS_REPEAT, false), None);
        assert_eq!(key_action(KeyUp, vk::F11, 0, false), None);
        // Other non-modifier bits (keypad, left/right) do not matter.
        assert_eq!(
            key_action(RawKeyDown, vk::F11, 1 << 9, false),
            Some(ToggleOsFullscreen)
        );
        // Exactly Ctrl+Cmd+F.
        assert_eq!(
            key_action(RawKeyDown, vk::F, CONTROL | COMMAND, false),
            Some(ToggleOsFullscreen)
        );
        assert_eq!(key_action(RawKeyDown, vk::F, COMMAND, false), None);
        assert_eq!(key_action(RawKeyDown, vk::F, CONTROL, false), None);
        assert_eq!(
            key_action(RawKeyDown, vk::F, CONTROL | COMMAND | SHIFT, false),
            None
        );
        assert_eq!(
            key_action(RawKeyDown, vk::F, CONTROL | COMMAND | ALT, false),
            None
        );
        assert_eq!(
            key_action(RawKeyDown, vk::F, CONTROL | COMMAND | IS_REPEAT, false),
            None
        );
        assert_eq!(key_action(RawKeyDown, 0x41, 0, true), None);
    }

    #[test]
    fn cmd_w_closes_the_tab_only_as_exactly_cmd_w() {
        use KeyAction::*;
        use KeyKind::*;
        use flags::*;
        assert_eq!(
            key_action(RawKeyDown, vk::W, COMMAND, false),
            Some(CloseTab)
        );
        assert_eq!(key_action(KeyDown, vk::W, COMMAND, true), Some(CloseTab));
        // Plain W, other modifiers, auto-repeat and non key-down events are not it.
        assert_eq!(key_action(RawKeyDown, vk::W, 0, false), None);
        assert_eq!(key_action(RawKeyDown, vk::W, CONTROL, false), None);
        assert_eq!(key_action(RawKeyDown, vk::W, COMMAND | SHIFT, false), None);
        assert_eq!(key_action(RawKeyDown, vk::W, COMMAND | ALT, false), None);
        assert_eq!(
            key_action(RawKeyDown, vk::W, COMMAND | IS_REPEAT, false),
            None
        );
        assert_eq!(key_action(KeyUp, vk::W, COMMAND, false), None);
        assert_eq!(key_action(Char, vk::W, COMMAND, false), None);
    }

    #[test]
    fn cmd_t_opens_a_tab_only_as_exactly_cmd_t() {
        use KeyAction::*;
        use KeyKind::*;
        use flags::*;
        assert_eq!(key_action(RawKeyDown, vk::T, COMMAND, false), Some(NewTab));
        assert_eq!(key_action(KeyDown, vk::T, COMMAND, true), Some(NewTab));
        assert_eq!(key_action(RawKeyDown, vk::T, 0, false), None);
        assert_eq!(key_action(RawKeyDown, vk::T, CONTROL, false), None);
        assert_eq!(key_action(RawKeyDown, vk::T, COMMAND | SHIFT, false), None);
        assert_eq!(key_action(RawKeyDown, vk::T, COMMAND | ALT, false), None);
        assert_eq!(
            key_action(RawKeyDown, vk::T, COMMAND | IS_REPEAT, false),
            None
        );
        assert_eq!(key_action(KeyUp, vk::T, COMMAND, false), None);
    }
}
