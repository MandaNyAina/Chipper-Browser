//! Pure state machine for HTML fullscreen (video, `element.requestFullscreen()`) versus the
//! user's OS-fullscreen requests (F11, chrome button).
//!
//! The window must be in OS fullscreen only when the user asked for it. HTML fullscreen is
//! handled in the window (chrome hidden, page fills the window); if the OS enters fullscreen
//! while an HTML fullscreen is active and the user did not ask, that is undone.
//! The caller feeds events to [`reduce`] and applies the returned [`Effect`]s.

/// Identifier of a tab.
pub type TabId = u32;

/// Fullscreen bookkeeping.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct State {
    /// Tab whose page currently holds an HTML fullscreen.
    pub html_fullscreen_tab: Option<TabId>,
    /// True while OS fullscreen was asked for by the user (F11, chrome button, or an OS-side
    /// route such as the green button when no HTML fullscreen is active).
    pub user_os_fullscreen: bool,
    /// Last OS fullscreen state reported by the window.
    pub os_fullscreen: bool,
    /// Currently visible tab.
    pub active_tab: Option<TabId>,
}

/// Inputs to the state machine.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    /// A page asked for HTML fullscreen. Ignored unless that tab is the active one.
    HtmlEnter(TabId),
    /// A page left HTML fullscreen.
    HtmlLeave(TabId),
    /// A tab became the visible one.
    TabActivated(TabId),
    /// A tab was closed.
    TabClosed(TabId),
    /// A tab's renderer crashed (the tab still exists).
    TabCrashed(TabId),
    /// The user pressed F11 / the chrome fullscreen button.
    UserOsToggle,
    /// The window reports that OS fullscreen was entered (`true`) or left (`false`).
    OsFullscreenChanged(bool),
}

/// Side effects the caller must apply, in order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Effect {
    /// `true`: hide the chrome and let the page fill the window; `false`: restore the layout.
    LayoutInWindow(bool),
    /// Put the window in (`true`) or take it out of (`false`) OS fullscreen.
    SetOsFullscreen(bool),
    /// Undo an OS fullscreen the user did not ask for.
    RevertOsFullscreen,
    /// Ask the page of this (hidden) tab to leave HTML fullscreen. The caller emits it before the
    /// matching `LayoutInWindow(false)`; in CEF this is `browser.host().exit_fullscreen(false)`.
    ExitHtmlFullscreen(TabId),
}

/// Computes the next state and the effects for `event`. Pure.
///
/// The CEF layer must send `TabActivated` for a tab before any `HtmlEnter` from it, including the
/// first tab and newly opened tabs: an `HtmlEnter` from a tab that is not the active one is
/// refused with `ExitHtmlFullscreen(tab)` (the page entered fullscreen while hidden).
pub fn reduce(state: State, event: Event) -> (State, Vec<Effect>) {
    let mut s = state;
    let mut fx = Vec::new();
    match event {
        Event::HtmlEnter(tab) => {
            if s.active_tab == Some(tab) && s.html_fullscreen_tab != Some(tab) {
                s.html_fullscreen_tab = Some(tab);
                fx.push(Effect::LayoutInWindow(true));
            } else if s.active_tab != Some(tab) {
                fx.push(Effect::ExitHtmlFullscreen(tab));
            }
        }
        Event::HtmlLeave(tab) => {
            if s.html_fullscreen_tab == Some(tab) {
                s.html_fullscreen_tab = None;
                fx.push(Effect::LayoutInWindow(false));
            }
        }
        Event::TabActivated(tab) => {
            s.active_tab = Some(tab);
            if let Some(old) = s.html_fullscreen_tab.filter(|&t| t != tab) {
                s.html_fullscreen_tab = None;
                fx.push(Effect::ExitHtmlFullscreen(old));
                fx.push(Effect::LayoutInWindow(false));
            }
        }
        Event::TabClosed(tab) | Event::TabCrashed(tab) => {
            if s.html_fullscreen_tab == Some(tab) {
                s.html_fullscreen_tab = None;
                fx.push(Effect::LayoutInWindow(false));
            }
            if matches!(event, Event::TabClosed(_)) && s.active_tab == Some(tab) {
                s.active_tab = None;
            }
        }
        Event::UserOsToggle => {
            s.user_os_fullscreen = !s.user_os_fullscreen;
            fx.push(Effect::SetOsFullscreen(s.user_os_fullscreen));
        }
        Event::OsFullscreenChanged(on) => {
            s.os_fullscreen = on;
            if !on {
                s.user_os_fullscreen = false;
            } else if !s.user_os_fullscreen {
                if s.html_fullscreen_tab.is_some() {
                    fx.push(Effect::RevertOsFullscreen);
                } else {
                    // Entered by another route (green button, menu): a user request.
                    s.user_os_fullscreen = true;
                }
            }
        }
    }
    (s, fx)
}
