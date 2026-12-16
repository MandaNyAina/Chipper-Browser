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
/// blocklist `patterns`. Only http(s) URLs and exactly `about:blank` can open; every other
/// scheme (`file:`, `data:`, `javascript:`, `chrome:`...) and anything that is not an absolute
/// URL (including the empty string) is denied.
pub fn decide_open(url: &str, patterns: &[String]) -> OpenDecision {
    if url == "about:blank" {
        return OpenDecision::OpenTab;
    }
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
