//! The home page's submission: turns what the user typed on `chipper://home` into the URL
//! to load. Pure; the page sends only a mode and a text, never a URL.

/// Where "Ask" sends the prompt: `<ASK_BASE_URL>?q=<percent-encoded text>`.
///
/// This is a product decision, which the owner may change (another assistant, another
/// address); nothing else in the code names the target.
pub const ASK_BASE_URL: &str = "https://claude.ai/new";

/// Longest accepted text, in characters.
pub const MAX_TEXT_CHARS: usize = 4000;

/// Longest percent-encoded query (the part after `?q=`), in bytes. Servers and CDNs refuse
/// request lines of roughly 8 KB and more (414); non-Latin text and emoji encode to 6 to 12
/// bytes per character, so 4000 characters can be tens of KB. A longer text is cut (see
/// [`submission_url`]), on a character boundary, rather than sent to fail.
pub const MAX_ENCODED_QUERY_BYTES: usize = 7000;

/// What the segmented control selects.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// Web search with the default engine.
    Search,
    /// Send the text as a prompt (see [`ASK_BASE_URL`]).
    Ask,
}

impl Mode {
    /// `"search"` or `"ask"` (exact, lowercase); anything else is `None`.
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "search" => Some(Self::Search),
            "ask" => Some(Self::Ask),
            _ => None,
        }
    }
}

/// Why a submission is refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HomeError {
    /// Nothing but whitespace.
    Empty,
    /// More than [`MAX_TEXT_CHARS`] characters.
    TooLong,
    /// A control character other than a newline or a tab.
    ControlChars,
}

impl std::fmt::Display for HomeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Empty => "nothing to send",
            Self::TooLong => "the text is too long",
            Self::ControlChars => "the text contains control characters",
        })
    }
}

impl std::error::Error for HomeError {}

/// Checks `text` and returns it trimmed: not empty, at most [`MAX_TEXT_CHARS`] characters
/// (counted before trimming), no control character except `\\n` and `\\t`.
pub fn validate_text(text: &str) -> Result<&str, HomeError> {
    if text.chars().nth(MAX_TEXT_CHARS).is_some() {
        return Err(HomeError::TooLong);
    }
    if text
        .chars()
        .any(|c| c.is_control() && c != '\n' && c != '\t')
    {
        return Err(HomeError::ControlChars);
    }
    let t = text.trim();
    if t.is_empty() {
        return Err(HomeError::Empty);
    }
    Ok(t)
}

/// The URL to load for a submission.
///
/// - [`Mode::Search`]: the default engine's search URL; line breaks and tabs become single
///   spaces first (the search box is one line).
/// - [`Mode::Ask`]: [`ASK_BASE_URL`] + `?q=` + the text, percent-encoded like
///   `encodeURIComponent` (a line break is `%0A`).
pub fn submission_url(mode: Mode, text: &str) -> Result<String, HomeError> {
    let text = validate_text(text)?;
    Ok(match mode {
        Mode::Search => {
            let one_line = text.split_whitespace().collect::<Vec<_>>().join(" ");
            crate::address::search_url(fit_encoded(&one_line))
        }
        Mode::Ask => format!(
            "{ASK_BASE_URL}?q={}",
            crate::address::encode_component(fit_encoded(text))
        ),
    })
}

/// The longest prefix of `text` (whole characters) whose percent-encoding fits
/// [`MAX_ENCODED_QUERY_BYTES`], without trailing whitespace.
fn fit_encoded(text: &str) -> &str {
    let mut used = 0;
    let mut end = text.len();
    for (i, c) in text.char_indices() {
        let mut buf = [0u8; 4];
        used += crate::address::encode_component(c.encode_utf8(&mut buf)).len();
        if used > MAX_ENCODED_QUERY_BYTES {
            end = i;
            break;
        }
    }
    text[..end].trim_end()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ask(t: &str) -> String {
        submission_url(Mode::Ask, t).unwrap()
    }

    #[test]
    fn ask_url_is_encoded_exactly() {
        assert_eq!(ask("hello"), "https://claude.ai/new?q=hello");
        assert_eq!(ask("hello world"), "https://claude.ai/new?q=hello%20world");
        assert_eq!(
            ask("café à l'été"),
            "https://claude.ai/new?q=caf%C3%A9%20%C3%A0%20l'%C3%A9t%C3%A9"
        );
        assert_eq!(ask("a&b=c"), "https://claude.ai/new?q=a%26b%3Dc");
        assert_eq!(ask("C# 100%"), "https://claude.ai/new?q=C%23%20100%25");
        assert_eq!(
            ask("l1\nl2\n\nl3"),
            "https://claude.ai/new?q=l1%0Al2%0A%0Al3"
        );
        assert_eq!(ask("ok 😀"), "https://claude.ai/new?q=ok%20%F0%9F%98%80");
        assert_eq!(
            ask("a?b/c:d+e"),
            "https://claude.ai/new?q=a%3Fb%2Fc%3Ad%2Be"
        );
        assert_eq!(ask("tab\there"), "https://claude.ai/new?q=tab%09here");
    }

    fn q_len(url: &str) -> usize {
        url.split_once("?q=").unwrap().1.len()
    }

    #[test]
    fn the_encoded_query_is_capped_on_a_character_boundary() {
        // 4000 CJK characters would be 36 000 bytes encoded.
        let cjk = "日".repeat(4000);
        let u = ask(&cjk);
        assert!(q_len(&u) <= MAX_ENCODED_QUERY_BYTES);
        assert_eq!(
            q_len(&u),
            9 * (MAX_ENCODED_QUERY_BYTES / 9),
            "whole characters only"
        );
        assert!(u.ends_with("%E6%97%A5"), "never a cut escape");
        // Emoji (12 bytes each).
        let u = ask(&"😀".repeat(2000));
        assert!(q_len(&u) <= MAX_ENCODED_QUERY_BYTES);
        assert!(u.ends_with("%F0%9F%98%80"));
        // Accents and spaces, mixed.
        let u = ask(&"é ".repeat(2000));
        assert!(q_len(&u) <= MAX_ENCODED_QUERY_BYTES);
        assert!(!u.ends_with("%20"), "no trailing space");
        // Search is capped alike.
        let u = submission_url(Mode::Search, &"日".repeat(4000)).unwrap();
        assert!(q_len(&u) <= MAX_ENCODED_QUERY_BYTES);
    }

    #[test]
    fn a_short_text_is_not_cut() {
        let t = "é".repeat(1000); // 6000 bytes encoded
        assert_eq!(q_len(&ask(&t)), 6000);
    }

    #[test]
    fn ask_base_url_is_the_single_constant() {
        assert!(ask("x").starts_with(&format!("{ASK_BASE_URL}?q=")));
    }

    #[test]
    fn search_uses_the_address_bar_engine() {
        let u = submission_url(Mode::Search, "rust lang & more").unwrap();
        assert_eq!(u, crate::address::search_url("rust lang & more"));
        assert!(u.starts_with("https://duckduckgo.com/?q=rust%20lang%20%26%20more"));
        // Always a search, even for something that looks like an address.
        assert_eq!(
            submission_url(Mode::Search, "example.com").unwrap(),
            "https://duckduckgo.com/?q=example.com"
        );
        assert_eq!(
            submission_url(Mode::Search, "javascript:alert(1)").unwrap(),
            "https://duckduckgo.com/?q=javascript%3Aalert(1)"
        );
        // One line: line breaks and tabs collapse to a space.
        assert_eq!(
            submission_url(Mode::Search, "a\nb\t c").unwrap(),
            "https://duckduckgo.com/?q=a%20b%20c"
        );
    }

    #[test]
    fn text_is_trimmed() {
        assert_eq!(ask("  hi \n"), "https://claude.ai/new?q=hi");
        assert_eq!(validate_text("  hi \n"), Ok("hi"));
    }

    #[test]
    fn empty_and_blank_are_refused() {
        for m in [Mode::Search, Mode::Ask] {
            for t in ["", " ", "\n\t  \n"] {
                assert_eq!(submission_url(m, t), Err(HomeError::Empty), "{t:?}");
            }
        }
    }

    #[test]
    fn length_cap_counts_characters() {
        let ok = "é".repeat(MAX_TEXT_CHARS);
        assert!(submission_url(Mode::Ask, &ok).is_ok());
        let long = "é".repeat(MAX_TEXT_CHARS + 1);
        for m in [Mode::Search, Mode::Ask] {
            assert_eq!(submission_url(m, &long), Err(HomeError::TooLong));
        }
        // Spaces count too (the cap is checked before trimming).
        let padded = format!("{}x", " ".repeat(MAX_TEXT_CHARS));
        assert_eq!(validate_text(&padded), Err(HomeError::TooLong));
    }

    #[test]
    fn control_characters_are_refused() {
        for t in [
            "a\0b",
            "a\u{7}b",
            "a\rb",
            "a\u{1b}[31m",
            "a\u{7f}",
            "a\u{85}b",
            "a\u{9f}",
        ] {
            for m in [Mode::Search, Mode::Ask] {
                assert_eq!(submission_url(m, t), Err(HomeError::ControlChars), "{t:?}");
            }
        }
    }

    #[test]
    fn mode_parse_is_exact() {
        assert_eq!(Mode::parse("search"), Some(Mode::Search));
        assert_eq!(Mode::parse("ask"), Some(Mode::Ask));
        for s in ["", "Search", "ASK", " ask", "ask ", "url", "go"] {
            assert_eq!(Mode::parse(s), None, "{s:?}");
        }
    }
}
