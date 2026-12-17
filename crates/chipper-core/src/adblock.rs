//! Ad/tracker blocking engine (wraps Brave's `adblock` crate) and list-refresh policy.
//!
//! This module is pure logic: it never touches the network. The real filter lists
//! (EasyList, EasyPrivacy, ...) are fetched, cached and scheduled in Task 5 (`chipper-app`),
//! which uses [`cache_is_stale`] and [`retry_delay`] to decide when to refresh.

use std::time::{Duration, SystemTime};

use adblock::lists::{FilterSet, ParseOptions};
use adblock::request::Request;
use adblock::Engine;
use thiserror::Error;

/// Error returned when a serialized engine cannot be loaded.
#[derive(Debug, Error)]
#[error("invalid or incompatible serialized ad engine: {0}")]
pub struct DeserializeError(String);

/// A compiled set of ad-blocking rules, safe to share between threads.
///
/// Two engines are built from the same lists:
/// - `engine`: the lists as written, for sub-resources ([`AdEngine::check`]);
/// - `popup`: only the rules that name `$popup` / `$document` (or `$all`), rewritten by
///   [`popup_rules`], for popup targets and top-level navigations of popup tabs
///   ([`AdEngine::check_popup`]).
///
/// Why a second engine: the `adblock` crate has no `popup` request type (its source says
/// "TODO Could also include popup") and does not apply a `$popup` rule to anything, so
/// EasyList's ~2 800 `$popup` rules and AdGuard Popups would otherwise never fire; and
/// documents must stay out of `check` (the user navigating somewhere is not an ad).
pub struct AdEngine {
    engine: Engine,
    popup: Engine,
    /// Regex rules left out because they do not compile (see [`drop_bad_regex`]).
    dropped_regex: usize,
}

// The engine is shared across CEF IO threads; fail the build if that ever stops holding
// (e.g. someone enables adblock's `single-thread` feature).
const fn _assert_sync<T: Send + Sync>() {}
const _: () = _assert_sync::<AdEngine>();

impl AdEngine {
    /// Builds an engine from a single list text (Adblock Plus / uBlock syntax).
    pub fn from_rules(rules: &str) -> Self {
        Self::from_filter_lists(&[rules])
    }

    /// Builds an engine from several list texts (e.g. EasyList + EasyPrivacy).
    pub fn from_filter_lists(lists: &[&str]) -> Self {
        let mut set = FilterSet::new(false);
        let mut popup_set = FilterSet::new(false);
        let mut dropped_regex = 0;
        for list in lists {
            // Regex rules that cannot compile (lookahead, backreferences) are removed
            // first: the crate fuses the regex rules of an engine into one set, and one
            // that fails to compile silently disables the others grouped with it.
            let (list, dropped) = drop_bad_regex(list);
            dropped_regex += dropped;
            // Parse results are intentionally ignored: invalid/unsupported lines are skipped
            // so one bad line in a downloaded list cannot disable the whole engine.
            set.add_filter_list(list.to_string(), ParseOptions::default());
            popup_set.add_filter_list(popup_rules(&list), ParseOptions::default());
        }
        Self {
            engine: Engine::new_with_filter_set(set),
            popup: Engine::new_with_filter_set(popup_set),
            dropped_regex,
        }
    }

    /// How many regex rules were left out of this engine because they do not compile.
    pub fn dropped_regex(&self) -> usize {
        self.dropped_regex
    }

    /// Restores an engine produced by [`AdEngine::serialize`].
    pub fn from_serialized(bytes: &[u8]) -> Result<Self, DeserializeError> {
        let bad = |m: &str| DeserializeError(m.to_string());
        let rest = bytes
            .strip_prefix(MAGIC)
            .ok_or_else(|| bad("unknown engine format"))?;
        let (dropped, rest) = rest.split_at_checked(8).ok_or_else(|| bad("truncated"))?;
        let dropped_regex = u64::from_le_bytes(dropped.try_into().map_err(|_| bad("truncated"))?);
        let (len, rest) = rest.split_at_checked(8).ok_or_else(|| bad("truncated"))?;
        let len = u64::from_le_bytes(len.try_into().map_err(|_| bad("truncated"))?);
        let len = usize::try_from(len).map_err(|_| bad("truncated"))?;
        let (main, popup) = rest.split_at_checked(len).ok_or_else(|| bad("truncated"))?;
        let load = |b: &[u8]| {
            let mut e = Engine::default();
            e.deserialize(b)
                .map_err(|e| DeserializeError(format!("{e:?}")))?;
            Ok::<_, DeserializeError>(e)
        };
        Ok(Self {
            engine: load(main)?,
            popup: load(popup)?,
            dropped_regex: usize::try_from(dropped_regex).unwrap_or(usize::MAX),
        })
    }

    /// Serializes both compiled engines for on-disk caching: [`MAGIC`], the length of the
    /// main engine (u64, little endian), the main engine, then the popup engine.
    pub fn serialize(&self) -> Vec<u8> {
        let main = self.engine.serialize();
        let popup = self.popup.serialize();
        let mut out = Vec::with_capacity(MAGIC.len() + 16 + main.len() + popup.len());
        out.extend_from_slice(MAGIC);
        out.extend_from_slice(&(self.dropped_regex as u64).to_le_bytes());
        out.extend_from_slice(&(main.len() as u64).to_le_bytes());
        out.extend_from_slice(&main);
        out.extend_from_slice(&popup);
        out
    }

    /// Whether a popup / new-window target, or a top-level navigation of a tab a page
    /// opened, is an ad: `url` is checked as a document, with the opener page as source (so
    /// `$third-party` and `$domain=` work), against the popup engine only (see the type
    /// doc). Never true for non-web URLs. An empty or non-web opener counts as first-party.
    pub fn check_popup(&self, url: &str, opener_url: &str) -> bool {
        if !is_web_url(url) {
            return false;
        }
        let source = if is_web_url(opener_url) {
            opener_url
        } else {
            url
        };
        match Request::new(url, source, "document", "get") {
            Ok(req) => self.popup.check_network_request(&req).should_block(),
            Err(_) => false,
        }
    }

    /// Whether the request should be blocked. `resource_type` is a CEF-style name
    /// (`script`, `image`, `sub_frame`, `xhr`, `websocket`, ...); unknown names are
    /// treated as `other`. Non-web or unparsable URLs are never blocked.
    ///
    /// Top-level navigations (`document` / `main_frame`) are NEVER blocked here: the user
    /// navigating to a site explicitly is not an ad. Whole-site blocking is the job of the
    /// user's own blocklist, which `decision::should_block` evaluates first.
    ///
    /// If `source_url` is empty or not http(s)/ws(s) (e.g. `about:blank`), the request is
    /// treated as first-party (the URL's own origin is used as the source). This is the
    /// safer default for a browser: the crate's own fallback would make every such request
    /// third-party and break pages through `$third-party` rules.
    pub fn check(&self, url: &str, source_url: &str, resource_type: &str) -> bool {
        if !is_web_url(url) {
            return false;
        }
        // Ad rules never apply to top-level documents (see the doc comment above).
        let rtype = map_resource_type(resource_type);
        if rtype == "document" {
            return false;
        }
        let source = if is_web_url(source_url) {
            source_url
        } else {
            url
        };
        match Request::new(url, source, rtype, "get") {
            Ok(req) => self.engine.check_network_request(&req).should_block(),
            Err(_) => false,
        }
    }
}

/// Prefix of a serialized [`AdEngine`] (format version 3: u64 count of dropped regex rules,
/// u64 length of the main engine, main engine, popup engine).
const MAGIC: &[u8] = b"CHIPPER-ADENGINE-3\0";

/// Option names (lowercase) that make a rule a popup / document rule.
const POPUP_TYPES: [&str; 4] = ["popup", "document", "doc", "all"];
/// Options kept as they are on a rewritten rule (they select who is concerned, not what).
const KEPT_OPTIONS: [&str; 11] = [
    "third-party",
    "3p",
    "~third-party",
    "~3p",
    "first-party",
    "1p",
    "~first-party",
    "~1p",
    "important",
    "match-case",
    "strict3p",
];

/// Rewrites the popup / document rules of a filter list for the popup engine; every other
/// line is dropped.
///
/// A network rule is kept when its options contain `popup`, `document` (`doc`) or `all`, or
/// when it is a plain host rule (`||host^`, optionally with context options only).
/// Those type options are replaced by a single `document` (the crate's only top-level
/// type), and the other options are kept when they only restrict the context:
/// `third-party` / `first-party` (and their `~` and `1p` / `3p` forms), `important`,
/// `match-case` and `domain=...` / `denyallow=...`. A rule with any other option (a
/// resource type such as `script`, `csp=`, `redirect=`, `removeparam`, `cookie`...) is
/// dropped: it is not a pure popup rule. Exceptions (`@@`) are rewritten the same way, so
/// `@@||site.example^$popup` still allows the popup. Cosmetic rules, comments and headers
/// are dropped.
///
/// Example: `||omg10.com^$popup,third-party` becomes `||omg10.com^$document,third-party`.
pub fn popup_rules(list: &str) -> String {
    let mut out = String::new();
    for line in list.lines() {
        if let Some(rule) = rewrite_popup_rule(line.trim()) {
            out.push_str(&rule);
            out.push('\n');
        }
    }
    out
}

fn rewrite_popup_rule(line: &str) -> Option<String> {
    if line.is_empty() || line.starts_with('!') || line.starts_with('[') {
        return None;
    }
    // Cosmetic / scriptlet / HTML filtering rules (`##`, `#@#`, `#?#`, `#$#`, `#%#`, `$$`).
    if [
        "##", "#@#", "#?#", "#$#", "#%#", "#@$#", "#@%#", "#@?#", "$$", "$@$",
    ]
    .iter()
    .any(|m| line.contains(m))
    {
        return None;
    }
    let (pattern, options) = match line.rsplit_once('$') {
        Some(split) => split,
        // No options at all: only a plain host rule (`||host^`) is kept (R3).
        None if is_plain_host_rule(line) => return Some(format!("{line}$document")),
        None => return None,
    };
    // `$` inside a pattern (regex end anchor, `/x$/`) is not an options separator.
    if pattern.is_empty() && !line.starts_with("@@") {
        return None;
    }
    if options.is_empty()
        || !options
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_~=|.,*:-/+".contains(&b))
    {
        return None;
    }
    let mut kept: Vec<&str> = Vec::new();
    let mut popup = false;
    for opt in options.split(',') {
        let name = opt.split('=').next().unwrap_or(opt).to_ascii_lowercase();
        if POPUP_TYPES.contains(&name.as_str()) && !opt.contains('=') {
            popup = true;
        } else if KEPT_OPTIONS.contains(&name.as_str())
            || matches!(name.as_str(), "domain" | "from" | "denyallow") && opt.contains('=')
        {
            kept.push(opt);
        } else {
            return None;
        }
    }
    // A host rule with only context options (`||host^$third-party`) is a plain host rule too.
    if !popup && is_plain_host_rule(pattern) {
        popup = true;
    }
    if !popup {
        return None;
    }
    let mut rule = format!("{pattern}$document");
    for opt in kept {
        rule.push(',');
        rule.push_str(opt);
    }
    Some(rule)
}

/// `||host^` or `@@||host^`: a rule that blocks a whole host and names no resource type.
/// uBlock and AdGuard apply these to documents too, so they also apply to script-opened
/// popups (hosts such as mybestcpm, re3r, 1osb only have this kind of rule).
fn is_plain_host_rule(pattern: &str) -> bool {
    let p = pattern.strip_prefix("@@").unwrap_or(pattern);
    let Some(host) = p.strip_prefix("||").and_then(|h| h.strip_suffix('^')) else {
        return false;
    };
    !host.is_empty()
        && host.contains('.')
        && host
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
}

/// The regex of a `/regex/` network rule (`@@` and `$options` allowed), if `line` is one.
fn regex_of_rule(line: &str) -> Option<&str> {
    let l = line.strip_prefix("@@").unwrap_or(line);
    if !l.starts_with('/') || l.contains("##") || l.contains("#@#") || l.contains("#?#") {
        return None;
    }
    let body = if l.len() >= 3 && l.ends_with('/') {
        l
    } else {
        let (p, _opts) = l.rsplit_once("/$")?;
        &l[..p.len() + 1]
    };
    (body.len() >= 3).then(|| &body[1..body.len() - 1])
}

/// Removes the regex rules of `list` that the `regex` crate cannot compile (lookahead
/// `(?=`, `(?!`, lookbehind, backreferences: about 20 in the AdGuard lists, among them the
/// fss.lol loader rule) and returns the list plus how many were removed. Checked one by one
/// BEFORE the engine is built: with the optimised engine one rule that fails to compile
/// takes down the whole regex set it is grouped with, silently disabling the others.
/// Returns the list unchanged (no copy) when every regex rule compiles.
///
/// Option: those rules could still be matched with `fancy-regex` (lookaround and
/// backreferences) as a small second-stage matcher, blocking only, without changing the
/// engine's structure; not done here.
pub fn drop_bad_regex(list: &str) -> (std::borrow::Cow<'_, str>, usize) {
    let bad = |line: &str| {
        regex_of_rule(line.trim_end()).is_some_and(|re| regex::Regex::new(re).is_err())
    };
    if !list.lines().any(bad) {
        return (std::borrow::Cow::Borrowed(list), 0);
    }
    let mut out = String::with_capacity(list.len());
    let mut dropped = 0;
    for line in list.lines() {
        if bad(line) {
            dropped += 1;
        } else {
            out.push_str(line);
            out.push('\n');
        }
    }
    (std::borrow::Cow::Owned(out), dropped)
}

/// Whether `url` is on another site (registrable domain) than the page `from_url`, by the
/// engine's own third-party rule. False when either is not a web URL.
pub fn is_cross_site(url: &str, from_url: &str) -> bool {
    if !is_web_url(url) || !is_web_url(from_url) {
        return false;
    }
    Request::new(url, from_url, "document", "get").is_ok_and(|r| r.is_third_party)
}

/// True for http, https, ws and wss URLs only.
pub(crate) fn is_web_url(url: &str) -> bool {
    url::Url::parse(url)
        .map(|u| matches!(u.scheme(), "http" | "https" | "ws" | "wss") && u.host_str().is_some())
        .unwrap_or(false)
}

fn map_resource_type(t: &str) -> &'static str {
    match t.to_ascii_lowercase().as_str() {
        // Mapped only so `check` can short-circuit it: documents are never ad-blocked.
        "document" | "main_frame" => "document",
        "object" | "object_subrequest" => "object",
        "subdocument" | "sub_frame" => "subdocument",
        "script" => "script",
        "image" => "image",
        "stylesheet" => "stylesheet",
        "font" => "font",
        "media" => "media",
        "xhr" | "xmlhttprequest" | "fetch" => "xmlhttprequest",
        "websocket" => "websocket",
        "ping" => "ping",
        _ => "other",
    }
}

const WEEK: Duration = Duration::from_secs(7 * 24 * 3600);

/// Whether a cached list last modified at `modified` is older than 7 days at `now`.
/// A modification time in the future is never stale.
pub fn cache_is_stale(modified: SystemTime, now: SystemTime) -> bool {
    now.duration_since(modified)
        .map(|age| age > WEEK)
        .unwrap_or(false)
}

/// Delay before retry number `attempt` (0-based) of a failed list download:
/// 1, 5, then 30 minutes for every later attempt.
pub fn retry_delay(attempt: u32) -> Duration {
    let minutes = match attempt {
        0 => 1,
        1 => 5,
        _ => 30,
    };
    Duration::from_secs(minutes * 60)
}
