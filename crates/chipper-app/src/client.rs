//! CEF clients: one for the toolbar view, one shared by all tab views.
//!
//! - Toolbar client: wired to the MessageRouter (the UI bridge), refuses to navigate
//!   anywhere but `chipper://ui/`.
//! - Tab client: tracks title / URL / loading state for the `TabManager`. It forwards
//!   process messages to the router only for the blocklist page and the home page in the
//!   tabs registered for them (`internal_pages`); every other page has no access to the bridge. Network blocking
//!   (`handlers::request`, tabs only: the toolbar and `chipper://` bypass it) and
//!   permissions (`handlers::permission`, both kinds, deny by default) plug in via
//!   [`crate::handlers`]; so does fullscreen (`handlers::display`: HTML fullscreen and
//!   Escape for tabs, F11 / Ctrl+Cmd+F for both kinds).

use crate::assets::UI_URL_PREFIX;
use crate::bridge::Sender;
use crate::handlers;
use crate::internal_pages::{Page, auth};
use crate::window::{self, tabs_task};
use cef::wrapper::message_router::{BrowserSideRouter, MessageRouterBrowserSideHandlerCallbacks};
use cef::*;
use std::sync::Arc;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Toolbar,
    Tab,
}

pub type Router = Option<Arc<BrowserSideRouter>>;

pub fn new_client(kind: Kind, router: Router) -> Client {
    ShellClient::new(kind, router)
}

fn bid(browser: &Option<&mut Browser>) -> i32 {
    browser.as_ref().map(|b| b.identifier()).unwrap_or(-1)
}

fn text(s: Option<&CefString>) -> String {
    s.map(|s| s.to_string()).unwrap_or_default()
}

/// The single gate for the UI bridge, decided by the browser process at message time:
/// - [`Sender::Toolbar`]: the toolbar browser, its main frame showing `chipper://ui/`;
/// - [`Sender::BlocklistPage`]: the tab browser registered by the toolbar's
///   `blocklist.open` (browser identity), its main frame showing exactly
///   `chipper://blocklist` (`internal_pages`);
/// - [`Sender::HomePage`]: a tab browser the browser process registered for the home page
///   (it opened the tab on it), its main frame showing exactly `chipper://home`.
///
/// Anything else (another tab, a sub-frame, a page that navigated away): `None`.
pub fn bridge_sender(browser: Option<&Browser>, frame: Option<&Frame>) -> Option<Sender> {
    let (b, f) = (browser?, frame?);
    let id = b.identifier();
    let main = f.is_main() == 1;
    let url = CefString::from(&f.url()).to_string();
    let toolbar = window::toolbar_browser_id();
    if toolbar >= 0 && id == toolbar && main && url.starts_with(UI_URL_PREFIX) {
        Some(Sender::Toolbar)
    } else if id == toolbar {
        None
    } else {
        match auth(|a| a.authorized_page(id, main, &url)) {
            Some(Page::Blocklist) => Some(Sender::BlocklistPage),
            Some(Page::Home) => Some(Sender::HomePage),
            None => None,
        }
    }
}

/// The main frame of a tab whose blocklist page was replaced by another Blocklist tab
/// (`internal_pages::was_replaced`), still on that page.
pub fn replaced_blocklist_page(browser: Option<&Browser>, frame: Option<&Frame>) -> bool {
    let (Some(b), Some(f)) = (browser, frame) else {
        return false;
    };
    f.is_main() == 1
        && crate::internal_pages::is_blocklist_url(&CefString::from(&f.url()).to_string())
        && auth(|a| a.was_replaced(b.identifier()))
}

wrap_drag_handler! {
    struct ToolbarDrag {}

    impl DragHandler {
        fn on_draggable_regions_changed(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            regions: Option<&[DraggableRegion]>,
        ) {
            window::set_drag_regions(regions.map(|r| r.to_vec()).unwrap_or_default());
        }
    }
}

wrap_client! {
    struct ShellClient { kind: Kind, router: Router }

    impl Client {
        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(ShellDisplay::new(self.kind))
        }

        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(ShellLifeSpan::new(self.kind, self.router.clone()))
        }

        fn drag_handler(&self) -> Option<DragHandler> {
            // Only the toolbar page has `-webkit-app-region`; web pages cannot move the window.
            match self.kind {
                Kind::Toolbar => Some(ToolbarDrag::new()),
                Kind::Tab => None,
            }
        }

        fn load_handler(&self) -> Option<LoadHandler> {
            Some(ShellLoad::new(self.kind))
        }

        fn request_handler(&self) -> Option<RequestHandler> {
            match self.kind {
                Kind::Toolbar => Some(ToolbarRequest::new(self.router.clone())),
                Kind::Tab => handlers::tab_request_handler(self.router.clone()),
            }
        }

        fn permission_handler(&self) -> Option<PermissionHandler> {
            Some(handlers::permission::handler(self.kind))
        }

        fn keyboard_handler(&self) -> Option<KeyboardHandler> {
            // Both kinds: F11 / Ctrl+Cmd+F work whichever view has the focus.
            Some(handlers::display::keyboard_handler(self.kind))
        }

        fn on_process_message_received(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            source_process: ProcessId,
            message: Option<&mut ProcessMessage>,
        ) -> i32 {
            // Only our two pages reach the router, each through its own kind of client:
            // the toolbar, and the blocklist page in its registered tab. Every other page
            // (any web page, any other tab) is dropped here.
            let Some(router) = &self.router else { return 0 };
            let browser = browser.map(|b| b.clone());
            let frame = frame.map(|f| f.clone());
            let sender = bridge_sender(browser.as_ref(), frame.as_ref());
            let expected = match self.kind {
                Kind::Toolbar => sender == Some(Sender::Toolbar),
                Kind::Tab => matches!(sender, Some(Sender::BlocklistPage | Sender::HomePage)),
            };
            // A blocklist page another tab took over is let through only so that the
            // dispatcher can tell it so (it refuses every op from it).
            if !expected
                && !(self.kind == Kind::Tab && replaced_blocklist_page(browser.as_ref(), frame.as_ref()))
            {
                crate::selftest_hook!(on_bridge_dropped(
                    browser.as_ref().map(|b| b.identifier()).unwrap_or(-1)
                ));
                return 0;
            }
            router.on_process_message_received(browser, frame, source_process, message.map(|m| m.clone()))
                as i32
        }
    }
}

wrap_display_handler! {
    struct ShellDisplay { kind: Kind }

    impl DisplayHandler {
        fn on_title_change(&self, browser: Option<&mut Browser>, title: Option<&CefString>) {
            let (id, title) = (bid(&browser), text(title));
            match self.kind {
                Kind::Tab => tabs_task(move |t| t.on_title(id, title)),
                Kind::Toolbar => crate::selftest_hook!(on_toolbar_title(title)),
            }
        }

        fn on_address_change(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, url: Option<&CefString>) {
            let main = frame.map(|f| f.is_main() == 1).unwrap_or(false);
            if self.kind == Kind::Tab && main {
                let (id, url) = (bid(&browser), text(url));
                // Clears any blocklist allowance of this browser (it was for a navigation
                // that has now happened or never will) and, off the page, its files.
                auth(|a| a.on_address_change(id, &url));
                // The link under the mouse belonged to the previous page.
                handlers::popup::clear_hover(id);
                tabs_task(move |t| t.on_address(id, url));
            }
        }

        fn on_status_message(&self, browser: Option<&mut Browser>, value: Option<&CefString>) {
            // The URL of the link under the mouse (empty when none): what lets a popup
            // for a link the user clicked be told from a script's `window.open`.
            if self.kind == Kind::Tab {
                handlers::popup::note_hover(bid(&browser), text(value));
            }
        }

        fn on_fullscreen_mode_change(&self, browser: Option<&mut Browser>, fullscreen: i32) {
            // Alloy: the page's fullscreen stays inside the window (the OS window is not
            // touched); the TabManager hides the toolbar. The toolbar never goes fullscreen.
            if self.kind == Kind::Tab {
                handlers::display::on_fullscreen_mode_change(bid(&browser), fullscreen != 0);
            }
        }

        fn on_console_message(
            &self,
            _browser: Option<&mut Browser>,
            _level: LogSeverity,
            message: Option<&CefString>,
            source: Option<&CefString>,
            line: i32,
        ) -> i32 {
            // Debug builds: surface toolbar UI errors on stdout. Release: CEF default.
            if cfg!(debug_assertions) && self.kind == Kind::Toolbar {
                println!("[toolbar console] {} ({}:{line})", text(message), text(source));
                return 1;
            }
            0
        }
    }
}

wrap_load_handler! {
    struct ShellLoad { kind: Kind }

    impl LoadHandler {
        fn on_load_start(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, _transition_type: TransitionType) {
            if self.kind == Kind::Tab && frame.as_ref().is_some_and(|f| f.is_main() == 1) {
                let id = bid(&browser);
                let url = frame.map(|f| CefString::from(&f.url()).to_string()).unwrap_or_default();
                auth(|a| a.on_navigation_event(id, &url));
            }
        }

        fn on_loading_state_change(&self, browser: Option<&mut Browser>, is_loading: i32, can_go_back: i32, can_go_forward: i32) {
            if self.kind == Kind::Tab {
                let id = bid(&browser);
                tabs_task(move |t| t.on_loading(id, is_loading != 0, can_go_back != 0, can_go_forward != 0));
            }
        }

        fn on_load_end(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, http_status_code: i32) {
            let Some(frame) = frame else { return };
            if frame.is_main() != 1 {
                return;
            }
            let id = bid(&browser);
            if self.kind == Kind::Tab {
                let url = CefString::from(&frame.url()).to_string();
                auth(|a| a.on_navigation_event(id, &url));
            }
            crate::selftest_hook!(on_main_frame_load_end(
                self.kind,
                id,
                &CefString::from(&frame.url()).to_string(),
                http_status_code
            ));
            match self.kind {
                Kind::Tab => tabs_task(move |t| t.on_main_frame_loaded(id)),
                // The toolbar page just (re)loaded: give it the current state.
                Kind::Toolbar => tabs_task(|t| t.on_toolbar_loaded()),
            }
        }
    }
}

wrap_life_span_handler! {
    struct ShellLifeSpan { kind: Kind, router: Router }

    impl LifeSpanHandler {
        fn on_before_popup(
            &self,
            browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _popup_id: i32,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            _target_disposition: WindowOpenDisposition,
            user_gesture: i32,
            _popup_features: Option<&PopupFeatures>,
            _window_info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut i32>,
        ) -> i32 {
            // Never create a native popup window (return 1 = cancel). Tabs: the popup
            // policy (gesture required, rate limit, target check) may open a tab instead.
            // Applies to sub-frames (ad iframes) too: the source is the whole browser.
            if self.kind == Kind::Tab {
                let (id, url) = (bid(&browser), text(target_url));
                // The opener page: the tab's top-level page, whichever frame called.
                let opener = browser
                    .as_ref()
                    .and_then(|b| b.main_frame())
                    .map(|f| CefString::from(&f.url()).to_string())
                    .unwrap_or_default();
                let _verdict =
                    handlers::popup::on_popup(id, user_gesture != 0, url.clone(), &opener);
                crate::selftest_hook!(on_popup(id, user_gesture != 0, &url, _verdict));
            }
            1
        }

        fn on_after_created(&self, browser: Option<&mut Browser>) {
            if self.kind == Kind::Toolbar {
                window::set_toolbar_browser_id(bid(&browser));
            }
            crate::selftest_hook!(on_browser_created(bid(&browser)));
            window::on_browser_created();
        }

        fn do_close(&self, browser: Option<&mut Browser>) -> i32 {
            let id = bid(&browser);
            if self.kind == Kind::Tab && crate::tabs::is_closing_tab(id) {
                // A single tab closes: do not close the window; finish by removing the view.
                tabs_task(move |t| t.finish_close(id));
                return 1;
            }
            // Window close: let CEF notify the window (WindowDelegate::can_close).
            0
        }

        fn on_before_close(&self, browser: Option<&mut Browser>) {
            let id = bid(&browser);
            if let Some(router) = &self.router {
                router.on_before_close(browser.map(|b| b.clone()));
            }
            crate::selftest_hook!(on_browser_closed(id));
            if self.kind == Kind::Tab {
                handlers::popup::forget(id);
                handlers::display::forget(id);
                auth(|a| a.forget(id));
            }
            tabs_task(move |t| t.forget_browser(id));
            window::on_browser_closed();
        }
    }
}

wrap_request_handler! {
    struct ToolbarRequest { router: Router }

    impl RequestHandler {
        fn on_before_browse(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            request: Option<&mut Request>,
            _user_gesture: i32,
            _is_redirect: i32,
        ) -> i32 {
            let url = request.map(|r| CefString::from(&r.url()).to_string()).unwrap_or_default();
            if !url.starts_with(UI_URL_PREFIX) {
                return 1; // the toolbar only ever shows chipper://ui/
            }
            if let Some(router) = &self.router {
                router.on_before_browse(browser.map(|b| b.clone()), frame.map(|f| f.clone()));
            }
            0
        }

        fn on_render_process_terminated(
            &self,
            browser: Option<&mut Browser>,
            _status: TerminationStatus,
            _error_code: i32,
            _error_string: Option<&CefString>,
        ) {
            if let Some(router) = &self.router {
                router.on_render_process_terminated(browser.map(|b| b.clone()));
            }
        }
    }
}
