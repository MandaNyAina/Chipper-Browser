//! Popups (`window.open`, `target=_blank`, middle click...): never a native window.
//! `LifeSpanHandler::on_before_popup` (in `crate::client`) always cancels the native
//! popup and calls [`on_popup`], which applies [`super::popup_policy`] (the user's
//! blocklist, the ad engine's popup rules, gesture, one popup per real input event) and,
//! if allowed, opens the target as a new tab in the background.

use super::popup_policy::{PopupPolicy, Verdict};
use super::tab_under::{self, TabUnderGuard};
use crate::window::tabs_task;
use std::cell::RefCell;
use std::time::Instant;

thread_local! {
    // UI thread only; borrowed briefly, never across a CEF call.
    static POLICY: RefCell<PopupPolicy> = RefCell::new(PopupPolicy::new());
    // The link under the mouse, per browser (UI thread).
    static HOVER: RefCell<std::collections::HashMap<i32, String>> = RefCell::new(Default::default());
    static GUARD: RefCell<TabUnderGuard> = RefCell::new(TabUnderGuard::new());
}

/// Whether the main-frame navigation of tab browser `source` to `target` (from the page
/// `current`) is a tab-under and must be cancelled (UI thread, `on_before_browse`); shows
/// the notice when due. `transition`: the raw CEF transition type. See
/// [`super::tab_under`].
pub fn tab_under_blocked(
    source: i32,
    transition: u32,
    user_gesture: bool,
    target: &str,
    current: &str,
) -> bool {
    let page_initiated = tab_under::is_page_initiated(transition);
    if !page_initiated {
        return false;
    }
    let verdict = GUARD.with(|g| {
        g.borrow_mut().decide(
            source,
            page_initiated,
            user_gesture,
            chipper_core::adblock::is_cross_site(target, current),
            is_ad_popup(target, current),
            crate::input::generation(),
            Instant::now(),
        )
    });
    match verdict {
        tab_under::Verdict::Allow => false,
        tab_under::Verdict::Block { notify } => {
            if notify {
                tabs_task(|t| {
                    t.notice("Redirect blocked: the page tried to send this tab to another site.")
                });
            }
            true
        }
    }
}

/// Records the link under the mouse in browser `source` (`DisplayHandler::on_status_message`).
pub fn note_hover(source: i32, url: String) {
    HOVER.with(|h| {
        let mut h = h.borrow_mut();
        if url.is_empty() {
            h.remove(&source);
        } else {
            h.insert(source, url);
        }
    });
}

/// Whether `target` is the link the user has the mouse on, and a real click or key press
/// started this request (`user_gesture`): a link the user clicked, not a script's
/// `window.open`. Links the user clicks are never ad popups for the popup engine.
fn is_user_clicked_link(source: i32, user_gesture: bool, target: &str) -> bool {
    user_gesture
        && HOVER.with(|h| {
            h.borrow()
                .get(&source)
                .is_some_and(|hover| same_url(hover, target))
        })
}

fn same_url(a: &str, b: &str) -> bool {
    match (url::Url::parse(a), url::Url::parse(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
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
    let user_link = is_user_clicked_link(source, user_gesture, &target_url);
    let ad = !user_link && is_ad_popup(&target_url, opener_url);
    let verdict = POLICY.with(|p| {
        p.borrow_mut().decide(
            source,
            user_gesture,
            &target_url,
            &blocklist,
            ad,
            crate::input::generation(),
            Instant::now(),
        )
    });
    if verdict == Verdict::DenyAd {
        GUARD.with(|g| {
            g.borrow_mut()
                .note_refused_popup(source, crate::input::generation(), Instant::now())
        });
    }
    match verdict {
        Verdict::Allow => tabs_task(move |t| {
            t.new_popup_tab(&target_url, source, user_link);
        }),
        Verdict::DenyNoGesture { notify: true } => {
            tabs_task(|t| t.notice("Pop-up blocked (it was not opened by a click)."))
        }
        Verdict::DenyOneAtATime { notify: true } => {
            tabs_task(|t| t.notice("Pop-up blocked: a click opens at most one new tab."))
        }
        _ => {}
    }
    verdict
}

/// Forgets a closed browser's popup counters.
pub fn forget(source: i32) {
    POLICY.with(|p| p.borrow_mut().forget(source));
    GUARD.with(|g| g.borrow_mut().forget(source));
    HOVER.with(|h| h.borrow_mut().remove(&source));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_hovered_link_with_a_gesture_is_a_user_clicked_link() {
        let url = "http://ads.example:80/go?a=1";
        note_hover(7, "http://ads.example/go?a=1".into());
        assert!(is_user_clicked_link(7, true, url));
        // No gesture: not a click. Another target (a script's window.open): not the link.
        assert!(!is_user_clicked_link(7, false, url));
        assert!(!is_user_clicked_link(7, true, "http://ads.example/other"));
        // Another browser's hover does not count; leaving the link clears it.
        assert!(!is_user_clicked_link(8, true, url));
        note_hover(7, String::new());
        assert!(!is_user_clicked_link(7, true, url));
        // Closing the browser forgets it.
        note_hover(7, url.into());
        forget(7);
        assert!(!is_user_clicked_link(7, true, url));
    }
}
