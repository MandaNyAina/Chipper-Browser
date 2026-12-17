//! `chipper://` scheme: registration (every process) and the handler serving the
//! embedded files of [`crate::assets`].

use crate::assets::{self, CSP};
use crate::internal_pages::{auth, is_page_url};
use cef::*;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

pub const SCHEME: &str = "chipper";

/// Must be called from `App::on_register_custom_schemes` in the browser process AND in
/// every helper process, with identical options.
pub fn register_custom_schemes(registrar: Option<&mut SchemeRegistrar>) {
    let Some(registrar) = registrar else { return };
    // Standard (host/path URLs, relative resolution), secure (like https, no mixed
    // content warnings), CORS-enabled (required for `<script type="module">`).
    let options = SchemeOptions::STANDARD.get_raw()
        | SchemeOptions::SECURE.get_raw()
        | SchemeOptions::CORS_ENABLED.get_raw();
    registrar.add_custom_scheme(Some(&CefString::from(SCHEME)), options as i32);
}

/// Registers the handler factory for every `chipper://` host (browser process, after
/// context initialization). Unknown hosts/paths get a 404.
pub fn register_handler_factory() -> bool {
    let mut factory = AssetSchemeFactory::new();
    register_scheme_handler_factory(Some(&CefString::from(SCHEME)), None, Some(&mut factory)) == 1
}

wrap_scheme_handler_factory! {
    struct AssetSchemeFactory;

    impl SchemeHandlerFactory {
        fn create(
            &self,
            browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _scheme_name: Option<&CefString>,
            request: Option<&mut Request>,
        ) -> Option<ResourceHandler> {
            let url = request.map(|r| CefString::from(&r.url()).to_string()).unwrap_or_default();
            // The files of the blocklist and home pages go to a tab showing that page only
            // (the request handlers already cancel everything else; this is a second lock).
            let id = browser.map(|b| b.identifier());
            let allowed = !is_page_url(&url)
                || id.is_some_and(|id| {
                    auth(|a| a.allow_page_request(id, &url) || a.allow_subresource(id, &url))
                });
            let (status, asset) = match assets::lookup(&url).filter(|_| allowed) {
                Some(a) => (200, a),
                None => (404, assets::Asset { bytes: b"Not found", mime: "text/plain" }),
            };
            crate::selftest_hook!(on_scheme_request(&url, status));
            Some(AssetHandler::new(status, asset.bytes, asset.mime, Arc::new(AtomicUsize::new(0))))
        }
    }
}

wrap_resource_handler! {
    struct AssetHandler {
        status: i32,
        bytes: &'static [u8],
        mime: &'static str,
        offset: Arc<AtomicUsize>,
    }

    impl ResourceHandler {
        fn open(
            &self,
            _request: Option<&mut Request>,
            handle_request: Option<&mut i32>,
            _callback: Option<&mut Callback>,
        ) -> i32 {
            // Data is in memory: handle immediately.
            if let Some(h) = handle_request {
                *h = 1;
            }
            1
        }

        fn response_headers(
            &self,
            response: Option<&mut Response>,
            response_length: Option<&mut i64>,
            _redirect_url: Option<&mut CefString>,
        ) {
            if let Some(r) = response {
                r.set_status(self.status);
                let text = if self.status == 200 { "OK" } else { "Not Found" };
                r.set_status_text(Some(&CefString::from(text)));
                r.set_mime_type(Some(&CefString::from(self.mime)));
                if self.mime.starts_with("text/") || self.mime == "application/json" {
                    r.set_charset(Some(&CefString::from("utf-8")));
                }
                for (name, value) in [
                    ("Content-Security-Policy", CSP),
                    ("X-Content-Type-Options", "nosniff"),
                    ("Cache-Control", "no-store"),
                    ("Referrer-Policy", "no-referrer"),
                ] {
                    r.set_header_by_name(Some(&CefString::from(name)), Some(&CefString::from(value)), 1);
                }
            }
            if let Some(len) = response_length {
                *len = self.bytes.len() as i64;
            }
        }

        #[allow(clippy::not_unsafe_ptr_arg_deref)]
        fn read(
            &self,
            data_out: *mut u8,
            bytes_to_read: i32,
            bytes_read: Option<&mut i32>,
            _callback: Option<&mut ResourceReadCallback>,
        ) -> i32 {
            let Some(bytes_read) = bytes_read else { return 0 };
            *bytes_read = 0;
            let Ok(want) = usize::try_from(bytes_to_read) else { return 0 };
            let start = self.offset.load(Ordering::SeqCst).min(self.bytes.len());
            let n = want.min(self.bytes.len() - start);
            if n == 0 || data_out.is_null() {
                return 0; // done
            }
            // SAFETY: CEF guarantees `data_out` points to at least `bytes_to_read` writable
            // bytes; `n <= bytes_to_read` and `start + n <= bytes.len()`.
            unsafe { std::ptr::copy_nonoverlapping(self.bytes.as_ptr().add(start), data_out, n) };
            self.offset.store(start + n, Ordering::SeqCst);
            *bytes_read = n as i32;
            1
        }
    }
}
