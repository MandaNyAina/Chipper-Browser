//! The user's blocklist (`<data_dir>/blocklist.txt`) shared by every handler.
//!
//! One process-wide [`BlocklistService`] ([`service`]) holds the `shiper_core` `Blocklist`
//! behind an `RwLock`, so CEF IO threads (`on_before_resource_load`) and the UI thread
//! read it concurrently. It is active from the first request: the request handlers call
//! [`BlocklistService::should_block`], which works without an ad engine.
//!
//! Edits go through [`BlocklistService::edit`] (Task 7: bridge ops add/remove/enable),
//! which notifies the [`BlocklistService::on_change`] listeners with the new active
//! patterns after the write lock is released. The app registers one listener that
//! re-applies the PAC (ws/wss blocking) and closes tabs showing a newly listed URL; it
//! must run on the CEF UI thread, so edits must be made on the UI thread (the bridge
//! handler already runs there).

use shiper_core::adblock::AdEngine;
use shiper_core::blocklist::Blocklist;
use shiper_core::decision::should_block;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock, RwLock};

type Listener = Box<dyn Fn(&[String]) + Send + Sync>;

pub struct BlocklistService {
    list: RwLock<Blocklist>,
    listeners: Mutex<Vec<Listener>>,
}

static SERVICE: OnceLock<BlocklistService> = OnceLock::new();

/// The process-wide service (an empty list until [`BlocklistService::load_from`]).
pub fn service() -> &'static BlocklistService {
    SERVICE.get_or_init(BlocklistService::empty)
}

impl BlocklistService {
    /// An empty, unloaded list (edits are refused until a file is loaded).
    pub fn empty() -> Self {
        Self {
            list: RwLock::new(Blocklist::open(PathBuf::new())),
            listeners: Mutex::new(Vec::new()),
        }
    }

    /// Loads `path` (a missing file is an empty list) and notifies the listeners.
    /// On a read error the list stays empty and edits stay locked (the file is never
    /// overwritten); the error is returned for logging.
    pub fn load_from(&self, path: PathBuf) -> std::io::Result<()> {
        let mut list = Blocklist::open(path);
        let result = list.load();
        *self.list.write().unwrap_or_else(|e| e.into_inner()) = list;
        self.notify();
        result
    }

    /// Re-reads the current file (e.g. after it was edited outside the app).
    pub fn reload(&self) -> std::io::Result<()> {
        let result = self.list.write().unwrap_or_else(|e| e.into_inner()).load();
        self.notify();
        result
    }

    /// Active patterns, as stored (`host` or `host/path`, canonical punycode hosts).
    pub fn snapshot(&self) -> Vec<String> {
        self.read(|l| l.patterns())
    }

    /// Runs `f` with read access to the list.
    pub fn read<R>(&self, f: impl FnOnce(&Blocklist) -> R) -> R {
        f(&self.list.read().unwrap_or_else(|e| e.into_inner()))
    }

    /// Runs `f` with write access (add / remove / set_enabled), then notifies the
    /// listeners with the new active patterns. Call on the CEF UI thread.
    pub fn edit<R>(&self, f: impl FnOnce(&mut Blocklist) -> R) -> R {
        let r = f(&mut self.list.write().unwrap_or_else(|e| e.into_inner()));
        self.notify();
        r
    }

    /// Registers a listener called after every load / reload / edit.
    pub fn on_change(&self, f: impl Fn(&[String]) + Send + Sync + 'static) {
        self.listeners
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(Box::new(f));
    }

    fn notify(&self) {
        let patterns = self.snapshot();
        for l in self
            .listeners
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
        {
            l(&patterns);
        }
    }

    /// Whether `url` is in the user's list (any scheme check is done by the core).
    pub fn is_listed(&self, url: &str) -> bool {
        self.read(|l| l.is_blocked(url))
    }

    /// The block decision for one request: the user's list first, then the ad engine
    /// (`shiper_core::decision::should_block`). Never panics: if the ad engine panics
    /// (e.g. a poisoned regex cache) the panic is caught, logged, and only the user's
    /// list decides.
    pub fn should_block(
        &self,
        ads: Option<&AdEngine>,
        url: &str,
        source: &str,
        rtype: &str,
    ) -> bool {
        self.read(|list| {
            match catch_unwind(AssertUnwindSafe(|| {
                should_block(list, ads, url, source, rtype)
            })) {
                Ok(b) => b,
                Err(_) => {
                    eprintln!(
                        "Shiper Browser: adblock: engine panicked on a request; not ad-blocking it"
                    );
                    should_block(list, None, url, source, rtype)
                }
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn custom_list_works_without_ad_engine_and_blocks_documents() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("blocklist.txt");
        std::fs::write(&path, "ads.test.example\n#off off.example\n").unwrap();
        let s = BlocklistService::empty();
        s.load_from(path).unwrap();
        assert_eq!(s.snapshot(), vec!["ads.test.example".to_string()]);
        assert!(s.should_block(None, "http://ads.test.example/", "", "main_frame"));
        assert!(s.should_block(None, "wss://x.ads.test.example/s", "", "websocket"));
        assert!(!s.should_block(None, "http://off.example/", "", "main_frame"));
        assert!(!s.should_block(None, "shiper://ui/index.html", "", "main_frame"));
    }

    #[test]
    fn ad_engine_applies_after_custom_list() {
        let s = BlocklistService::empty();
        let ads = AdEngine::from_rules("||tracker.example^");
        let src = "https://news.example/";
        assert!(s.should_block(Some(&ads), "https://tracker.example/t.js", src, "script"));
        assert!(!s.should_block(Some(&ads), "https://tracker.example/", "", "main_frame"));
        assert!(!s.should_block(Some(&ads), "https://news.example/app.js", src, "script"));
    }

    #[test]
    fn edits_notify_listeners_with_new_patterns() {
        let dir = tempfile::tempdir().unwrap();
        let s = BlocklistService::empty();
        let calls = Arc::new(AtomicUsize::new(0));
        let seen = Arc::new(Mutex::new(Vec::new()));
        let (c, v) = (calls.clone(), seen.clone());
        s.on_change(move |p| {
            c.fetch_add(1, Ordering::SeqCst);
            *v.lock().unwrap() = p.to_vec();
        });
        s.load_from(dir.path().join("blocklist.txt")).unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        s.edit(|l| l.add("https://www.Evil.example/path?q"))
            .unwrap();
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert_eq!(*seen.lock().unwrap(), vec!["evil.example/path".to_string()]);
        assert!(s.is_listed("http://evil.example/path/x"));
        s.edit(|l| l.set_enabled("evil.example/path", false))
            .unwrap();
        assert!(seen.lock().unwrap().is_empty());
        assert!(!s.is_listed("http://evil.example/path/x"));
    }

    #[test]
    fn unloaded_list_refuses_edits() {
        let s = BlocklistService::empty();
        assert!(s.edit(|l| l.add("a.example")).is_err());
        assert!(s.snapshot().is_empty());
    }
}
