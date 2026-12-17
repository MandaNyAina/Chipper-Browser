//! The user's bookmarks (`<data_dir>/bookmarks.json`, `chipper_core::bookmarks`, written
//! atomically) with an in-memory copy, so `tabs.changed` can say for every tab whether it
//! is bookmarked without reading the file each time.
//!
//! Used on the CEF UI thread only (bridge ops, `TabManager`); the `Mutex` only makes the
//! global sound. No CEF types: tested on a temporary file.

use crate::bridge::BookmarkInfo;
use chipper_core::bookmarks::{Bookmark, Bookmarks, same_page};
use std::path::PathBuf;
use std::sync::Mutex;

/// Error for a page that is not http(s) (`about:blank`, `chipper://...`).
pub const NOT_WEB: &str = "Only web pages (http or https) can be bookmarked.";
/// Error when the file could not be read or written.
pub const SAVE_FAILED: &str = "Bookmarks could not be saved.";

pub struct BookmarkStore {
    file: Bookmarks,
    cache: Vec<Bookmark>,
}

fn is_web(url: &str) -> bool {
    url::Url::parse(url.trim()).is_ok_and(|u| matches!(u.scheme(), "http" | "https"))
}

impl BookmarkStore {
    /// Binds to `path` and reads it once (missing = empty).
    pub fn open(path: PathBuf) -> Self {
        let file = Bookmarks::open(path);
        let cache = file.list();
        Self { file, cache }
    }

    /// Bookmarks in file order.
    pub fn list(&self) -> Vec<BookmarkInfo> {
        self.cache
            .iter()
            .map(|b| BookmarkInfo {
                title: b.title.clone(),
                url: b.url.clone(),
            })
            .collect()
    }

    /// True if `url` is bookmarked (fragment and trailing `/` ignored).
    pub fn contains(&self, url: &str) -> bool {
        self.cache.iter().any(|b| same_page(&b.url, url))
    }

    /// Adds or removes the page; returns the new state (`true` = bookmarked).
    pub fn toggle(&mut self, title: &str, url: &str) -> Result<bool, String> {
        if !is_web(url) {
            return Err(NOT_WEB.to_string());
        }
        let r = self
            .file
            .toggle(title, url)
            .map_err(|_| SAVE_FAILED.to_string());
        self.cache = self.file.list();
        r
    }

    /// Removes the page; returns whether it was there.
    pub fn remove(&mut self, url: &str) -> Result<bool, String> {
        let r = self.file.remove(url).map_err(|_| SAVE_FAILED.to_string());
        self.cache = self.file.list();
        r
    }
}

static STORE: Mutex<Option<BookmarkStore>> = Mutex::new(None);

/// Opens the process-wide store (startup, before the window exists).
pub fn init(path: PathBuf) {
    *STORE.lock().unwrap_or_else(|e| e.into_inner()) = Some(BookmarkStore::open(path));
}

/// Runs `f` with the store; `None` before [`init`].
pub fn with<R>(f: impl FnOnce(&mut BookmarkStore) -> R) -> Option<R> {
    STORE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_mut()
        .map(f)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, PathBuf, BookmarkStore) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("bookmarks.json");
        let s = BookmarkStore::open(path.clone());
        (dir, path, s)
    }

    fn info(t: &str, u: &str) -> BookmarkInfo {
        BookmarkInfo {
            title: t.into(),
            url: u.into(),
        }
    }

    #[test]
    fn toggle_list_contains_and_persist() {
        let (_d, path, mut s) = store();
        assert!(s.list().is_empty());
        assert_eq!(s.toggle("Page A", "https://a.example/x"), Ok(true));
        assert_eq!(s.toggle("", "http://b.example/"), Ok(true));
        assert_eq!(
            s.list(),
            vec![
                info("Page A", "https://a.example/x"),
                info("b.example", "http://b.example/")
            ]
        );
        assert!(s.contains("https://a.example/x/#part"));
        assert!(!s.contains("https://a.example/y"));
        // On disk, read back by a new store.
        assert_eq!(BookmarkStore::open(path.clone()).list(), s.list());
        assert_eq!(s.toggle("Page A", "https://a.example/x"), Ok(false));
        assert!(!s.contains("https://a.example/x"));
        assert_eq!(
            BookmarkStore::open(path).list(),
            vec![info("b.example", "http://b.example/")]
        );
    }

    #[test]
    fn remove_updates_the_cache() {
        let (_d, path, mut s) = store();
        s.toggle("A", "https://a.example/").unwrap();
        assert_eq!(s.remove("https://a.example"), Ok(true));
        assert_eq!(s.remove("https://a.example"), Ok(false));
        assert!(s.list().is_empty());
        assert!(BookmarkStore::open(path).list().is_empty());
    }

    #[test]
    fn non_web_pages_are_refused() {
        let (_d, path, mut s) = store();
        for u in [
            "about:blank",
            "chipper://blocklist/",
            "javascript:alert(1)",
            "",
            "file:///etc/hosts",
        ] {
            assert_eq!(s.toggle("x", u), Err(NOT_WEB.to_string()), "{u}");
        }
        assert!(!path.exists());
    }

    #[test]
    fn unwritable_file_reports_save_failed() {
        let (dir, path, mut s) = store();
        std::fs::create_dir(&path).unwrap(); // a directory where the file should be
        assert_eq!(
            s.toggle("A", "https://a.example/"),
            Err(SAVE_FAILED.to_string())
        );
        assert!(s.list().is_empty());
        drop(dir);
    }
}
