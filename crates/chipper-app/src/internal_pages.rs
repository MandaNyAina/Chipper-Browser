//! Who may show our internal pages in a tab (`chipper://blocklist`, `chipper://home`) and
//! use their bridge ops.
//!
//! Pure module (browser ids are plain `i32`, time is a millisecond count passed in), plus
//! one process-wide instance ([`auth`]) read by the UI thread (navigations, bridge) and
//! the IO thread (sub-resources).
//!
//! Rules (the same for every [`Page`]):
//! - Authorization is by **browser identity**: a browser is *registered* for a page by our
//!   own code only. The blocklist page: the one tab the toolbar's `blocklist.open` op (or
//!   the typed address `chipper://blocklist`) registered; at most one tab holds it, and
//!   registering another replaces it. The home page: every tab the browser process opened
//!   on it (new tab) or where the user typed `chipper://home`. A URL alone never authorizes
//!   anything.
//! - A registered browser may navigate to the page only through a one-shot allowance
//!   ([`InternalPages::arm`]) set by our own code (open / new tab, and reload / back /
//!   forward from the toolbar **when their target is exactly that page**). It is used up
//!   by that browser's next main-frame navigation whatever its URL, and it can never
//!   outlive the navigation it was armed for: any load start / load end / address change
//!   of that browser clears it ([`InternalPages::on_navigation_event`]), and it expires
//!   after [`ARM_TTL_MS`]. So a page can never use a leftover allowance (e.g. after a
//!   Back that only changed the fragment, or a reload cancelled by `beforeunload`). The
//!   allowance names its page: one armed for the home page does not let a navigation to
//!   the blocklist page through, and the other way round.
//!   Every other navigation of any tab to `chipper://` stays cancelled.
//! - A message is accepted only from a registered browser's main frame while that frame
//!   shows exactly the page it is registered for ([`InternalPages::authorized_page`]): a
//!   page that navigated away has lost the bridge.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

/// The blocklist page URL as Chromium reports it (standard scheme: empty path is `/`).
pub const BLOCKLIST_URL: &str = "chipper://blocklist/";
/// Host of the blocklist page and of its files.
pub const BLOCKLIST_HOST: &str = "blocklist";
/// The home page URL as Chromium reports it.
pub const HOME_URL: &str = "chipper://home/";
/// Host of the home page and of its files.
pub const HOME_HOST: &str = "home";
/// Lifetime of an unused allowance.
pub const ARM_TTL_MS: u64 = 5_000;

/// One of our internal pages shown in a tab (the toolbar's own `chipper://ui/` is not one).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Page {
    Blocklist,
    Home,
}

impl Page {
    pub const ALL: [Page; 2] = [Page::Blocklist, Page::Home];

    /// The URL as Chromium reports it.
    pub const fn url(self) -> &'static str {
        match self {
            Page::Blocklist => BLOCKLIST_URL,
            Page::Home => HOME_URL,
        }
    }

    /// Host of the page and of its files.
    pub const fn host(self) -> &'static str {
        match self {
            Page::Blocklist => BLOCKLIST_HOST,
            Page::Home => HOME_HOST,
        }
    }

    /// The page `url` is exactly (`chipper://<host>` or `chipper://<host>/`: no path, query
    /// or fragment; case-sensitive, as Chromium canonicalizes it).
    pub fn from_url(url: &str) -> Option<Page> {
        Self::ALL
            .into_iter()
            .find(|p| url == p.url() || url == p.url().trim_end_matches('/'))
    }

    /// The page whose own files `url` is (`chipper://<host>/...`).
    pub fn from_file_url(url: &str) -> Option<Page> {
        Self::ALL.into_iter().find(|p| url.starts_with(p.url()))
    }
}

/// True for the URLs the page browsers may be given files for: anything under the host of
/// one of our internal pages (their own files need the approval of `allow_subresource` /
/// `allow_page_request`; this only selects which requests are subject to it).
pub fn is_page_url(url: &str) -> bool {
    Page::ALL
        .into_iter()
        .any(|p| url.starts_with(&format!("chipper://{}", p.host())))
}

/// True for exactly the blocklist page: `chipper://blocklist` or `chipper://blocklist/`.
pub fn is_blocklist_url(url: &str) -> bool {
    Page::from_url(url) == Some(Page::Blocklist)
}

/// True for exactly the home page: `chipper://home` or `chipper://home/`.
pub fn is_home_url(url: &str) -> bool {
    Page::from_url(url) == Some(Page::Home)
}

/// The URL of the history entry `delta` steps from the current one (`-1` back, `+1`
/// forward). `entries`: (url, is_current) in history order.
pub fn history_target(entries: &[(String, bool)], delta: i32) -> Option<&str> {
    let cur = entries.iter().position(|e| e.1)?;
    let i = cur.checked_add_signed(isize::try_from(delta).ok()?)?;
    entries.get(i).map(|e| e.0.as_str())
}

/// The URLs of the history entries on one side of the current one (`dir` < 0: before, > 0:
/// after) that are internal pages, nearest first. Chromium's Back / Forward skips entries a
/// page added without a user gesture, so the target is not always the neighbour.
pub fn history_internal_targets(entries: &[(String, bool)], dir: i32) -> Vec<&str> {
    let Some(cur) = entries.iter().position(|e| e.1) else {
        return Vec::new();
    };
    let pick = |e: &&(String, bool)| Page::from_url(&e.0).is_some();
    if dir < 0 {
        entries[..cur]
            .iter()
            .rev()
            .filter(pick)
            .map(|e| e.0.as_str())
            .collect()
    } else {
        entries[cur + 1..]
            .iter()
            .filter(pick)
            .map(|e| e.0.as_str())
            .collect()
    }
}

/// Registration state (see the module doc).
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct InternalPages {
    /// The pages each browser is registered for.
    registered: HashMap<i32, Vec<Page>>,
    /// The browser holding the blocklist page (at most one).
    blocklist_tab: Option<i32>,
    /// Per browser: (pages armed for, armed at ms). A reload or typed load arms one page; a
    /// Back / Forward arms every registered page in that direction (Chromium may skip
    /// entries, so the target is not always the neighbour).
    armed: HashMap<i32, (Vec<Page>, u64)>,
    /// The page each browser's last main-frame navigation was the approved load of, while
    /// it has not moved elsewhere since.
    showing: HashMap<i32, Page>,
    /// Browsers whose blocklist page was replaced by another registration.
    replaced: Vec<i32>,
}

impl InternalPages {
    pub fn new() -> Self {
        Self::default()
    }

    fn is_registered(&self, browser_id: i32, page: Page) -> bool {
        self.registered
            .get(&browser_id)
            .is_some_and(|v| v.contains(&page))
    }

    /// Registers `browser_id` for `page` and allows its next main-frame navigation to it.
    /// The blocklist page has a single holder: registering another browser replaces the
    /// first (which loses it, and is remembered as replaced).
    pub fn register(&mut self, page: Page, browser_id: i32, now: u64) {
        if page == Page::Blocklist {
            if let Some(old) = self.blocklist_tab.filter(|&t| t != browser_id) {
                if let Some(v) = self.registered.get_mut(&old) {
                    v.retain(|p| *p != Page::Blocklist);
                }
                if self.showing.get(&old) == Some(&Page::Blocklist) {
                    self.showing.remove(&old);
                }
                if !self.replaced.contains(&old) {
                    self.replaced.push(old);
                }
            }
            self.replaced.retain(|&b| b != browser_id);
            self.blocklist_tab = Some(browser_id);
        }
        let v = self.registered.entry(browser_id).or_default();
        if !v.contains(&page) {
            v.push(page);
        }
        self.armed.insert(browser_id, (vec![page], now));
    }

    /// The browser holding the blocklist page.
    pub fn blocklist_tab(&self) -> Option<i32> {
        self.blocklist_tab
    }

    /// True if `browser_id` showed the blocklist page until another tab took it over.
    pub fn was_replaced(&self, browser_id: i32) -> bool {
        self.replaced.contains(&browser_id)
    }

    /// Allows `browser_id`'s next main-frame navigation, started by our own code, whose
    /// target is `target_url` (the reload URL, or the back / forward history entry).
    /// Refused (false, nothing armed) unless the target is exactly one of our pages and
    /// the browser is registered for it.
    pub fn arm(&mut self, browser_id: i32, target_url: &str, now: u64) -> bool {
        let Some(page) = Page::from_url(target_url) else {
            return false;
        };
        if !self.is_registered(browser_id, page) {
            return false;
        }
        self.armed.insert(browser_id, (vec![page], now));
        true
    }

    /// Like [`arm`](Self::arm), for a toolbar Back / Forward: `candidates` are the URLs of
    /// the history entries in that direction (see [`history_internal_targets`]). Arms the
    /// registered internal pages among them, and only those; false (nothing armed) if there
    /// is none. The next navigation is still allowed only to exactly one of these pages.
    pub fn arm_history(&mut self, browser_id: i32, candidates: &[&str], now: u64) -> bool {
        let mut pages: Vec<Page> = Vec::new();
        for url in candidates {
            if let Some(p) = Page::from_url(url)
                && self.is_registered(browser_id, p)
                && !pages.contains(&p)
            {
                pages.push(p);
            }
        }
        if pages.is_empty() {
            return false;
        }
        self.armed.insert(browser_id, (pages, now));
        true
    }

    fn armed_pages(&self, browser_id: i32, now: u64) -> Vec<Page> {
        self.armed
            .get(&browser_id)
            .filter(|(_, at)| now.saturating_sub(*at) <= ARM_TTL_MS)
            .map(|(p, _)| p.clone())
            .unwrap_or_default()
    }

    /// A load start / load end / address change of `browser_id`'s main frame, now at
    /// `url`: whatever it armed for has happened (or never will); clears its allowance.
    /// Events of a new tab's initial about:blank are ignored: they can arrive after our
    /// own navigation was armed (or even approved).
    pub fn on_navigation_event(&mut self, browser_id: i32, url: &str) {
        if url == "about:blank" {
            return;
        }
        self.armed.remove(&browser_id);
    }

    /// The main frame of `browser_id` now shows `url` (address change): a browser on
    /// anything but the page it is showing no longer gets that page's files.
    /// (about:blank is ignored here, see `on_navigation_event`; a navigation to it goes
    /// through [`allow_navigation`](Self::allow_navigation), which stops the files.)
    pub fn on_address_change(&mut self, browser_id: i32, url: &str) {
        if url == "about:blank" {
            return;
        }
        self.on_navigation_event(browser_id, url);
        if self.showing.get(&browser_id) != Page::from_url(url).as_ref() {
            self.showing.remove(&browser_id);
        }
    }

    /// Decides a tab navigation to a `chipper:` URL. Allowed only for a registered
    /// browser's main frame, not a redirect, to exactly the page its live allowance was
    /// armed for. Any main-frame navigation of the armed browser consumes the allowance
    /// (except the about:blank of a new tab), and records whether the browser is now
    /// loading a page of ours (its files are served only then, see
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
            self.showing.remove(&browser_id);
            return false;
        }
        let armed = self.armed_pages(browser_id, now);
        let had_allowance = self.armed.remove(&browser_id).is_some();
        let target = Page::from_url(url);
        let ok = had_allowance
            && !redirect
            && target.is_some_and(|p| armed.contains(&p))
            && target.is_some_and(|p| self.is_registered(browser_id, p));
        match target.filter(|_| ok) {
            Some(p) => {
                self.showing.insert(browser_id, p);
            }
            None => {
                self.showing.remove(&browser_id);
            }
        }
        ok
    }

    /// The bridge gate: the page whose bridge `browser_id`'s frame may use, i.e. its main
    /// frame shows exactly a page the browser is registered for. `None` otherwise.
    pub fn authorized_page(&self, browser_id: i32, main_frame: bool, url: &str) -> Option<Page> {
        if !main_frame {
            return None;
        }
        Page::from_url(url).filter(|p| self.is_registered(browser_id, *p))
    }

    /// A `chipper://` sub-resource request of a tab: allowed only for the own files of the
    /// page the browser's last main-frame navigation approved (`chipper://<host>/...`).
    /// (The frame's URL cannot be used: on the IO thread it still reports the previous page
    /// while the new one loads.)
    pub fn allow_subresource(&self, browser_id: i32, url: &str) -> bool {
        self.showing
            .get(&browser_id)
            .is_some_and(|p| Page::from_file_url(url) == Some(*p))
    }

    /// The main-frame request of an internal page itself (on the IO thread, after
    /// [`allow_navigation`](Self::allow_navigation) let the navigation start): only for the
    /// browser, exactly the page URL, that navigation approved.
    pub fn allow_page_request(&self, browser_id: i32, url: &str) -> bool {
        Page::from_url(url).is_some_and(|p| self.showing.get(&browser_id) == Some(&p))
    }

    /// The browser closed: forget it.
    pub fn forget(&mut self, browser_id: i32) {
        self.registered.remove(&browser_id);
        if self.blocklist_tab == Some(browser_id) {
            self.blocklist_tab = None;
        }
        self.armed.remove(&browser_id);
        self.showing.remove(&browser_id);
        self.replaced.retain(|&b| b != browser_id);
    }
}

static AUTH: Mutex<Option<InternalPages>> = Mutex::new(None);

/// Runs `f` with the process-wide registration (any browser-process thread).
pub fn auth<R>(f: impl FnOnce(&mut InternalPages) -> R) -> R {
    let mut g = AUTH.lock().unwrap_or_else(|e| e.into_inner());
    f(g.get_or_insert_with(InternalPages::new))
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

    trait Reg {
        fn register_blocklist(&mut self, id: i32, now: u64);
    }
    impl Reg for InternalPages {
        fn register_blocklist(&mut self, id: i32, now: u64) {
            self.register(Page::Blocklist, id, now);
        }
    }

    fn bl_auth(a: &InternalPages, id: i32, main: bool, url: &str) -> bool {
        a.authorized_page(id, main, url) == Some(Page::Blocklist)
    }

    fn registered(id: i32) -> InternalPages {
        let mut a = InternalPages::new();
        a.register_blocklist(id, 0);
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
        let mut a = InternalPages::new();
        assert_eq!(a.blocklist_tab(), None);
        assert!(!bl_auth(&a, 7, true, BLOCKLIST_URL));
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false, 0));
        assert!(!a.arm(7, BLOCKLIST_URL, 0));
        assert!(!a.allow_subresource(7, JS));
    }

    #[test]
    fn registered_tab_is_authorized_only_on_the_exact_page() {
        let a = registered(7);
        assert_eq!(a.blocklist_tab(), Some(7));
        assert!(bl_auth(&a, 7, true, "chipper://blocklist/"));
        assert!(bl_auth(&a, 7, true, "chipper://blocklist"));
        assert!(!bl_auth(&a, 7, false, BLOCKLIST_URL));
        assert!(!bl_auth(&a, 7, true, "https://evil.example/"));
        assert!(!bl_auth(&a, 7, true, "chipper://blocklist/?x"));
        assert!(!bl_auth(&a, 7, true, "chipper://ui/index.html"));
        assert!(!bl_auth(&a, 8, true, BLOCKLIST_URL));
        assert!(!bl_auth(&a, -1, true, BLOCKLIST_URL));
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
        a.register_blocklist(9, 2);
        assert_eq!(a.blocklist_tab(), Some(9));
        assert!(a.was_replaced(7));
        assert!(!a.was_replaced(9));
        assert!(!bl_auth(&a, 7, true, BLOCKLIST_URL));
        assert!(bl_auth(&a, 9, true, BLOCKLIST_URL));
        assert!(!a.arm(7, BLOCKLIST_URL, 3));
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false, 3));
        assert!(a.allow_navigation(9, BLOCKLIST_URL, true, false, 3));
        // 7 registered again: no longer "replaced"; closing forgets it.
        a.register_blocklist(7, 4);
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
        a.register_blocklist(9, 6);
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
        let mut a = InternalPages::new();
        assert!(!a.allow_page_request(7, BLOCKLIST_URL));
        a.register_blocklist(7, 0);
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
        assert!(!bl_auth(&a, 7, true, BLOCKLIST_URL));
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false, 1));
        assert!(!a.arm(7, BLOCKLIST_URL, 1));
    }

    // ------------------------------------------------------------------ the home page

    const HJS: &str = "chipper://home/js/home.js";

    fn home_auth(a: &InternalPages, id: i32, main: bool, url: &str) -> bool {
        a.authorized_page(id, main, url) == Some(Page::Home)
    }

    fn with_home(ids: &[i32]) -> InternalPages {
        let mut a = InternalPages::new();
        for id in ids {
            a.register(Page::Home, *id, 0);
        }
        a
    }

    #[test]
    fn home_url_is_exact() {
        assert!(is_home_url("chipper://home"));
        assert!(is_home_url("chipper://home/"));
        for u in [
            "chipper://home/?q=1",
            "chipper://home/#a",
            "chipper://home?x",
            "chipper://home/index.html",
            "chipper://home//",
            "chipper://home.evil/",
            "chipper://homepage/",
            "chipper://HOME/",
            "CHIPPER://home/",
            "chipper://blocklist/",
            "chipper://ui/index.html",
            "https://home/",
            "http://evil.example/chipper://home/",
            " chipper://home/",
            "",
        ] {
            assert!(!is_home_url(u), "{u}");
        }
        assert_eq!(Page::from_url("chipper://home"), Some(Page::Home));
        assert_eq!(
            Page::from_url("chipper://blocklist/"),
            Some(Page::Blocklist)
        );
        assert_eq!(Page::from_file_url(HJS), Some(Page::Home));
        assert_eq!(Page::from_file_url(JS), Some(Page::Blocklist));
        assert_eq!(Page::from_file_url("chipper://homex/a.js"), None);
        assert_eq!(Page::from_file_url("chipper://ui/js/app.js"), None);
    }

    #[test]
    fn page_urls_are_the_ones_subject_to_the_check() {
        assert!(is_page_url("chipper://home/"));
        assert!(is_page_url("chipper://home/js/home.js"));
        assert!(is_page_url("chipper://blocklist/js/blocklist.js"));
        assert!(!is_page_url("chipper://ui/index.html"));
        assert!(!is_page_url("https://home/"));
    }

    #[test]
    fn home_bridge_only_for_registered_browsers_on_the_exact_page() {
        let a = with_home(&[7, 8]);
        assert!(home_auth(&a, 7, true, "chipper://home/"));
        assert!(home_auth(&a, 8, true, "chipper://home"));
        assert!(!home_auth(&a, 7, false, HOME_URL), "sub-frame");
        assert!(!home_auth(&a, 9, true, HOME_URL), "not registered");
        assert!(!home_auth(&a, 7, true, "https://evil.example/"));
        assert!(!home_auth(&a, 7, true, "chipper://home/?x"));
        assert!(!home_auth(&a, 7, true, BLOCKLIST_URL), "other page");
        assert!(
            !bl_auth(&a, 7, true, BLOCKLIST_URL),
            "home is not blocklist"
        );
        // Every ordinary tab is none of them.
        assert_eq!(a.authorized_page(-1, true, HOME_URL), None);
    }

    #[test]
    fn a_new_home_tab_loads_its_page_once() {
        let mut a = with_home(&[7]);
        // The initial about:blank events of the tab do not disturb it.
        a.on_navigation_event(7, "about:blank");
        a.on_address_change(7, "about:blank");
        assert!(a.allow_navigation(7, HOME_URL, true, false, 1));
        assert!(a.allow_page_request(7, HOME_URL));
        assert!(a.allow_subresource(7, HJS));
        // Used up: the page cannot reload itself with `location`.
        assert!(!a.allow_navigation(7, HOME_URL, true, false, 2));
    }

    #[test]
    fn an_unregistered_browser_never_gets_the_home_page() {
        let mut a = with_home(&[7]);
        assert!(!a.allow_navigation(8, HOME_URL, true, false, 1));
        assert!(!a.arm(8, HOME_URL, 1));
        assert!(!a.allow_navigation(8, HOME_URL, true, false, 2));
        assert!(!a.allow_page_request(8, HOME_URL));
        assert!(!a.allow_subresource(8, HJS));
        // Another home tab's allowance is not 8's.
        assert!(a.allow_navigation(7, HOME_URL, true, false, 3));
        assert!(!a.allow_navigation(8, HOME_URL, true, false, 3));
    }

    #[test]
    fn home_allowances_are_per_browser() {
        let mut a = with_home(&[7, 8]);
        assert!(a.allow_navigation(8, HOME_URL, true, false, 1));
        assert!(a.arm(8, HOME_URL, 2));
        // Tab 7's first load is still allowed, 8's events do not clear it.
        a.on_navigation_event(8, "https://x.example/");
        assert!(a.allow_navigation(7, HOME_URL, true, false, 3));
        assert!(!a.allow_navigation(8, HOME_URL, true, false, 3));
    }

    #[test]
    fn an_allowance_names_its_page() {
        let mut a = with_home(&[7]);
        a.register(Page::Blocklist, 7, 0); // armed for the blocklist page now
        assert!(
            !a.allow_navigation(7, HOME_URL, true, false, 1),
            "armed for the blocklist page, not the home page"
        );
        let mut a = with_home(&[7]);
        a.register(Page::Blocklist, 7, 0);
        assert!(a.arm(7, HOME_URL, 1));
        assert!(
            !a.allow_navigation(7, BLOCKLIST_URL, true, false, 2),
            "armed for the home page, not the blocklist page"
        );
        // Each is still allowed for its own page.
        assert!(a.arm(7, BLOCKLIST_URL, 3));
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false, 4));
        assert!(a.arm(7, HOME_URL, 5));
        assert!(a.allow_navigation(7, HOME_URL, true, false, 6));
    }

    #[test]
    fn arming_for_the_other_page_or_a_web_target_is_refused() {
        let mut a = with_home(&[7]);
        a.on_navigation_event(7, "https://evil.example/");
        for target in [
            BLOCKLIST_URL, // registered for home only
            "https://evil.example/",
            "https://evil.example/#a",
            "about:blank",
            "chipper://home/#x",
            "chipper://home/?q=1",
            "chipper://ui/index.html",
            "",
        ] {
            assert!(!a.arm(7, target, 1), "{target}");
            assert!(!a.allow_navigation(7, HOME_URL, true, false, 2), "{target}");
        }
    }

    #[test]
    fn home_same_document_back_leaves_no_allowance() {
        // The evil.com scenario, for the home page: the toolbar's Back armed the home page,
        // but the entry it landed on was a same-document one (a fragment of the web page),
        // which never reaches on_before_browse. Its address change / load start clears the
        // allowance, so the web page cannot use it with `location = "chipper://home"`.
        for clear in [0, 1] {
            let mut a = with_home(&[7]);
            assert!(a.allow_navigation(7, HOME_URL, true, false, 0));
            assert!(!a.allow_navigation(7, "https://evil.example/", true, false, 1));
            assert!(a.arm(7, HOME_URL, 100));
            if clear == 0 {
                a.on_navigation_event(7, "https://evil.example/#a");
            } else {
                a.on_address_change(7, "https://evil.example/");
            }
            assert!(!a.allow_navigation(7, HOME_URL, true, false, 200));
            assert!(!a.allow_page_request(7, HOME_URL));
            assert!(!a.allow_subresource(7, HJS));
        }
    }

    #[test]
    fn home_allowance_expires() {
        let mut a = with_home(&[7]);
        assert!(!a.allow_navigation(7, HOME_URL, true, false, ARM_TTL_MS + 1));
        assert!(a.arm(7, HOME_URL, 1_000));
        assert!(a.allow_navigation(7, HOME_URL, true, false, 1_000 + ARM_TTL_MS));
        assert!(a.arm(7, HOME_URL, 1_000));
        assert!(!a.allow_navigation(7, HOME_URL, true, false, 1_001 + ARM_TTL_MS));
        assert!(!a.allow_navigation(7, HOME_URL, true, false, 1_002 + ARM_TTL_MS));
    }

    #[test]
    fn home_redirects_and_sub_frames_are_refused() {
        let mut a = with_home(&[7]);
        assert!(!a.allow_navigation(7, HOME_URL, true, true, 1), "redirect");
        assert!(a.arm(7, HOME_URL, 2));
        assert!(
            !a.allow_navigation(7, HOME_URL, false, false, 3),
            "sub-frame"
        );
        assert!(a.allow_navigation(7, HOME_URL, true, false, 4));
    }

    #[test]
    fn a_home_tab_that_navigated_away_loses_everything() {
        let mut a = with_home(&[7]);
        assert!(a.allow_navigation(7, HOME_URL, true, false, 1));
        assert!(!a.allow_navigation(7, "https://example.org/", true, false, 2));
        assert!(!a.allow_subresource(7, HJS));
        assert!(!a.allow_page_request(7, HOME_URL));
        // Registered still (toolbar Back can bring it back), but the bridge needs the URL.
        assert!(!home_auth(&a, 7, true, "https://example.org/"));
        assert!(a.arm(7, HOME_URL, 3));
        assert!(a.allow_navigation(7, HOME_URL, true, false, 4));
        assert!(home_auth(&a, 7, true, HOME_URL));
        assert!(a.allow_subresource(7, HJS));
        a.on_address_change(7, "https://example.org/");
        assert!(!a.allow_subresource(7, HJS), "address changed away");
    }

    #[test]
    fn files_are_per_page() {
        let mut a = with_home(&[7]);
        a.register(Page::Blocklist, 8, 0);
        assert!(a.allow_navigation(7, HOME_URL, true, false, 1));
        assert!(a.allow_navigation(8, BLOCKLIST_URL, true, false, 1));
        assert!(a.allow_subresource(7, HJS));
        assert!(!a.allow_subresource(7, JS), "home tab, blocklist file");
        assert!(a.allow_subresource(8, JS));
        assert!(!a.allow_subresource(8, HJS), "blocklist tab, home file");
        assert!(!a.allow_page_request(7, BLOCKLIST_URL));
        assert!(!a.allow_page_request(8, HOME_URL));
        assert!(!a.allow_subresource(7, "chipper://ui/js/app.js"));
        assert!(!a.allow_subresource(7, "chipper://homex/js/home.js"));
    }

    #[test]
    fn taking_the_blocklist_page_leaves_the_home_registration() {
        let mut a = with_home(&[7]);
        a.register(Page::Blocklist, 7, 0);
        a.register(Page::Blocklist, 9, 1); // replaces 7 as the blocklist tab
        assert_eq!(a.blocklist_tab(), Some(9));
        assert!(a.was_replaced(7));
        assert!(!bl_auth(&a, 7, true, BLOCKLIST_URL));
        assert!(home_auth(&a, 7, true, HOME_URL), "still a home tab");
        assert!(a.arm(7, HOME_URL, 2));
        assert!(!a.arm(7, BLOCKLIST_URL, 2));
    }

    #[test]
    fn forgetting_a_browser_drops_every_page() {
        let mut a = with_home(&[7]);
        a.register(Page::Blocklist, 7, 0);
        assert!(a.allow_navigation(7, BLOCKLIST_URL, true, false, 1));
        a.forget(7);
        assert_eq!(a.blocklist_tab(), None);
        assert!(!home_auth(&a, 7, true, HOME_URL));
        assert!(!bl_auth(&a, 7, true, BLOCKLIST_URL));
        assert!(!a.arm(7, HOME_URL, 2));
        assert!(!a.allow_subresource(7, JS));
        assert!(!a.allow_navigation(7, HOME_URL, true, false, 3));
    }

    #[test]
    fn history_internal_targets_skip_over_web_entries() {
        let e = |v: &[(&str, bool)]| -> Vec<(String, bool)> {
            v.iter().map(|(u, c)| (u.to_string(), *c)).collect()
        };
        let h = e(&[
            (HOME_URL, false),
            ("https://claude.ai/new?q=x", false),
            ("https://claude.ai/chat/1", true),
            ("https://b.example/", false),
        ]);
        assert_eq!(history_internal_targets(&h, -1), vec![HOME_URL]);
        assert!(history_internal_targets(&h, 1).is_empty());
        assert!(history_internal_targets(&[], -1).is_empty());
    }

    #[test]
    fn back_to_home_past_a_skipped_entry_is_allowed_once() {
        let mut a = InternalPages::new();
        a.register(Page::Home, 7, 0);
        // History: home, /new?q= (skippable), /chat/1 (current). Back lands on home.
        assert!(a.arm_history(7, &[HOME_URL], 1));
        assert!(a.allow_navigation(7, HOME_URL, true, false, 2));
        assert!(!a.allow_navigation(7, HOME_URL, true, false, 3), "one-shot");
    }

    #[test]
    fn arm_history_needs_a_registered_internal_page_in_the_direction() {
        let mut a = InternalPages::new();
        a.register(Page::Home, 7, 0);
        assert!(
            a.allow_navigation(7, HOME_URL, true, false, 0),
            "the registration's own load"
        );
        assert!(!a.arm_history(7, &[], 1));
        assert!(!a.arm_history(7, &["https://evil.example/"], 1));
        assert!(
            !a.arm_history(7, &[BLOCKLIST_URL], 1),
            "not registered for it"
        );
        assert!(!a.arm_history(8, &[HOME_URL], 1), "other browser");
        assert!(
            !a.allow_navigation(7, HOME_URL, true, false, 2),
            "nothing armed"
        );
        // Both pages ahead, only the registered one is armed.
        assert!(a.arm_history(7, &[BLOCKLIST_URL, HOME_URL], 3));
        assert!(!a.allow_navigation(7, BLOCKLIST_URL, true, false, 4));
        a.arm_history(7, &[BLOCKLIST_URL, HOME_URL], 5);
        assert!(a.allow_navigation(7, HOME_URL, true, false, 6));
    }

    #[test]
    fn history_arming_never_admits_a_web_target_a_redirect_or_a_stale_window() {
        let mut a = InternalPages::new();
        a.register(Page::Home, 7, 0);
        assert!(a.arm_history(7, &[HOME_URL], 1));
        assert!(!a.allow_navigation(7, "https://evil.example/", true, false, 2));
        assert!(
            !a.allow_navigation(7, HOME_URL, true, false, 3),
            "used up by the web nav"
        );
        assert!(a.arm_history(7, &[HOME_URL], 10));
        assert!(!a.allow_navigation(7, HOME_URL, true, true, 11), "redirect");
        assert!(a.arm_history(7, &[HOME_URL], 20));
        assert!(
            !a.allow_navigation(7, HOME_URL, true, false, 20 + ARM_TTL_MS + 1),
            "5 s TTL"
        );
        assert!(a.arm_history(7, &[HOME_URL], 30));
        assert!(
            !a.allow_navigation(7, HOME_URL, false, false, 31),
            "sub-frame"
        );
    }

    #[test]
    fn evil_same_document_back_after_a_history_arm_leaves_no_allowance() {
        // The toolbar's Back (armed for the home page behind evil.com#a) is a same-document
        // navigation: the address-change event clears the allowance before evil.com can use it.
        let mut a = InternalPages::new();
        a.register(Page::Home, 7, 0);
        assert!(a.arm_history(7, &[HOME_URL], 1));
        a.on_address_change(7, "https://evil.example/");
        assert!(!a.allow_navigation(7, HOME_URL, true, false, 2));
        assert!(
            a.authorized_page(7, true, "https://evil.example/")
                .is_none()
        );
    }
}
