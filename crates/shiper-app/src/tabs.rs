//! `TabManager`: one Alloy BrowserView per tab, stacked in the content panel; only the
//! active one is visible. Every change is broadcast to the toolbar as `tabs.changed`.
//!
//! Lives in [`crate::window::Shell`] and is only used on the UI thread, from posted
//! tasks ([`crate::window::tabs_task`]).

use crate::bridge::{self, TabId};
use crate::tabstate::TabList;
use crate::window::{APP_NAME, ShellBrowserViewDelegate};
use cef::*;
use shiper_core::address::resolve_input;
use std::cell::RefCell;
use std::collections::HashSet;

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
}

fn browser_id(view: &BrowserView) -> Option<i32> {
    view.browser().map(|b| b.identifier())
}

impl TabManager {
    pub fn new(window: Window, content: Panel, toolbar: BrowserView, client: Client) -> Self {
        Self {
            window,
            content,
            toolbar,
            client,
            list: TabList::new(),
            closing: Vec::new(),
        }
    }

    /// Opens a tab on `url` (passed through `resolve_input`, so only http(s),
    /// about:blank and shiper: can load) and activates it.
    pub fn new_tab(&mut self, url: &str) -> TabId {
        let url = resolve_input(url);
        let mut client = self.client.clone();
        let mut delegate = ShellBrowserViewDelegate::new(0);
        let view = browser_view_create(
            Some(&mut client),
            Some(&CefString::from(url.as_str())),
            Some(&BrowserSettings::default()),
            None,
            None,
            Some(&mut delegate),
        );
        let Some(view) = view else {
            self.notice("Could not open a new tab.");
            return 0;
        };
        self.content.add_child_view(Some(&mut View::from(&view)));
        view.set_visible(0);
        let id = self.list.add(view, &url);
        self.activate(id);
        id
    }

    /// Closes a tab. Closing the last tab opens a blank one.
    pub fn close(&mut self, id: TabId) {
        let Some(entry) = self.list.remove(id) else {
            return;
        };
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
        if self.list.is_empty() {
            // On failure new_tab only posts a notice: the broadcast below still runs so
            // the UI never keeps showing the closed tab.
            self.new_tab("about:blank");
        }
        if let Some(active) = self.list.active_id() {
            self.show_only(active);
        }
        self.update_window_title();
        self.broadcast();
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

    pub fn navigate(&mut self, id: TabId, input: &str) {
        let url = resolve_input(input);
        let Some(t) = self.list.get_mut(id) else {
            return;
        };
        t.url = url.clone();
        if let Some(frame) = t.view.browser().and_then(|b| b.main_frame()) {
            frame.load_url(Some(&CefString::from(url.as_str())));
        }
        // Typing in the address bar then Enter: give the keyboard to the page.
        if self.list.active_id() == Some(id) {
            self.focus_view(id);
        }
        self.broadcast();
    }

    pub fn go_back(&mut self, id: TabId) {
        if let Some(b) = self.browser(id) {
            b.go_back();
        }
    }

    pub fn go_forward(&mut self, id: TabId) {
        if let Some(b) = self.browser(id) {
            b.go_forward();
        }
    }

    pub fn reload(&mut self, id: TabId) {
        if let Some(b) = self.browser(id) {
            b.reload();
        }
    }

    pub fn contains(&self, id: TabId) -> bool {
        self.list.get(id).is_some()
    }

    pub fn active_id(&self) -> Option<TabId> {
        self.list.active_id()
    }

    pub fn snapshot(&self) -> Vec<bridge::TabInfo> {
        self.list.snapshot()
    }

    /// Tab views plus views still closing (for the window close).
    pub fn all_views(&self) -> Vec<BrowserView> {
        self.list
            .iter()
            .map(|t| t.view.clone())
            .chain(self.closing.iter().cloned())
            .collect()
    }

    pub fn browser(&self, id: TabId) -> Option<Browser> {
        self.list.get(id).and_then(|t| t.view.browser())
    }

    fn id_for_browser(&self, browser_id: i32) -> Option<TabId> {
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

    // -------------------------------------------------------------- events to the UI

    /// Pushes `tabs.changed` to the toolbar.
    pub fn broadcast(&self) {
        self.push_event(&bridge::tabs_changed_event(&self.list.snapshot()));
    }

    /// Pushes `notice {text}` to the toolbar.
    pub fn notice(&self, text: &str) {
        self.push_event(&bridge::notice_event(text));
    }

    fn push_event(&self, event_json: &str) {
        let Some(frame) = self.toolbar.browser().and_then(|b| b.main_frame()) else {
            return;
        };
        let js = bridge::dispatch_js(event_json);
        frame.execute_java_script(
            Some(&CefString::from(js.as_str())),
            Some(&CefString::from("shiper://ui/bridge")),
            1,
        );
    }
}
