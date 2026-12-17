//! `TabManager`: one Alloy BrowserView per tab, stacked in the content panel; only the
//! active one is visible. Every change is broadcast to the toolbar as `tabs.changed`.
//!
//! Lives in [`crate::window::Shell`] and is only used on the UI thread, from posted
//! tasks ([`crate::window::tabs_task`]).
//!
//! Fullscreen (Task 6): every tab activation, close and renderer crash, every HTML
//! fullscreen change and every user OS toggle or window transition is fed to the
//! [`Controller`] (the `chipper_core::fullscreen` reducer plus bounds and echo tracking);
//! [`TabManager::run_steps`] executes the resulting plan.

use crate::blocklist_service::service;
use crate::bookmark_store;
use crate::bridge::{self, TabId};
use crate::fullscreen_plan::{Bounds, Controller, Step};
use crate::handlers::request::{NavDecision, navigation_decision};
use crate::internal_pages::{
    BLOCKLIST_URL, HOME_URL, Page, auth, history_internal_targets, is_blocklist_url, now_ms,
};
use crate::tabstate::{TabList, refuse_tab_without_context};
use crate::window::{APP_NAME, ShellBrowserViewDelegate};
use cef::*;
use chipper_core::address::resolve_input;
use chipper_core::fullscreen::Event as FsEvent;
use chipper_core::fullscreen_notice::{Action as NoticeAction, Notice};
use chipper_core::popups::{
    close_on_blocked_navigation, should_close_tab, tab_to_activate_after_close,
};
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};

thread_local! {
    /// Browser ids of tabs closed by [`TabManager::close`], read synchronously by
    /// `LifeSpanHandler::do_close` (which CEF may call from inside `close_browser`).
    static CLOSING: RefCell<HashSet<i32>> = RefCell::new(HashSet::new());
}

/// True if `browser_id` is a tab being closed on its own (not a window close).
pub fn is_closing_tab(browser_id: i32) -> bool {
    CLOSING.with(|c| c.borrow().contains(&browser_id))
}

pub struct TabManager {
    window: Window,
    content: Panel,
    toolbar: BrowserView,
    client: Client,
    list: TabList<BrowserView>,
    /// Views of closed tabs whose browser has not finished closing yet.
    closing: Vec<BrowserView>,
    /// Tabs whose main frame finished loading at least once.
    loaded: HashSet<TabId>,
    /// Tabs opened by a page (popup, `target=_blank`, middle click) that the user has not
    /// navigated themselves yet, with the tab that opened them. A blocked navigation closes
    /// such a tab even if it already loaded (pop-under through an intermediate page).
    untouched_popups: HashMap<TabId, PopupTab>,
    /// HTML / OS fullscreen state of the window.
    fs: Controller,
    /// "Press Esc to exit full screen": state (pure) and the native overlay it drives.
    fs_notice: Notice,
    fs_overlay: crate::fs_overlay::FsOverlay,
    /// A tab opened for the blocklist page whose browser did not exist yet: registered
    /// and loaded once its first page (about:blank) finished loading.
    pending_blocklist: Option<TabId>,
    /// A tab asked to load the home page before its browser existed.
    pending_home: Option<TabId>,
    /// Traffic-light state (hidden in page fullscreen) and the measured tab-strip inset.
    lights: crate::chrome_layout::Lights,
    lights_inset: i32,
    /// `mac::unify_title_bar` succeeded (the NSWindow exists).
    title_bar_unified: bool,
}

/// A tab a page opened.
struct PopupTab {
    /// The tab that opened it, if that tab still exists when it is closed.
    opener: Option<TabId>,
    /// The page that opened it (the source of the ad engine's `$third-party` / `$domain`
    /// rules for the tab's navigations).
    opener_url: String,
    /// The user has shown the tab (activated it): what it navigates to is theirs, so the
    /// popup engine no longer applies to it. (It stays an untouched popup for the
    /// opener-return and blocked-navigation rules until the user types an address.)
    engaged: bool,
}

/// Whether a main-frame navigation of a popup tab is checked against the ad engine's popup
/// rules: only the page's own navigations (a pop-under hopping on), never one the user
/// started by clicking a link, nor any navigation of a tab the user has already looked at.
/// A server redirect keeps the gesture of the navigation it continues, so it is still
/// checked.
pub(crate) fn popup_check_applies(engaged: bool, user_gesture: bool, is_redirect: bool) -> bool {
    !engaged && (!user_gesture || is_redirect)
}

/// The notice shown when a navigation to `url` is refused.
pub fn blocked_notice(url: &str, decision: NavDecision) -> String {
    match decision {
        NavDecision::DenyInternal => "Internal chipper:// pages cannot be opened in a tab.".into(),
        _ => {
            let host = url::Url::parse(url)
                .ok()
                .and_then(|u| u.host_str().map(str::to_string))
                .unwrap_or_else(|| "This address".into());
            format!("Blocked: {host} is in your blocklist.")
        }
    }
}

fn to_bounds(r: &Rect) -> Bounds {
    Bounds {
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
    }
}

fn to_rect(b: &Bounds) -> Rect {
    Rect {
        x: b.x,
        y: b.y,
        width: b.width,
        height: b.height,
    }
}

fn browser_id(view: &BrowserView) -> Option<i32> {
    view.browser().map(|b| b.identifier())
}

/// Set at startup when the data of the former "Shiper Browser" could not be moved and its
/// directory is used as is for this run (shown in the toolbar on every launch of it).
pub static DATA_DIR_WARNING: std::sync::OnceLock<String> = std::sync::OnceLock::new();

impl TabManager {
    pub fn new(window: Window, content: Panel, toolbar: BrowserView, client: Client) -> Self {
        Self {
            window,
            content,
            toolbar,
            client,
            list: TabList::new(),
            closing: Vec::new(),
            loaded: HashSet::new(),
            untouched_popups: HashMap::new(),
            fs: Controller::new(),
            fs_notice: Notice::new(),
            fs_overlay: Default::default(),
            pending_blocklist: None,
            pending_home: None,
            lights: Default::default(),
            lights_inset: crate::chrome_layout::FALLBACK_INSET,
            title_bar_unified: false,
        }
    }

    // -------------------------------------------------------------- unified title bar

    /// Makes the window a unified-toolbar window (see `mac::unify_title_bar`). The NSWindow
    /// may not exist yet: returns false then, and the caller retries. Does the work once.
    pub fn unify_title_bar(&mut self) -> bool {
        if self.title_bar_unified {
            return true;
        }
        let Some(win) = crate::mac::ns_window(&self.window) else {
            return false;
        };
        crate::mac::unify_title_bar(&win);
        // The inset comes from the same geometry the buttons are placed with.
        self.lights_inset = crate::chrome_layout::strip_inset_for(
            crate::mac::light_size(&win).unwrap_or(crate::chrome_layout::FALLBACK_LIGHT),
        );
        self.title_bar_unified = true;
        crate::selftest_hook!(on_title_bar_unified(self.lights_inset));
        self.sync_lights();
        true
    }

    /// Applies the lights state: hides / shows the buttons and tells the toolbar how much
    /// room to leave at the left of the tab strip.
    fn sync_lights(&self) {
        if self.title_bar_unified
            && let Some(win) = crate::mac::ns_window(&self.window)
        {
            crate::mac::set_lights_hidden(&win, self.lights.hide_buttons());
        }
        self.push_chrome();
    }

    /// Pushes `chrome.changed` (the tab strip's left inset) to the toolbar.
    fn push_chrome(&self) {
        let inset = if self.title_bar_unified {
            self.lights.inset(self.lights_inset)
        } else {
            0
        };
        self.push_event(&bridge::chrome_event(inset));
    }

    /// Current tab-strip inset (selftest).
    pub fn strip_inset(&self) -> i32 {
        self.lights.inset(self.lights_inset)
    }

    /// Opens a tab on `url` (passed through `resolve_input`) and activates it. A URL on
    /// the user's list or a `chipper://` URL opens nothing (notice): returns 0, never a
    /// real id.
    pub fn new_tab(&mut self, url: &str) -> TabId {
        let url = resolve_input(url);
        let d = navigation_decision(&url, |u| service().is_listed(u));
        if d != NavDecision::Allow {
            self.notice(&blocked_notice(&url, d));
            return 0;
        }
        self.create_tab(&url)
    }

    /// Opens a tab for a popup request of the page shown by browser `opener_browser`, in
    /// the BACKGROUND: it takes neither the focus nor the active tab (a page's popup is
    /// never what the user was looking at). The tab counts as an untouched popup until the
    /// user navigates it themselves; `user_link`: a link the user clicked (never checked by
    /// the popup engine). Returns 0 if nothing was opened.
    pub fn new_popup_tab(&mut self, url: &str, opener_browser: i32, user_link: bool) -> TabId {
        let opener = self.id_for_browser(opener_browser);
        let opener_url = opener
            .and_then(|o| self.list.get(o))
            .map(|t| t.url.clone())
            .unwrap_or_default();
        let url = resolve_input(url);
        let d = navigation_decision(&url, |u| service().is_listed(u));
        if d != NavDecision::Allow {
            self.notice(&blocked_notice(&url, d));
            return 0;
        }
        let id = self.create_tab_for(&url, false, false);
        if id != 0 {
            self.untouched_popups.insert(
                id,
                PopupTab {
                    opener,
                    opener_url,
                    // A link the user clicked is theirs from the start: the popup engine
                    // never applies to it (not even to its first navigation).
                    engaged: user_link,
                },
            );
        }
        id
    }

    /// A main-frame navigation of tab `browser_id` started (`on_before_browse`). A tab a
    /// page opened that the user has not driven yet is closed if the ad engine's popup
    /// rules list the address (a pop-under hopping into an ad).
    pub fn on_popup_navigation(
        &mut self,
        browser_id: i32,
        url: &str,
        user_gesture: bool,
        is_redirect: bool,
    ) {
        let Some(id) = self.id_for_browser(browser_id) else {
            return;
        };
        let Some(p) = self.untouched_popups.get(&id) else {
            return;
        };
        if popup_check_applies(p.engaged, user_gesture, is_redirect)
            && crate::handlers::popup::is_ad_popup(url, &p.opener_url)
        {
            self.close(id);
        }
    }

    /// Opens a tab on the home page (`chipper://home`) and activates it: what every new tab
    /// of the toolbar, the startup tab and the tab that replaces the last closed one show.
    /// The browser is registered for the page as soon as it exists
    /// ([`ShellBrowserViewDelegate`]'s `on_browser_created`), before its first navigation.
    pub fn new_home_tab(&mut self) -> TabId {
        self.create_tab_for(HOME_URL, true, true)
    }

    /// Creates and activates a tab on an already checked URL.
    fn create_tab(&mut self, url: &str) -> TabId {
        self.create_tab_for(url, false, true)
    }

    /// Creates a tab; `activate`: show it (else it opens in the background).
    fn create_tab_for(&mut self, url: &str, home: bool, activate: bool) -> TabId {
        let mut client = self.client.clone();
        let mut delegate = ShellBrowserViewDelegate::new(0, home);
        // Every tab uses the tab request context (its handler also covers service and
        // shared workers); the toolbar keeps the global one. Fail closed: without it the
        // tab would use the shared global context and its workers would escape the
        // blocklist checks, so no tab is created.
        let Some(mut context) = crate::proxy::tab_context().or_else(|| {
            eprintln!("{APP_NAME}: no tab request context; the tab is not opened");
            None
        }) else {
            if let Some(text) = refuse_tab_without_context(false) {
                self.notice(text);
            }
            return 0;
        };
        let view = browser_view_create(
            Some(&mut client),
            Some(&CefString::from(url)),
            Some(&BrowserSettings::default()),
            None,
            Some(&mut context),
            Some(&mut delegate),
        );
        let Some(view) = view else {
            self.notice("Could not open a new tab.");
            return 0;
        };
        self.content.add_child_view(Some(&mut View::from(&view)));
        view.set_visible(0);
        let id = self.list.add(view, url);
        if activate {
            self.activate(id);
        } else {
            self.broadcast();
        }
        id
    }

    // -------------------------------------------------------------- blocklist page

    /// The toolbar's `blocklist.open`: shows the blocklist tab, reusing the registered one
    /// (at most one exists), else opens a new tab for it.
    pub fn open_blocklist(&mut self) {
        let registered = auth(|a| a.blocklist_tab()).and_then(|b| self.id_for_browser(b));
        if let Some(id) = registered {
            self.activate(id);
            let showing = self
                .browser(id)
                .and_then(|b| b.main_frame())
                .is_some_and(|f| is_blocklist_url(&CefString::from(&f.url()).to_string()));
            if !showing {
                self.load_blocklist(id);
            }
            return;
        }
        let id = self.create_tab("about:blank");
        if id != 0 {
            self.load_blocklist(id);
        }
    }

    /// Registers tab `id` as the blocklist tab (by its browser identity; any other tab
    /// loses that role) and loads the page with the one-shot allowance.
    fn load_blocklist(&mut self, id: TabId) {
        let Some(browser) = self.browser(id) else {
            // The browser is created asynchronously: finish in on_main_frame_loaded.
            self.pending_blocklist = Some(id);
            return;
        };
        self.pending_blocklist = None;
        let old = auth(|a| {
            let old = a.blocklist_tab();
            a.register(Page::Blocklist, browser.identifier(), now_ms());
            old
        });
        // A previous Blocklist tab still on the page: tell it it was replaced (its ops are
        // refused from now on with the same message).
        if let Some(frame) = old
            .filter(|&o| o != browser.identifier())
            .and_then(|o| self.id_for_browser(o))
            .and_then(|o| self.browser(o))
            .and_then(|b| b.main_frame())
            .filter(|f| is_blocklist_url(&CefString::from(&f.url()).to_string()))
        {
            frame.execute_java_script(
                Some(&CefString::from(
                    "window.dispatchEvent(new Event('chipper:replaced'))",
                )),
                None,
                0,
            );
        }
        crate::selftest_hook!(on_blocklist_registered(id, browser.identifier()));
        if let Some(t) = self.list.get_mut(id) {
            t.url = BLOCKLIST_URL.to_string();
        }
        if let Some(frame) = browser.main_frame() {
            frame.load_url(Some(&CefString::from(BLOCKLIST_URL)));
        }
        if self.list.active_id() == Some(id) {
            self.focus_view(id);
        }
        self.broadcast();
    }

    /// Re-arms an internal page before a navigation our toolbar starts in the tab, only when
    /// that navigation's target is exactly one of our pages the tab is registered for:
    /// `delta` 0 = reload (the current URL), -1 / +1 = back / forward (that history
    /// entry). A page's own navigations never can; the allowance is cleared by the
    /// browser's next load event or after a few seconds (`internal_pages`).
    fn arm_if_internal_page(&self, id: TabId, delta: i32) {
        let Some(b) = self.browser(id) else { return };
        let bid = b.identifier();
        let target = if delta == 0 {
            b.main_frame()
                .map(|f| CefString::from(&f.url()).to_string())
        } else {
            // Back / Forward: Chromium skips entries a page added without a user gesture,
            // so arm every internal page this browser has in that direction.
            let entries = history_entries(&b);
            let targets = history_internal_targets(&entries, delta);
            auth(|a| a.arm_history(bid, &targets, now_ms()));
            return;
        };
        if let Some(target) = target {
            auth(|a| a.arm(bid, &target, now_ms()));
        }
    }

    /// Registers tab `id`'s browser for the home page (it may already be) and loads it with
    /// the one-shot allowance.
    fn load_home(&mut self, id: TabId) {
        let Some(browser) = self.browser(id) else {
            // The browser is created asynchronously: finish in on_main_frame_loaded.
            self.pending_home = Some(id);
            return;
        };
        self.pending_home = None;
        auth(|a| a.register(Page::Home, browser.identifier(), now_ms()));
        if let Some(t) = self.list.get_mut(id) {
            t.url = HOME_URL.to_string();
        }
        if let Some(frame) = browser.main_frame() {
            frame.load_url(Some(&CefString::from(HOME_URL)));
        }
        if self.list.active_id() == Some(id) {
            self.focus_view(id);
        }
        self.broadcast();
    }

    /// The home page's `home.go` (sent by the page of `browser_id`): loads the search /
    /// prompt URL, computed here from the mode and the text (the page never gives a URL),
    /// in that tab's main frame through the normal navigation path. A listed host gets the
    /// refusal of any other navigation (a notice, the page stays).
    pub fn home_go(
        &mut self,
        browser_id: i32,
        mode: chipper_core::home::Mode,
        text: &str,
    ) -> Result<(), String> {
        let id = self
            .id_for_browser(browser_id)
            .ok_or_else(|| "no such tab".to_string())?;
        let url = chipper_core::home::submission_url(mode, text).map_err(|e| e.to_string())?;
        self.load_checked(id, &url);
        Ok(())
    }

    /// Closes a tab. Closing the last tab opens a home tab.
    pub fn close(&mut self, id: TabId) {
        // Read before `remove`: removing the active tab already moves the list's active tab
        // to its neighbour, so afterwards `active_id() == Some(id)` is never true.
        let was_active = self.list.active_id() == Some(id);
        let Some(entry) = self.list.remove(id) else {
            return;
        };
        self.loaded.remove(&id);
        let opener = self.untouched_popups.remove(&id).and_then(|p| p.opener);
        if self.pending_blocklist == Some(id) {
            self.pending_blocklist = None;
        }
        if self.pending_home == Some(id) {
            self.pending_home = None;
        }
        self.fs_event(FsEvent::TabClosed(id));
        let view = entry.view;
        view.set_visible(0);
        match view.browser() {
            Some(browser) => {
                let bid = browser.identifier();
                CLOSING.with(|c| c.borrow_mut().insert(bid));
                self.closing.push(view);
                // Our do_close() returns 1 for this browser, then
                // `finish_close` removes the view to complete the teardown.
                if let Some(host) = browser.host() {
                    host.close_browser(1);
                }
            }
            None => self.content.remove_child_view(Some(&mut View::from(&view))),
        }
        // Closing the foreground popup hands the focus back to the tab that opened it (if
        // it still exists) instead of the list's neighbour; a background tab never moves it.
        let opener_exists = opener.is_some_and(|o| self.contains(o));
        if let Some(back) = tab_to_activate_after_close(was_active, opener, opener_exists) {
            self.list.activate(back);
        }
        if self.list.is_empty() {
            // On failure new_tab only posts a notice: the broadcast below still runs so
            // the UI never keeps showing the closed tab.
            self.new_home_tab();
        }
        if let Some(active) = self.list.active_id() {
            // The neighbour became active without `activate`: tell the reducer.
            self.fs_event(FsEvent::TabActivated(active));
            self.show_only(active);
        }
        self.update_window_title();
        self.broadcast();
    }

    /// Cmd+W / the menu's "Close Tab": closes the active tab, as the toolbar's x does.
    pub fn close_active(&mut self) {
        if let Some(id) = self.list.active_id() {
            self.close(id);
        }
    }

    /// The user drives this tab now (address bar, back / forward / reload): it is no
    /// longer an untouched popup.
    fn user_navigated(&mut self, id: TabId) {
        self.untouched_popups.remove(&id);
    }

    /// Called (as a task) after `do_close` accepted closing `browser_id`.
    pub fn finish_close(&mut self, browser_id: i32) {
        if let Some(i) = self
            .closing
            .iter()
            .position(|v| self::browser_id(v) == Some(browser_id))
        {
            let view = self.closing.remove(i);
            self.content.remove_child_view(Some(&mut View::from(&view)));
        }
    }

    /// Called (as a task) from `on_before_close`.
    pub fn forget_browser(&mut self, browser_id: i32) {
        CLOSING.with(|c| c.borrow_mut().remove(&browser_id));
        self.finish_close(browser_id);
    }

    pub fn activate(&mut self, id: TabId) {
        if !self.list.activate(id) {
            return;
        }
        if let Some(p) = self.untouched_popups.get_mut(&id) {
            p.engaged = true;
        }
        // Every activation, including the first tab and new tabs, before any HtmlEnter
        // from that tab can be handled (chipper_core::fullscreen contract). Run before
        // `show_only`: if the old tab was in fullscreen, its exit and the toolbar coming
        // back happen while it is still shown, and the new tab is focused last
        // (the other order left the keyboard focus on the toolbar, measured).
        self.fs_event(FsEvent::TabActivated(id));
        self.show_only(id);
        self.update_window_title();
        self.broadcast();
    }

    fn show_only(&self, id: TabId) {
        for t in self.list.iter() {
            t.view.set_visible((t.id == id) as i32);
        }
        if let Some(t) = self.list.get(id) {
            t.view.request_focus();
        }
    }

    /// Loads typed input in a tab. A listed or `chipper://` address is not loaded: a
    /// notice is shown and the address bar gets the tab's real URL back.
    pub fn navigate(&mut self, id: TabId, input: &str) {
        let url = resolve_input(input);
        if !self.contains(id) {
            return;
        }
        self.user_navigated(id);
        // Typed `chipper://blocklist`: this tab becomes the blocklist tab (same registration
        // as the toolbar's button); typed `chipper://home`: this tab shows the home page.
        // Every other chipper:// address stays refused.
        match Page::from_url(&url) {
            Some(Page::Blocklist) => {
                self.load_blocklist(id);
                return;
            }
            Some(Page::Home) => {
                self.load_home(id);
                return;
            }
            None => {}
        }
        self.load_checked(id, &url);
    }

    /// Loads `url` in tab `id` unless it is listed or internal (then: a notice, and the
    /// address bar gets the tab's real URL back).
    fn load_checked(&mut self, id: TabId, url: &str) {
        self.user_navigated(id);
        let d = navigation_decision(url, |u| service().is_listed(u));
        if d != NavDecision::Allow {
            self.notice(&blocked_notice(url, d));
            self.restore_url(id);
            return;
        }
        let Some(t) = self.list.get_mut(id) else {
            return;
        };
        t.url = url.to_string();
        if let Some(frame) = t.view.browser().and_then(|b| b.main_frame()) {
            frame.load_url(Some(&CefString::from(url)));
        }
        // Typing in the address bar then Enter: give the keyboard to the page.
        if self.list.active_id() == Some(id) {
            self.focus_view(id);
        }
        self.broadcast();
    }

    pub fn go_back(&mut self, id: TabId) {
        self.user_navigated(id);
        if let Some(b) = self.browser(id).filter(|b| b.can_go_back() == 1) {
            self.arm_if_internal_page(id, -1);
            b.go_back();
        }
    }

    pub fn go_forward(&mut self, id: TabId) {
        self.user_navigated(id);
        if let Some(b) = self.browser(id).filter(|b| b.can_go_forward() == 1) {
            self.arm_if_internal_page(id, 1);
            b.go_forward();
        }
    }

    pub fn reload(&mut self, id: TabId) {
        self.user_navigated(id);
        self.arm_if_internal_page(id, 0);
        if let Some(b) = self.browser(id) {
            b.reload();
        }
    }

    pub fn stop(&mut self, id: TabId) {
        if let Some(b) = self.browser(id) {
            b.stop_load();
        }
    }

    // -------------------------------------------------------------- bookmarks

    /// The star: bookmarks the active tab's page, or removes it.
    pub fn toggle_bookmark(&mut self) -> Result<(), String> {
        let Some((title, url)) = self.list.active().map(|t| (t.title.clone(), t.url.clone()))
        else {
            return Err(bookmark_store::NOT_WEB.to_string());
        };
        bookmark_store::with(|s| s.toggle(&title, &url))
            .unwrap_or_else(|| Err(bookmark_store::SAVE_FAILED.to_string()))?;
        self.bookmarks_changed();
        Ok(())
    }

    /// Removes a bookmark (bookmarks menu).
    pub fn remove_bookmark(&mut self, url: &str) -> Result<(), String> {
        bookmark_store::with(|s| s.remove(url))
            .unwrap_or_else(|| Err(bookmark_store::SAVE_FAILED.to_string()))?;
        self.bookmarks_changed();
        Ok(())
    }

    /// The bookmarks, for `bookmark.list`.
    pub fn bookmarks(&self) -> Vec<bridge::BookmarkInfo> {
        bookmark_store::with(|s| s.list()).unwrap_or_default()
    }

    /// Opens the native bookmarks menu under the toolbar's bookmarks button (`x`, `y`:
    /// the button's bottom-left corner in toolbar CSS px).
    pub fn show_bookmarks_menu(&self, x: u32, y: u32) {
        let origin = self.toolbar.bounds_in_screen();
        let at = Point {
            x: origin.x + x.min(i32::MAX as u32) as i32,
            y: origin.y + y.min(i32::MAX as u32) as i32,
        };
        crate::bookmarks_menu::show(&self.window, self.bookmarks(), at);
    }

    fn bookmarks_changed(&self) {
        self.broadcast();
        self.push_event(&bridge::bookmarks_changed_event(&self.bookmarks()));
    }

    pub fn contains(&self, id: TabId) -> bool {
        self.list.get(id).is_some()
    }

    pub fn active_id(&self) -> Option<TabId> {
        self.list.active_id()
    }

    pub fn snapshot(&self) -> Vec<bridge::TabInfo> {
        let mut tabs = self.list.snapshot();
        bookmark_store::with(|s| {
            for t in &mut tabs {
                t.bookmarked = s.contains(&t.url);
            }
        });
        tabs
    }

    /// Tab views plus views still closing (for the window close).
    pub fn all_views(&self) -> Vec<BrowserView> {
        self.list
            .iter()
            .map(|t| t.view.clone())
            .chain(self.closing.iter().cloned())
            .collect()
    }

    pub fn window(&self) -> &Window {
        &self.window
    }

    pub fn toolbar(&self) -> &BrowserView {
        &self.toolbar
    }

    pub fn view(&self, id: TabId) -> Option<&BrowserView> {
        self.list.get(id).map(|t| &t.view)
    }

    pub fn browser(&self, id: TabId) -> Option<Browser> {
        self.list.get(id).and_then(|t| t.view.browser())
    }

    pub fn id_for_browser(&self, browser_id: i32) -> Option<TabId> {
        self.list
            .find_id(|t| self::browser_id(&t.view) == Some(browser_id))
    }

    // -------------------------------------------------------------- handler updates

    pub fn on_title(&mut self, browser_id: i32, title: String) {
        let Some(id) = self.id_for_browser(browser_id) else {
            return;
        };
        if let Some(t) = self.list.get_mut(id) {
            t.title = title;
        }
        if self.list.active_id() == Some(id) {
            self.update_window_title();
        }
        self.broadcast();
    }

    pub fn on_address(&mut self, browser_id: i32, url: String) {
        let Some(id) = self.id_for_browser(browser_id) else {
            return;
        };
        // A tab that landed on a listed URL anyway (e.g. the list changed) closes.
        if should_close_tab(&url, &service().snapshot()) {
            self.notice(&blocked_notice(&url, NavDecision::DenyListed));
            self.close(id);
            return;
        }
        if let Some(t) = self.list.get_mut(id) {
            t.url = url;
        }
        self.broadcast();
    }

    pub fn on_loading(&mut self, browser_id: i32, loading: bool, back: bool, fwd: bool) {
        let Some(id) = self.id_for_browser(browser_id) else {
            return;
        };
        if let Some(t) = self.list.get_mut(id) {
            t.loading = loading;
            t.can_go_back = back;
            t.can_go_forward = fwd;
        }
        self.broadcast();
    }

    /// Focus trap workaround (spike report, section 2): a hidden tab that finishes
    /// loading grabs the native keyboard focus. Take it back for whoever should have it.
    pub fn on_main_frame_loaded(&mut self, browser_id: i32) {
        let Some(id) = self.id_for_browser(browser_id) else {
            return;
        };
        self.loaded.insert(id);
        if self.pending_blocklist == Some(id) {
            self.load_blocklist(id);
        }
        if self.pending_home == Some(id) {
            self.load_home(id);
        }
        let Some(active) = self.list.active_id() else {
            return;
        };
        if id == active {
            return;
        }
        let toolbar_had_focus = self.toolbar.has_focus() == 1;
        for t in self.list.iter().filter(|t| t.id != active) {
            if let Some(h) = t.view.browser().and_then(|b| b.host()) {
                h.set_focus(0);
            }
        }
        self.toolbar.request_focus();
        if toolbar_had_focus {
            if let Some(h) = self.toolbar.browser().and_then(|b| b.host()) {
                h.set_focus(1);
            }
        } else {
            self.focus_view(active);
        }
    }

    /// A main-frame navigation was cancelled by `handlers::request` (listed URL or
    /// `chipper://`). The tab is closed when [`close_on_blocked_navigation`] says so: it
    /// never loaded anything (a popup whose first navigation redirected to a listed URL),
    /// or it is a popup the user has not navigated themselves (a pop-under hopping through
    /// an intermediate page). Otherwise a notice is shown and the address bar gets the real
    /// URL back. A link the user clicks in a popup does not count as the user navigating
    /// it (only the address bar and back / forward / reload do): such a tab is still
    /// closed when the click leads to a listed host.
    pub fn on_navigation_blocked(&mut self, browser_id: i32, url: String, d: NavDecision) {
        let Some(id) = self.id_for_browser(browser_id) else {
            return;
        };
        // A refused navigation to an internal page this very tab is registered for can only be
        // the page's own history.back() / a link (our toolbar's Back / Forward is armed and
        // allowed): cancel it silently, a site's own "Back" button is not an error.
        let silent = d == NavDecision::DenyInternal
            && auth(|a| a.authorized_page(browser_id, true, &url)).is_some();
        if !silent {
            self.notice(&blocked_notice(&url, d));
        }
        let untouched = self.untouched_popups.contains_key(&id);
        // Known limit (latent, not seen in practice): a tab whose first load was refused has
        // `loaded == false` and is closed here; if it was the only tab, `close` opens a new
        // home tab, which would repeat should its first load be refused again too.
        if close_on_blocked_navigation(self.loaded.contains(&id), untouched) {
            self.close(id);
        } else {
            self.restore_url(id);
        }
    }

    /// Closes every tab showing a URL of `patterns` (after a blocklist change).
    pub fn close_listed_tabs(&mut self, patterns: &[String]) {
        let ids: Vec<TabId> = self
            .list
            .iter()
            .filter(|t| should_close_tab(&t.url, patterns))
            .map(|t| t.id)
            .collect();
        for id in ids {
            self.close(id);
        }
    }

    /// Sets the tab's URL back to what its main frame really shows and broadcasts.
    fn restore_url(&mut self, id: TabId) {
        let real = self
            .browser(id)
            .and_then(|b| b.main_frame())
            .map(|f| CefString::from(&f.url()).to_string());
        if let (Some(real), Some(t)) = (real, self.list.get_mut(id))
            && !real.is_empty()
        {
            t.url = real;
        }
        self.broadcast();
    }

    fn focus_view(&self, id: TabId) {
        if let Some(t) = self.list.get(id) {
            t.view.request_focus();
            if let Some(h) = t.view.browser().and_then(|b| b.host()) {
                h.set_focus(1);
            }
        }
    }

    fn update_window_title(&self) {
        let title = match self.list.active().map(|t| t.title.as_str()) {
            Some(t) if !t.is_empty() => format!("{t} - {APP_NAME}"),
            _ => APP_NAME.to_string(),
        };
        self.window
            .set_title(Some(&CefString::from(title.as_str())));
    }

    // -------------------------------------------------------------- fullscreen

    /// Fullscreen state (read-only; the selftest inspects it).
    pub fn fullscreen(&self) -> &Controller {
        &self.fs
    }

    /// A page entered or left HTML fullscreen (`on_fullscreen_mode_change`).
    pub fn on_html_fullscreen(&mut self, browser_id: i32, fullscreen: bool) {
        // A tab already removed (closing) has been handled by TabClosed.
        let Some(id) = self.id_for_browser(browser_id) else {
            return;
        };
        self.fs_event(if fullscreen {
            FsEvent::HtmlEnter(id)
        } else {
            FsEvent::HtmlLeave(id)
        });
    }

    /// A tab's renderer process is gone (the tab stays, showing nothing).
    pub fn on_render_crashed(&mut self, browser_id: i32) {
        if let Some(id) = self.id_for_browser(browser_id) {
            self.fs_event(FsEvent::TabCrashed(id));
        }
    }

    /// F11, Ctrl+Cmd+F or the toolbar button (`os.fullscreen.toggle`).
    pub fn toggle_os_fullscreen(&mut self) {
        self.fs_event(FsEvent::UserOsToggle);
    }

    /// `WindowDelegate::on_window_fullscreen_transition`, with the window's state read
    /// synchronously in the delegate (`bounds` at that moment).
    pub fn on_window_fullscreen_transition(
        &mut self,
        completed: bool,
        is_fullscreen: bool,
        bounds: Rect,
    ) {
        if completed {
            self.lights.set_os_fullscreen(is_fullscreen);
            self.sync_lights();
            let steps = self.fs.transition_completed(is_fullscreen);
            self.run_steps(steps);
        } else {
            self.fs
                .transition_started(is_fullscreen, to_bounds(&bounds));
        }
    }

    fn fs_event(&mut self, event: FsEvent) {
        let steps = self.fs.event(event, to_bounds(&self.window.bounds()));
        self.run_steps(steps);
    }

    /// Executes a fullscreen plan (see [`Step`]).
    fn run_steps(&mut self, steps: Vec<Step>) {
        if !steps.is_empty() {
            crate::selftest_hook!(on_fullscreen_steps(&steps));
        }
        for step in steps {
            match step {
                Step::ExitHtmlFullscreen(tab) => {
                    // A hidden tab: its size does not change.
                    if let Some(host) = self.browser(tab).and_then(|b| b.host()) {
                        host.exit_fullscreen(0);
                    }
                }
                Step::Chrome { hidden } => {
                    // The toolbar going away is when a page could fake a browser: tell
                    // the user how to leave (and drop the notice when it comes back).
                    let actions = self.fs_notice.fullscreen(hidden);
                    self.run_notice(actions);
                    // The BoxLayout gives a hidden toolbar's 88 px to the tab panel, so the
                    // active tab covers the whole content area of the window.
                    self.toolbar.set_visible((!hidden) as i32);
                    self.window.layout();
                    // The traffic lights would float over the page: hide them with the
                    // toolbar, show them again with it.
                    self.lights.set_chrome_hidden(hidden);
                    self.sync_lights();
                    if let Some(active) = self.list.active_id() {
                        self.focus_view(active);
                    }
                }
                Step::SetWindowFullscreen(on) => self.window.set_fullscreen(on as i32),
                Step::SetWindowBounds(b) => self.window.set_bounds(Some(&to_rect(&b))),
            }
        }
    }

    /// Executes the fullscreen notice's actions (see [`NoticeAction`]).
    fn run_notice(&mut self, actions: Vec<NoticeAction>) {
        for a in actions {
            match a {
                NoticeAction::Show => {
                    let shown = self.fs_overlay.show(&self.window);
                    if !shown {
                        eprintln!("{APP_NAME}: could not show the fullscreen notice");
                    }
                    crate::selftest_hook!(on_fs_notice(true, shown));
                }
                NoticeAction::HideAfter { token, ms } => {
                    crate::window::later(ms, move || {
                        crate::window::tabs_task(move |t| {
                            let actions = t.fs_notice.timeout(token);
                            t.run_notice(actions);
                        })
                    });
                }
                NoticeAction::Hide => {
                    self.fs_overlay.hide();
                    crate::selftest_hook!(on_fs_notice(false, false));
                }
            }
        }
    }

    /// Whether the fullscreen notice is up (selftest).
    pub fn fs_notice_visible(&self) -> bool {
        self.fs_notice.visible() && self.fs_overlay.is_up()
    }

    // -------------------------------------------------------------- events to the UI

    /// Pushes `tabs.changed` to the toolbar.
    pub fn broadcast(&self) {
        self.push_event(&bridge::tabs_changed_event(&self.snapshot()));
    }

    /// Pushes `notice {text}` to the toolbar. While the blocklist file is unreadable or
    /// not valid UTF-8, its warning is kept attached to every notice (stays loud).
    pub fn notice(&self, text: &str) {
        let text = match service().warning() {
            Some(w) if text != w => format!("{text} {w}"),
            _ => text.to_string(),
        };
        self.push_event(&bridge::notice_event(&text));
    }

    /// The toolbar page (re)loaded: send the state, and the blocklist warning if any.
    pub fn on_toolbar_loaded(&self) {
        self.broadcast();
        self.push_chrome();
        self.push_event(&bridge::bookmarks_changed_event(&self.bookmarks()));
        if let Some(w) = service().warning() {
            self.notice(w);
        }
        if let Some(w) = DATA_DIR_WARNING.get() {
            self.notice(w);
        }
    }

    /// Pushes an event (one of `bridge::*_event`) to the toolbar page.
    pub fn push_event(&self, event_json: &str) {
        let Some(frame) = self.toolbar.browser().and_then(|b| b.main_frame()) else {
            return;
        };
        let js = bridge::dispatch_js(event_json);
        frame.execute_java_script(
            Some(&CefString::from(js.as_str())),
            Some(&CefString::from("chipper://ui/bridge")),
            1,
        );
    }
}

wrap_navigation_entry_visitor! {
    struct HistoryVisitor { out: std::sync::Arc<std::sync::Mutex<Vec<(String, bool)>>> }

    impl NavigationEntryVisitor {
        fn visit(&self, entry: Option<&mut NavigationEntry>, current: i32, _index: i32, _total: i32) -> i32 {
            let url = entry.map(|e| CefString::from(&e.url()).to_string()).unwrap_or_default();
            if let Ok(mut v) = self.out.lock() {
                v.push((url, current != 0));
            }
            1
        }
    }
}

/// The browser's history, in order: (url, is current). CEF calls the visitor
/// synchronously on the UI thread.
fn history_entries(b: &Browser) -> Vec<(String, bool)> {
    let out = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    if let Some(host) = b.host() {
        let mut v = HistoryVisitor::new(out.clone());
        host.navigation_entries(Some(&mut v), 0);
    }
    out.lock().map(|v| v.clone()).unwrap_or_default()
}

#[cfg(test)]
mod popup_check_tests {
    use super::popup_check_applies;

    #[test]
    fn only_the_pages_own_navigation_of_an_unseen_popup_is_checked() {
        // A pop-under hopping on by itself (no gesture), in a tab nobody looked at.
        assert!(popup_check_applies(false, false, false));
        // A server redirect continues the navigation it follows, gesture or not.
        assert!(popup_check_applies(false, true, true));
        // A link the user clicked in the popup.
        assert!(!popup_check_applies(false, true, false));
        // Once the user has activated the tab, nothing is checked.
        assert!(!popup_check_applies(true, false, false));
        assert!(!popup_check_applies(true, false, true));
        assert!(!popup_check_applies(true, true, false));
    }
}
