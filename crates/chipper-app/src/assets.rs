//! Files served under `chipper://ui/` (toolbar), `chipper://blocklist/` (blocklist page)
//! and `chipper://home/` (new-tab page): fixed, compile-time tables, one per host (no
//! filesystem access). Each page loads only files of its own origin (CSP `'self'`), so the
//! shared files (tokens, fonts, icons) are listed under every host.
//!
//! Pure module (no CEF types). `scheme.rs` turns a lookup into a CEF response.

/// Content-Security-Policy sent with every `chipper://` response.
/// Stricter than the spec string: also forbids framing (clickjacking), `<base>` and form
/// submissions.
pub const CSP: &str = "default-src 'none'; style-src 'self'; script-src 'self'; font-src 'self'; img-src 'self'; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/// An embedded file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Asset {
    pub bytes: &'static [u8],
    pub mime: &'static str,
}

/// Host part of the toolbar UI URLs (`chipper://ui/...`).
pub const UI_HOST: &str = "ui";
/// URL loaded by the toolbar view.
pub const UI_INDEX_URL: &str = "chipper://ui/index.html";
/// Prefix every toolbar-UI URL starts with.
pub const UI_URL_PREFIX: &str = "chipper://ui/";

/// Host of the blocklist page (`chipper://blocklist/`).
pub const BLOCKLIST_HOST: &str = crate::internal_pages::BLOCKLIST_HOST;
/// Host of the home page (`chipper://home/`).
pub const HOME_HOST: &str = crate::internal_pages::HOME_HOST;

const TOKENS_CSS: &[u8] = include_bytes!("../ui/css/tokens.css");
const ICONS_SVG: &[u8] = include_bytes!("../ui/icons.svg");
const FONT_NUNITO: &[u8] = include_bytes!("../ui/fonts/Nunito-Variable.woff2");

/// Toolbar files: URL path (under `chipper://ui`) -> contents.
const UI_FILES: &[(&str, &[u8])] = &[
    ("/index.html", include_bytes!("../ui/index.html")),
    ("/js/app.js", include_bytes!("../ui/js/app.js")),
    ("/css/app.css", include_bytes!("../ui/css/app.css")),
    ("/css/tokens.css", TOKENS_CSS),
    ("/icons.svg", ICONS_SVG),
    ("/fonts/Nunito-Variable.woff2", FONT_NUNITO),
    (
        "/img/favicon-mark.png",
        include_bytes!("../ui/img/favicon-mark.png"),
    ),
];

/// Blocklist page files: URL path (under `chipper://blocklist`) -> contents. The page
/// itself is the bare host (`chipper://blocklist/`).
const BLOCKLIST_FILES: &[(&str, &[u8])] = &[
    ("/", include_bytes!("../ui/blocklist.html")),
    ("/js/blocklist.js", include_bytes!("../ui/js/blocklist.js")),
    (
        "/css/blocklist.css",
        include_bytes!("../ui/css/blocklist.css"),
    ),
    ("/css/tokens.css", TOKENS_CSS),
    ("/icons.svg", ICONS_SVG),
    ("/fonts/Nunito-Variable.woff2", FONT_NUNITO),
];

/// Home page files: URL path (under `chipper://home`) -> contents. The page itself is the
/// bare host (`chipper://home/`).
const HOME_FILES: &[(&str, &[u8])] = &[
    ("/", include_bytes!("../ui/home.html")),
    ("/js/home.js", include_bytes!("../ui/js/home.js")),
    ("/css/home.css", include_bytes!("../ui/css/home.css")),
    ("/css/tokens.css", TOKENS_CSS),
    ("/icons.svg", ICONS_SVG),
    ("/fonts/Nunito-Variable.woff2", FONT_NUNITO),
    (
        "/img/logo-mark.png",
        include_bytes!("../ui/img/logo-mark.png"),
    ),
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

/// Looks up a full request URL (`chipper://ui/js/app.js?x#y`). Exact match on host and
/// path only; query and fragment are ignored. `None` -> the caller answers 404.
pub fn lookup(url: &str) -> Option<Asset> {
    let rest = url.strip_prefix("chipper://")?;
    let (host, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let table = match host {
        UI_HOST => UI_FILES,
        BLOCKLIST_HOST => BLOCKLIST_FILES,
        HOME_HOST => HOME_FILES,
        _ => return None,
    };
    let path = path.split(['?', '#']).next().unwrap_or(path);
    table
        .iter()
        .find(|(p, _)| *p == path)
        .map(|(p, bytes)| Asset {
            bytes,
            // The page at "/" has no extension.
            mime: if *p == "/" { "text/html" } else { mime_for(p) },
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serves_the_ui_files() {
        let index = lookup("chipper://ui/index.html").unwrap();
        assert_eq!(index.mime, "text/html");
        assert!(
            std::str::from_utf8(index.bytes)
                .unwrap()
                .contains("js/app.js")
        );
        assert_eq!(
            lookup("chipper://ui/js/app.js").unwrap().mime,
            "text/javascript"
        );
        assert_eq!(lookup("chipper://ui/css/app.css").unwrap().mime, "text/css");
        assert_eq!(
            lookup("chipper://ui/css/tokens.css").unwrap().mime,
            "text/css"
        );
        assert_eq!(
            lookup("chipper://ui/icons.svg").unwrap().mime,
            "image/svg+xml"
        );
        for host in ["ui", "blocklist", "home"] {
            let a = lookup(&format!("chipper://{host}/fonts/Nunito-Variable.woff2")).unwrap();
            assert_eq!(a.mime, "font/woff2", "{host}");
            assert_eq!(&a.bytes[..4], b"wOF2", "{host}");
            // The retired fonts are gone.
            for old in ["InstrumentSans-Variable", "DMMono-Regular", "DMMono-Medium"] {
                assert_eq!(lookup(&format!("chipper://{host}/fonts/{old}.woff2")), None);
            }
        }
    }

    #[test]
    fn serves_the_blocklist_page_and_its_files_only() {
        for u in [
            "chipper://blocklist/",
            "chipper://blocklist",
            "chipper://blocklist/?x#y",
        ] {
            let page = lookup(u).unwrap();
            assert_eq!(page.mime, "text/html", "{u}");
            assert!(
                std::str::from_utf8(page.bytes)
                    .unwrap()
                    .contains("js/blocklist.js")
            );
        }
        assert_eq!(
            lookup("chipper://blocklist/js/blocklist.js").unwrap().mime,
            "text/javascript"
        );
        assert_eq!(
            lookup("chipper://blocklist/css/blocklist.css")
                .unwrap()
                .mime,
            "text/css"
        );
        // Each host serves only its own page and scripts.
        for u in [
            "chipper://blocklist/index.html",
            "chipper://blocklist/js/app.js",
            "chipper://blocklist/css/app.css",
            "chipper://ui/blocklist.html",
            "chipper://ui/js/blocklist.js",
            "chipper://BLOCKLIST/",
            "chipper://blocklist:1/",
        ] {
            assert_eq!(lookup(u), None, "{u}");
        }
    }

    #[test]
    fn serves_the_home_page_and_its_files_only() {
        for u in ["chipper://home/", "chipper://home", "chipper://home/?x#y"] {
            let page = lookup(u).unwrap();
            assert_eq!(page.mime, "text/html", "{u}");
            assert!(
                std::str::from_utf8(page.bytes)
                    .unwrap()
                    .contains("js/home.js")
            );
        }
        assert_eq!(
            lookup("chipper://home/js/home.js").unwrap().mime,
            "text/javascript"
        );
        assert_eq!(
            lookup("chipper://home/css/home.css").unwrap().mime,
            "text/css"
        );
        let mark = lookup("chipper://home/img/logo-mark.png").unwrap();
        assert_eq!(mark.mime, "image/png");
        assert_eq!(&mark.bytes[..4], b"\x89PNG");
        assert_eq!(
            lookup("chipper://ui/img/favicon-mark.png").unwrap().mime,
            "image/png"
        );
        // Each host serves only its own page and scripts.
        for u in [
            "chipper://home/index.html",
            "chipper://home/js/app.js",
            "chipper://home/js/blocklist.js",
            "chipper://home/css/blocklist.css",
            "chipper://blocklist/js/home.js",
            "chipper://ui/js/home.js",
            "chipper://ui/home.html",
            "chipper://HOME/",
            "chipper://home:1/",
            "chipper://homepage/",
            "chipper://home/img/logo-transparent.png",
        ] {
            assert_eq!(lookup(u), None, "{u}");
        }
    }

    #[test]
    fn query_and_fragment_are_ignored() {
        assert!(lookup("chipper://ui/index.html?x=1#top").is_some());
        assert!(lookup("chipper://ui/index.html#a?b").is_some());
    }

    #[test]
    fn unknown_paths_are_404() {
        for u in [
            "chipper://ui/nope",
            "chipper://ui/",
            "chipper://ui",
            "chipper://ui/js/../index.html",
            "chipper://ui//index.html",
            "chipper://ui/INDEX.HTML",
            "chipper://ui/index.html/",
            "chipper://ui/%2e%2e/Cargo.toml",
            "chipper://ui/../../Cargo.toml",
            "chipper://other/index.html",
            "chipper://blocklist/nope",
            "chipper://blocklist/js/../index.html",
            "chipper://ui.evil/index.html",
            "chipper://ui:80/index.html",
            "http://ui/index.html",
            "chipper:ui/index.html",
            "",
        ] {
            assert_eq!(lookup(u), None, "{u}");
        }
    }

    #[test]
    fn mime_types() {
        assert_eq!(mime_for("/fonts/Nunito-Variable.woff2"), "font/woff2");
        assert_eq!(mime_for("/a.svg"), "image/svg+xml");
        assert_eq!(mime_for("/a.json"), "application/json");
        assert_eq!(mime_for("/noext"), "application/octet-stream");
    }

    /// True if some tag of `html` has an `on...=` attribute (an inline event handler).
    fn has_inline_handler(html: &str) -> bool {
        html.split('<').skip(1).any(|tag| {
            let tag = tag.split('>').next().unwrap_or("");
            tag.split(|c: char| c.is_whitespace()).skip(1).any(|attr| {
                let a = attr.to_ascii_lowercase();
                a.starts_with("on") && a.contains('=')
            })
        })
    }

    #[test]
    fn inline_handler_detector_works() {
        assert!(has_inline_handler("<a href=x onclick=\"f()\">"));
        assert!(has_inline_handler("<img\nonerror=x src=y>"));
        assert!(!has_inline_handler(
            "<p>Turn it on or off</p><a href=\"#one\">"
        ));
    }

    #[test]
    fn pages_have_no_inline_script_or_style() {
        for url in [UI_INDEX_URL, "chipper://blocklist/", "chipper://home/"] {
            let html = std::str::from_utf8(lookup(url).unwrap().bytes).unwrap();
            assert!(
                !html.contains("<style"),
                "{url}: inline <style> would violate the CSP"
            );
            assert!(
                !html.contains("style="),
                "{url}: inline style attribute would violate the CSP"
            );
            assert!(
                !has_inline_handler(html),
                "{url}: inline event handlers would violate the CSP"
            );
            assert!(!html.contains("javascript:"), "{url}");
            assert!(
                !html.contains("http://") && !html.contains("https://"),
                "{url}: external"
            );
            for tag in html.split("<script").skip(1) {
                assert!(
                    tag.trim_start().starts_with("type=\"module\" src="),
                    "{url}: inline script: {tag}"
                );
            }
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
