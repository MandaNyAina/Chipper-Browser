//! Popups (`window.open`, `target=_blank`, middle click...): never a native window.
//! `LifeSpanHandler::on_before_popup` (in `crate::client`) always cancels the native
//! popup and calls [`on_popup`], which applies [`super::popup_policy`] (the user's
//! blocklist, the ad engine's popup rules, gesture, one popup per click, rate limit) and,
//! if allowed, opens the target as a new tab in the background.

use super::popup_policy::{PopupPolicy, Verdict};
use crate::window::tabs_task;
use std::cell::RefCell;
use std::time::Instant;

thread_local! {
    // UI thread only; borrowed briefly, never across a CEF call.
    static POLICY: RefCell<PopupPolicy> = RefCell::new(PopupPolicy::new());
}

/// Whether the ad engine's popup rules list `url`, opened from the page `opener_url`.
pub fn is_ad_popup(url: &str, opener_url: &str) -> bool {
    let ads = crate::adblock_runtime::current();
    crate::blocklist_service::service().ad_popup_blocked(ads.as_deref(), url, opener_url)
}

/// Handles a popup request from tab browser `source` showing `opener_url` (UI thread).
/// Returns the verdict.
pub fn on_popup(source: i32, user_gesture: bool, target_url: String, opener_url: &str) -> Verdict {
    // The live user's list: a listed target never opens (silently). Same for an ad.
    let blocklist = crate::blocklist_service::service().snapshot();
    let ad = is_ad_popup(&target_url, opener_url);
    let verdict = POLICY.with(|p| {
        p.borrow_mut().decide(
            source,
            user_gesture,
            &target_url,
            &blocklist,
            ad,
            Instant::now(),
        )
    });
    match verdict {
        Verdict::Allow => tabs_task(move |t| {
            t.new_popup_tab(&target_url, source);
        }),
        Verdict::DenyNoGesture { notify: true } => {
            tabs_task(|t| t.notice("Pop-up blocked (it was not opened by a click)."))
        }
        Verdict::DenyOneAtATime { notify: true } => {
            tabs_task(|t| t.notice("Pop-up blocked: a click opens at most one new tab."))
        }
        Verdict::DenyRateLimited { notify: true } => {
            tabs_task(|t| t.notice("Pop-ups blocked: this page opened too many tabs."))
        }
        _ => {}
    }
    verdict
}

/// Forgets a closed browser's popup counters.
pub fn forget(source: i32) {
    POLICY.with(|p| p.borrow_mut().forget(source));
}
