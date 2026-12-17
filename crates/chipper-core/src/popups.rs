//! Popup policy: what to do with a window the page asks to open, and with a tab that navigated.

use crate::blocklist::is_blocked_url;
use url::Url;

/// Outcome of a request to open a new window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenDecision {
    /// The target is blocked: do not open anything.
    Deny,
    /// Open the target in a new tab.
    OpenTab,
}

/// Decides whether a popup/new-window request for `url` may open a tab, given the active
/// blocklist `patterns`. Only http(s) URLs can open. Every other scheme (`file:`, `data:`,
/// `javascript:`, `chrome:`...) and anything that is not an absolute URL is denied, and so
/// is a blank target (the empty string and `about:blank`): our `window.open` returns `null`,
/// so the page can never fill such a tab (ad scripts open `window.open('')` and then set
/// `.location` on the result), and it would stay blank forever.
pub fn decide_open(url: &str, patterns: &[String]) -> OpenDecision {
    let web = Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https"));
    if !web || is_blocked_url(url, patterns) {
        OpenDecision::Deny
    } else {
        OpenDecision::OpenTab
    }
}

/// True when a tab currently showing `current_url` must be closed (it landed on a blocked URL,
/// e.g. through a redirect). An empty URL is never closed.
pub fn should_close_tab(current_url: &str, patterns: &[String]) -> bool {
    is_blocked_url(current_url, patterns)
}

/// Whether a main-frame navigation cancelled by the blocklist closes its tab.
///
/// - `loaded`: the tab's main frame finished loading at least once.
/// - `untouched_popup`: the tab was opened by a page (popup, `target=_blank`, middle click)
///   and the user has not navigated it themselves yet (address bar, back / forward /
///   reload).
///
/// A tab that never loaded is closed (its very first navigation went to a listed host).
/// An untouched popup is closed even if it loaded: a pop-under can hop through an
/// intermediate page (a link shortener) and redirect from there. Once the user drives the
/// tab, a blocked navigation only shows a notice and keeps the page.
pub fn close_on_blocked_navigation(loaded: bool, untouched_popup: bool) -> bool {
    !loaded || untouched_popup
}

/// The tab to activate right after closing a tab (ids as in the tab list), or `None` to
/// keep the list's default neighbour. Only the foreground tab hands the focus over, and
/// only to the tab that opened it while that tab still exists: closing a background tab
/// never changes the active tab.
pub fn tab_to_activate_after_close(
    closed_was_active: bool,
    opener: Option<u32>,
    opener_exists: bool,
) -> Option<u32> {
    if closed_was_active && opener_exists {
        opener
    } else {
        None
    }
}
