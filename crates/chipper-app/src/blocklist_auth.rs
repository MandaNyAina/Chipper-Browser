//! Who may show `chipper://blocklist` and use its bridge ops.
//!
//! Pure module (browser ids are plain `i32`, time is a millisecond count passed in), plus
//! one process-wide instance ([`auth`]) read by the UI thread (navigations, bridge) and
//! the IO thread (sub-resources).
//!
//! Rules:
//! - Authorization is by **browser identity**: the one tab browser the toolbar's
//!   `blocklist.open` op (or the typed address `chipper://blocklist`) registered. At most
//!   one tab is registered; registering another replaces it. A URL alone never
//!   authorizes anything.
//! - The registered tab may navigate to the blocklist page only through a one-shot
//!   allowance ([`BlocklistAuth::arm`]) set by our own code (open, and reload / back /
//!   forward from the toolbar **when their target is the blocklist page**). It is used up
//!   by that browser's next main-frame navigation whatever its URL, and it can never
//!   outlive the navigation it was armed for: any load start / load end / address change
//!   of that browser clears it ([`BlocklistAuth::on_navigation_event`]), and it expires
//!   after [`ARM_TTL_MS`]. So a page can never use a leftover allowance (e.g. after a
//!   Back that only changed the fragment, or a reload cancelled by `beforeunload`).
//!   Every other navigation of any tab to `chipper://` stays cancelled.
//! - A message is accepted only from the registered browser's main frame while that frame
//!   shows exactly the blocklist page ([`BlocklistAuth::is_authorized`]): a page that
//!   navigated away has lost the bridge.

use std::sync::{Mutex, OnceLock};
use std::time::Instant;

/// The blocklist page URL as Chromium reports it (standard scheme: empty path is `/`).
pub const BLOCKLIST_URL: &str = "chipper://blocklist/";
/// Host of the blocklist page and of its files.
pub const BLOCKLIST_HOST: &str = "blocklist";
/// Prefix of the blocklist page's own files.
const BLOCKLIST_PREFIX: &str = "chipper://blocklist/";
/// Lifetime of an unused allowance.
pub const ARM_TTL_MS: u64 = 5_000;

/// True for exactly the blocklist page: `chipper://blocklist` or `chipper://blocklist/`
/// (no path, query or fragment; case-sensitive, as Chromium canonicalizes it).
pub fn is_blocklist_url(url: &str) -> bool {
    url == BLOCKLIST_URL || url == "chipper://blocklist"
}

/// The URL of the history entry `delta` steps from the current one (`-1` back, `+1`
/// forward). `entries`: (url, is_current) in history order.
pub fn history_target(entries: &[(String, bool)], delta: i32) -> Option<&str> {
    let cur = entries.iter().position(|e| e.1)?;
    let i = cur.checked_add_signed(isize::try_from(delta).ok()?)?;
    entries.get(i).map(|e| e.0.as_str())
}

/// Registration state (see the module doc).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct BlocklistAuth {
    tab: Option<i32>,
    /// (browser, armed at ms).
    armed: Option<(i32, u64)>,
    /// The registered tab's last main-frame navigation was the approved page load and it
    /// has not moved elsewhere since.
    showing: bool,
    /// Browsers whose blocklist page was replaced by another registration.
    replaced: Vec<i32>,
}

impl BlocklistAuth {
    pub const fn new() -> Self {
        Self {
            tab: None,
            armed: None,
            showing: false,
            replaced: Vec::new(),
        }
    }

    /// Makes `browser_id` the blocklist tab (replacing any other) and allows its next
    /// main-frame navigation to the blocklist page.
    pub fn register_blocklist_tab(&mut self, browser_id: i32, now: u64) {
        if let Some(old) = self.tab.filter(|&t| t != browser_id) {
            self.showing = false;
            if !self.replaced.contains(&old) {
                self.replaced.push(old);
            }
        }
        self.replaced.retain(|&b| b != browser_id);
        self.tab = Some(browser_id);
        self.armed = Some((browser_id, now));
    }

    /// The registered tab's browser id.
    pub fn blocklist_tab(&self) -> Option<i32> {
        self.tab
    }

    /// True if `browser_id` showed the blocklist page until another tab took it over.
    pub fn was_replaced(&self, browser_id: i32) -> bool {
        self.replaced.contains(&browser_id)
    }

    /// Allows the registered tab's next main-frame navigation, started by the toolbar,
    /// whose target is `target_url` (the reload URL, or the back / forward history
    /// entry). Refused (false, nothing armed) unless `browser_id` is the registered tab
    /// and the target is exactly the blocklist page.
    pub fn arm(&mut self, browser_id: i32, target_url: &str, now: u64) -> bool {
        if self.tab != Some(browser_id) || !is_blocklist_url(target_url) {
            return false;
        }
        self.armed = Some((browser_id, now));
        true
    }

    fn armed_for(&self, browser_id: i32, now: u64) -> bool {
        self.armed
            .is_some_and(|(b, at)| b == browser_id && now.saturating_sub(at) <= ARM_TTL_MS)
    }

    /// A load start / load end / address change of `browser_id`'s main frame, now at
    /// `url`: whatever it armed for has happened (or never will); clears its allowance.
    /// Events of a new tab's initial about:blank are ignored: they can arrive after our
    /// own blocklist navigation was armed (or even approved).
    pub fn on_navigation_event(&mut self, browser_id: i32, url: &str) {
        if url == "about:blank" {
            return;
        }
        if self.armed.is_some_and(|(b, _)| b == browser_id) {
            self.armed = None;
        }
    }

    /// The main frame of `browser_id` now shows `url` (address change): the registered
    /// tab on anything but the blocklist page no longer gets its files.
    /// (about:blank is ignored here, see `on_navigation_event`; a navigation to it goes
    /// through [`allow_navigation`](Self::allow_navigation), which stops the files.)
    pub fn on_address_change(&mut self, browser_id: i32, url: &str) {
        if url == "about:blank" {
            return;
        }
        self.on_navigation_event(browser_id, url);
        if self.tab == Some(browser_id) && !is_blocklist_url(url) {
            self.showing = false;
        }
    }

    /// Decides a tab navigation to a `chipper:` URL. Allowed only for the registered tab's
    /// main frame, not a redirect, to exactly the blocklist page, with a live allowance.
    /// Any main-frame navigation of the armed browser consumes the allowance (except the
    /// about:blank of a new tab), and records whether the registered tab is now loading
    /// the page (its files are served only then, see
    /// [`allow_subresource`](Self::allow_subresource)).
    pub fn allow_navigation(
        &mut self,
        browser_id: i32,
        url: &str,
        main: bool,
        redirect: bool,
        now: u64,
    ) -> bool {
        if !main {
            return false;
        }
        if url == "about:blank" {
            // Neither uses up nor gets the allowance; but the page is gone.
            if self.tab == Some(browser_id) {
                self.showing = false;
            }
            return false;
        }
        let ok = if self.armed.is_some_and(|(b, _)| b == browser_id) {
            let live = self.armed_for(browser_id, now);
            self.armed = None;
            live && self.tab == Some(browser_id) && !redirect && is_blocklist_url(url)
        } else {
            false
        };
        if self.tab == Some(browser_id) {
            self.showing = ok;
        }
        ok
    }

    /// The bridge gate for the blocklist page: the registered browser, its main frame
    /// showing exactly the blocklist page.
    pub fn is_authorized(&self, browser_id: i32, main_frame: bool, url: &str) -> bool {
        main_frame && self.tab == Some(browser_id) && is_blocklist_url(url)
    }

    /// A `chipper://` sub-resource request of a tab: allowed only for the blocklist page's
    /// own files (`chipper://blocklist/...`), requested by the registered browser whose last
    /// main-frame navigation was the approved page load. (The frame's URL cannot be used:
    /// on the IO thread it still reports the previous page while the new one loads.)
    pub fn allow_subresource(&self, browser_id: i32, url: &str) -> bool {
        self.tab == Some(browser_id) && self.showing && url.starts_with(BLOCKLIST_PREFIX)
    }

    /// The main-frame request of the blocklist page itself (on the IO thread, after
    /// [`allow_navigation`](Self::allow_navigation) let the navigation start): only for the
    /// registered browser, exactly the page URL, that navigation approved.
    pub fn allow_page_request(&self, browser_id: i32, url: &str) -> bool {
        self.tab == Some(browser_id) && self.showing && is_blocklist_url(url)
    }

    /// The browser closed: forget it.
    pub fn forget(&mut self, browser_id: i32) {
        if self.tab == Some(browser_id) {
            self.tab = None;
            self.showing = false;
        }
        if self.armed.is_some_and(|(b, _)| b == browser_id) {
            self.armed = None;
        }
        self.replaced.retain(|&b| b != browser_id);
    }
}

static AUTH: Mutex<BlocklistAuth> = Mutex::new(BlocklistAuth::new());

/// Runs `f` with the process-wide registration (any browser-process thread).
pub fn auth<R>(f: impl FnOnce(&mut BlocklistAuth) -> R) -> R {
    f(&mut AUTH.lock().unwrap_or_else(|e| e.into_inner()))
}

/// Milliseconds on a monotonic clock, for the allowance lifetime.
pub fn now_ms() -> u64 {
    static START: OnceLock<Instant> = OnceLock::new();
    u64::try_from(START.get_or_init(Instant::now).elapsed().as_millis()).unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    const JS: &str = "chipper://blocklist/js/blocklist.js";

    fn registered(id: i32) -> BlocklistAuth {
        let mut a = BlocklistAuth::new();
        a.register_blocklist_tab(id, 0);
        a
    }

    #[test]
    fn blocklist_url_is_exact() {
        assert!(is_blocklist_url("chipper://blocklist"));
        assert!(is_blocklist_url("chipper://blocklist/"));
        for u in [
            "chipper://blocklist/?x=1",
            "chipper://blocklist/#a",
            "chipper://blocklist?x",
            "chipper://blocklist/index.html",
            "chipper://blocklist//",
            "chipper://blocklist.evil/",
            "chipper://BLOCKLIST/",
            "CHIPPER://blocklist/",
            "chipper://ui/index.html",
            "https://blocklist/",
            "http://evil.example/chipper://blocklist/",
            " chipper://blocklist/",
            "",
        ] {
            assert!(!is_blocklist_url(u), "{u}");
        }
    }

    #[test]
    fn nothing_is_authorized_before_registration() {
        let mut a = BlocklistAuth::new();
        assert_eq!(a.blocklist_tab(), None);
        assert!(!a.is_authorized(7, true, BLOCKLIST_URL));
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false, 0));
        assert!(!a.arm(7, BLOCKLIST_URL, 0));
        assert!(!a.allow_subresource(7, JS));
    }

    #[test]
    fn registered_tab_is_authorized_only_on_the_exact_page() {
        let a = registered(7);
        assert_eq!(a.blocklist_tab(), Some(7));
        assert!(a.is_authorized(7, true, "chipper://blocklist/"));
        assert!(a.is_authorized(7, true, "chipper://blocklist"));
        assert!(!a.is_authorized(7, false, BLOCKLIST_URL));
        assert!(!a.is_authorized(7, true, "https://evil.example/"));
        assert!(!a.is_authorized(7, true, "chipper://blocklist/?x"));
        assert!(!a.is_authorized(7, true, "chipper://ui/index.html"));
        assert!(!a.is_authorized(8, true, BLOCKLIST_URL));
        assert!(!a.is_authorized(-1, true, BLOCKLIST_URL));
    }

    #[test]
    fn armed_then_consumed() {
        let mut a = registered(7);
        // Sub-frame, other browser: refused, the allowance stays.
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, false, false, 1));
        assert!(!a.allow_navigation(8, BLOCKLIST_URL, true, false, 1));
        // The armed main-frame navigation is allowed once.
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false, 2));
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false, 3));
        // Re-armed for a reload of the page: allowed once more.
        assert!(a.arm(7, BLOCKLIST_URL, 10));
        assert!(a.allow_navigation(7, "chipper://blocklist", true, false, 11));
        assert!(!a.allow_navigation(7, "chipper://blocklist", true, false, 12));
    }

    #[test]
    fn any_main_frame_navigation_consumes_the_allowance() {
        let mut a = registered(7);
        assert!(!a.allow_navigation(7, "chipper://ui/index.html", true, false, 1));
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false, 2));
        assert!(a.arm(7, BLOCKLIST_URL, 3));
        assert!(
            !a.allow_navigation(7, BLOCKLIST_URL, true, true, 4),
            "redirect"
        );
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false, 5));
    }

    #[test]
    fn arming_for_a_non_blocklist_target_is_refused() {
        let mut a = registered(7);
        a.on_navigation_event(7, "https://evil.example/");
        for target in [
            "https://evil.example/",
            "https://evil.example/#a",
            "about:blank",
            "chipper://blocklist/#x",
            "chipper://ui/index.html",
            "",
        ] {
            assert!(!a.arm(7, target, 1), "{target}");
            assert!(
                !a.allow_navigation(7, BLOCKLIST_URL, true, false, 2),
                "{target}"
            );
        }
        assert!(!a.arm(8, BLOCKLIST_URL, 1), "not the registered tab");
    }

    #[test]
    fn armed_then_another_navigation_event_clears_it() {
        // The evil.com hash scenario: the Back the toolbar armed for never reaches
        // on_before_browse (same-document), but it changes the address / starts a load.
        for clear in [0, 1] {
            let mut a = registered(7);
            assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false, 0));
            assert!(a.arm(7, BLOCKLIST_URL, 100));
            if clear == 0 {
                a.on_navigation_event(7, "https://evil.example/#a");
            } else {
                a.on_address_change(7, "https://evil.example/");
            }
            assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false, 200));
        }
        // Another browser's events leave it alone.
        let mut a = registered(7);
        a.on_navigation_event(8, "https://x.example/");
        a.on_address_change(8, "https://x.example/");
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false, 1));
    }

    #[test]
    fn the_new_tabs_about_blank_events_are_ignored() {
        // Measured: a new tab's about:blank load end / address change can arrive after the
        // blocklist navigation was armed, or already approved.
        let mut a = registered(7);
        a.on_navigation_event(7, "about:blank");
        a.on_address_change(7, "about:blank");
        assert!(
            a.allow_navigation(7, BLOCKLIST_URL, true, false, 1),
            "still armed"
        );
        a.on_navigation_event(7, "about:blank");
        a.on_address_change(7, "about:blank");
        assert!(a.allow_subresource(7, JS), "still showing");
    }

    #[test]
    fn allowance_expires() {
        let mut a = registered(7);
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false, ARM_TTL_MS + 1));
        assert!(a.arm(7, BLOCKLIST_URL, 1_000));
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false, 1_000 + ARM_TTL_MS));
        assert!(a.arm(7, BLOCKLIST_URL, 1_000));
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false, 1_001 + ARM_TTL_MS));
        // The expired allowance was used up: still refused within a new window.
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false, 1_002 + ARM_TTL_MS));
    }

    #[test]
    fn history_target_picks_the_neighbour_entry() {
        let e = |v: &[(&str, bool)]| {
            v.iter()
                .map(|(u, c)| (u.to_string(), *c))
                .collect::<Vec<_>>()
        };
        let h = e(&[
            (BLOCKLIST_URL, false),
            ("https://evil.example/", false),
            ("https://evil.example/#a", true),
        ]);
        assert_eq!(history_target(&h, -1), Some("https://evil.example/"));
        assert_eq!(history_target(&h, 1), None);
        let h = e(&[(BLOCKLIST_URL, false), ("https://evil.example/", true)]);
        assert_eq!(history_target(&h, -1), Some(BLOCKLIST_URL));
        assert_eq!(history_target(&h, -2), None);
        let h = e(&[("https://a.example/", true), (BLOCKLIST_URL, false)]);
        assert_eq!(history_target(&h, 1), Some(BLOCKLIST_URL));
        assert_eq!(
            history_target(&e(&[("a", false)]), -1),
            None,
            "no current entry"
        );
        assert_eq!(history_target(&[], 1), None);
    }

    #[test]
    fn registering_another_tab_replaces_the_first() {
        let mut a = registered(7);
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false, 1));
        assert!(!a.was_replaced(7));
        a.register_blocklist_tab(9, 2);
        assert_eq!(a.blocklist_tab(), Some(9));
        assert!(a.was_replaced(7));
        assert!(!a.was_replaced(9));
        assert!(!a.is_authorized(7, true, BLOCKLIST_URL));
        assert!(a.is_authorized(9, true, BLOCKLIST_URL));
        assert!(!a.arm(7, BLOCKLIST_URL, 3));
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false, 3));
        assert!(a.allow_navigation(9, BLOCKLIST_URL, true, false, 3));
        // 7 registered again: no longer "replaced"; closing forgets it.
        a.register_blocklist_tab(7, 4);
        assert!(!a.was_replaced(7));
        assert!(a.was_replaced(9));
        a.forget(9);
        assert!(!a.was_replaced(9));
    }

    #[test]
    fn subresources_only_for_the_page_files_of_the_registered_tab() {
        let mut a = registered(7);
        assert!(!a.allow_subresource(7, JS), "not approved yet");
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false, 1));
        assert!(a.allow_subresource(7, JS));
        assert!(a.allow_subresource(7, "chipper://blocklist/fonts/DMMono-Regular.woff2"));
        assert!(!a.allow_subresource(8, JS), "other browser");
        assert!(
            !a.allow_subresource(7, "chipper://ui/js/app.js"),
            "toolbar files"
        );
        assert!(!a.allow_subresource(7, "chipper://blocklistx/a.js"));
        assert!(!a.allow_subresource(7, "https://blocklist/a.js"));
    }

    #[test]
    fn subresources_follow_the_page_being_shown() {
        let mut a = registered(7);
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false, 1));
        assert!(a.allow_subresource(7, JS));
        // The page navigates elsewhere (not armed): its files are refused from then on.
        assert!(!a.allow_navigation(7, "https://evil.example/", true, false, 2));
        assert!(!a.allow_subresource(7, JS), "navigated away");
        // A sub-frame navigation does not change what the tab shows.
        assert!(a.arm(7, BLOCKLIST_URL, 3));
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false, 4));
        assert!(!a.allow_navigation(7, "https://frame.example/", false, false, 5));
        assert!(a.allow_subresource(7, JS));
        // Another tab registered: the first one's page files are refused.
        a.register_blocklist_tab(9, 6);
        assert!(!a.allow_subresource(7, JS));
        assert!(!a.allow_subresource(9, JS), "9 not showing the page yet");
        assert!(a.allow_navigation(9, BLOCKLIST_URL, true, false, 7));
        a.forget(9);
        assert!(!a.allow_subresource(9, JS));
    }

    #[test]
    fn leaving_for_about_blank_or_another_address_stops_the_files() {
        let mut a = registered(7);
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false, 1));
        assert!(!a.allow_navigation(7, "about:blank", true, false, 2));
        assert!(!a.allow_subresource(7, JS), "about:blank");
        assert!(a.arm(7, BLOCKLIST_URL, 3));
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false, 4));
        a.on_address_change(7, BLOCKLIST_URL);
        assert!(a.allow_subresource(7, JS), "still on the page");
        a.on_address_change(7, "https://evil.example/#a");
        assert!(!a.allow_subresource(7, JS), "address changed away");
        assert!(!a.allow_page_request(7, BLOCKLIST_URL));
    }

    #[test]
    fn about_blank_does_not_use_up_the_allowance() {
        let mut a = registered(7);
        assert!(!a.allow_navigation(7, "about:blank", true, false, 1));
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false, 2));
    }

    #[test]
    fn page_request_only_for_the_registered_browser() {
        let mut a = BlocklistAuth::new();
        assert!(!a.allow_page_request(7, BLOCKLIST_URL));
        a.register_blocklist_tab(7, 0);
        assert!(!a.allow_page_request(7, BLOCKLIST_URL), "not approved yet");
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false, 1));
        assert!(a.allow_page_request(7, BLOCKLIST_URL));
        assert!(a.allow_page_request(7, "chipper://blocklist"));
        assert!(!a.allow_page_request(8, BLOCKLIST_URL));
        assert!(!a.allow_page_request(7, JS));
        assert!(!a.allow_page_request(7, "chipper://ui/index.html"));
        assert!(!a.allow_navigation(7, "https://a.example/", true, false, 2));
        assert!(!a.allow_page_request(7, BLOCKLIST_URL));
    }

    #[test]
    fn forget_clears_the_registration() {
        let mut a = registered(7);
        a.forget(8);
        assert_eq!(a.blocklist_tab(), Some(7));
        a.forget(7);
        assert_eq!(a.blocklist_tab(), None);
        assert!(!a.is_authorized(7, true, BLOCKLIST_URL));
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false, 1));
        assert!(!a.arm(7, BLOCKLIST_URL, 1));
    }
}
