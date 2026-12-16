//! Host/URL blocklist backed by a plain-text file.
//!
//! One pattern per line; `#` starts a comment; `#off <pattern>` is a disabled entry. The raw
//! lines are kept so edits only touch the affected line.

use crate::fsutil::write_atomic;
use std::io;
use std::path::PathBuf;
use url::{Host, Url};

/// Errors returned when adding a pattern.
#[derive(Debug, thiserror::Error)]
pub enum BlocklistError {
    /// The input is not a usable http(s)/ws(s) host pattern.
    #[error("invalid blocklist pattern: {0:?}")]
    Invalid(String),
    /// The file could not be read at load time; edits are refused so it is not overwritten.
    #[error("blocklist file could not be read; refusing to overwrite it")]
    Unreadable,
    /// The file is not valid UTF-8: it was decoded lossily (its patterns still block) and
    /// edits are refused so the bytes that could not be decoded are not destroyed.
    #[error("blocklist file is not valid UTF-8; fix it by hand before editing in the app")]
    NotUtf8,
    /// `load` has not been called yet; edits are refused so the file is not overwritten.
    #[error("blocklist not loaded; call load() before editing")]
    NotLoaded,
    /// Writing the file failed.
    #[error("blocklist I/O error: {0}")]
    Io(#[from] io::Error),
}

/// One blocklist entry: a normalized pattern and whether it is active.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    /// Normalized pattern (`host` or `host/path`).
    pub pattern: String,
    /// `false` for a `#off ` line.
    pub enabled: bool,
}

fn is_web_scheme(s: &str) -> bool {
    matches!(s, "http" | "https" | "ws" | "wss")
}

/// Strips leading `www.` labels, never down to a single label (`www.com` stays).
fn strip_www(host: &str) -> &str {
    let mut h = host;
    while let Some(rest) = h.strip_prefix("www.") {
        if !rest.contains('.') {
            break;
        }
        h = rest;
    }
    h
}

/// Canonical text for a parsed host: domain (punycode, lowercase), IPv4, or bracketed IPv6.
fn host_string(h: &Host<&str>) -> String {
    match h {
        Host::Domain(d) => d.to_string(),
        Host::Ipv4(a) => a.to_string(),
        Host::Ipv6(a) => format!("[{a}]"),
    }
}

fn valid_host(h: &str) -> bool {
    if h.starts_with('[') {
        return h.ends_with(']');
    }
    !h.is_empty()
        && h.split('.').all(|l| {
            !l.is_empty()
                && l.bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
        })
}

/// Turns a pasted URL or bare pattern into the stored form `host` or `host/path`.
///
/// Only http/https/ws/wss schemes are accepted (and stripped). Userinfo, port, query, fragment,
/// a leading `*.`/`.`, leading `www.` labels, a trailing dot and trailing slashes are removed;
/// the host is canonical (lowercase, punycode, `[::1]` for IPv6) and the path keeps its case.
/// Returns `None` for anything unusable, including whitespace or control characters. Idempotent.
pub fn normalize_pattern(input: &str) -> Option<String> {
    let trimmed = input.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let v = trimmed.replace('\\', "/");
    let mut v: &str = &v;

    if let Some(idx) = v.find("://") {
        let scheme = &v[..idx];
        let looks_like_scheme = scheme
            .chars()
            .next()
            .is_some_and(|c| c.is_ascii_alphabetic())
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
        if looks_like_scheme {
            if !is_web_scheme(&scheme.to_ascii_lowercase()) {
                return None;
            }
            v = &v[idx + 3..];
        }
    }
    let v = v.strip_prefix("//").unwrap_or(v);

    let cut = v.find(['/', '?', '#']).unwrap_or(v.len());
    let (mut authority, rest) = v.split_at(cut);
    if let Some(at) = authority.rfind('@') {
        authority = &authority[at + 1..];
    }
    loop {
        if let Some(a) = authority.strip_prefix("*.") {
            authority = a;
        } else if let Some(a) = authority.strip_prefix('.') {
            authority = a;
        } else {
            break;
        }
    }
    if authority.is_empty() {
        return None;
    }
    let bracketed;
    if !authority.starts_with('[') && authority.matches(':').count() > 1 {
        bracketed = format!("[{authority}]");
        authority = &bracketed;
    }

    let parsed = Url::parse(&format!("http://{authority}")).ok()?;
    let host = host_string(&parsed.host()?);
    let host = host.trim_end_matches('.');
    let host = strip_www(host);
    if !valid_host(host) {
        return None;
    }

    let path = if rest.starts_with('/') {
        let end = rest.find(['?', '#']).unwrap_or(rest.len());
        rest[..end].trim_end_matches('/')
    } else {
        ""
    };
    Some(format!("{host}{path}"))
}

fn norm_request_host(host: &str) -> String {
    strip_www(host.to_ascii_lowercase().trim_end_matches('.')).to_string()
}

/// Canonical form of a URL path for pattern matching: percent-encoded *unreserved*
/// characters (`A-Z a-z 0-9 - . _ ~`, hex in any case) are decoded, and `;params` are
/// removed from every segment. Reserved or other escapes (`%2F`, `%20`, ...) and invalid
/// escapes are kept as they are. Servers treat `/%62locked` and `/blocked;x` as
/// `/blocked`, so a path pattern must too.
pub fn normalize_request_path(path: &str) -> String {
    let b = path.as_bytes();
    let mut decoded = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = |c: u8| (c as char).to_digit(16);
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                let c = (h * 16 + l) as u8;
                if c.is_ascii_alphanumeric() || matches!(c, b'-' | b'.' | b'_' | b'~') {
                    decoded.push(c);
                    i += 3;
                    continue;
                }
            }
        }
        decoded.push(b[i]);
        i += 1;
    }
    // Only ASCII bytes were substituted for ASCII escapes: still valid UTF-8.
    let decoded = String::from_utf8(decoded).unwrap_or_else(|_| path.to_string());
    decoded
        .split('/')
        .map(|seg| seg.split(';').next().unwrap_or(""))
        .collect::<Vec<_>>()
        .join("/")
}

/// Whether `url` is blocked by any of `patterns` (as stored by [`normalize_pattern`]).
///
/// Only http, https, ws and wss URLs can be blocked. A pattern matches the host itself or any
/// subdomain (`notevil.com` does not match `evil.com`); a pattern with a path additionally needs
/// the URL path to equal it or continue it at a segment boundary, both paths compared in their
/// [`normalize_request_path`] form. Never panics.
pub fn is_blocked_url(url: &str, patterns: &[String]) -> bool {
    let Ok(u) = Url::parse(url) else { return false };
    if !is_web_scheme(u.scheme()) {
        return false;
    }
    let Some(h) = u.host() else { return false };
    let host = norm_request_host(&host_string(&h));
    let upath = normalize_request_path(u.path());

    patterns.iter().any(|raw| {
        let p = raw.trim();
        let (pat_host, pat_path) = match p.find('/') {
            Some(i) => (&p[..i], p[i..].trim_end_matches('/')),
            None => (p, ""),
        };
        let pat_host = norm_request_host(pat_host);
        if pat_host.is_empty() {
            return false;
        }
        let host_ok = host == pat_host
            || host
                .strip_suffix(pat_host.as_str())
                .is_some_and(|pre| pre.ends_with('.'));
        if !host_ok {
            return false;
        }
        if pat_path.is_empty() {
            return true;
        }
        let pat_path = normalize_request_path(pat_path);
        let pat_path = pat_path.trim_end_matches('/');
        pat_path.is_empty()
            || upath
                .strip_prefix(pat_path)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    })
}

/// Classifies one raw line: `Some` for a pattern (active or `#off `), `None` for blank/comment/garbage.
fn parse_line(line: &str) -> Option<Entry> {
    let l = line.trim();
    if l.is_empty() {
        return None;
    }
    if l.get(..4).is_some_and(|p| p.eq_ignore_ascii_case("#off")) {
        let rest = &l[4..];
        if rest.starts_with(char::is_whitespace) {
            return normalize_pattern(rest.trim()).map(|pattern| Entry {
                pattern,
                enabled: false,
            });
        }
    }
    if l.starts_with('#') {
        return None;
    }
    normalize_pattern(l).map(|pattern| Entry {
        pattern,
        enabled: true,
    })
}

fn parse_entries(lines: &[String]) -> Vec<Entry> {
    let mut out: Vec<Entry> = Vec::new();
    for e in lines.iter().filter_map(|l| parse_line(l)) {
        match out.iter_mut().find(|x| x.pattern == e.pattern) {
            // Fail closed: one active line is enough to keep the pattern enabled.
            Some(x) => x.enabled |= e.enabled,
            None => out.push(e),
        }
    }
    out
}

/// A blocklist file. Keeps the raw lines so comments and untouched lines survive rewrites.
#[derive(Debug)]
pub struct Blocklist {
    path: PathBuf,
    lines: Vec<String>,
    crlf: bool,
    loaded: bool,
    load_failed: bool,
    lossy: bool,
    entries: Vec<Entry>,
    active: Vec<String>,
}

impl Blocklist {
    /// Creates an empty, not yet loaded blocklist for `path`. Edits (`add`, `remove`,
    /// `set_enabled`) are refused with [`BlocklistError::NotLoaded`] until [`load`](Self::load)
    /// has succeeded, so an existing file is never overwritten by mistake.
    pub fn open(path: PathBuf) -> Self {
        Self {
            path,
            lines: Vec::new(),
            crlf: false,
            loaded: false,
            load_failed: false,
            lossy: false,
            entries: Vec::new(),
            active: Vec::new(),
        }
    }

    /// Reads the file (a leading UTF-8 BOM is ignored). A missing file is an empty list.
    ///
    /// Fail-closed rules:
    /// - bytes that are not valid UTF-8 are decoded lossily (U+FFFD), so every readable
    ///   pattern still blocks; [`is_lossy`](Self::is_lossy) becomes true and edits are
    ///   refused with [`BlocklistError::NotUtf8`] (the file is never rewritten);
    /// - any other read error is returned, locks edits ([`BlocklistError::Unreadable`]) and
    ///   keeps the patterns of the last successful load (none on a first load).
    pub fn load(&mut self) -> io::Result<()> {
        let bytes = match std::fs::read(&self.path) {
            Ok(b) => b,
            Err(e) if e.kind() == io::ErrorKind::NotFound => Vec::new(),
            Err(e) => {
                self.load_failed = true;
                return Err(e);
            }
        };
        self.load_failed = false;
        self.loaded = true;
        let decoded = String::from_utf8_lossy(&bytes);
        self.lossy = matches!(decoded, std::borrow::Cow::Owned(_));
        let text: &str = &decoded;
        let text = text.strip_prefix('\u{feff}').unwrap_or(text);
        self.crlf = text.contains("\r\n");
        self.lines = if text.is_empty() {
            Vec::new()
        } else {
            let body = text.strip_suffix('\n').unwrap_or(text);
            body.split('\n')
                .map(|l| l.strip_suffix('\r').unwrap_or(l).to_string())
                .collect()
        };
        self.refresh();
        Ok(())
    }

    /// True when the last load had to replace invalid UTF-8 (edits are refused).
    pub fn is_lossy(&self) -> bool {
        self.lossy
    }

    /// True when the last load failed with an I/O error (edits are refused).
    pub fn load_failed(&self) -> bool {
        self.load_failed
    }

    /// Active (enabled) patterns, the ones used for matching.
    pub fn patterns(&self) -> Vec<String> {
        self.active.clone()
    }

    /// All entries, enabled or not, in file order (a duplicated pattern is enabled if any of its lines is).
    pub fn entries(&self) -> Vec<Entry> {
        self.entries.clone()
    }

    /// Adds a pattern (normalized). Duplicates are ignored; a disabled duplicate is re-enabled.
    pub fn add(&mut self, input: &str) -> Result<(), BlocklistError> {
        let v =
            normalize_pattern(input).ok_or_else(|| BlocklistError::Invalid(input.to_string()))?;
        self.check_writable()?;
        match self.entries.iter().find(|e| e.pattern == v) {
            Some(e) if e.enabled => Ok(()),
            Some(_) => Ok(self.set_enabled(&v, true)?),
            None => {
                let mut lines = self.lines.clone();
                lines.push(v);
                Ok(self.commit(lines)?)
            }
        }
    }

    /// Removes every line holding this pattern (input is normalized first). Unknown: no-op.
    pub fn remove(&mut self, pattern: &str) -> io::Result<()> {
        self.check_writable().map_err(into_io)?;
        let Some(v) = normalize_pattern(pattern) else {
            return Ok(());
        };
        let lines: Vec<String> = self
            .lines
            .iter()
            .filter(|l| parse_line(l).is_none_or(|e| e.pattern != v))
            .cloned()
            .collect();
        if lines.len() == self.lines.len() {
            return Ok(());
        }
        self.commit(lines)
    }

    /// Enables or disables a pattern, rewriting only its line. Unknown pattern: no-op.
    pub fn set_enabled(&mut self, pattern: &str, enabled: bool) -> io::Result<()> {
        self.check_writable().map_err(into_io)?;
        let Some(v) = normalize_pattern(pattern) else {
            return Ok(());
        };
        let mut changed = false;
        let lines: Vec<String> = self
            .lines
            .iter()
            .map(|l| match parse_line(l) {
                Some(e) if e.pattern == v && e.enabled != enabled => {
                    changed = true;
                    if enabled {
                        v.clone()
                    } else {
                        format!("#off {v}")
                    }
                }
                _ => l.clone(),
            })
            .collect();
        if !changed {
            return Ok(());
        }
        self.commit(lines)
    }

    /// Whether `url` is blocked by the active patterns.
    pub fn is_blocked(&self, url: &str) -> bool {
        is_blocked_url(url, &self.active)
    }

    fn check_writable(&self) -> Result<(), BlocklistError> {
        if self.load_failed {
            Err(BlocklistError::Unreadable)
        } else if self.lossy {
            Err(BlocklistError::NotUtf8)
        } else if !self.loaded {
            Err(BlocklistError::NotLoaded)
        } else {
            Ok(())
        }
    }

    fn refresh(&mut self) {
        self.entries = parse_entries(&self.lines);
        self.active = self
            .entries
            .iter()
            .filter(|e| e.enabled)
            .map(|e| e.pattern.clone())
            .collect();
    }

    /// Writes `lines` atomically; only on success do they replace the in-memory state.
    fn commit(&mut self, lines: Vec<String>) -> io::Result<()> {
        let eol = if self.crlf { "\r\n" } else { "\n" };
        let mut text = lines.join(eol);
        if !lines.is_empty() {
            text.push_str(eol);
        }
        write_atomic(&self.path, text.as_bytes())?;
        self.lines = lines;
        self.refresh();
        Ok(())
    }
}

fn into_io(e: BlocklistError) -> io::Error {
    match e {
        BlocklistError::Io(e) => e,
        other => io::Error::other(other.to_string()),
    }
}
