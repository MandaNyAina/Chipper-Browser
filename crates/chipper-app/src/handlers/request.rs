//! Network blocking for tab browsers (the toolbar keeps `client::ToolbarRequest`, which
//! has no resource handler: our own UI and `chipper://` bypass the blocker).
//!
//! - `RequestHandler::on_before_browse` (UI thread): every navigation of a tab (main
//!   frame or sub-frame, including redirects, `location=`, link clicks) is cancelled if
//!   it targets the user's list, or any `chipper://` URL. The one exception is the
//!   blocklist page in the tab the toolbar registered for it, with the one-shot
//!   allowance our own code armed (`crate::internal_pages`). A cancelled main-frame
//!   navigation goes to `TabManager::on_navigation_blocked` (closes a tab that never
//!   loaded anything, else shows a notice and restores the real URL).
//! - a main-frame navigation of a tab a page opened (and the user has not driven yet) is
//!   also checked against the ad engine's popup rules (`TabManager::on_popup_navigation`).
//! - `RequestHandler::on_open_urlfrom_tab` (middle / Cmd+click): treated like a popup.
//! - `ResourceRequestHandler::on_before_resource_load` (IO thread): every http(s)
//!   request (page, sub-frames, workers, redirects) goes through
//!   `BlocklistService::should_block` (user's list first, then the ad engine; never a
//!   panic). `chipper://` requests from tabs are cancelled too, except the blocklist page
//!   and its own files in its registered tab. ws/wss never reach this handler: see
//!   `crate::proxy` (PAC).
//!
//! Source URL given to the ad engine (for `$third-party` rules): the request initiator
//! origin CEF passes to `GetResourceRequestHandler` (the document that made the
//! request), else the URL of the frame the request belongs to, else the browser's main
//! frame URL. `Request::referrer_url()` is never used: Referrer-Policy may strip it, and
//! an empty source would make every tracker look first-party.

use super::popup;
use crate::adblock_runtime;
use crate::blocklist_service::service;
use crate::client::Router;
use crate::internal_pages::{auth, now_ms};
use crate::window::tabs_task;
use cef::wrapper::message_router::MessageRouterBrowserSideHandlerCallbacks;
use cef::*;

/// Verdict for a tab navigation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NavDecision {
    Allow,
    /// `chipper://...` (our own pages) from a tab.
    DenyInternal,
    /// The URL is in the user's list.
    DenyListed,
}

/// True for `chipper:` URLs (scheme compared without case).
pub fn is_internal_url(url: &str) -> bool {
    url.get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case("chipper:"))
}

/// Decides a tab navigation to `url`. Tabs may never navigate to `chipper://`: links,
/// redirects, `window.open` and `location=` are web-initiated, and typed input is checked
/// by `TabManager::navigate` with the same function.
///
/// The blocklist page is the one exception, decided by the caller with
/// `internal_pages` (browser identity + one-shot allowance), never by this URL check.
pub fn navigation_decision(url: &str, is_listed: impl Fn(&str) -> bool) -> NavDecision {
    if is_internal_url(url) {
        NavDecision::DenyInternal
    } else if is_listed(url) {
        NavDecision::DenyListed
    } else {
        NavDecision::Allow
    }
}

/// The raw `u32` of the request's transition type: one source value OR-ed with qualifier
/// bits. The binding's `cef_transition_type_t` is a `#[repr(u32)]` enum with no variant
/// for such combinations, so reading it as the enum is undefined behaviour; the C function
/// pointer is called with the same ABI returning a plain `u32` instead.
fn raw_transition_type(request: &Request) -> u32 {
    let raw = request.get_raw();
    // SAFETY: `raw` is the live `cef_request_t` behind `request`; the function pointer is
    // CEF's `get_transition_type`, whose C return type is a 32-bit unsigned enum, so
    // calling it as returning `u32` has the identical ABI.
    unsafe {
        match (*raw).get_transition_type {
            Some(f) => {
                let f: unsafe extern "C" fn(*mut cef::sys::_cef_request_t) -> u32 =
                    std::mem::transmute(f);
                f(raw)
            }
            None => 0,
        }
    }
}

/// Maps a CEF `cef_resource_type_t` value to the name `AdEngine::check` understands.
pub fn resource_type_name(raw: u32) -> &'static str {
    // Values of cef_resource_type_t (CEF 158), checked against the crate in the tests.
    match raw {
        0 | 19 => "main_frame", // MAIN_FRAME, NAVIGATION_PRELOAD_MAIN_FRAME
        1 | 20 => "sub_frame",  // SUB_FRAME, NAVIGATION_PRELOAD_SUB_FRAME
        2 => "stylesheet",
        3 | 9 | 10 | 15 => "script", // SCRIPT, WORKER, SHARED_WORKER, SERVICE_WORKER
        4 | 12 => "image",           // IMAGE, FAVICON
        5 => "font",
        7 | 17 => "object", // OBJECT, PLUGIN_RESOURCE
        8 => "media",
        13 => "xhr", // XHR (fetch included)
        14 => "ping",
        _ => "other", // SUB_RESOURCE, PREFETCH, CSP_REPORT, unknown
    }
}

/// The source URL for the ad engine (see the module doc): the first of `initiator`,
/// `frame_url`, `main_frame_url` that is an http(s) URL with a host; else empty (the
/// engine then treats the request as first-party).
pub fn source_url(initiator: &str, frame_url: &str, main_frame_url: &str) -> String {
    [initiator, frame_url, main_frame_url]
        .into_iter()
        .find(|u| {
            url::Url::parse(u)
                .is_ok_and(|p| matches!(p.scheme(), "http" | "https") && p.host_str().is_some())
        })
        .unwrap_or_default()
        .to_string()
}

fn string(s: &CefStringUserfree) -> String {
    CefString::from(s).to_string()
}

fn bid(browser: &Option<&mut Browser>) -> i32 {
    browser.as_ref().map(|b| b.identifier()).unwrap_or(-1)
}

wrap_request_handler! {
    pub struct TabRequest { router: Router }

    impl RequestHandler {
        fn on_before_browse(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            request: Option<&mut Request>,
            user_gesture: i32,
            is_redirect: i32,
        ) -> i32 {
            let url = request
                .as_ref()
                .map(|r| string(&r.url()))
                .unwrap_or_default();
            let request_transition = request
                .as_ref()
                .map(|r| raw_transition_type(r))
                .unwrap_or(0);
            let main = frame.as_ref().map(|f| f.is_main() == 1).unwrap_or(false);
            let current_url = frame
                .as_ref()
                .map(|f| string(&f.url()))
                .unwrap_or_default();
            let id = bid(&browser);
            let mut d = navigation_decision(&url, |u| service().is_listed(u));
            // Every main-frame navigation goes through the registry, so the one-shot
            // allowance is used up by whatever navigates next.
            if main
                && auth(|a| a.allow_navigation(id, &url, main, is_redirect != 0, now_ms()))
                && d == NavDecision::DenyInternal
            {
                d = NavDecision::Allow;
            }
            crate::selftest_hook!(on_tab_navigation(id, &url, main, is_redirect != 0, d));
            if d == NavDecision::Allow && main && is_redirect == 0 {
                // Tab-under: a script sending this tab to an ad, or to another site right
                // after an ad popup was refused (see `handlers::tab_under`).
                let transition = request_transition;
                let current = current_url;
                if popup::tab_under_blocked(id, transition, user_gesture != 0, &url, &current) {
                    crate::selftest_hook!(on_tab_under(id, &url));
                    return 1;
                }
            }
            if d == NavDecision::Allow {
                if main {
                    // A tab a page opened (and the user has not driven yet) may not land
                    // on an ad: closed, as for a listed host. Decided by the tab manager,
                    // which knows which tabs those are.
                    // Not one the user started by clicking, nor in a tab they have shown.
                    let target = url.clone();
                    let (gesture, redirect) = (user_gesture != 0, is_redirect != 0);
                    tabs_task(move |t| t.on_popup_navigation(id, &target, gesture, redirect));
                }
                if let Some(router) = &self.router {
                    // Cancels pending bridge queries of a page that navigates away.
                    router.on_before_browse(browser.map(|b| b.clone()), frame.map(|f| f.clone()));
                }
                return 0;
            }
            if main {
                tabs_task(move |t| t.on_navigation_blocked(id, url, d));
            }
            1
        }

        fn on_open_urlfrom_tab(
            &self,
            browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            target_url: Option<&CefString>,
            target_disposition: WindowOpenDisposition,
            user_gesture: i32,
        ) -> i32 {
            let new_window = [
                WindowOpenDisposition::NEW_FOREGROUND_TAB,
                WindowOpenDisposition::NEW_BACKGROUND_TAB,
                WindowOpenDisposition::NEW_WINDOW,
                WindowOpenDisposition::NEW_POPUP,
                WindowOpenDisposition::OFF_THE_RECORD,
            ]
            .contains(&target_disposition);
            if !new_window {
                return 0; // navigate in place (on_before_browse still applies)
            }
            let url = target_url.map(|s| s.to_string()).unwrap_or_default();
            let opener = browser
                .as_ref()
                .and_then(|b| b.main_frame())
                .map(|f| string(&f.url()))
                .unwrap_or_default();
            let _verdict = popup::on_popup(bid(&browser), user_gesture != 0, url.clone(), &opener);
            crate::selftest_hook!(on_popup(bid(&browser), user_gesture != 0, &url, _verdict));
            1
        }

        fn resource_request_handler(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            _request: Option<&mut Request>,
            _is_navigation: i32,
            _is_download: i32,
            request_initiator: Option<&CefString>,
            _disable_default_handling: Option<&mut i32>,
        ) -> Option<ResourceRequestHandler> {
            // IO thread. Frame and Browser getters may be called on any browser-process
            // thread.
            let initiator = request_initiator.map(|s| s.to_string()).unwrap_or_default();
            let frame_url = frame.map(|f| string(&f.url())).unwrap_or_default();
            let main_url = browser
                .and_then(|b| b.main_frame())
                .map(|f| string(&f.url()))
                .unwrap_or_default();
            Some(BlockingResource::new(source_url(&initiator, &frame_url, &main_url), "tab"))
        }

        fn on_render_process_terminated(
            &self,
            browser: Option<&mut Browser>,
            _status: TerminationStatus,
            _error_code: i32,
            _error_string: Option<&CefString>,
        ) {
            // UI thread. A crashed page no longer holds an HTML fullscreen (Task 6).
            super::display::on_render_process_terminated(bid(&browser));
            if let Some(router) = &self.router {
                router.on_render_process_terminated(browser.map(|b| b.clone()));
            }
        }
    }
}

wrap_resource_request_handler! {
    struct BlockingResource { source: String, via: &'static str }

    impl ResourceRequestHandler {
        fn on_before_resource_load(
            &self,
            browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            request: Option<&mut Request>,
            _callback: Option<&mut Callback>,
        ) -> ReturnValue {
            // IO thread: only thread-safe shared state (RwLock'd list, Arc'd engine, the
            // Mutex'd blocklist-page registry).
            let Some(r) = request else { return ReturnValue::CONTINUE };
            let url = string(&r.url());
            let rtype = resource_type_name(r.resource_type().get_raw());
            let block = if is_internal_url(&url) {
                // Only the blocklist page and its own files, in its registered tab
                // (requests without a browser, e.g. workers, never qualify).
                let id = browser.as_ref().map(|b| b.identifier()).unwrap_or(-1);
                !auth(|a| {
                    if rtype == "main_frame" {
                        a.allow_page_request(id, &url)
                    } else {
                        a.allow_subresource(id, &url)
                    }
                })
            } else {
                let ads = adblock_runtime::current();
                service().should_block(ads.as_deref(), &url, &self.source, rtype)
            };
            crate::selftest_hook!(on_resource(&url, &self.source, rtype, block, self.via));
            if block { ReturnValue::CANCEL } else { ReturnValue::CONTINUE }
        }
    }
}

// Handler of the tabs' request context (`proxy::tab_context`). CEF calls it for requests
// that have no browser (service workers, shared workers) and for those the tab's
// `RequestHandler` did not take; it applies the same blocking.
wrap_request_context_handler! {
    struct TabContextHandler;

    impl RequestContextHandler {
        fn on_request_context_initialized(&self, request_context: Option<&mut RequestContext>) {
            // UI thread, before the context serves its first request.
            if let Some(ctx) = request_context {
                crate::proxy::apply_to(ctx, &service().snapshot());
            }
        }

        fn resource_request_handler(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            _request: Option<&mut Request>,
            _is_navigation: i32,
            _is_download: i32,
            request_initiator: Option<&CefString>,
            _disable_default_handling: Option<&mut i32>,
        ) -> Option<ResourceRequestHandler> {
            let initiator = request_initiator.map(|s| s.to_string()).unwrap_or_default();
            let frame_url = frame.map(|f| string(&f.url())).unwrap_or_default();
            Some(BlockingResource::new(source_url(&initiator, &frame_url, ""), "context"))
        }
    }
}

/// Handler for the tabs' request context.
pub fn tab_context_handler() -> RequestContextHandler {
    TabContextHandler::new()
}

/// Request handler for tab browsers.
pub fn tab_request_handler(router: Router) -> RequestHandler {
    TabRequest::new(router)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn internal_urls() {
        assert!(is_internal_url("chipper://ui/index.html"));
        assert!(is_internal_url("CHIPPER://blocklist"));
        assert!(is_internal_url("chipper:foo"));
        assert!(!is_internal_url("https://chipper.example/"));
        assert!(!is_internal_url("shipe"));
        assert!(!is_internal_url(""));
        assert!(!is_internal_url("é€chipper://x")); // multi-byte prefix: no panic
    }

    #[test]
    fn navigation_decisions() {
        let listed = |u: &str| u.contains("ads.test.example");
        assert_eq!(
            navigation_decision("http://site.example/", listed),
            NavDecision::Allow
        );
        assert_eq!(
            navigation_decision("about:blank", listed),
            NavDecision::Allow
        );
        assert_eq!(
            navigation_decision("http://ads.test.example/x", listed),
            NavDecision::DenyListed
        );
        assert_eq!(
            navigation_decision("chipper://ui/index.html", listed),
            NavDecision::DenyInternal
        );
        assert_eq!(
            navigation_decision("chipper://blocklist", |_| false),
            NavDecision::DenyInternal
        );
    }

    #[test]
    fn resource_types_match_cef_and_adblock_names() {
        let cases = [
            (ResourceType::MAIN_FRAME, "main_frame"),
            (ResourceType::SUB_FRAME, "sub_frame"),
            (ResourceType::STYLESHEET, "stylesheet"),
            (ResourceType::SCRIPT, "script"),
            (ResourceType::IMAGE, "image"),
            (ResourceType::FONT_RESOURCE, "font"),
            (ResourceType::SUB_RESOURCE, "other"),
            (ResourceType::OBJECT, "object"),
            (ResourceType::MEDIA, "media"),
            (ResourceType::WORKER, "script"),
            (ResourceType::SHARED_WORKER, "script"),
            (ResourceType::PREFETCH, "other"),
            (ResourceType::FAVICON, "image"),
            (ResourceType::XHR, "xhr"),
            (ResourceType::PING, "ping"),
            (ResourceType::SERVICE_WORKER, "script"),
            (ResourceType::CSP_REPORT, "other"),
            (ResourceType::PLUGIN_RESOURCE, "object"),
            (ResourceType::NAVIGATION_PRELOAD_MAIN_FRAME, "main_frame"),
            (ResourceType::NAVIGATION_PRELOAD_SUB_FRAME, "sub_frame"),
        ];
        for (t, name) in cases {
            assert_eq!(resource_type_name(t.get_raw()), name, "raw {}", t.get_raw());
        }
        assert_eq!(resource_type_name(18), "other");
        assert_eq!(resource_type_name(999), "other");
    }

    #[test]
    fn source_prefers_initiator_then_frame_then_main() {
        let (i, f, m) = (
            "https://a.example",
            "https://b.example/f",
            "https://c.example/",
        );
        assert_eq!(source_url(i, f, m), i);
        assert_eq!(source_url("", f, m), f);
        assert_eq!(source_url("null", f, m), f); // opaque origin
        assert_eq!(source_url("", "about:srcdoc", m), m);
        assert_eq!(source_url("", "about:blank", "about:blank"), "");
        assert_eq!(source_url("chipper://ui", "", ""), "");
        assert_eq!(
            source_url("", "", "http://c.example:8080/p"),
            "http://c.example:8080/p"
        );
    }
}
