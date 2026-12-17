//! Content languages: the macOS preferred-language list turned into the value CEF takes as
//! `accept_language_list` (it feeds both the `Accept-Language` request header and
//! `navigator.languages`).
//!
//! Chipper tells sites the languages the user configured in System Settings, in the same
//! shape Chromium itself uses (`fr-FR,fr,en-US,en`): each tag, then its bare language
//! once. With no usable preference it falls back to [`FALLBACK`]. Nothing else about the
//! machine is exposed by this.

/// Used when macOS reports no usable language.
pub const FALLBACK: &str = "en-US,en";

/// At most this many entries reach the header (a long list is a fingerprint on its own).
const MAX_ENTRIES: usize = 6;

/// One BCP-47 tag from macOS (`en-MG`, `zh-Hans-CN`, `fr`), cleaned for Chromium: script
/// subtags dropped (`zh-Hans-CN` is `zh-CN`; a bare `zh-Hans` is `zh`), case normalised
/// (`en-us` is `en-US`), anything after the region ignored. `None` for anything that is
/// not a plain language tag.
pub fn normalize_tag(raw: &str) -> Option<String> {
    let mut parts = raw.trim().split(['-', '_']);
    let lang = parts.next()?;
    if !(2..=3).contains(&lang.len()) || !lang.bytes().all(|b| b.is_ascii_alphabetic()) {
        return None;
    }
    let mut out = lang.to_ascii_lowercase();
    for p in parts {
        let alpha = p.bytes().all(|b| b.is_ascii_alphabetic());
        let digit = p.bytes().all(|b| b.is_ascii_digit());
        if p.len() == 4 && alpha {
            continue; // script (Hans, Latn)
        }
        let region = (p.len() == 2 && alpha) || (p.len() == 3 && digit);
        if !region {
            return None; // variants, extensions, junk
        }
        out.push('-');
        out.push_str(&p.to_ascii_uppercase());
        break;
    }
    Some(out)
}

/// The `accept_language_list` value for `preferred` (macOS `preferredLanguages`, best
/// first): [`FALLBACK`] when nothing usable is in it.
pub fn accept_language_list(preferred: &[String]) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut push = |s: String| {
        if !out.contains(&s) {
            out.push(s);
        }
    };
    for tag in preferred.iter().filter_map(|t| normalize_tag(t)) {
        let base = tag.split('-').next().unwrap_or("").to_string();
        push(tag);
        push(base);
    }
    out.truncate(MAX_ENTRIES);
    if out.is_empty() {
        FALLBACK.to_string()
    } else {
        out.join(",")
    }
}
