//! Pure popup policy (no CEF types): may a page's `window.open` / `target=_blank` open a
//! tab? Time is injected (`Instant`, for the notice interval) and so is the count of real
//! user input events, so the rules are unit-tested exactly.
//!
//! Rules, in order:
//! 1. the target must pass `chipper_core::popups::decide_open` (http(s) only, not on the
//!    user's blocklist; a blank target is refused), else [`Verdict::DenyTarget`] (silent);
//! 2. the target must not be an ad for the ad engine's popup rules (`$popup`, `$document`:
//!    `AdEngine::check_popup`, computed by the caller as `ad_blocked`), else
//!    [`Verdict::DenyAd`] (silent);
//! 3. no user gesture -> [`Verdict::DenyNoGesture`];
//! 4. one popup per real input event. Chromium keeps a click's transient activation alive
//!    for about 5 s (we cancel the native popup, so nothing consumes it), so every
//!    `window.open` of that click handler, immediate or delayed by a timer, reports
//!    `user_gesture`. The caller passes `input`, the number of real mouse-downs and
//!    key-downs the application has received (`crate::input`; a page cannot raise it). A
//!    source gets at most one popup per value of `input`: the second one is
//!    [`Verdict::DenyOneAtATime`]. A user who clicks (or Cmd-clicks, or middle-clicks)
//!    three links in a second makes three inputs and so gets three tabs.
//!
//! Denials of kind 3 and 4 ask for at most one notice per source browser per
//! [`NOTICE_INTERVAL`] (`notify: true`). A denied popup never uses up the allowance.

use chipper_core::popups::{OpenDecision, decide_open};
use std::collections::HashMap;
use std::time::{Duration, Instant};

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
    /// This real input event already opened a popup of this source.
    DenyOneAtATime {
        notify: bool,
    },
}

#[derive(Default)]
struct Source {
    /// The `input` value of the last allowed popup.
    last_input: Option<u64>,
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

    #[allow(clippy::too_many_arguments)]
    pub fn decide(
        &mut self,
        source: i32,
        user_gesture: bool,
        target_url: &str,
        blocklist: &[String],
        ad_blocked: bool,
        input: u64,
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
        if s.last_input == Some(input) {
            return Verdict::DenyOneAtATime {
                notify: s.notify(now),
            };
        }
        s.last_input = Some(input);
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

    /// `decide` with no ad hit, at real-input count `input`.
    fn d(
        p: &mut PopupPolicy,
        src: i32,
        gesture: bool,
        url: &str,
        list: &[String],
        input: u64,
        t: Instant,
    ) -> Verdict {
        p.decide(src, gesture, url, list, false, input, t)
    }

    #[test]
    fn no_gesture_is_denied_with_one_notice_per_5s() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        assert_eq!(
            d(&mut p, 1, false, URL, &[], 1, t0),
            Verdict::DenyNoGesture { notify: true }
        );
        assert_eq!(
            d(&mut p, 1, false, URL, &[], 1, ms(t0, 1)),
            Verdict::DenyNoGesture { notify: false }
        );
        assert_eq!(
            d(&mut p, 1, false, URL, &[], 1, ms(t0, 4999)),
            Verdict::DenyNoGesture { notify: false }
        );
        assert_eq!(
            d(&mut p, 1, false, URL, &[], 1, ms(t0, 5000)),
            Verdict::DenyNoGesture { notify: true }
        );
    }

    #[test]
    fn one_click_opens_one_tab_however_late_the_calls_come() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        assert_eq!(d(&mut p, 1, true, URL, &[], 7, t0), Verdict::Allow);
        // The same click's handler opens again at once, at 2.1 s and at 4.2 s (a timer
        // inside the 5 s activation): all refused, whatever the elapsed time.
        for at in [3, 2100, 4200, 4900, 60_000] {
            assert!(
                matches!(
                    d(&mut p, 1, true, URL, &[], 7, ms(t0, at)),
                    Verdict::DenyOneAtATime { .. }
                ),
                "at {at} ms"
            );
        }
        // The next real click is a new input.
        assert_eq!(
            d(&mut p, 1, true, URL, &[], 8, ms(t0, 4300)),
            Verdict::Allow
        );
    }

    #[test]
    fn separate_clicks_each_open_a_tab_however_fast() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        // Cmd-clicking ten results within a second: ten inputs, ten tabs, no notice.
        for i in 0..10u64 {
            assert_eq!(
                d(&mut p, 1, true, URL, &[], 100 + i, ms(t0, i * 90)),
                Verdict::Allow,
                "click #{i}"
            );
        }
    }

    #[test]
    fn one_at_a_time_notice_is_rate_limited() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        assert_eq!(d(&mut p, 1, true, URL, &[], 1, t0), Verdict::Allow);
        assert_eq!(
            d(&mut p, 1, true, URL, &[], 1, ms(t0, 1)),
            Verdict::DenyOneAtATime { notify: true }
        );
        assert_eq!(
            d(&mut p, 1, true, URL, &[], 1, ms(t0, 2)),
            Verdict::DenyOneAtATime { notify: false }
        );
    }

    #[test]
    fn counters_are_per_source_browser() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        assert_eq!(d(&mut p, 1, true, URL, &[], 1, t0), Verdict::Allow);
        assert!(matches!(
            d(&mut p, 1, true, URL, &[], 1, t0),
            Verdict::DenyOneAtATime { .. }
        ));
        assert_eq!(d(&mut p, 2, true, URL, &[], 1, t0), Verdict::Allow);
        assert_eq!(
            d(&mut p, 2, false, URL, &[], 1, t0),
            Verdict::DenyNoGesture { notify: true }
        );
        assert_eq!(
            d(&mut p, 3, false, URL, &[], 1, t0),
            Verdict::DenyNoGesture { notify: true }
        );
        p.forget(1);
        assert_eq!(d(&mut p, 1, true, URL, &[], 1, t0), Verdict::Allow);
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
                d(&mut p, 1, true, bad, &[], 1, t0),
                Verdict::DenyTarget,
                "{bad:?}"
            );
        }
        assert_eq!(
            d(&mut p, 1, true, "https://sub.blocked.test/x", &list, 1, t0),
            Verdict::DenyTarget
        );
        // Denied targets do not use up the click: the next real popup is allowed at once.
        assert_eq!(d(&mut p, 1, true, URL, &list, 1, t0), Verdict::Allow);
    }

    #[test]
    fn an_ad_target_is_denied_silently_and_costs_nothing() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        assert_eq!(
            p.decide(1, true, "https://omg10.com/x", &[], true, 1, t0),
            Verdict::DenyAd
        );
        // Even without a gesture the verdict is the silent ad denial (no notice).
        assert_eq!(
            p.decide(1, false, "https://omg10.com/x", &[], true, 1, t0),
            Verdict::DenyAd
        );
        // The next, clean popup of the same click still opens.
        assert_eq!(
            p.decide(1, true, URL, &[], false, 1, ms(t0, 1)),
            Verdict::Allow
        );
        // The user's list is checked first.
        let list = vec!["omg10.com".to_string()];
        assert_eq!(
            p.decide(1, true, "https://omg10.com/x", &list, true, 2, ms(t0, 2)),
            Verdict::DenyTarget
        );
    }
}
