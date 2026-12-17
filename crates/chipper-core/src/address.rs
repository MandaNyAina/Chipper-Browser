//! Turns what the user typed in the address bar into a URL to load.

const SEARCH: &str = "https://duckduckgo.com/?q=";

/// Resolves address-bar input to a URL string.
///
/// The input is trimmed, then:
/// - empty -> `about:blank`;
/// - `http://` / `https://` (any case) -> kept, with the scheme lowercased;
/// - `about:blank` (any case) -> `about:blank`; `chipper://...` is kept;
/// - any other scheme (`javascript:`, `file:`, `data:`, `chrome:`, `devtools:`, `ftp:`,
///   `view-source:`, other `about:` pages, `http:` without `//`...) is never loaded: the whole
///   input becomes a search query;
/// - `localhost` or an IPv4 address, with optional port/path -> `http://` prefix;
/// - no whitespace and a dot (`example.com`, `example.com:8080/x`) -> `https://` prefix;
/// - anything else -> DuckDuckGo search, percent-encoded like `encodeURIComponent`.
pub fn resolve_input(input: &str) -> String {
    let v = input.trim();
    if v.is_empty() {
        return "about:blank".to_string();
    }
    if let Some((scheme, rest)) = split_scheme(v) {
        let lower = scheme.to_ascii_lowercase();
        return match lower.as_str() {
            "http" | "https" if rest.starts_with("//") => format!("{lower}:{rest}"),
            "chipper" if rest.starts_with("//") => format!("chipper:{rest}"),
            "about" if rest.eq_ignore_ascii_case("blank") => "about:blank".to_string(),
            _ => search(v),
        };
    }
    let has_space = v.chars().any(char::is_whitespace);
    if !has_space && is_local_host(authority_host(v)) {
        return format!("http://{v}");
    }
    if !has_space && v.contains('.') {
        return format!("https://{v}");
    }
    search(v)
}

/// Splits `scheme:rest` when `v` starts with a URL scheme. `host:port` forms (the part after the
/// colon, up to `/?#`, is all digits) are not schemes.
fn split_scheme(v: &str) -> Option<(&str, &str)> {
    let colon = v.find(':')?;
    let scheme = &v[..colon];
    let mut chars = scheme.chars();
    if !chars.next()?.is_ascii_alphabetic()
        || !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
    {
        return None;
    }
    let rest = &v[colon + 1..];
    let port = rest.split(['/', '?', '#']).next().unwrap_or("");
    if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some((scheme, rest))
}

/// The host part of scheme-less input: up to the first `/?#`, minus a `:port` suffix.
fn authority_host(v: &str) -> &str {
    let end = v.find(['/', '?', '#']).unwrap_or(v.len());
    let auth = &v[..end];
    match auth.rsplit_once(':') {
        Some((h, p)) if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) => h,
        _ => auth,
    }
}

fn is_local_host(h: &str) -> bool {
    h.eq_ignore_ascii_case("localhost") || is_ipv4(h)
}

fn is_ipv4(h: &str) -> bool {
    let parts: Vec<&str> = h.split('.').collect();
    parts.len() == 4
        && parts.iter().all(|p| {
            !p.is_empty()
                && p.len() <= 3
                && p.bytes().all(|b| b.is_ascii_digit())
                && p.parse::<u16>().is_ok_and(|n| n <= 255)
        })
}

fn search(q: &str) -> String {
    search_url(q)
}

/// The default engine's search URL for `q`, percent-encoded like `encodeURIComponent`.
/// Used by the address bar and by the home page's Search mode.
pub fn search_url(q: &str) -> String {
    format!("{SEARCH}{}", encode_component(q))
}

/// Percent-encodes `s` like JavaScript's `encodeURIComponent` (UTF-8 bytes; only
/// `A-Za-z0-9 - _ . ! ~ * ' ( )` stay as they are).
pub fn encode_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}
