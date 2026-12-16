//! Files served under `shiper://ui/`: a fixed, compile-time table (no filesystem access).
//!
//! Pure module (no CEF types). `scheme.rs` turns a lookup into a CEF response.

/// Content-Security-Policy sent with every `shiper://` response.
/// Stricter than the spec string: also forbids framing (clickjacking), `<base>` and form
/// submissions.
pub const CSP: &str = "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; img-src 'self'; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/// An embedded file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Asset {
    pub bytes: &'static [u8],
    pub mime: &'static str,
}

/// Host part of the toolbar UI URLs (`shiper://ui/...`).
pub const UI_HOST: &str = "ui";
/// URL loaded by the toolbar view.
pub const UI_INDEX_URL: &str = "shiper://ui/index.html";
/// Prefix every toolbar-UI URL starts with.
pub const UI_URL_PREFIX: &str = "shiper://ui/";

/// The fixed table: URL path (under `shiper://ui`) -> file contents.
const UI_FILES: &[(&str, &[u8])] = &[
    ("/index.html", include_bytes!("../ui/index.html")),
    ("/js/app.js", include_bytes!("../ui/js/app.js")),
    ("/css/app.css", include_bytes!("../ui/css/app.css")),
];

/// MIME type from a path's extension.
pub fn mime_for(path: &str) -> &'static str {
    let ext = path.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    match ext {
        "html" => "text/html",
        "js" | "mjs" => "text/javascript",
        "css" => "text/css",
        "json" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "txt" => "text/plain",
        _ => "application/octet-stream",
    }
}

/// Looks up a full request URL (`shiper://ui/js/app.js?x#y`). Exact match on host and
/// path only; query and fragment are ignored. `None` -> the caller answers 404.
pub fn lookup(url: &str) -> Option<Asset> {
    let rest = url.strip_prefix("shiper://")?;
    let (host, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    if host != UI_HOST {
        return None;
    }
    let path = path.split(['?', '#']).next().unwrap_or(path);
    UI_FILES
        .iter()
        .find(|(p, _)| *p == path)
        .map(|(p, bytes)| Asset {
            bytes,
            mime: mime_for(p),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serves_the_ui_files() {
        let index = lookup("shiper://ui/index.html").unwrap();
        assert_eq!(index.mime, "text/html");
        assert!(
            std::str::from_utf8(index.bytes)
                .unwrap()
                .contains("js/app.js")
        );
        assert_eq!(
            lookup("shiper://ui/js/app.js").unwrap().mime,
            "text/javascript"
        );
        assert_eq!(lookup("shiper://ui/css/app.css").unwrap().mime, "text/css");
    }

    #[test]
    fn query_and_fragment_are_ignored() {
        assert!(lookup("shiper://ui/index.html?x=1#top").is_some());
        assert!(lookup("shiper://ui/index.html#a?b").is_some());
    }

    #[test]
    fn unknown_paths_are_404() {
        for u in [
            "shiper://ui/nope",
            "shiper://ui/",
            "shiper://ui",
            "shiper://ui/js/../index.html",
            "shiper://ui//index.html",
            "shiper://ui/INDEX.HTML",
            "shiper://ui/index.html/",
            "shiper://ui/%2e%2e/Cargo.toml",
            "shiper://ui/../../Cargo.toml",
            "shiper://other/index.html",
            "shiper://ui.evil/index.html",
            "shiper://ui:80/index.html",
            "http://ui/index.html",
            "shiper:ui/index.html",
            "",
        ] {
            assert_eq!(lookup(u), None, "{u}");
        }
    }

    #[test]
    fn mime_types() {
        assert_eq!(mime_for("/fonts/InstrumentSans.woff2"), "font/woff2");
        assert_eq!(mime_for("/a.svg"), "image/svg+xml");
        assert_eq!(mime_for("/a.json"), "application/json");
        assert_eq!(mime_for("/noext"), "application/octet-stream");
    }

    #[test]
    fn ui_has_no_inline_script_or_style() {
        let html = std::str::from_utf8(lookup(UI_INDEX_URL).unwrap().bytes).unwrap();
        assert!(
            !html.contains("<style"),
            "inline <style> would violate the CSP"
        );
        assert!(
            !html.contains("style="),
            "inline style attribute would violate the CSP"
        );
        assert!(
            !html.contains(" on"),
            "inline event handlers would violate the CSP"
        );
        for tag in html.split("<script").skip(1) {
            assert!(
                tag.trim_start().starts_with("type=\"module\" src="),
                "inline script: {tag}"
            );
        }
    }

    #[test]
    fn csp_is_strict() {
        assert_eq!(
            CSP,
            "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; \
             img-src 'self'; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; \
             form-action 'none'"
        );
        assert!(!CSP.contains("unsafe"));
    }
}
