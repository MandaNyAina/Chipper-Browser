//! Pure popup policy (no CEF types): may a page's `window.open` / `target=_blank` open a
//! tab? Time is injected (`Instant`) so the rate limits are unit-tested exactly.
//!
//! Rules, in order:
//! 1. the target must pass `chipper_core::popups::decide_open` (http(s) or `about:blank`,
//!    not blocklisted), else [`Verdict::DenyTarget`] (silent);
//! 2. no user gesture -> [`Verdict::DenyNoGesture`];
//! 3. at most [`MAX_OPENS`] popup tabs per source browser per [`OPEN_WINDOW`], else
//!    [`Verdict::DenyRateLimited`].
//!
//! Denials of kind 2 and 3 ask for at most one notice per source browser per
//! [`NOTICE_INTERVAL`] (`notify: true`).

use chipper_core::popups::{OpenDecision, decide_open};
use std::collections::{HashMap, VecDeque};
use std::time::{Duration, Instant};

pub const MAX_OPENS: usize = 5;
pub const OPEN_WINDOW: Duration = Duration::from_secs(10);
pub const NOTICE_INTERVAL: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    Allow,
    DenyTarget,
    DenyNoGesture { notify: bool },
    DenyRateLimited { notify: bool },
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
        now: Instant,
    ) -> Verdict {
        if decide_open(target_url, blocklist) == OpenDecision::Deny {
            return Verdict::DenyTarget;
        }
        let s = self.sources.entry(source).or_default();
        if !user_gesture {
            return Verdict::DenyNoGesture {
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

    #[test]
    fn no_gesture_is_denied_with_one_notice_per_5s() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        assert_eq!(
            p.decide(1, false, URL, &[], t0),
            Verdict::DenyNoGesture { notify: true }
        );
        assert_eq!(
            p.decide(1, false, URL, &[], ms(t0, 1)),
            Verdict::DenyNoGesture { notify: false }
        );
        assert_eq!(
            p.decide(1, false, URL, &[], ms(t0, 4999)),
            Verdict::DenyNoGesture { notify: false }
        );
        assert_eq!(
            p.decide(1, false, URL, &[], ms(t0, 5000)),
            Verdict::DenyNoGesture { notify: true }
        );
    }

    #[test]
    fn gesture_allows_five_then_denies_sixth_within_10s() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        for i in 0..5 {
            assert_eq!(
                p.decide(1, true, URL, &[], ms(t0, i * 100)),
                Verdict::Allow,
                "open #{i}"
            );
        }
        assert_eq!(
            p.decide(1, true, URL, &[], ms(t0, 600)),
            Verdict::DenyRateLimited { notify: true }
        );
        assert_eq!(
            p.decide(1, true, URL, &[], ms(t0, 700)),
            Verdict::DenyRateLimited { notify: false }
        );
        assert_eq!(
            p.decide(1, true, URL, &[], ms(t0, 5599)),
            Verdict::DenyRateLimited { notify: false }
        );
        // 9999 ms after the first open: still 5 in the window; >= 5 s since the last
        // notice (600 ms), so one more notice.
        assert_eq!(
            p.decide(1, true, URL, &[], ms(t0, 9999)),
            Verdict::DenyRateLimited { notify: true }
        );
    }

    #[test]
    fn allowed_again_after_the_window_passes() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        for i in 0..5 {
            assert_eq!(p.decide(1, true, URL, &[], ms(t0, i * 100)), Verdict::Allow);
        }
        assert!(matches!(
            p.decide(1, true, URL, &[], ms(t0, 500)),
            Verdict::DenyRateLimited { .. }
        ));
        // The first open (t0) leaves the window at t0+10s: exactly one slot frees up.
        assert_eq!(p.decide(1, true, URL, &[], ms(t0, 10_000)), Verdict::Allow);
        assert!(matches!(
            p.decide(1, true, URL, &[], ms(t0, 10_001)),
            Verdict::DenyRateLimited { .. }
        ));
        // All five initial opens expired by t0+10.4s; only the t0+10s one remains.
        for i in 0..4 {
            assert_eq!(
                p.decide(1, true, URL, &[], ms(t0, 10_400 + i)),
                Verdict::Allow
            );
        }
        assert!(matches!(
            p.decide(1, true, URL, &[], ms(t0, 10_500)),
            Verdict::DenyRateLimited { .. }
        ));
    }

    #[test]
    fn counters_are_per_source_browser() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        for _ in 0..5 {
            assert_eq!(p.decide(1, true, URL, &[], t0), Verdict::Allow);
        }
        assert!(matches!(
            p.decide(1, true, URL, &[], t0),
            Verdict::DenyRateLimited { .. }
        ));
        for _ in 0..5 {
            assert_eq!(p.decide(2, true, URL, &[], t0), Verdict::Allow);
        }
        assert_eq!(
            p.decide(2, false, URL, &[], t0),
            Verdict::DenyNoGesture { notify: true }
        );
        assert_eq!(
            p.decide(3, false, URL, &[], t0),
            Verdict::DenyNoGesture { notify: true }
        );
        p.forget(1);
        assert_eq!(p.decide(1, true, URL, &[], t0), Verdict::Allow);
    }

    #[test]
    fn target_must_pass_decide_open() {
        let mut p = PopupPolicy::new();
        let t0 = Instant::now();
        let list = vec!["blocked.test".to_string()];
        for bad in [
            "",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,x",
            "chrome://settings",
            "chipper://ui/index.html",
            "/relative",
        ] {
            assert_eq!(
                p.decide(1, true, bad, &[], t0),
                Verdict::DenyTarget,
                "{bad:?}"
            );
        }
        assert_eq!(
            p.decide(1, true, "https://sub.blocked.test/x", &list, t0),
            Verdict::DenyTarget
        );
        // Denied targets do not consume the rate budget.
        for _ in 0..5 {
            assert_eq!(p.decide(1, true, "about:blank", &list, t0), Verdict::Allow);
        }
    }
}
