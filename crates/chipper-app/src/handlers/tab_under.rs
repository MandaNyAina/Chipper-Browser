//! Tab-under guard (no CEF types): an ad loader first tries a popup (refused), then a few
//! seconds later sends the MAIN tab to the advertiser with a script `location` change, on
//! a host that changes at every load. Called from `RequestHandler::on_before_browse` for
//! main-frame navigations that are not server redirects.
//!
//! A navigation is cancelled when it is page-initiated (a script, or a link/form without a
//! user gesture; never typed, toolbar, Back/Forward/Reload, bookmark or home-page
//! navigations, never one carrying a user gesture) and one of these holds. A gesture only
//! counts if it comes from a real input event newer than the one whose click got the ad
//! popup refused: the loader's timer redirect still runs inside that click's transient
//! activation (about 5 s), so it reports `user_gesture`, but no new input happened:
//! 1. the ad engine matches the target as a document or as a plain `||host^` rule
//!    (`ad_target`, computed by the caller with `AdEngine::check_popup`);
//! 2. it is cross-site and the tab had an ad popup refused less than [`WINDOW`] ago. Only
//!    then: a page's own cross-site hops while loading (an SSO hop) are left alone.
//!
//! At most one notice per tab per [`NOTICE_INTERVAL`], the same interval as for blocked
//! popups.

use super::popup_policy::NOTICE_INTERVAL;
use std::collections::HashMap;
use std::time::{Duration, Instant};

/// How long after a refused ad popup a cross-site navigation of the same tab is refused.
pub const WINDOW: Duration = Duration::from_secs(10);

/// A real click navigates within milliseconds. A navigation that reports a gesture but
/// arrives later than this after the refused popup, with no input since, is the loader's
/// timer running inside the same click's activation; sooner, it is the user's own click.
pub const STALE_AFTER: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Allow,
    Block { notify: bool },
}

// Qualifier bits and sources of `cef_transition_type_t`.
const SOURCE_MASK: u32 = 0xFF;
const TT_LINK: u32 = 0;
const TT_FORM_SUBMIT: u32 = 7;
const FORWARD_BACK: u32 = 0x0100_0000;
const DIRECT_LOAD: u32 = 0x0200_0000;
const HOME_PAGE: u32 = 0x0400_0000;
const FROM_API: u32 = 0x0800_0000;

/// Whether a navigation with CEF transition type `raw` was started by the page (a link, a
/// form or a script) rather than by the user's address bar, toolbar, history, reload,
/// bookmark or home page, which CEF types as explicit / typed / reload or tags with the
/// API, direct-load, home-page or forward-back qualifier.
pub fn is_page_initiated(raw: u32) -> bool {
    matches!(raw & SOURCE_MASK, TT_LINK | TT_FORM_SUBMIT)
        && raw & (FORWARD_BACK | DIRECT_LOAD | HOME_PAGE | FROM_API) == 0
}

#[derive(Default)]
struct Tab {
    refused_at: Option<Instant>,
    /// `crate::input::generation()` when the popup was refused.
    refused_input: u64,
    last_notice: Option<Instant>,
}

/// Per-source-browser state.
#[derive(Default)]
pub struct TabUnderGuard {
    tabs: HashMap<i32, Tab>,
}

impl TabUnderGuard {
    pub fn new() -> Self {
        Self::default()
    }

    /// An ad popup opened by tab `source` was refused at `now`.
    pub fn note_refused_popup(&mut self, source: i32, input: u64, now: Instant) {
        let t = self.tabs.entry(source).or_default();
        t.refused_at = Some(now);
        t.refused_input = input;
    }

    #[allow(clippy::too_many_arguments)]
    pub fn decide(
        &mut self,
        source: i32,
        page_initiated: bool,
        user_gesture: bool,
        cross_site: bool,
        ad_target: bool,
        hovered: bool,
        input: u64,
        now: Instant,
    ) -> Verdict {
        let verdict = self.decide_inner(
            source,
            page_initiated,
            user_gesture,
            cross_site,
            ad_target,
            hovered,
            input,
            now,
        );
        if verdict == Verdict::Allow {
            // A navigation goes ahead: the next document starts with a clean slate, so a
            // hop on the next site is not judged by a popup refused on the previous page.
            if let Some(t) = self.tabs.get_mut(&source) {
                t.refused_at = None;
            }
        }
        verdict
    }

    #[allow(clippy::too_many_arguments)]
    fn decide_inner(
        &mut self,
        source: i32,
        page_initiated: bool,
        user_gesture: bool,
        cross_site: bool,
        ad_target: bool,
        hovered: bool,
        input: u64,
        now: Instant,
    ) -> Verdict {
        if !page_initiated {
            return Verdict::Allow;
        }
        let tab = self.tabs.get(&source);
        let recent = tab
            .and_then(|t| t.refused_at)
            .is_some_and(|t| now.saturating_duration_since(t) < WINDOW);
        let stale_gesture = recent
            && tab.is_some_and(|t| {
                t.refused_input == input
                    // The user's own click is a click on the link under the mouse that
                    // navigates within milliseconds; a script redirect in the same
                    // handler, or a timer, is neither.
                    && !(hovered
                        && t.refused_at
                            .is_some_and(|r| now.saturating_duration_since(r) < STALE_AFTER))
            });
        if user_gesture && !stale_gesture {
            return Verdict::Allow;
        }
        if !(ad_target || (cross_site && recent)) {
            return Verdict::Allow;
        }
        let tab = self.tabs.entry(source).or_default();
        let due = tab
            .last_notice
            .is_none_or(|t| now.saturating_duration_since(t) >= NOTICE_INTERVAL);
        if due {
            tab.last_notice = Some(now);
        }
        Verdict::Block { notify: due }
    }

    /// Drops the state of a closed browser.
    pub fn forget(&mut self, source: i32) {
        self.tabs.remove(&source);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(t0: Instant, ms: u64) -> Instant {
        t0 + Duration::from_millis(ms)
    }

    #[test]
    fn cross_site_script_navigation_after_a_refused_popup_is_blocked_for_10s() {
        let mut g = TabUnderGuard::new();
        let t0 = Instant::now();
        g.note_refused_popup(1, 5, t0);
        assert_eq!(
            g.decide(1, true, false, true, false, false, 5, at(t0, 3000)),
            Verdict::Block { notify: true }
        );
        assert_eq!(
            g.decide(1, true, false, true, false, false, 5, at(t0, 4000)),
            Verdict::Block { notify: false }
        );
        assert_eq!(
            g.decide(1, true, false, true, false, false, 5, at(t0, 9999)),
            Verdict::Block { notify: true }
        );
        assert_eq!(
            g.decide(1, true, false, true, false, false, 5, at(t0, 10_000)),
            Verdict::Allow
        );
    }

    #[test]
    fn without_a_refused_popup_a_cross_site_hop_is_allowed() {
        let mut g = TabUnderGuard::new();
        let t0 = Instant::now();
        assert_eq!(
            g.decide(1, true, false, true, false, false, 5, t0),
            Verdict::Allow
        );
        // Another tab's refused popup does not matter.
        g.note_refused_popup(2, 5, t0);
        assert_eq!(
            g.decide(1, true, false, true, false, false, 5, t0),
            Verdict::Allow
        );
    }

    #[test]
    fn same_site_navigation_is_allowed_even_after_a_refused_popup() {
        let mut g = TabUnderGuard::new();
        let t0 = Instant::now();
        g.note_refused_popup(1, 5, t0);
        assert_eq!(
            g.decide(1, true, false, false, false, false, 5, t0),
            Verdict::Allow
        );
    }

    #[test]
    fn user_gesture_and_typed_navigations_are_never_blocked() {
        let mut g = TabUnderGuard::new();
        let t0 = Instant::now();
        g.note_refused_popup(1, 5, t0);
        // A click on a link right after the refused popup.
        assert_eq!(
            g.decide(1, true, true, true, true, false, 6, t0),
            Verdict::Allow
        );
        // Typed / toolbar / history navigation: not page-initiated.
        assert_eq!(
            g.decide(1, false, false, true, true, false, 5, t0),
            Verdict::Allow
        );
    }

    #[test]
    fn a_gesture_of_the_click_that_got_the_popup_refused_does_not_count() {
        let mut g = TabUnderGuard::new();
        let t0 = Instant::now();
        g.note_refused_popup(1, 5, t0);
        // Timer redirect inside the same click's activation: user_gesture is true, the
        // input counter is still 5.
        assert_eq!(
            g.decide(1, true, true, true, false, false, 5, at(t0, 3000)),
            Verdict::Block { notify: true }
        );
        // A real click after it (counter 6) is the user's.
        assert_eq!(
            g.decide(1, true, true, true, false, false, 6, at(t0, 3500)),
            Verdict::Allow
        );
        // Outside the window the stale-gesture rule is off.
        assert_eq!(
            g.decide(1, true, true, true, false, false, 5, at(t0, 10_000)),
            Verdict::Allow
        );
    }

    #[test]
    fn the_users_own_click_right_after_a_refused_popup_is_allowed_and_can_be_retried() {
        let mut g = TabUnderGuard::new();
        let t0 = Instant::now();
        g.note_refused_popup(1, 5, t0);
        // Same input count, 50 ms later: the click's own link navigation.
        assert_eq!(
            g.decide(1, true, true, true, false, true, 5, at(t0, 50)),
            Verdict::Allow
        );
        // Retried: still allowed (the first allowed navigation cleared the state, and
        // a fresh refusal does not make a 50 ms click stale either).
        g.note_refused_popup(1, 5, at(t0, 100));
        assert_eq!(
            g.decide(1, true, true, true, false, true, 5, at(t0, 150)),
            Verdict::Allow
        );
        // A timer redirect 3 s after a refusal with the same count is still cancelled.
        g.note_refused_popup(1, 5, at(t0, 200));
        assert_eq!(
            g.decide(1, true, true, true, false, false, 5, at(t0, 3200)),
            Verdict::Block { notify: true }
        );
    }

    #[test]
    fn a_same_handler_script_redirect_is_cancelled_unless_it_is_the_hovered_link() {
        let mut g = TabUnderGuard::new();
        let t0 = Instant::now();
        g.note_refused_popup(1, 5, t0);
        // window.open(ad); location.href = ...: gesture, same count, under 1 s, but the
        // target is not the link under the mouse.
        assert_eq!(
            g.decide(1, true, true, true, false, false, 5, at(t0, 20)),
            Verdict::Block { notify: true }
        );
        // The user's click on the hovered link, same instant: allowed.
        assert_eq!(
            g.decide(1, true, true, true, false, true, 5, at(t0, 30)),
            Verdict::Allow
        );
        // A timer redirect 3 s later is cancelled even if a link happens to be hovered.
        g.note_refused_popup(1, 5, at(t0, 100));
        assert_eq!(
            g.decide(1, true, true, true, false, true, 5, at(t0, 3100)),
            Verdict::Block { notify: false }
        );
    }

    #[test]
    fn an_allowed_navigation_clears_the_window() {
        let mut g = TabUnderGuard::new();
        let t0 = Instant::now();
        g.note_refused_popup(1, 5, t0);
        // A same-site navigation goes ahead (new page)...
        assert_eq!(
            g.decide(1, true, false, false, false, false, 5, at(t0, 2000)),
            Verdict::Allow
        );
        // ...so a cross-site hop of the next page is not judged by the old refusal.
        assert_eq!(
            g.decide(1, true, false, true, false, false, 5, at(t0, 3000)),
            Verdict::Allow
        );
        // A typed navigation clears it too.
        g.note_refused_popup(1, 5, at(t0, 4000));
        assert_eq!(
            g.decide(1, false, false, true, false, false, 5, at(t0, 4500)),
            Verdict::Allow
        );
        assert_eq!(
            g.decide(1, true, false, true, false, false, 5, at(t0, 5000)),
            Verdict::Allow
        );
    }

    #[test]
    fn an_ad_target_is_blocked_without_a_refused_popup_but_not_with_a_gesture() {
        let mut g = TabUnderGuard::new();
        let t0 = Instant::now();
        assert_eq!(
            g.decide(1, true, false, true, true, false, 5, t0),
            Verdict::Block { notify: true }
        );
        assert_eq!(
            g.decide(1, true, true, true, true, false, 5, t0),
            Verdict::Allow
        );
    }

    #[test]
    fn notice_is_rate_limited_per_tab() {
        let mut g = TabUnderGuard::new();
        let t0 = Instant::now();
        assert_eq!(
            g.decide(1, true, false, true, true, false, 5, t0),
            Verdict::Block { notify: true }
        );
        assert_eq!(
            g.decide(2, true, false, true, true, false, 5, at(t0, 1)),
            Verdict::Block { notify: true }
        );
        assert_eq!(
            g.decide(1, true, false, true, true, false, 5, at(t0, 4999)),
            Verdict::Block { notify: false }
        );
        assert_eq!(
            g.decide(1, true, false, true, true, false, 5, at(t0, 5000)),
            Verdict::Block { notify: true }
        );
    }

    #[test]
    fn forgotten_tab_starts_clean() {
        let mut g = TabUnderGuard::new();
        let t0 = Instant::now();
        g.note_refused_popup(1, 5, t0);
        g.forget(1);
        assert_eq!(
            g.decide(1, true, false, true, false, false, 5, t0),
            Verdict::Allow
        );
    }

    #[test]
    fn transition_types() {
        assert!(is_page_initiated(0)); // link / location change
        assert!(is_page_initiated(7)); // form submit
        assert!(is_page_initiated(0x4000_0000)); // link, client redirect
        assert!(!is_page_initiated(1 | FROM_API)); // typed / toolbar load
        assert!(!is_page_initiated(1)); // explicit
        assert!(!is_page_initiated(8)); // reload
        assert!(!is_page_initiated(FORWARD_BACK)); // Back / Forward
        assert!(!is_page_initiated(2)); // bookmark
        assert!(!is_page_initiated(HOME_PAGE));
        assert!(!is_page_initiated(DIRECT_LOAD));
        assert!(!is_page_initiated(5)); // generated (omnibox)
    }
}
