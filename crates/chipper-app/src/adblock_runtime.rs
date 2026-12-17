//! Ad engine at runtime: where the rules come from, background refresh, atomic swap.
//!
//! Source order (see [`pick_source`]):
//! 1. on-disk cache `<data_dir>/adblock/engine.bin` (serialized engine) plus `lists.txt`
//!    (the raw downloaded lists; its mtime is the download time). If `engine.bin` cannot
//!    be deserialized (the format is not stable across `adblock` versions) the engine is
//!    rebuilt from `lists.txt`;
//! 2. the seed list compiled into the binary (`resources/seed-filters.txt`, original
//!    hand-written rules; EasyList/EasyPrivacy text is never embedded: license);
//! 3. network refresh of EasyList + EasyPrivacy in a background thread when the cache is
//!    missing or older than 7 days (`chipper_core::adblock::cache_is_stale`), with retries
//!    (`retry_delay`). Disabled by `CHIPPER_NO_ADLIST_FETCH=1`.
//!
//! The engine lives behind [`SharedEngine`] (an `RwLock<Option<Arc<AdEngine>>>`): readers
//! on CEF IO threads clone the `Arc` and never wait for a rebuild; a new engine replaces
//! the old one in one assignment. Until the first engine is loaded, `current()` is `None`
//! and only the user's blocklist applies. Nothing here panics; every failure is logged to
//! stderr and the previous engine stays in use.
//!
//! The download is made by this process with its own HTTP client, so it never goes
//! through the browser's blocklist, PAC or ad engine.

use chipper_core::adblock::{AdEngine, cache_is_stale, retry_delay};
use chipper_core::fsutil::write_atomic;
use std::io::Read;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock, RwLock};
use std::time::{Duration, SystemTime};

/// Lists fetched by the refresh, in this order.
pub const LIST_URLS: [&str; 2] = [
    "https://easylist.to/easylist/easylist.txt",
    "https://easylist.to/easylist/easyprivacy.txt",
];
/// Original seed rules (offline first-run fallback).
pub const SEED: &str = include_str!("../resources/seed-filters.txt");
/// Largest cache file read from disk.
pub const MAX_CACHE_BYTES: u64 = 64 * 1024 * 1024;
/// Largest list accepted from the network (each).
pub const MAX_LIST_BYTES: u64 = 32 * 1024 * 1024;
/// Whole-request timeout of one download.
pub const FETCH_TIMEOUT: Duration = Duration::from_secs(30);
/// Fewest rule lines a downloaded list must have to be trusted.
pub const MIN_RULE_LINES: usize = 100;
/// Environment variable that disables the network refresh (tests, selftest).
pub const NO_FETCH_ENV: &str = "CHIPPER_NO_ADLIST_FETCH";

const WEEK: Duration = Duration::from_secs(7 * 24 * 3600);
const TAG: &str = "Chipper Browser: adblock:";

// ------------------------------------------------------------------ pure policy

/// What to load at startup and whether to refresh from the network right away.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Source {
    /// Fresh cache: load it, refresh when it turns 7 days old.
    Cache,
    /// Stale cache (or unknown age): load it now, refresh at once.
    CacheThenRefresh,
    /// No cache: load the seed list now, refresh at once.
    SeedThenRefresh,
    /// Nothing local: only the network can provide rules.
    NetworkOnly,
}

/// Picks the startup source. `cache_age` is the age of the cached lists (`None` if
/// unknown, e.g. no mtime): an unknown age counts as stale.
pub fn pick_source(cache_age: Option<Duration>, has_cache: bool, has_seed: bool) -> Source {
    match (has_cache, has_seed) {
        (true, _) if is_stale(cache_age) => Source::CacheThenRefresh,
        (true, _) => Source::Cache,
        (false, true) => Source::SeedThenRefresh,
        (false, false) => Source::NetworkOnly,
    }
}

/// Whether lists of age `age` are stale (reuses the core 7-day policy).
pub fn is_stale(age: Option<Duration>) -> bool {
    match age {
        // Same rule as the core: modified at the epoch, checked `age` later.
        Some(age) => SystemTime::UNIX_EPOCH
            .checked_add(age)
            .is_none_or(|now| cache_is_stale(SystemTime::UNIX_EPOCH, now)),
        None => true,
    }
}

/// How long until lists of age `age` need a refresh (zero if stale or unknown).
pub fn refresh_due_in(age: Option<Duration>) -> Duration {
    match age {
        Some(age) if !is_stale(Some(age)) => WEEK.saturating_sub(age),
        _ => Duration::ZERO,
    }
}

/// Why a downloaded list was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ListError {
    NotAFilterList,
    TooFewRules(usize),
}

/// Sanity check of a downloaded list: it must start with an `[Adblock ...]` header
/// (after an optional BOM / leading whitespace) and contain at least
/// [`MIN_RULE_LINES`] non-empty, non-comment lines.
pub fn validate_list(text: &str) -> Result<(), ListError> {
    let body = text.trim_start_matches('\u{feff}').trim_start();
    if !body.starts_with("[Adblock") {
        return Err(ListError::NotAFilterList);
    }
    let rules = body
        .lines()
        .skip(1)
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('!'))
        .count();
    if rules < MIN_RULE_LINES {
        return Err(ListError::TooFewRules(rules));
    }
    Ok(())
}

/// Whether the network refresh is disabled by `value` of [`NO_FETCH_ENV`].
pub fn fetch_disabled(value: Option<&str>) -> bool {
    value == Some("1")
}

// ------------------------------------------------------------------ shared engine

/// Thread-safe, swappable handle on the current engine (cheap to clone).
#[derive(Clone, Default)]
pub struct SharedEngine {
    slot: Arc<RwLock<Option<Arc<AdEngine>>>>,
}

impl SharedEngine {
    /// The engine in use, if one has been loaded.
    pub fn current(&self) -> Option<Arc<AdEngine>> {
        self.slot.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Replaces the engine (atomic for readers).
    pub fn swap(&self, engine: AdEngine) {
        *self.slot.write().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(engine));
    }

    /// Drops `engine` if it is still the current one (it panicked: a poisoned engine
    /// must not log on every request). A later refresh installs a new engine. Returns
    /// whether it was dropped.
    pub fn discard(&self, engine: &AdEngine) -> bool {
        let mut slot = self.slot.write().unwrap_or_else(|e| e.into_inner());
        if slot
            .as_ref()
            .is_some_and(|e| std::ptr::eq(Arc::as_ptr(e), engine))
        {
            *slot = None;
            true
        } else {
            false
        }
    }
}

static SHARED: OnceLock<SharedEngine> = OnceLock::new();

/// The process-wide engine handle used by the request handlers.
pub fn shared() -> &'static SharedEngine {
    SHARED.get_or_init(SharedEngine::default)
}

/// The current engine, if any (IO-thread fast path).
pub fn current() -> Option<Arc<AdEngine>> {
    shared().current()
}

// ------------------------------------------------------------------ recovery after a panic

/// Fewest time between two rebuilds after a discard: a rule that makes every fresh engine
/// panic must not turn into a rebuild per request.
pub const MIN_REBUILD_GAP: Duration = Duration::from_secs(30);

/// Whether an engine discarded after a panic may be rebuilt now (`since_last`: time since
/// the previous rebuild started, `None` if there was none).
pub fn rebuild_due(since_last: Option<Duration>) -> bool {
    since_last.is_none_or(|d| d >= MIN_REBUILD_GAP)
}

/// Where a recovered engine came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Recovered {
    Cache,
    Seed,
    /// Nothing could be built (the panic was caught and logged); no engine.
    Nothing,
}

/// Installs a new engine after the previous one was discarded: the on-disk cache, else
/// the seed list (the same order as at startup). Never panics.
pub fn recover(paths: Option<&CachePaths>, engine: &SharedEngine) -> Recovered {
    let attempt = catch_unwind(AssertUnwindSafe(|| {
        if paths.is_some_and(|p| load_cache(p, engine)) {
            Recovered::Cache
        } else if !SEED.trim().is_empty() {
            load_seed(engine);
            Recovered::Seed
        } else {
            Recovered::Nothing
        }
    }));
    attempt.unwrap_or_else(|_| {
        eprintln!(
            "{TAG} rebuilding the engine panicked; ads are not blocked until the next refresh"
        );
        Recovered::Nothing
    })
}

static PATHS: OnceLock<CachePaths> = OnceLock::new();
static REBUILD: std::sync::Mutex<(bool, Option<std::time::Instant>)> =
    std::sync::Mutex::new((false, None));

/// Called after the current engine was discarded: rebuilds it in a background thread
/// (the caller is a network IO thread and must not wait for a list to be parsed). At most
/// one rebuild at a time, at least [`MIN_REBUILD_GAP`] apart. Never panics.
pub fn rebuild_in_background() {
    let now = std::time::Instant::now();
    {
        let mut g = REBUILD.lock().unwrap_or_else(|e| e.into_inner());
        if g.0 || !rebuild_due(g.1.map(|t| now.saturating_duration_since(t))) {
            return;
        }
        *g = (true, Some(now));
    }
    let done = || REBUILD.lock().unwrap_or_else(|e| e.into_inner()).0 = false;
    let spawned = std::thread::Builder::new()
        .name("adblock-rebuild".into())
        .spawn(move || {
            let engine = shared().clone();
            let r = recover(PATHS.get(), &engine);
            if r == Recovered::Nothing {
                eprintln!("{TAG} no engine could be rebuilt after a panic");
            } else {
                info(format!("engine rebuilt after a panic ({r:?})"));
            }
            REBUILD.lock().unwrap_or_else(|e| e.into_inner()).0 = false;
        });
    if let Err(e) = spawned {
        eprintln!("{TAG} cannot start the rebuild thread: {e}");
        done();
    }
}

// ------------------------------------------------------------------ runtime

/// Paths of the on-disk cache.
#[derive(Debug, Clone)]
pub struct CachePaths {
    pub dir: PathBuf,
    pub engine: PathBuf,
    pub lists: PathBuf,
}

impl CachePaths {
    pub fn new(data_dir: &Path) -> Self {
        let dir = data_dir.join("adblock");
        Self {
            engine: dir.join("engine.bin"),
            lists: dir.join("lists.txt"),
            dir,
        }
    }

    /// Age of the cached lists (`lists.txt` mtime), if it exists and has one.
    fn age(&self) -> Option<Duration> {
        let modified = std::fs::metadata(&self.lists).ok()?.modified().ok()?;
        Some(
            SystemTime::now()
                .duration_since(modified)
                .unwrap_or(Duration::ZERO),
        )
    }

    fn exists(&self) -> bool {
        self.engine.is_file() || self.lists.is_file()
    }
}

/// Starts the engine. The seed engine is built synchronously (a few dozen rules, about a
/// millisecond) so the very first requests are already ad-blocked; a background thread
/// then swaps in the cached lists and, unless disabled, keeps them fresh.
pub fn start(data_dir: &Path) -> SharedEngine {
    let engine = shared().clone();
    if engine.current().is_none() {
        load_seed(&engine);
    }
    let paths = CachePaths::new(data_dir);
    let _ = PATHS.set(paths.clone());
    let fetch = !fetch_disabled(std::env::var(NO_FETCH_ENV).ok().as_deref());
    let handle = engine.clone();
    let spawned = std::thread::Builder::new()
        .name("adblock-lists".into())
        .spawn(move || {
            if catch_unwind(AssertUnwindSafe(|| run(&paths, &handle, fetch))).is_err() {
                eprintln!("{TAG} the list thread panicked; keeping the current engine");
            }
        });
    if let Err(e) = spawned {
        eprintln!("{TAG} cannot start the list thread: {e}; ads are not blocked");
    }
    engine
}

fn info(msg: impl AsRef<str>) {
    if cfg!(debug_assertions) {
        println!("{TAG} {}", msg.as_ref());
    }
}

/// How often the refresh thread wakes up to look at the cache age. Short, and based on
/// the file mtime (wall clock), so a laptop that slept for days refreshes soon after it
/// wakes instead of after a drifting monotonic `sleep(WEEK)`.
pub const CHECK_INTERVAL: Duration = Duration::from_secs(3600);

fn run(paths: &CachePaths, engine: &SharedEngine, fetch: bool) {
    let has_cache = paths.exists();
    let source = pick_source(paths.age(), has_cache, !SEED.trim().is_empty());
    let mut due = match source {
        Source::Cache | Source::CacheThenRefresh => {
            let loaded = load_cache(paths, engine);
            !loaded || source == Source::CacheThenRefresh
        }
        Source::SeedThenRefresh | Source::NetworkOnly => true,
    };
    if engine.current().is_none() {
        load_seed(engine);
    }
    if !fetch {
        info(format!("{NO_FETCH_ENV} set: no list download"));
        return;
    }
    let mut attempt: u32 = 0;
    loop {
        if due {
            match refresh(paths, engine) {
                Ok(()) => attempt = 0,
                Err(e) => {
                    let delay = retry_delay(attempt);
                    eprintln!(
                        "{TAG} list refresh failed ({e}); retrying in {} s",
                        delay.as_secs()
                    );
                    attempt = attempt.saturating_add(1);
                    std::thread::sleep(delay);
                    continue;
                }
            }
        }
        std::thread::sleep(CHECK_INTERVAL);
        due = is_stale(paths.age());
    }
}

/// Reads at most `MAX_CACHE_BYTES` from `path` (refuses bigger files).
fn read_capped(path: &Path) -> Result<Vec<u8>, String> {
    let len = std::fs::metadata(path).map_err(|e| e.to_string())?.len();
    if len > MAX_CACHE_BYTES {
        return Err(format!("{} is too large ({len} bytes)", path.display()));
    }
    std::fs::read(path).map_err(|e| e.to_string())
}

fn load_cache(paths: &CachePaths, engine: &SharedEngine) -> bool {
    if paths.engine.is_file() {
        // Deserialization of an old or corrupt file may panic inside `adblock`: caught,
        // and treated like any other unusable cache (rebuild from the lists / seed).
        match read_capped(&paths.engine).and_then(|b| {
            catch_unwind(AssertUnwindSafe(|| AdEngine::from_serialized(&b)))
                .map_err(|_| "deserialization panicked".to_string())?
                .map_err(|e| e.to_string())
        }) {
            Ok(e) => {
                engine.swap(e);
                info("engine loaded from cache");
                return true;
            }
            Err(e) => eprintln!("{TAG} cached engine unusable ({e}); rebuilding from lists"),
        }
    }
    if !paths.lists.is_file() {
        return false;
    }
    let text = match read_capped(&paths.lists)
        .and_then(|b| String::from_utf8(b).map_err(|e| e.to_string()))
    {
        Ok(t) => t,
        Err(e) => {
            eprintln!("{TAG} cached lists unreadable ({e})");
            return false;
        }
    };
    let built = AdEngine::from_rules(&text);
    if let Err(e) = write_atomic(&paths.engine, &built.serialize()) {
        eprintln!("{TAG} cannot write {}: {e}", paths.engine.display());
    }
    engine.swap(built);
    info("engine rebuilt from cached lists");
    true
}

fn load_seed(engine: &SharedEngine) {
    engine.swap(AdEngine::from_rules(SEED));
    info("engine loaded from the seed list");
}

/// Downloads every list, validates them, builds the engine, writes the cache, swaps.
fn refresh(paths: &CachePaths, engine: &SharedEngine) -> Result<(), String> {
    let agent = http_agent();
    let mut lists = Vec::with_capacity(LIST_URLS.len());
    for url in LIST_URLS {
        let text = download(&agent, url)?;
        validate_list(&text).map_err(|e| format!("{url}: {e:?}"))?;
        lists.push(text);
    }
    let joined = lists.join("\n");
    let built = AdEngine::from_rules(&joined);
    // lists.txt first: its mtime is the download time; engine.bin is only a faster copy.
    write_atomic(&paths.lists, joined.as_bytes())
        .map_err(|e| format!("cannot write {}: {e}", paths.lists.display()))?;
    if let Err(e) = write_atomic(&paths.engine, &built.serialize()) {
        eprintln!("{TAG} cannot write {}: {e}", paths.engine.display());
    }
    engine.swap(built);
    info(format!(
        "engine refreshed from the network ({} bytes of lists)",
        joined.len()
    ));
    Ok(())
}

fn http_agent() -> ureq::Agent {
    let config = ureq::Agent::config_builder()
        .https_only(true) // redirects to http:// are refused too
        .max_redirects(3)
        .timeout_global(Some(FETCH_TIMEOUT))
        .proxy(None) // do not pick up proxy settings from the environment
        .build();
    config.into()
}

fn download(agent: &ureq::Agent, url: &str) -> Result<String, String> {
    let mut response = agent.get(url).call().map_err(|e| format!("{url}: {e}"))?;
    let mut bytes = Vec::new();
    response
        .body_mut()
        .as_reader()
        .take(MAX_LIST_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("{url}: {e}"))?;
    if bytes.len() as u64 > MAX_LIST_BYTES {
        return Err(format!("{url}: larger than {MAX_LIST_BYTES} bytes"));
    }
    String::from_utf8(bytes).map_err(|_| format!("{url}: not UTF-8"))
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: Duration = Duration::from_secs(24 * 3600);

    #[test]
    fn pick_source_fresh_cache() {
        assert_eq!(pick_source(Some(DAY), true, true), Source::Cache);
        assert_eq!(
            pick_source(Some(Duration::ZERO), true, false),
            Source::Cache
        );
        assert_eq!(pick_source(Some(7 * DAY), true, true), Source::Cache);
    }

    #[test]
    fn pick_source_stale_or_unknown_cache() {
        let stale = 7 * DAY + Duration::from_secs(1);
        assert_eq!(
            pick_source(Some(stale), true, true),
            Source::CacheThenRefresh
        );
        assert_eq!(
            pick_source(Some(stale), true, false),
            Source::CacheThenRefresh
        );
        assert_eq!(pick_source(None, true, true), Source::CacheThenRefresh);
    }

    #[test]
    fn pick_source_without_cache() {
        // An age without a cache file means nothing: there is nothing to load.
        assert_eq!(pick_source(Some(DAY), false, true), Source::SeedThenRefresh);
        assert_eq!(pick_source(None, false, true), Source::SeedThenRefresh);
        assert_eq!(pick_source(None, false, false), Source::NetworkOnly);
        assert_eq!(pick_source(Some(DAY), false, false), Source::NetworkOnly);
    }

    #[test]
    fn staleness_and_due_time() {
        assert!(!is_stale(Some(DAY)));
        assert!(!is_stale(Some(7 * DAY)));
        assert!(is_stale(Some(7 * DAY + Duration::from_secs(1))));
        assert!(is_stale(None));
        assert_eq!(refresh_due_in(Some(DAY)), 6 * DAY);
        assert_eq!(refresh_due_in(Some(Duration::ZERO)), 7 * DAY);
        assert_eq!(refresh_due_in(Some(8 * DAY)), Duration::ZERO);
        assert_eq!(refresh_due_in(None), Duration::ZERO);
    }

    fn list(header: &str, rules: usize) -> String {
        let mut s = String::from(header);
        s.push('\n');
        for i in 0..rules {
            s.push_str(&format!("||ads{i}.example^\n! comment\n\n"));
        }
        s
    }

    #[test]
    fn validate_list_accepts_real_shaped_lists() {
        assert_eq!(validate_list(&list("[Adblock Plus 2.0]", 100)), Ok(()));
        assert_eq!(
            validate_list(&format!("\u{feff}  {}", list("[Adblock Plus 2.0]", 150))),
            Ok(())
        );
    }

    #[test]
    fn validate_list_refuses_garbage() {
        assert_eq!(validate_list(""), Err(ListError::NotAFilterList));
        assert_eq!(
            validate_list("<!doctype html><html>captive portal</html>"),
            Err(ListError::NotAFilterList)
        );
        assert_eq!(
            validate_list(&list("[Adblock Plus 2.0]", 99)),
            Err(ListError::TooFewRules(99))
        );
        assert_eq!(
            validate_list(&list("! [Adblock", 500)),
            Err(ListError::NotAFilterList)
        );
    }

    #[test]
    fn fetch_disabled_only_by_1() {
        assert!(fetch_disabled(Some("1")));
        assert!(!fetch_disabled(Some("0")));
        assert!(!fetch_disabled(Some("")));
        assert!(!fetch_disabled(None));
    }

    #[test]
    fn seed_is_original_and_blocks_known_trackers() {
        assert!(SEED.contains("original"));
        let e = AdEngine::from_rules(SEED);
        let src = "https://news.example/article";
        assert!(e.check(
            "https://securepubads.g.doubleclick.net/tag/js/gpt.js",
            src,
            "script"
        ));
        assert!(e.check(
            "https://www.google-analytics.com/analytics.js",
            src,
            "script"
        ));
        assert!(!e.check("https://news.example/app.js", src, "script"));
        // Documents are never ad-blocked (core ruling).
        assert!(!e.check("https://ad.doubleclick.net/", "", "main_frame"));
    }

    #[test]
    fn cache_falls_back_to_lists_when_engine_bin_is_corrupt() {
        let dir = tempfile::tempdir().unwrap();
        let paths = CachePaths::new(dir.path());
        write_atomic(&paths.engine, b"not an engine").unwrap();
        write_atomic(&paths.lists, b"||tracker.example^\n").unwrap();
        let engine = SharedEngine::default();
        assert!(load_cache(&paths, &engine));
        let e = engine.current().unwrap();
        assert!(e.check(
            "https://tracker.example/t.js",
            "https://site.example/",
            "script"
        ));
        // engine.bin was rewritten with a valid engine.
        let bytes = std::fs::read(&paths.engine).unwrap();
        assert!(AdEngine::from_serialized(&bytes).is_ok());
    }

    #[test]
    fn cache_missing_or_oversized_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let paths = CachePaths::new(dir.path());
        let engine = SharedEngine::default();
        assert!(!load_cache(&paths, &engine));
        assert!(engine.current().is_none());
        std::fs::create_dir_all(&paths.dir).unwrap();
        let f = std::fs::File::create(&paths.lists).unwrap();
        f.set_len(MAX_CACHE_BYTES + 1).unwrap();
        assert!(!load_cache(&paths, &engine));
        assert!(engine.current().is_none());
    }

    #[test]
    fn discard_drops_only_the_current_engine() {
        let shared = SharedEngine::default();
        shared.swap(AdEngine::from_rules("||a.example^"));
        let old = shared.current().unwrap();
        shared.swap(AdEngine::from_rules("||b.example^"));
        assert!(
            !shared.discard(&old),
            "an older engine is not the current one"
        );
        assert!(shared.current().is_some());
        let cur = shared.current().unwrap();
        assert!(shared.discard(&cur));
        assert!(shared.current().is_none());
    }

    #[test]
    fn rebuild_is_rate_limited() {
        assert!(rebuild_due(None));
        assert!(!rebuild_due(Some(Duration::from_secs(1))));
        assert!(!rebuild_due(Some(
            MIN_REBUILD_GAP - Duration::from_millis(1)
        )));
        assert!(rebuild_due(Some(MIN_REBUILD_GAP)));
    }

    #[test]
    fn recover_after_discard_uses_the_cache_then_the_seed() {
        let src = "https://site.example/";
        let dir = tempfile::tempdir().unwrap();
        let paths = CachePaths::new(dir.path());
        write_atomic(&paths.lists, b"||cached-tracker.example^\n").unwrap();
        let shared = SharedEngine::default();
        shared.swap(AdEngine::from_rules("||old.example^"));
        let bad = shared.current().unwrap();
        assert!(shared.discard(&bad));
        assert!(shared.current().is_none());

        assert_eq!(recover(Some(&paths), &shared), Recovered::Cache);
        let e = shared.current().unwrap();
        assert!(e.check("https://cached-tracker.example/t.js", src, "script"));

        // No cache (nor paths): the seed list.
        let empty = CachePaths::new(&dir.path().join("nothing"));
        for p in [Some(&empty), None] {
            let shared = SharedEngine::default();
            assert_eq!(recover(p, &shared), Recovered::Seed);
            let e = shared.current().unwrap();
            assert!(e.check(
                "https://www.google-analytics.com/analytics.js",
                src,
                "script"
            ));
        }
    }

    #[test]
    fn swap_replaces_engine_for_readers() {
        let shared = SharedEngine::default();
        assert!(shared.current().is_none());
        shared.swap(AdEngine::from_rules("||a.example^"));
        let old = shared.current().unwrap();
        shared.swap(AdEngine::from_rules("||b.example^"));
        let new = shared.current().unwrap();
        let src = "https://site.example/";
        // A reader holding the old Arc keeps a consistent engine.
        assert!(old.check("https://a.example/x.js", src, "script"));
        assert!(!new.check("https://a.example/x.js", src, "script"));
        assert!(new.check("https://b.example/x.js", src, "script"));
    }
}
