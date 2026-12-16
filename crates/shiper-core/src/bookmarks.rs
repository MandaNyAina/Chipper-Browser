//! Bookmarks stored as a JSON array of `{"title","url"}` in a single file.
//!
//! The file is re-read on every call, written atomically, and never silently overwritten when
//! it cannot be understood: it is first renamed to `<file>.bak` (or `.bak.1`, `.bak.2`... so an
//! existing backup is never replaced).

use crate::fsutil::write_atomic;
use serde::{Deserialize, Serialize};
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use url::Url;

/// One bookmark.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bookmark {
    /// Display title.
    pub title: String,
    /// http(s) URL.
    pub url: String,
}

/// File-backed bookmark list.
#[derive(Debug, Clone)]
pub struct Bookmarks {
    path: PathBuf,
}

enum Loaded {
    /// File absent or parsed cleanly.
    Clean(Vec<Bookmark>),
    /// File present but invalid (bad JSON, not an array, or with malformed entries). Holds the
    /// well-formed entries, if the top level was an array.
    Corrupt(Vec<Bookmark>),
    /// File exists but could not be read (permissions, directory...).
    Unreadable(io::Error),
}

impl Bookmarks {
    /// Binds to `path`. Nothing is read or created until the first call that needs it.
    pub fn open(path: PathBuf) -> Self {
        Self { path }
    }

    /// Current bookmarks. A missing, corrupt or unreadable file reads as empty (corrupt entries
    /// are skipped); reading never modifies the file.
    pub fn list(&self) -> Vec<Bookmark> {
        match self.load() {
            Loaded::Clean(v) | Loaded::Corrupt(v) => v,
            Loaded::Unreadable(_) => Vec::new(),
        }
    }

    /// True if a bookmark for this page exists (same URL ignoring a trailing `/` and the fragment).
    pub fn contains(&self, url: &str) -> bool {
        let k = key(url);
        self.list().iter().any(|b| key(&b.url) == k)
    }

    /// Adds the page if absent, removes it if present, and returns the new state (`true` = now
    /// bookmarked). Non-http(s) or unparsable URLs are ignored and return `Ok(false)`. An empty
    /// `title` falls back to the host. Errors if the file cannot be read, backed up or written.
    pub fn toggle(&mut self, title: &str, url: &str) -> io::Result<bool> {
        let url = url.trim();
        let Some(parsed) = http_url(url) else {
            return Ok(false);
        };
        let (mut items, corrupt) = match self.load() {
            Loaded::Clean(v) => (v, false),
            Loaded::Corrupt(v) => (v, true),
            Loaded::Unreadable(e) => return Err(e),
        };
        let k = key(url);
        let before = items.len();
        items.retain(|b| key(&b.url) != k);
        let now_bookmarked = items.len() == before;
        if now_bookmarked {
            let t = title.trim();
            let t = if t.is_empty() {
                parsed.host_str().unwrap_or(url)
            } else {
                t
            };
            items.push(Bookmark {
                title: t.to_string(),
                url: url.to_string(),
            });
        }
        if corrupt {
            self.backup()?;
        }
        let json = serde_json::to_vec_pretty(&items).map_err(io::Error::other)?;
        write_atomic(&self.path, &json)?;
        Ok(now_bookmarked)
    }

    /// Removes the page (same rule as [`contains`](Self::contains)). Returns whether a
    /// bookmark was removed. A missing file stays missing; an unreadable or corrupt file is
    /// handled as in [`toggle`](Self::toggle).
    pub fn remove(&mut self, url: &str) -> io::Result<bool> {
        let (mut items, corrupt) = match self.load() {
            Loaded::Clean(v) => (v, false),
            Loaded::Corrupt(v) => (v, true),
            Loaded::Unreadable(e) => return Err(e),
        };
        let k = key(url);
        let before = items.len();
        items.retain(|b| key(&b.url) != k);
        if items.len() == before {
            return Ok(false);
        }
        if corrupt {
            self.backup()?;
        }
        let json = serde_json::to_vec_pretty(&items).map_err(io::Error::other)?;
        write_atomic(&self.path, &json)?;
        Ok(true)
    }

    fn load(&self) -> Loaded {
        let bytes = match fs::read(&self.path) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Loaded::Clean(Vec::new()),
            Err(e) => return Loaded::Unreadable(e),
        };
        let Ok(serde_json::Value::Array(arr)) = serde_json::from_slice(&bytes) else {
            return Loaded::Corrupt(Vec::new());
        };
        let total = arr.len();
        let items: Vec<Bookmark> = arr
            .into_iter()
            .filter_map(|e| serde_json::from_value::<Bookmark>(e).ok())
            .filter(|b| http_url(&b.url).is_some())
            .collect();
        if items.len() == total {
            Loaded::Clean(items)
        } else {
            Loaded::Corrupt(items)
        }
    }

    /// Moves the current file to the first free `.bak`, `.bak.1`, `.bak.2`... name.
    fn backup(&self) -> io::Result<()> {
        for n in 0u32.. {
            let mut name: OsString = self.path.as_os_str().to_owned();
            name.push(".bak");
            if n > 0 {
                name.push(format!(".{n}"));
            }
            let dest = Path::new(&name);
            if !dest.exists() {
                return fs::rename(&self.path, dest);
            }
        }
        unreachable!("u32 range exhausted")
    }
}

fn http_url(s: &str) -> Option<Url> {
    Url::parse(s)
        .ok()
        .filter(|u| matches!(u.scheme(), "http" | "https"))
}

/// True if `a` and `b` are the same bookmarked page (fragment and trailing `/` ignored).
pub fn same_page(a: &str, b: &str) -> bool {
    key(a) == key(b)
}

/// Identity of a bookmarked page: parsed URL without fragment and trailing `/`s; the trimmed
/// raw text for anything unparsable.
fn key(url: &str) -> String {
    let url = url.trim();
    match Url::parse(url) {
        Ok(mut u) => {
            u.set_fragment(None);
            u.as_str().trim_end_matches('/').to_string()
        }
        Err(_) => url.trim_end_matches('/').to_string(),
    }
}
