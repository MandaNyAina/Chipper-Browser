//! Combines the user's custom blocklist with the ad engine into one block decision.

use crate::adblock::{is_web_url, AdEngine};
use crate::blocklist::Blocklist;

/// Whether a request must be blocked. The custom list is evaluated first (and works with
/// `ads = None`), then the ad engine. Non-web URLs (`about:`, `data:`, `chipper:`, ...) are
/// never blocked.
pub fn should_block(
    custom: &Blocklist,
    ads: Option<&AdEngine>,
    url: &str,
    source: &str,
    rtype: &str,
) -> bool {
    if !is_web_url(url) {
        return false;
    }
    if custom.is_blocked(url) {
        return true;
    }
    ads.is_some_and(|e| e.check(url, source, rtype))
}
