//! Ad engine at runtime: where the rules come from, background refresh, atomic swap.
//!
//! Source order (see [`pick_source`]):
//! 1. on-disk cache `<data_dir>/adblock/engine.bin` (serialized engine) plus `lists.txt`
//!    (the raw downloaded lists; its mtime is the download time). If `engine.bin` cannot
//!    be deserialized (the format is not stable across `adblock` versions) the engine is
//!    rebuilt from `lists.txt`;
//! 2. the seed list compiled into the binary (`resources/seed-filters.txt`, original
//!    hand-written rules; EasyList/EasyPrivacy text is never embedded: license);
//! 3. network refresh of the [`LISTS`] (EasyList, EasyPrivacy and four AdGuard lists, all
//!    downloaded at runtime, never embedded: licences) in a background thread when the
//!    cache is missing or older than 7 days (`chipper_core::adblock::cache_is_stale`), with
//!    retries (`retry_delay`). Disabled by `CHIPPER_NO_ADLIST_FETCH=1`.
//!
//! Each list is fetched, validated and cached on its own (`adblock/lists/<id>.txt`): a list
//! that fails to download or validate is skipped (its previous copy is kept if there is
//! one) and the others still apply; it is retried with the usual back-off. The state of
//! every list (active, failed, waiting) is kept for the Blocklist page ([`lists_json`]).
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
use serde::Serialize;
use std::io::Read;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, SystemTime};

/// One filter list the refresh downloads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ListSpec {
    /// Short stable id, also the cache file name (`adblock/lists/<id>.txt`).
    pub id: &'static str,
    /// Name shown on the Blocklist page.
    pub name: &'static str,
    pub url: &'static str,
}

/// Lists fetched by the refresh, in this order.
///
/// The four AdGuard lists are the uBlock-compatible variant (`/extension/ublock/`), whose
/// URLs and ids (2, 16, 19, 3) come from AdGuard's own published metadata,
/// `https://filters.adtidy.org/extension/ublock/filters.json` (checked 2026-12-17: "AdGuard
/// Base filter" 2, "AdGuard French filter" 16, "AdGuard Popups filter" 19, "AdGuard
/// Tracking Protection filter" 3). They are GPL-3.0 / CC BY-SA: fetched at runtime, never
/// bundled or redistributed. AdGuard's Base list already contains EasyList; EasyList stays
/// separate so that a failed Base download still leaves the EasyList rules.
pub const LISTS: [ListSpec; 6] = [
    ListSpec {
        id: "easylist",
        name: "EasyList",
        url: "https://easylist.to/easylist/easylist.txt",
    },
    ListSpec {
        id: "easyprivacy",
        name: "EasyPrivacy",
        url: "https://easylist.to/easylist/easyprivacy.txt",
    },
    ListSpec {
        id: "adguard-base",
        name: "AdGuard Base",
        url: "https://filters.adtidy.org/extension/ublock/filters/2.txt",
    },
    ListSpec {
        id: "adguard-french",
        name: "AdGuard French",
        url: "https://filters.adtidy.org/extension/ublock/filters/16.txt",
    },
    ListSpec {
        id: "adguard-popups",
        name: "AdGuard Popups",
        url: "https://filters.adtidy.org/extension/ublock/filters/19.txt",
    },
    ListSpec {
        id: "adguard-tracking",
        name: "AdGuard Tracking Protection",
        url: "https://filters.adtidy.org/extension/ublock/filters/3.txt",
    },
];
/// Debug builds only: base URL (`http://127.0.0.1:<port>/dir`) the bench serves fixture
/// lists from, as `<base>/<id>.txt`, instead of the real [`LISTS`].
pub const FIXTURE_BASE_ENV: &str = "CHIPPER_ADLIST_FIXTURE_BASE";
/// Original seed rules (offline first-run fallback).
pub const SEED: &str = include_str!("../resources/seed-filters.txt");
/// Largest cache file read from disk (the serialized engine of every list is about 40 MB).
pub const MAX_CACHE_BYTES: u64 = 128 * 1024 * 1024;
/// Largest list accepted from the network (each; AdGuard Tracking Protection is 19 MB).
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
/// (after an optional BOM / leading whitespace; AdGuard writes it as `![Adblock Plus 2.0]`)
/// and contain at least [`MIN_RULE_LINES`] non-empty, non-comment lines.
pub fn validate_list(text: &str) -> Result<(), ListError> {
    let body = text.trim_start_matches('\u{feff}').trim_start();
    let body = body.strip_prefix('!').unwrap_or(body);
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
    built: Arc<Mutex<Built>>,
}

/// What the engine in use was built from, so a refresh whose lists did not change leaves it
/// alone (a list that keeps failing must not cost a rebuild, ~290 MB of memory and ~80 MB of
/// disk writes, every retry).
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
enum Built {
    /// No engine, or the starter list: always rebuild.
    #[default]
    Unknown,
    /// Loaded from the cache files (`engine.bin`, written together with `lists.txt`).
    FromCache,
    /// Built from list texts with this hash.
    Hash(u64),
}

/// A hash of the joined list texts (not cryptographic; it only detects a change).
fn text_hash(text: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut h);
    h.finish()
}

impl SharedEngine {
    /// The engine in use, if one has been loaded.
    pub fn current(&self) -> Option<Arc<AdEngine>> {
        self.slot.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Replaces the engine (atomic for readers).
    pub fn swap(&self, engine: AdEngine) {
        *self.slot.write().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(engine));
        // Provenance unknown unless the caller says otherwise (`set_built`).
        self.set_built(Built::Unknown);
    }

    fn set_built(&self, b: Built) {
        *self.built.lock().unwrap_or_else(|e| e.into_inner()) = b;
    }

    fn built(&self) -> Built {
        *self.built.lock().unwrap_or_else(|e| e.into_inner())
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

// ------------------------------------------------------------------ list status

/// What the Blocklist page shows for one list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListStatus {
    pub id: &'static str,
    pub name: &'static str,
    pub url: &'static str,
    /// `active` (its rules are in the engine), `failed` (the last download failed and
    /// there is no copy), `pending` (not downloaded yet), `off` (downloads are disabled
    /// and there is no copy).
    pub state: &'static str,
    /// Size of the cached list, 0 if there is none.
    pub bytes: u64,
    /// When the cached copy was downloaded (seconds since the epoch).
    pub updated: Option<u64>,
    /// Why the last download failed (the cached copy, if any, is still used).
    pub error: Option<String>,
}

static STATUS: Mutex<Vec<ListStatus>> = Mutex::new(Vec::new());
/// The engine in use was built from the embedded starter list only.
static STARTER: AtomicBool = AtomicBool::new(false);

fn status_lock() -> std::sync::MutexGuard<'static, Vec<ListStatus>> {
    STATUS.lock().unwrap_or_else(|e| e.into_inner())
}

/// The state of every list, in [`LISTS`] order.
pub fn list_status() -> Vec<ListStatus> {
    status_lock().clone()
}

/// The `adLists` part of the Blocklist page's state:
/// `{"starter": bool, "lists": [ListStatus...]}`.
pub fn lists_json() -> serde_json::Value {
    serde_json::json!({
        "starter": STARTER.load(Ordering::Relaxed),
        "lists": list_status(),
        // Regex rules of the lists that cannot compile and were left out of the engine.
        "droppedRules": current().map_or(0, |e| e.dropped_regex()),
    })
}

/// One log line when regex rules were left out of a freshly built or loaded engine.
fn log_dropped(e: &AdEngine) {
    if e.dropped_regex() > 0 {
        info(format!(
            "{} regex rule(s) of the lists cannot be compiled (lookahead or backreference) and were left out",
            e.dropped_regex()
        ));
    }
}

fn secs(t: SystemTime) -> Option<u64> {
    t.duration_since(SystemTime::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_secs())
}

/// Status of `spec` from what is cached on disk. `fetch`: downloads are enabled.
fn status_from_disk(paths: &CachePaths, spec: &ListSpec, fetch: bool) -> ListStatus {
    let meta = std::fs::metadata(paths.list_file(spec.id)).ok();
    let (state, bytes, updated) = match meta {
        Some(m) => ("active", m.len(), m.modified().ok().and_then(secs)),
        None if fetch => ("pending", 0, None),
        None => ("off", 0, None),
    };
    ListStatus {
        id: spec.id,
        name: spec.name,
        url: spec.url,
        state,
        bytes,
        updated,
        error: None,
    }
}

/// Initial statuses at startup. A cache written before the per-list files existed (only
/// the joined `lists.txt`, EasyList + EasyPrivacy) counts as those two being active.
pub fn initial_status(paths: &CachePaths, fetch: bool) -> Vec<ListStatus> {
    let any_per_list = LISTS.iter().any(|l| paths.list_file(l.id).is_file());
    let legacy = !any_per_list && paths.lists.is_file();
    let legacy_time = std::fs::metadata(&paths.lists)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(secs);
    LISTS
        .iter()
        .map(|spec| {
            let mut st = status_from_disk(paths, spec, fetch);
            if legacy && matches!(spec.id, "easylist" | "easyprivacy") {
                st.state = "active";
                st.updated = legacy_time;
            }
            st
        })
        .collect()
}

fn set_status(list: Vec<ListStatus>) {
    *status_lock() = list;
}

// ------------------------------------------------------------------ runtime

/// Paths of the on-disk cache.
#[derive(Debug, Clone)]
pub struct CachePaths {
    pub dir: PathBuf,
    pub engine: PathBuf,
    /// All downloaded lists joined: the engine is rebuilt from it, its mtime is the time of
    /// the last refresh.
    pub lists: PathBuf,
    /// One file per list (`<id>.txt`): a list that fails to download keeps its last copy.
    pub lists_dir: PathBuf,
}

impl CachePaths {
    pub fn new(data_dir: &Path) -> Self {
        let dir = data_dir.join("adblock");
        Self {
            engine: dir.join("engine.bin"),
            lists: dir.join("lists.txt"),
            lists_dir: dir.join("lists"),
            dir,
        }
    }

    /// The cache file of list `id`.
    pub fn list_file(&self, id: &str) -> PathBuf {
        self.lists_dir.join(format!("{id}.txt"))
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
    set_status(initial_status(&paths, fetch));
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
    // A list without a cached copy (a new one, or one that failed) is due even when the
    // cache is young.
    due = due || needs_refresh(paths);
    let specs = lists_to_fetch();
    let mut attempt: u32 = 0;
    loop {
        if due {
            let agent = http_agent(fixture_base().is_some());
            let fetcher = |spec: &ListSpec| download(&agent, spec.url);
            let (outcome, statuses) =
                refresh_with(paths, engine, &specs, &fetcher, SystemTime::now());
            record(outcome, statuses);
            match outcome {
                Outcome::Complete => attempt = 0,
                Outcome::Partial | Outcome::Failed => {
                    let delay = retry_delay(attempt);
                    eprintln!(
                        "{TAG} some lists could not be refreshed; retrying in {} s",
                        delay.as_secs()
                    );
                    attempt = attempt.saturating_add(1);
                    std::thread::sleep(delay);
                    continue;
                }
            }
        }
        std::thread::sleep(CHECK_INTERVAL);
        due = is_stale(paths.age()) || needs_refresh(paths);
    }
}

/// Whether some list has no cached copy, or one older than 7 days.
fn needs_refresh(paths: &CachePaths) -> bool {
    lists_to_fetch().iter().any(|spec| {
        let age = std::fs::metadata(paths.list_file(spec.id))
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|m| {
                SystemTime::now()
                    .duration_since(m)
                    .ok()
                    .or(Some(Duration::ZERO))
            });
        age.is_none_or(|a| is_stale(Some(a)))
    })
}

/// The base URL of the bench's fixture lists (debug builds only; see [`FIXTURE_BASE_ENV`]).
fn fixture_base() -> Option<String> {
    if cfg!(debug_assertions) {
        std::env::var(FIXTURE_BASE_ENV)
            .ok()
            .filter(|b| !b.is_empty())
    } else {
        None
    }
}

/// The lists to fetch: [`LISTS`], or the bench's fixture URLs in a debug build with
/// [`FIXTURE_BASE_ENV`] set.
fn lists_to_fetch() -> Vec<ListSpec> {
    match fixture_base() {
        None => LISTS.to_vec(),
        Some(base) => LISTS
            .iter()
            .map(|l| ListSpec {
                url: Box::leak(
                    format!("{}/{}.txt", base.trim_end_matches('/'), l.id).into_boxed_str(),
                ),
                ..*l
            })
            .collect(),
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
                log_dropped(&e);
                engine.swap(e);
                engine.set_built(Built::FromCache);
                STARTER.store(false, Ordering::Relaxed);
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
    log_dropped(&built);
    if let Err(e) = write_atomic(&paths.engine, &built.serialize()) {
        eprintln!("{TAG} cannot write {}: {e}", paths.engine.display());
    }
    engine.swap(built);
    engine.set_built(Built::Hash(text_hash(&text)));
    STARTER.store(false, Ordering::Relaxed);
    info("engine rebuilt from cached lists");
    true
}

fn load_seed(engine: &SharedEngine) {
    engine.swap(AdEngine::from_rules(SEED));
    STARTER.store(true, Ordering::Relaxed);
    info("engine loaded from the seed list");
}

/// How a refresh ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    /// Every list is current.
    Complete,
    /// The engine was rebuilt, but at least one list failed (it keeps its previous copy if
    /// it had one, else it is left out).
    Partial,
    /// No list at all: the engine in use is unchanged.
    Failed,
}

/// Gets the lists, validates them, builds the engine, writes the cache, swaps.
///
/// Every list is handled on its own: a copy younger than 7 days is reused without a
/// download; otherwise `fetch` is called and the text must pass [`validate_list`]. A list
/// that fails keeps its previous cached copy if there is one, else it is left out, and the
/// other lists apply anyway. Only when no list has any text is the engine left alone.
pub fn refresh_with(
    paths: &CachePaths,
    engine: &SharedEngine,
    specs: &[ListSpec],
    fetch: &dyn Fn(&ListSpec) -> Result<String, String>,
    now: SystemTime,
) -> (Outcome, Vec<ListStatus>) {
    let mut texts: Vec<String> = Vec::new();
    let mut statuses = Vec::with_capacity(specs.len());
    let mut failures = 0usize;
    for spec in specs {
        let file = paths.list_file(spec.id);
        let cached = read_capped(&file)
            .ok()
            .and_then(|b| String::from_utf8(b).ok());
        let fresh = std::fs::metadata(&file)
            .ok()
            .and_then(|m| m.modified().ok())
            .is_some_and(|m| !cache_is_stale(m, now));
        let mut status = ListStatus {
            id: spec.id,
            name: spec.name,
            url: spec.url,
            state: "pending",
            bytes: 0,
            updated: None,
            error: None,
        };
        let text = match (fresh, cached) {
            (true, Some(t)) => Some(t),
            (_, previous) => {
                let got = fetch(spec).and_then(|t| {
                    validate_list(&t).map_err(|e| format!("{e:?}"))?;
                    Ok(t)
                });
                match got {
                    Ok(t) => {
                        if let Err(e) = write_atomic(&file, t.as_bytes()) {
                            eprintln!("{TAG} cannot write {}: {e}", file.display());
                        }
                        Some(t)
                    }
                    Err(e) => {
                        failures += 1;
                        eprintln!("{TAG} {}: {e}", spec.name);
                        status.error = Some(e);
                        previous
                    }
                }
            }
        };
        match text {
            Some(t) => {
                status.state = "active";
                status.bytes = t.len() as u64;
                status.updated = std::fs::metadata(&file)
                    .ok()
                    .and_then(|m| m.modified().ok())
                    .and_then(secs);
                texts.push(t);
            }
            None => status.state = "failed",
        }
        statuses.push(status);
    }
    if texts.is_empty() {
        return (Outcome::Failed, statuses);
    }
    let joined = texts.join("\n");
    drop(texts);
    let hash = text_hash(&joined);
    let outcome = if failures == 0 {
        Outcome::Complete
    } else {
        Outcome::Partial
    };
    // The texts are the ones the engine in use was built from (a failed list keeps its
    // cached copy, a list that did not change is the same text): nothing to rebuild,
    // rewrite or swap.
    let same = match engine.built() {
        Built::Hash(h) => h == hash,
        // Loaded from the cache files: compare with the lists.txt written with them.
        Built::FromCache => {
            let known = read_capped(&paths.lists)
                .ok()
                .and_then(|b| String::from_utf8(b).ok())
                .map(|t| text_hash(&t));
            engine.set_built(known.map_or(Built::Unknown, Built::Hash));
            known == Some(hash)
        }
        Built::Unknown => false,
    };
    if same && engine.current().is_some() {
        info(format!(
            "lists unchanged ({failures} failed): engine and cache left as they are"
        ));
        return (outcome, statuses);
    }
    let built = AdEngine::from_rules(&joined);
    log_dropped(&built);
    // lists.txt first: its mtime is the download time; engine.bin is only a faster copy.
    if let Err(e) = write_atomic(&paths.lists, joined.as_bytes()) {
        eprintln!("{TAG} cannot write {}: {e}", paths.lists.display());
    }
    if let Err(e) = write_atomic(&paths.engine, &built.serialize()) {
        eprintln!("{TAG} cannot write {}: {e}", paths.engine.display());
    }
    engine.swap(built);
    engine.set_built(Built::Hash(hash));
    STARTER.store(false, Ordering::Relaxed);
    info(format!(
        "engine refreshed from the network ({} bytes of lists, {failures} failed)",
        joined.len()
    ));
    (outcome, statuses)
}

/// Publishes the statuses of a refresh. When nothing could be fetched at all
/// ([`Outcome::Failed`]) the engine did not change, so only the errors are recorded and
/// the lists the cache already provides stay `active`.
fn record(outcome: Outcome, statuses: Vec<ListStatus>) {
    if outcome != Outcome::Failed {
        set_status(statuses);
        return;
    }
    let mut cur = status_lock();
    for st in statuses {
        if let Some(c) = cur.iter_mut().find(|c| c.id == st.id) {
            if c.state != "active" {
                c.state = "failed";
            }
            c.error = st.error;
        }
    }
}

fn http_agent(allow_http: bool) -> ureq::Agent {
    let config = ureq::Agent::config_builder()
        // Redirects to http:// are refused too. Only the bench's local fixture server
        // (debug builds, see FIXTURE_BASE_ENV) is plain http.
        .https_only(!allow_http)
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
    fn validate_list_accepts_adguard_headers() {
        // AdGuard writes the header as a comment: `![Adblock Plus 2.0]`.
        assert_eq!(validate_list(&list("![Adblock Plus 2.0]", 100)), Ok(()));
    }

    #[test]
    fn the_lists_are_the_requested_ones_with_unique_ids() {
        let ids: Vec<_> = LISTS.iter().map(|l| l.id).collect();
        assert_eq!(
            ids,
            [
                "easylist",
                "easyprivacy",
                "adguard-base",
                "adguard-french",
                "adguard-popups",
                "adguard-tracking"
            ]
        );
        for l in LISTS {
            assert!(l.url.starts_with("https://"), "{}", l.url);
            assert!(l.id.chars().all(|c| c.is_ascii_lowercase() || c == '-'));
        }
        for n in [
            "/filters/2.txt",
            "/filters/16.txt",
            "/filters/19.txt",
            "/filters/3.txt",
        ] {
            assert!(
                LISTS
                    .iter()
                    .any(|l| l.url == format!("https://filters.adtidy.org/extension/ublock{n}")),
                "{n}"
            );
        }
    }

    /// A fixture list in the AdGuard style (`![Adblock Plus 2.0]` header) with `host` blocked.
    fn fixture(host: &str) -> String {
        let mut s = format!("![Adblock Plus 2.0]\n! Title: fixture\n||{host}^\n");
        for i in 0..MIN_RULE_LINES {
            s.push_str(&format!("||filler{i}.invalid^\n"));
        }
        s
    }

    fn specs() -> Vec<ListSpec> {
        LISTS[..3].to_vec()
    }

    #[test]
    fn a_failed_list_does_not_disable_the_others() {
        let dir = tempfile::tempdir().unwrap();
        let paths = CachePaths::new(dir.path());
        let engine = SharedEngine::default();
        let src = "https://site.example/";
        let fetch = |s: &ListSpec| match s.id {
            "easylist" => Ok(fixture("one.example")),
            "easyprivacy" => Err("HTTP 500".to_string()),
            _ => Ok(fixture("three.example")),
        };
        let (out, st) = refresh_with(&paths, &engine, &specs(), &fetch, SystemTime::now());
        assert_eq!(out, Outcome::Partial);
        let e = engine.current().unwrap();
        assert!(e.check("https://one.example/a.js", src, "script"));
        assert!(e.check("https://three.example/a.js", src, "script"));
        assert!(!paths.list_file("easyprivacy").exists());
        assert!(paths.list_file("easylist").is_file());
        // The engine and the joined cache hold both good lists.
        let joined = std::fs::read_to_string(&paths.lists).unwrap();
        assert!(joined.contains("||one.example^") && joined.contains("||three.example^"));
        let by = |id: &str| st.iter().find(|s| s.id == id).unwrap().clone();
        assert_eq!(by("easylist").state, "active");
        assert_eq!(by("easyprivacy").state, "failed");
        assert_eq!(by("easyprivacy").error.as_deref(), Some("HTTP 500"));
        assert_eq!(by("adguard-base").state, "active");
    }

    #[test]
    fn a_list_that_fails_validation_is_left_out_and_a_cached_copy_is_kept() {
        let dir = tempfile::tempdir().unwrap();
        let paths = CachePaths::new(dir.path());
        let engine = SharedEngine::default();
        let src = "https://site.example/";
        let old = SystemTime::now() - Duration::from_secs(10 * 24 * 3600);
        // A copy older than 7 days of EasyPrivacy, which now returns garbage.
        write_atomic(
            &paths.list_file("easyprivacy"),
            fixture("kept.example").as_bytes(),
        )
        .unwrap();
        let f = std::fs::File::options()
            .write(true)
            .open(paths.list_file("easyprivacy"))
            .unwrap();
        f.set_modified(old).unwrap();
        let fetch = |s: &ListSpec| match s.id {
            "easylist" => Ok("<html>captive portal</html>".to_string()),
            "easyprivacy" => Ok("<html>captive portal</html>".to_string()),
            _ => Ok(fixture("three.example")),
        };
        let (out, _) = refresh_with(&paths, &engine, &specs(), &fetch, SystemTime::now());
        assert_eq!(out, Outcome::Partial);
        let e = engine.current().unwrap();
        assert!(
            e.check("https://kept.example/a.js", src, "script"),
            "stale copy kept"
        );
        assert!(e.check("https://three.example/a.js", src, "script"));
        assert!(
            !paths.list_file("easylist").exists(),
            "garbage is never cached"
        );
    }

    #[test]
    fn every_list_failing_leaves_the_engine_alone() {
        let dir = tempfile::tempdir().unwrap();
        let paths = CachePaths::new(dir.path());
        let engine = SharedEngine::default();
        engine.swap(AdEngine::from_rules("||before.example^"));
        let fetch = |_: &ListSpec| Err("offline".to_string());
        let (out, _) = refresh_with(&paths, &engine, &specs(), &fetch, SystemTime::now());
        assert_eq!(out, Outcome::Failed);
        let e = engine.current().unwrap();
        assert!(e.check(
            "https://before.example/a.js",
            "https://s.example/",
            "script"
        ));
        assert!(!paths.lists.exists());
    }

    #[test]
    fn fresh_copies_are_not_downloaded_again_only_the_missing_ones() {
        let dir = tempfile::tempdir().unwrap();
        let paths = CachePaths::new(dir.path());
        let engine = SharedEngine::default();
        let calls = std::cell::RefCell::new(Vec::new());
        let fail_two = |s: &ListSpec| {
            calls.borrow_mut().push(s.id);
            if s.id == "adguard-base" {
                Err("down".to_string())
            } else {
                Ok(fixture(&format!("{}.example", s.id)))
            }
        };
        assert_eq!(
            refresh_with(&paths, &engine, &specs(), &fail_two, SystemTime::now()).0,
            Outcome::Partial
        );
        assert_eq!(calls.borrow().len(), 3);
        calls.borrow_mut().clear();
        // The retry only asks for the list that failed.
        let ok = |s: &ListSpec| {
            calls.borrow_mut().push(s.id);
            Ok(fixture("late.example"))
        };
        assert_eq!(
            refresh_with(&paths, &engine, &specs(), &ok, SystemTime::now()).0,
            Outcome::Complete
        );
        assert_eq!(*calls.borrow(), ["adguard-base"]);
        let e = engine.current().unwrap();
        let src = "https://s.example/";
        assert!(e.check("https://late.example/a.js", src, "script"));
        assert!(e.check("https://easylist.example/a.js", src, "script"));
    }

    #[test]
    fn popup_rules_of_a_downloaded_list_reach_the_popup_engine() {
        let dir = tempfile::tempdir().unwrap();
        let paths = CachePaths::new(dir.path());
        let engine = SharedEngine::default();
        let fetch = |_: &ListSpec| {
            let mut t = fixture("x.example");
            t.push_str("||popad.example^$popup\n||docad.example^$document\n");
            Ok(t)
        };
        refresh_with(&paths, &engine, &specs(), &fetch, SystemTime::now());
        let e = engine.current().unwrap();
        assert!(e.check_popup("https://popad.example/a", "https://s.example/"));
        assert!(e.check_popup("https://docad.example/a", "https://s.example/"));
        // And after a restart from engine.bin.
        let again = SharedEngine::default();
        assert!(load_cache(&paths, &again));
        assert!(
            again
                .current()
                .unwrap()
                .check_popup("https://popad.example/a", "https://s.example/")
        );
    }

    #[test]
    fn initial_status_reflects_the_cache_and_a_legacy_cache() {
        let dir = tempfile::tempdir().unwrap();
        let paths = CachePaths::new(dir.path());
        let st = initial_status(&paths, true);
        assert_eq!(st.len(), 6);
        assert!(st.iter().all(|s| s.state == "pending"));
        let st = initial_status(&paths, false);
        assert!(st.iter().all(|s| s.state == "off"));
        // A cache from before the per-list files: only the joined lists.txt.
        write_atomic(&paths.lists, b"||a.example^\n").unwrap();
        let st = initial_status(&paths, true);
        let state = |id: &str| st.iter().find(|s| s.id == id).unwrap().state;
        assert_eq!(state("easylist"), "active");
        assert_eq!(state("easyprivacy"), "active");
        assert_eq!(state("adguard-base"), "pending");
        write_atomic(&paths.list_file("adguard-french"), b"x").unwrap();
        let st = initial_status(&paths, true);
        let state = |id: &str| st.iter().find(|s| s.id == id).unwrap().state;
        assert_eq!(state("adguard-french"), "active");
        assert_eq!(
            state("easylist"),
            "pending",
            "per-list files win over the legacy cache"
        );
    }

    #[test]
    fn needs_refresh_when_a_list_is_missing_or_old() {
        let dir = tempfile::tempdir().unwrap();
        let paths = CachePaths::new(dir.path());
        assert!(needs_refresh(&paths));
        for l in lists_to_fetch() {
            write_atomic(&paths.list_file(l.id), b"x").unwrap();
        }
        assert!(!needs_refresh(&paths));
        let f = std::fs::File::options()
            .write(true)
            .open(paths.list_file("adguard-popups"))
            .unwrap();
        f.set_modified(SystemTime::now() - Duration::from_secs(8 * 24 * 3600))
            .unwrap();
        assert!(needs_refresh(&paths));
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

    /// A list that keeps failing (here the third, 404) must not cost a rebuild, a write of
    /// `lists.txt` / `engine.bin` or an engine swap on every retry.
    #[test]
    fn unchanged_lists_cause_no_rebuild_and_no_disk_write() {
        let dir = tempfile::tempdir().unwrap();
        let paths = CachePaths::new(dir.path());
        let engine = SharedEngine::default();
        let fetch = |s: &ListSpec| {
            if s.id == "adguard-base" {
                Err("HTTP 404".to_string())
            } else {
                Ok(fixture(&format!("{}.example", s.id)))
            }
        };
        let t0 = SystemTime::now();
        let (out, _) = refresh_with(&paths, &engine, &specs(), &fetch, t0);
        assert_eq!(out, Outcome::Partial);
        let first = engine.current().unwrap();
        let (lists_a, bin_a) = (
            std::fs::read(&paths.lists).unwrap(),
            std::fs::read(&paths.engine).unwrap(),
        );
        let (lists_t, bin_t) = (
            std::fs::metadata(&paths.lists).unwrap().modified().unwrap(),
            std::fs::metadata(&paths.engine)
                .unwrap()
                .modified()
                .unwrap(),
        );
        // Retry, as the 30-minute loop does, many times; the lists are stale (so they are
        // fetched again) but their text is the same, and the failing one still fails.
        std::thread::sleep(Duration::from_millis(20));
        for i in 1..=4u64 {
            let later = t0 + Duration::from_secs(8 * 86_400 + i);
            let (out, _) = refresh_with(&paths, &engine, &specs(), &fetch, later);
            assert_eq!(out, Outcome::Partial);
            assert!(
                Arc::ptr_eq(&first, &engine.current().unwrap()),
                "retry {i}: the engine was swapped"
            );
        }
        assert_eq!(std::fs::read(&paths.lists).unwrap(), lists_a);
        assert_eq!(std::fs::read(&paths.engine).unwrap(), bin_a);
        assert_eq!(
            std::fs::metadata(&paths.lists).unwrap().modified().unwrap(),
            lists_t
        );
        assert_eq!(
            std::fs::metadata(&paths.engine)
                .unwrap()
                .modified()
                .unwrap(),
            bin_t
        );
    }

    #[test]
    fn a_list_whose_text_changed_still_rebuilds() {
        let dir = tempfile::tempdir().unwrap();
        let paths = CachePaths::new(dir.path());
        let engine = SharedEngine::default();
        let src = "https://site.example/";
        let t0 = SystemTime::now();
        let v1 = |s: &ListSpec| Ok(fixture(&format!("{}.example", s.id)));
        refresh_with(&paths, &engine, &specs(), &v1, t0);
        let first = engine.current().unwrap();
        // The first list gets a new rule.
        let v2 = |s: &ListSpec| {
            if s.id == "easylist" {
                Ok(fixture("new-rule.example"))
            } else {
                Ok(fixture(&format!("{}.example", s.id)))
            }
        };
        let later = t0 + Duration::from_secs(8 * 86_400);
        refresh_with(&paths, &engine, &specs(), &v2, later);
        let now = engine.current().unwrap();
        assert!(!Arc::ptr_eq(&first, &now));
        assert!(now.check("https://new-rule.example/a.js", src, "script"));
    }

    /// After a restart the engine comes from `engine.bin`; the first refresh whose lists
    /// match the cached `lists.txt` leaves it alone too.
    #[test]
    fn an_engine_loaded_from_the_cache_is_not_rebuilt_for_the_same_lists() {
        let dir = tempfile::tempdir().unwrap();
        let paths = CachePaths::new(dir.path());
        let first_run = SharedEngine::default();
        let fetch = |s: &ListSpec| Ok(fixture(&format!("{}.example", s.id)));
        let t0 = SystemTime::now();
        refresh_with(&paths, &first_run, &specs(), &fetch, t0);
        let bin = std::fs::read(&paths.engine).unwrap();
        let restarted = SharedEngine::default();
        assert!(load_cache(&paths, &restarted));
        let loaded = restarted.current().unwrap();
        let later = t0 + Duration::from_secs(8 * 86_400);
        refresh_with(&paths, &restarted, &specs(), &fetch, later);
        assert!(Arc::ptr_eq(&loaded, &restarted.current().unwrap()));
        assert_eq!(std::fs::read(&paths.engine).unwrap(), bin);
    }
}
