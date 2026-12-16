//! Popups (`window.open`, `target=_blank`, middle click...): never a native window.
//! `LifeSpanHandler::on_before_popup` (in `crate::client`) always cancels the native
//! popup and calls [`on_popup`], which applies [`super::popup_policy`] and, if allowed,
//! opens the target as a new tab.

use super::popup_policy::{PopupPolicy, Verdict};
use crate::window::tabs_task;
use std::cell::RefCell;
use std::time::Instant;

thread_local! {
    // UI thread only; borrowed briefly, never across a CEF call.
    static POLICY: RefCell<PopupPolicy> = RefCell::new(PopupPolicy::new());
}

/// Handles a popup request from tab browser `source` (UI thread). Returns the verdict.
pub fn on_popup(source: i32, user_gesture: bool, target_url: String) -> Verdict {
    // Task 5: pass the live blocklist patterns here. The blocklist is not loaded in the
    // app yet, so the placeholder is an empty list (decide_open still denies every
    // non-http(s) target other than about:blank).
    let blocklist: &[String] = &[];
    let verdict = POLICY.with(|p| {
        p.borrow_mut()
            .decide(source, user_gesture, &target_url, blocklist, Instant::now())
    });
    match verdict {
        Verdict::Allow => tabs_task(move |t| {
            t.new_tab(&target_url);
        }),
        Verdict::DenyNoGesture { notify: true } => {
            tabs_task(|t| t.notice("Pop-up blocked (it was not opened by a click)."))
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
