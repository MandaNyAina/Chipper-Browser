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
pub struct AdEngine {
    engine: Engine,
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
        for list in lists {
            // Parse results are intentionally ignored: invalid/unsupported lines are skipped
            // so one bad line in a downloaded list cannot disable the whole engine.
            set.add_filter_list((*list).to_owned(), ParseOptions::default());
        }
        Self {
            engine: Engine::new_with_filter_set(set),
        }
    }

    /// Restores an engine produced by [`AdEngine::serialize`].
    pub fn from_serialized(bytes: &[u8]) -> Result<Self, DeserializeError> {
        let mut engine = Engine::default();
        engine
            .deserialize(bytes)
            .map_err(|e| DeserializeError(format!("{e:?}")))?;
        Ok(Self { engine })
    }

    /// Serializes the compiled engine for on-disk caching.
    pub fn serialize(&self) -> Vec<u8> {
        self.engine.serialize()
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
