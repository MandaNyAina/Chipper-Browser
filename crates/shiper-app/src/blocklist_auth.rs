//! Who may show `shiper://blocklist` and use its bridge ops.
//!
//! Pure module (browser ids are plain `i32`), plus one process-wide instance ([`auth`])
//! read by the UI thread (navigations, bridge) and the IO thread (sub-resources).
//!
//! Rules:
//! - Authorization is by **browser identity**: the one tab browser the toolbar's
//!   `blocklist.open` op (or the typed address `shiper://blocklist`) registered. At most
//!   one tab is registered; registering another replaces it. A URL alone never
//!   authorizes anything.
//! - The registered tab may navigate to the blocklist page only through a one-shot
//!   allowance ([`BlocklistAuth::arm`]) set by our own code (open, reload, back/forward
//!   from the toolbar). The next main-frame navigation of that browser consumes it,
//!   whatever its URL, so a page can never use a leftover allowance. Every other
//!   navigation of any tab to `shiper://` stays cancelled.
//! - A message is accepted only from the registered browser's main frame while that frame
//!   shows exactly the blocklist page ([`BlocklistAuth::is_authorized`]): a page that
//!   navigated away has lost the bridge.

use std::sync::Mutex;

/// The blocklist page URL as Chromium reports it (standard scheme: empty path is `/`).
pub const BLOCKLIST_URL: &str = "shiper://blocklist/";
/// Host of the blocklist page and of its files.
pub const BLOCKLIST_HOST: &str = "blocklist";
/// Prefix of the blocklist page's own files.
const BLOCKLIST_PREFIX: &str = "shiper://blocklist/";

/// True for exactly the blocklist page: `shiper://blocklist` or `shiper://blocklist/`
/// (no path, query or fragment; case-sensitive, as Chromium canonicalizes it).
pub fn is_blocklist_url(url: &str) -> bool {
    url == BLOCKLIST_URL || url == "shiper://blocklist"
}

/// Registration state (see the module doc).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct BlocklistAuth {
    tab: Option<i32>,
    armed: Option<i32>,
    /// The registered tab's last main-frame navigation was the approved page load.
    showing: bool,
}

impl BlocklistAuth {
    pub fn new() -> Self {
        Self::default()
    }

    /// Makes `browser_id` the blocklist tab (replacing any other) and allows its next
    /// main-frame navigation to the blocklist page.
    pub fn register_blocklist_tab(&mut self, browser_id: i32) {
        if self.tab != Some(browser_id) {
            self.showing = false;
        }
        self.tab = Some(browser_id);
        self.armed = Some(browser_id);
    }

    /// The registered tab's browser id.
    pub fn blocklist_tab(&self) -> Option<i32> {
        self.tab
    }

    /// Allows the registered tab's next main-frame navigation to the blocklist page
    /// (open, reload, back/forward started by the toolbar). False if `browser_id` is not
    /// the registered tab.
    pub fn arm(&mut self, browser_id: i32) -> bool {
        if self.tab != Some(browser_id) {
            return false;
        }
        self.armed = Some(browser_id);
        true
    }

    /// Decides a tab navigation to a `shiper:` URL. Allowed only for the registered tab's
    /// main frame, not a redirect, to exactly the blocklist page, with an armed allowance.
    /// Any main-frame navigation of the armed browser consumes the allowance.
    /// Also records whether the registered tab is now loading the page (its files are
    /// served only then, see [`allow_subresource`](Self::allow_subresource)).
    pub fn allow_navigation(
        &mut self,
        browser_id: i32,
        url: &str,
        main: bool,
        redirect: bool,
    ) -> bool {
        // about:blank (a new tab's first page) neither uses up nor gets the allowance.
        if !main || url == "about:blank" {
            return false;
        }
        let ok = if self.armed == Some(browser_id) {
            self.armed = None;
            self.tab == Some(browser_id) && !redirect && is_blocklist_url(url)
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

    /// A `shiper://` sub-resource request of a tab: allowed only for the blocklist page's
    /// own files (`shiper://blocklist/...`), requested by the registered browser whose last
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
        if self.armed == Some(browser_id) {
            self.armed = None;
        }
    }
}

static AUTH: Mutex<BlocklistAuth> = Mutex::new(BlocklistAuth {
    tab: None,
    armed: None,
    showing: false,
});

/// Runs `f` with the process-wide registration (any browser-process thread).
pub fn auth<R>(f: impl FnOnce(&mut BlocklistAuth) -> R) -> R {
    f(&mut AUTH.lock().unwrap_or_else(|e| e.into_inner()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocklist_url_is_exact() {
        assert!(is_blocklist_url("shiper://blocklist"));
        assert!(is_blocklist_url("shiper://blocklist/"));
        for u in [
            "shiper://blocklist/?x=1",
            "shiper://blocklist/#a",
            "shiper://blocklist?x",
            "shiper://blocklist/index.html",
            "shiper://blocklist//",
            "shiper://blocklist.evil/",
            "shiper://BLOCKLIST/",
            "SHIPER://blocklist/",
            "shiper://ui/index.html",
            "https://blocklist/",
            "http://evil.example/shiper://blocklist/",
            " shiper://blocklist/",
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
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false));
        assert!(!a.arm(7));
        assert!(!a.allow_subresource(7, "shiper://blocklist/js/blocklist.js"));
    }

    #[test]
    fn registered_tab_is_authorized_only_on_the_exact_page() {
        let mut a = BlocklistAuth::new();
        a.register_blocklist_tab(7);
        assert_eq!(a.blocklist_tab(), Some(7));
        assert!(a.is_authorized(7, true, "shiper://blocklist/"));
        assert!(a.is_authorized(7, true, "shiper://blocklist"));
        // Not the main frame, another URL, another browser: refused.
        assert!(!a.is_authorized(7, false, BLOCKLIST_URL));
        assert!(!a.is_authorized(7, true, "https://evil.example/"));
        assert!(!a.is_authorized(7, true, "shiper://blocklist/?x"));
        assert!(!a.is_authorized(7, true, "shiper://ui/index.html"));
        assert!(!a.is_authorized(8, true, BLOCKLIST_URL));
        assert!(!a.is_authorized(-1, true, BLOCKLIST_URL));
    }

    #[test]
    fn navigation_needs_the_one_shot_allowance() {
        let mut a = BlocklistAuth::new();
        a.register_blocklist_tab(7);
        // Sub-frame, redirect, other browser, other URL: refused and the allowance stays
        // (none of them is the armed browser's main-frame navigation)...
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, false, false));
        assert!(!a.allow_navigation(8, BLOCKLIST_URL, true, false));
        // ...the armed main-frame navigation is allowed once.
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false));
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false));
        // Re-armed (reload): allowed once more.
        assert!(a.arm(7));
        assert!(a.allow_navigation(7, "shiper://blocklist", true, false));
        assert!(!a.allow_navigation(7, "shiper://blocklist", true, false));
    }

    #[test]
    fn any_main_frame_navigation_consumes_the_allowance() {
        let mut a = BlocklistAuth::new();
        a.register_blocklist_tab(7);
        // A main-frame navigation elsewhere (or a redirect) uses it up...
        assert!(!a.allow_navigation(7, "shiper://ui/index.html", true, false));
        // ...so a later page-initiated one to the blocklist page is refused.
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false));
        assert!(a.arm(7));
        assert!(
            !a.allow_navigation(7, BLOCKLIST_URL, true, true),
            "redirect"
        );
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false));
    }

    #[test]
    fn registering_another_tab_replaces_the_first() {
        let mut a = BlocklistAuth::new();
        a.register_blocklist_tab(7);
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false));
        a.register_blocklist_tab(9);
        assert_eq!(a.blocklist_tab(), Some(9));
        assert!(!a.is_authorized(7, true, BLOCKLIST_URL));
        assert!(a.is_authorized(9, true, BLOCKLIST_URL));
        assert!(!a.arm(7));
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false));
        assert!(a.allow_navigation(9, BLOCKLIST_URL, true, false));
    }

    #[test]
    fn subresources_only_for_the_page_files_of_the_registered_tab() {
        let mut a = BlocklistAuth::new();
        a.register_blocklist_tab(7);
        let js = "shiper://blocklist/js/blocklist.js";
        // Registered but the page navigation not approved yet: nothing.
        assert!(!a.allow_subresource(7, js));
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false));
        assert!(a.allow_subresource(7, js));
        assert!(a.allow_subresource(7, "shiper://blocklist/fonts/DMMono-Regular.woff2"));
        assert!(!a.allow_subresource(8, js), "other browser");
        assert!(
            !a.allow_subresource(7, "shiper://ui/js/app.js"),
            "toolbar files"
        );
        assert!(!a.allow_subresource(7, "shiper://blocklistx/a.js"));
        assert!(!a.allow_subresource(7, "https://blocklist/a.js"));
    }

    #[test]
    fn subresources_follow_the_page_being_shown() {
        // Sub-resource requests arrive (IO thread) before the frame reports its new URL,
        // so the approved page navigation is what counts, until the next one.
        let mut a = BlocklistAuth::new();
        let js = "shiper://blocklist/js/blocklist.js";
        a.register_blocklist_tab(7);
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false));
        assert!(a.allow_subresource(7, js));
        // The page navigates elsewhere (not armed): its files are refused from then on.
        assert!(!a.allow_navigation(7, "https://evil.example/", true, false));
        assert!(!a.allow_subresource(7, js), "navigated away");
        // A sub-frame navigation does not change what the tab shows.
        a.arm(7);
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false));
        assert!(!a.allow_navigation(7, "https://frame.example/", false, false));
        assert!(a.allow_subresource(7, js));
        // Another tab registered: the first one's page files are refused.
        a.register_blocklist_tab(9);
        assert!(!a.allow_subresource(7, js));
        assert!(!a.allow_subresource(9, js), "9 not showing the page yet");
        // Closed: nothing.
        assert!(a.allow_navigation(9, BLOCKLIST_URL, true, false));
        a.forget(9);
        assert!(!a.allow_subresource(9, js));
    }

    #[test]
    fn about_blank_does_not_use_up_the_allowance() {
        // A new tab starts on about:blank; its first navigation must not consume the
        // allowance armed for the blocklist page that follows.
        let mut a = BlocklistAuth::new();
        a.register_blocklist_tab(7);
        assert!(!a.allow_navigation(7, "about:blank", true, false));
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false));
    }

    #[test]
    fn page_request_only_for_the_registered_browser() {
        let mut a = BlocklistAuth::new();
        assert!(!a.allow_page_request(7, BLOCKLIST_URL));
        a.register_blocklist_tab(7);
        // Only once on_before_browse approved the navigation.
        assert!(!a.allow_page_request(7, BLOCKLIST_URL));
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false));
        assert!(a.allow_page_request(7, BLOCKLIST_URL));
        assert!(a.allow_page_request(7, "shiper://blocklist"));
        assert!(!a.allow_page_request(8, BLOCKLIST_URL));
        assert!(!a.allow_page_request(7, "shiper://blocklist/js/blocklist.js"));
        assert!(!a.allow_page_request(7, "shiper://ui/index.html"));
        // Navigated elsewhere: refused again.
        assert!(!a.allow_navigation(7, "https://a.example/", true, false));
        assert!(!a.allow_page_request(7, BLOCKLIST_URL));
    }

    #[test]
    fn forget_clears_the_registration() {
        let mut a = BlocklistAuth::new();
        a.register_blocklist_tab(7);
        a.forget(8);
        assert_eq!(a.blocklist_tab(), Some(7));
        a.forget(7);
        assert_eq!(a.blocklist_tab(), None);
        assert!(!a.is_authorized(7, true, BLOCKLIST_URL));
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false));
        assert!(!a.arm(7));
    }
}
