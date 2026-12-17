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
    static HOVER_NOTICE: RefCell<std::collections::HashMap<i32, Instant>> = RefCell::new(Default::default());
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
            is_hovered(source, target),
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

/// Forgets the hovered link of `source` (its page changed).
pub fn clear_hover(source: i32) {
    note_hover(source, String::new());
}

/// Whether `target` is the link the user has the mouse on (page-wide: the status message
/// is not frame-aware).
pub fn is_hovered(source: i32, target: &str) -> bool {
    HOVER.with(|h| {
        h.borrow()
            .get(&source)
            .is_some_and(|hover| same_url(hover, target))
    })
}

/// Whether the request is a link the user clicked: a real click or key press started it
/// (`user_gesture`), the target is the link under the mouse, AND it is on the opener's own
/// site. Only then is it never an ad popup for the popup engine. A cross-site target keeps
/// the ad check even when hovered: an invisible full-page `<a target=_blank>` overlay, an
/// href swapped on mouseover or an overlay in a cross-origin iframe would otherwise let an
/// ad host through.
fn is_user_clicked_link(source: i32, user_gesture: bool, target: &str, opener_url: &str) -> bool {
    user_gesture
        && is_hovered(source, target)
        && !chipper_core::adblock::is_cross_site(target, opener_url)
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
    let user_link = is_user_clicked_link(source, user_gesture, &target_url, opener_url);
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
    // A hovered link the user clicked, to another site the popup engine lists: refused, and
    // said (at most once per notice interval), since the click was the user's.
    if verdict == Verdict::DenyAd
        && user_gesture
        && is_hovered(source, &target_url)
        && hover_notice_due(source, Instant::now())
    {
        tabs_task(|t| t.notice("Pop-up blocked: the link leads to a site the ad lists name."));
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

/// At most one hovered-link notice per source per `NOTICE_INTERVAL`.
fn hover_notice_due(source: i32, now: Instant) -> bool {
    HOVER_NOTICE.with(|n| {
        let mut n = n.borrow_mut();
        let due = n.get(&source).is_none_or(|t| {
            now.saturating_duration_since(*t) >= super::popup_policy::NOTICE_INTERVAL
        });
        if due {
            n.insert(source, now);
        }
        due
    })
}

/// Forgets a closed browser's popup counters.
pub fn forget(source: i32) {
    POLICY.with(|p| p.borrow_mut().forget(source));
    GUARD.with(|g| g.borrow_mut().forget(source));
    HOVER.with(|h| h.borrow_mut().remove(&source));
    HOVER_NOTICE.with(|n| n.borrow_mut().remove(&source));
}

#[cfg(test)]
mod tests {
    use super::*;

    const OPENER: &str = "http://news.example/page";

    #[test]
    fn a_hovered_same_site_link_with_a_gesture_is_a_user_clicked_link() {
        let url = "http://news.example:80/go?a=1";
        note_hover(7, "http://news.example/go?a=1".into());
        assert!(is_user_clicked_link(7, true, url, OPENER));
        // No gesture: not a click. Another target (a script's window.open): not the link.
        assert!(!is_user_clicked_link(7, false, url, OPENER));
        assert!(!is_user_clicked_link(
            7,
            true,
            "http://news.example/other",
            OPENER
        ));
        // Another browser's hover does not count; leaving the link clears it.
        assert!(!is_user_clicked_link(8, true, url, OPENER));
        clear_hover(7);
        assert!(!is_user_clicked_link(7, true, url, OPENER));
        // Closing the browser forgets it.
        note_hover(7, url.into());
        forget(7);
        assert!(!is_hovered(7, url));
    }

    #[test]
    fn a_cross_site_hovered_link_keeps_the_ad_check() {
        let ad = "http://ads.other.example/go";
        note_hover(3, ad.into());
        assert!(is_hovered(3, ad));
        assert!(!is_user_clicked_link(3, true, ad, OPENER));
        // The same host as the opener's site is exempt.
        note_hover(3, "http://cdn.news.example/x".into());
        assert!(is_user_clicked_link(
            3,
            true,
            "http://cdn.news.example/x",
            OPENER
        ));
    }

    #[test]
    fn the_hover_is_cleared_when_the_page_changes() {
        note_hover(5, "http://news.example/a".into());
        assert!(is_hovered(5, "http://news.example/a"));
        clear_hover(5);
        assert!(!is_hovered(5, "http://news.example/a"));
    }

    #[test]
    fn the_hover_notice_is_throttled() {
        let t0 = Instant::now();
        assert!(hover_notice_due(11, t0));
        assert!(!hover_notice_due(
            11,
            t0 + std::time::Duration::from_secs(1)
        ));
        assert!(hover_notice_due(11, t0 + std::time::Duration::from_secs(6)));
        forget(11);
    }
}
