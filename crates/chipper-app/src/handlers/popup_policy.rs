//! Pure popup policy (no CEF types): may a page's `window.open` / `target=_blank` open a
//! tab? Time is injected (`Instant`) so the rate limits are unit-tested exactly.
//!
//! Rules, in order:
//! 1. the target must pass `chipper_core::popups::decide_open` (http(s) only, not on the
//!    user's blocklist; a blank target is refused), else [`Verdict::DenyTarget`] (silent);
//! 2. the target must not be an ad for the ad engine's popup rules (`$popup`, `$document`:
//!    `AdEngine::check_popup`, computed by the caller as `ad_blocked`), else
//!    [`Verdict::DenyAd`] (silent);
//! 3. no user gesture -> [`Verdict::DenyNoGesture`];
//! 4. one popup per user gesture: Chromium keeps the click's transient activation alive
//!    for seconds (we cancel the native popup, so nothing consumes it) and every
//!    `window.open` of the same click handler reports `user_gesture`. CEF gives no gesture
//!    id, so the first allowed popup of a source starts a [`GESTURE_GAP`] during which the
//!    following ones are [`Verdict::DenyOneAtATime`];
//! 5. at most [`MAX_OPENS`] popup tabs per source browser per [`OPEN_WINDOW`], else
//!    [`Verdict::DenyRateLimited`].
//!
//! Denials of kind 3, 4 and 5 ask for at most one notice per source browser per
//! [`NOTICE_INTERVAL`] (`notify: true`). A denied popup never uses up the budget.

use chipper_core::popups::{OpenDecision, decide_open};
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

pub const MAX_OPENS: usize = 3;
pub const OPEN_WINDOW: Duration = Duration::from_secs(10);
/// After an allowed popup, the same source opens no other one for this long (one popup
/// per click).
pub const GESTURE_GAP: Duration = Duration::from_secs(2);
pub const NOTICE_INTERVAL: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Allow,
    DenyTarget,
    /// The ad engine's popup rules list the target.
    DenyAd,
    DenyNoGesture {
        notify: bool,
    },
    /// Another popup of the same gesture (see [`GESTURE_GAP`]).
    DenyOneAtATime {
        notify: bool,
    },
    DenyRateLimited {
        notify: bool,
    },
}

#[derive(Default)]
struct Source {
    opens: VecDeque<Instant>,
    last_notice: Option<Instant>,
}

impl Source {
    fn notify(&mut self, now: Instant) -> bool {
        let due = self
            .last_notice
            .is_none_or(|t| now.saturating_duration_since(t) >= NOTICE_INTERVAL);
        if due {
            self.last_notice = Some(now);
        }
        due
    }
}

/// Per-source-browser popup state.
#[derive(Default)]
pub struct PopupPolicy {
    sources: HashMap<i32, Source>,
}

impl PopupPolicy {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn decide(
        &mut self,
        source: i32,
        user_gesture: bool,
        target_url: &str,
        blocklist: &[String],
        ad_blocked: bool,
        now: Instant,
    ) -> Verdict {
        if decide_open(target_url, blocklist) == OpenDecision::Deny {
            return Verdict::DenyTarget;
        }
        if ad_blocked {
            return Verdict::DenyAd;
        }
        let s = self.sources.entry(source).or_default();
        if !user_gesture {
            return Verdict::DenyNoGesture {
                notify: s.notify(now),
            };
        }
        if s.opens
            .back()
            .is_some_and(|&t| now.saturating_duration_since(t) < GESTURE_GAP)
        {
            return Verdict::DenyOneAtATime {
                notify: s.notify(now),
            };
        }
        while s
            .opens
            .front()
            .is_some_and(|&t| now.saturating_duration_since(t) >= OPEN_WINDOW)
        {
            s.opens.pop_front();
        }
        if s.opens.len() >= MAX_OPENS {
            return Verdict::DenyRateLimited {
                notify: s.notify(now),
            };
        }
        s.opens.push_back(now);
        Verdict::Allow
    }

    /// Drops the state of a closed browser.
    pub fn forget(&mut self, source: i32) {
        self.sources.remove(&source);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const URL: &str = "https://a.com/";

    fn ms(t0: Instant, ms: u64) -> Instant {
        t0 + Duration::from_millis(ms)
    }

    /// `decide` with no ad hit.
    fn d(
        p: &mut PopupPolicy,
        src: i32,
        gesture: bool,
        url: &str,
        list: &[String],
        t: Instant,
    ) -> Verdict {
        p.decide(src, gesture, url, list, false, t)
    }

    #[test]
    fn no_gesture_is_denied_with_one_notice_per_5s() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        assert_eq!(
            d(&mut p, 1, false, URL, &[], t0),
            Verdict::DenyNoGesture { notify: true }
        );
        assert_eq!(
            d(&mut p, 1, false, URL, &[], ms(t0, 1)),
            Verdict::DenyNoGesture { notify: false }
        );
        assert_eq!(
            d(&mut p, 1, false, URL, &[], ms(t0, 4999)),
            Verdict::DenyNoGesture { notify: false }
        );
        assert_eq!(
            d(&mut p, 1, false, URL, &[], ms(t0, 5000)),
            Verdict::DenyNoGesture { notify: true }
        );
    }

    #[test]
    fn one_click_with_five_window_opens_opens_one_tab() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        assert_eq!(d(&mut p, 1, true, URL, &[], t0), Verdict::Allow);
        for i in 1..5 {
            assert!(
                matches!(
                    d(&mut p, 1, true, URL, &[], ms(t0, i * 3)),
                    Verdict::DenyOneAtATime { .. }
                ),
                "open #{i}"
            );
        }
        // Denied opens do not extend the gap: a second click 2 s after the first is a new gesture.
        assert!(matches!(
            d(&mut p, 1, true, URL, &[], ms(t0, 1999)),
            Verdict::DenyOneAtATime { .. }
        ));
        assert_eq!(d(&mut p, 1, true, URL, &[], ms(t0, 2000)), Verdict::Allow);
    }

    #[test]
    fn one_at_a_time_notice_is_rate_limited() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        assert_eq!(d(&mut p, 1, true, URL, &[], t0), Verdict::Allow);
        assert_eq!(
            d(&mut p, 1, true, URL, &[], ms(t0, 1)),
            Verdict::DenyOneAtATime { notify: true }
        );
        assert_eq!(
            d(&mut p, 1, true, URL, &[], ms(t0, 2)),
            Verdict::DenyOneAtATime { notify: false }
        );
    }

    #[test]
    fn at_most_three_in_ten_seconds_then_allowed_again() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        for i in 0..3 {
            assert_eq!(
                d(&mut p, 1, true, URL, &[], ms(t0, i * 2500)),
                Verdict::Allow,
                "open #{i}"
            );
        }
        // 3 opens at 0, 2.5 s, 5 s: the fourth, 7.5 s in, is over the cap.
        assert_eq!(
            d(&mut p, 1, true, URL, &[], ms(t0, 7500)),
            Verdict::DenyRateLimited { notify: true }
        );
        assert_eq!(
            d(&mut p, 1, true, URL, &[], ms(t0, 7600)),
            Verdict::DenyRateLimited { notify: false }
        );
        // The first open (t0) leaves the window at t0 + 10 s: one slot frees up.
        assert_eq!(d(&mut p, 1, true, URL, &[], ms(t0, 10_000)), Verdict::Allow);
        assert!(matches!(
            d(&mut p, 1, true, URL, &[], ms(t0, 12_400)),
            Verdict::DenyRateLimited { .. }
        ));
    }

    #[test]
    fn counters_are_per_source_browser() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        assert_eq!(d(&mut p, 1, true, URL, &[], t0), Verdict::Allow);
        assert!(matches!(
            d(&mut p, 1, true, URL, &[], t0),
            Verdict::DenyOneAtATime { .. }
        ));
        assert_eq!(d(&mut p, 2, true, URL, &[], t0), Verdict::Allow);
        assert_eq!(
            d(&mut p, 2, false, URL, &[], t0),
            Verdict::DenyNoGesture { notify: true }
        );
        assert_eq!(
            d(&mut p, 3, false, URL, &[], t0),
            Verdict::DenyNoGesture { notify: true }
        );
        p.forget(1);
        assert_eq!(d(&mut p, 1, true, URL, &[], t0), Verdict::Allow);
    }

    #[test]
    fn target_must_pass_decide_open() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        let list = vec!["blocked.test".to_string()];
        for bad in [
            "",
            "about:blank",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,x",
            "chrome://settings",
            "chipper://ui/index.html",
            "/relative",
        ] {
            assert_eq!(
                d(&mut p, 1, true, bad, &[], t0),
                Verdict::DenyTarget,
                "{bad:?}"
            );
        }
        assert_eq!(
            d(&mut p, 1, true, "https://sub.blocked.test/x", &list, t0),
            Verdict::DenyTarget
        );
        // Denied targets do not consume the budget: the next real popup is allowed at once.
        assert_eq!(d(&mut p, 1, true, URL, &list, t0), Verdict::Allow);
    }

    #[test]
    fn an_ad_target_is_denied_silently_and_costs_nothing() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        assert_eq!(
            p.decide(1, true, "https://omg10.com/x", &[], true, t0),
            Verdict::DenyAd
        );
        // Even without a gesture the verdict is the silent ad denial (no notice).
        assert_eq!(
            p.decide(1, false, "https://omg10.com/x", &[], true, t0),
            Verdict::DenyAd
        );
        // The next, clean popup of the same click still opens.
        assert_eq!(
            p.decide(1, true, URL, &[], false, ms(t0, 1)),
            Verdict::Allow
        );
        // The user's list is checked first.
        let list = vec!["omg10.com".to_string()];
        assert_eq!(
            p.decide(1, true, "https://omg10.com/x", &list, true, ms(t0, 2)),
            Verdict::DenyTarget
        );
    }
}
