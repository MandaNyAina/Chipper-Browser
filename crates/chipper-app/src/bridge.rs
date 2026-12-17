//! UI <-> Rust bridge: messages from our own pages and events pushed back to them.
//!
//! Pure module: no CEF types, so it is tested with a plain `cargo test`.
//! Incoming messages are JSON objects `{"op": "...", ...}` (see [`Op`]); anything
//! malformed is an `Err`, never a panic. Outgoing events are built with serde_json
//! and wrapped in a call to the global handler defined by `ui/js/app.js`.
//!
//! Three pages may send messages ([`Sender`]): the toolbar (`chipper://ui/`), the
//! blocklist page (`chipper://blocklist`, only in the tab the toolbar opened for it) and
//! the home page (`chipper://home`, only in a tab the browser process loaded it in).
//! Each has its own op set ([`op_allowed`]); the dispatcher refuses the others.

use serde::Serialize;
use serde_json::{Map, Value};
use std::fmt;

/// Tab identifier (monotonically increasing, never reused during a run).
pub type TabId = u32;

/// Longest accepted address-bar input / URL, in bytes.
pub const MAX_INPUT_BYTES: usize = 8192;
/// Longest accepted raw message, in bytes (checked before JSON parsing).
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024;
/// Longest accepted blocklist pattern, in bytes.
pub const MAX_PATTERN_BYTES: usize = 2048;

/// Which of our pages sent a message (decided by the browser process, never by the page).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sender {
    /// The toolbar view (`chipper://ui/index.html`).
    Toolbar,
    /// The blocklist page (`chipper://blocklist`) in the tab registered for it.
    BlocklistPage,
    /// The home page (`chipper://home`) in a tab the browser process loaded it in.
    HomePage,
}

/// An operation requested by the toolbar UI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Op {
    TabNew {
        url: Option<String>,
    },
    TabClose {
        id: TabId,
    },
    TabActivate {
        id: TabId,
    },
    TabNavigate {
        id: TabId,
        input: String,
    },
    TabBack {
        id: TabId,
    },
    TabForward {
        id: TabId,
    },
    TabReload {
        id: TabId,
    },
    TabStop {
        id: TabId,
    },
    BookmarkToggle,
    BookmarkList,
    BookmarkRemove {
        url: String,
    },
    /// Opens the native bookmarks menu with its top-left corner at `(x, y)`, in CSS
    /// pixels of the toolbar page (the bookmarks button's bottom-left corner).
    BookmarkMenu {
        x: u32,
        y: u32,
    },
    OsFullscreenToggle,
    BlocklistOpen,
    BlocklistList,
    BlocklistAdd {
        pattern: String,
    },
    BlocklistRemove {
        pattern: String,
    },
    BlocklistSetEnabled {
        pattern: String,
        enabled: bool,
    },
    /// The home page's submit: load the search / prompt URL (computed by
    /// `chipper_core::home::submission_url`, never given by the page) in the sender's tab.
    /// `text` is validated (not empty, at most 4000 characters, no control characters
    /// but `\n` / `\t`).
    HomeGo {
        mode: chipper_core::home::Mode,
        text: String,
    },
}

/// Why a message was rejected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeError {
    MessageTooLarge,
    InvalidJson,
    NotAnObject,
    MissingField(&'static str),
    WrongType(&'static str),
    OutOfRange(&'static str),
    TooLong(&'static str),
    ControlChars(&'static str),
    /// A required text that is empty (or only whitespace).
    Empty(&'static str),
    UnknownOp,
}

impl fmt::Display for BridgeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::MessageTooLarge => write!(f, "message too large"),
            Self::InvalidJson => write!(f, "invalid JSON"),
            Self::NotAnObject => write!(f, "message is not a JSON object"),
            Self::MissingField(k) => write!(f, "missing field `{k}`"),
            Self::WrongType(k) => write!(f, "field `{k}` has the wrong type"),
            Self::OutOfRange(k) => write!(f, "field `{k}` is out of range"),
            Self::TooLong(k) => write!(f, "field `{k}` is too long"),
            Self::ControlChars(k) => write!(f, "field `{k}` contains control characters"),
            Self::Empty(k) => write!(f, "field `{k}` is empty"),
            Self::UnknownOp => write!(f, "unknown op"),
        }
    }
}

impl std::error::Error for BridgeError {}

/// Parses one message from the toolbar UI. Unknown fields are ignored.
pub fn parse(msg: &str) -> Result<Op, BridgeError> {
    if msg.len() > MAX_MESSAGE_BYTES {
        return Err(BridgeError::MessageTooLarge);
    }
    // serde_json caps nesting depth (128), so hostile input cannot overflow the stack.
    let root: Value = serde_json::from_str(msg).map_err(|_| BridgeError::InvalidJson)?;
    let obj = root.as_object().ok_or(BridgeError::NotAnObject)?;
    let op = match obj.get("op") {
        None => return Err(BridgeError::MissingField("op")),
        Some(Value::String(s)) => s.as_str(),
        Some(_) => return Err(BridgeError::WrongType("op")),
    };
    Ok(match op {
        "tab.new" => Op::TabNew {
            url: opt_text(obj, "url")?,
        },
        "tab.close" => Op::TabClose { id: id(obj)? },
        "tab.activate" => Op::TabActivate { id: id(obj)? },
        "tab.navigate" => Op::TabNavigate {
            id: id(obj)?,
            input: opt_text(obj, "input")?.ok_or(BridgeError::MissingField("input"))?,
        },
        "tab.back" => Op::TabBack { id: id(obj)? },
        "tab.forward" => Op::TabForward { id: id(obj)? },
        "tab.reload" => Op::TabReload { id: id(obj)? },
        "tab.stop" => Op::TabStop { id: id(obj)? },
        "bookmark.toggle" => Op::BookmarkToggle,
        "bookmark.list" => Op::BookmarkList,
        "bookmark.remove" => Op::BookmarkRemove {
            url: plain_text(obj, "url", MAX_INPUT_BYTES)?,
        },
        "bookmark.menu" => Op::BookmarkMenu {
            x: coord(obj, "x")?,
            y: coord(obj, "y")?,
        },
        "os.fullscreen.toggle" => Op::OsFullscreenToggle,
        "blocklist.open" => Op::BlocklistOpen,
        "blocklist.list" => Op::BlocklistList,
        "blocklist.add" => Op::BlocklistAdd {
            pattern: pattern(obj)?,
        },
        "blocklist.remove" => Op::BlocklistRemove {
            pattern: pattern(obj)?,
        },
        "blocklist.set_enabled" => Op::BlocklistSetEnabled {
            pattern: pattern(obj)?,
            enabled: match obj.get("enabled") {
                None => return Err(BridgeError::MissingField("enabled")),
                Some(Value::Bool(b)) => *b,
                Some(_) => return Err(BridgeError::WrongType("enabled")),
            },
        },
        "home.go" => home_go(obj)?,
        _ => return Err(BridgeError::UnknownOp),
    })
}

/// `home.go {mode: "search"|"ask", text}`; every other field is ignored, so a URL sent by
/// the page is never read.
fn home_go(obj: &Map<String, Value>) -> Result<Op, BridgeError> {
    use chipper_core::home::{HomeError, Mode, validate_text};
    let mode = match obj.get("mode") {
        None => return Err(BridgeError::MissingField("mode")),
        Some(Value::String(s)) => Mode::parse(s).ok_or(BridgeError::OutOfRange("mode"))?,
        Some(_) => return Err(BridgeError::WrongType("mode")),
    };
    let text = match obj.get("text") {
        None => return Err(BridgeError::MissingField("text")),
        Some(Value::String(s)) => s,
        Some(_) => return Err(BridgeError::WrongType("text")),
    };
    // Cheap bound before counting characters (4 bytes per character at most).
    if text.len() > chipper_core::home::MAX_TEXT_CHARS * 4 {
        return Err(BridgeError::TooLong("text"));
    }
    validate_text(text).map_err(|e| match e {
        HomeError::Empty => BridgeError::Empty("text"),
        HomeError::TooLong => BridgeError::TooLong("text"),
        HomeError::ControlChars => BridgeError::ControlChars("text"),
    })?;
    Ok(Op::HomeGo {
        mode,
        text: text.clone(),
    })
}

/// Whether `sender` may run `op`: the toolbar runs tab, bookmark, fullscreen and
/// `blocklist.open` ops; the blocklist page runs only the list edits; the home page runs
/// only `home.go`, which nobody else may run. Enforced by the
/// dispatcher after `parse`, before anything is done.
pub fn op_allowed(sender: Sender, op: &Op) -> bool {
    if matches!(op, Op::HomeGo { .. }) {
        return sender == Sender::HomePage;
    }
    let list_edit = matches!(
        op,
        Op::BlocklistList
            | Op::BlocklistAdd { .. }
            | Op::BlocklistRemove { .. }
            | Op::BlocklistSetEnabled { .. }
    );
    match sender {
        Sender::Toolbar => !list_edit,
        Sender::BlocklistPage => list_edit,
        // The home page runs `home.go` only (decided above).
        Sender::HomePage => false,
    }
}

/// Largest accepted menu coordinate (CSS px).
pub const MAX_COORD: u32 = 100_000;

/// Required coordinate: an integer in `0..=MAX_COORD`.
fn coord(obj: &Map<String, Value>, key: &'static str) -> Result<u32, BridgeError> {
    match obj.get(key) {
        None => Err(BridgeError::MissingField(key)),
        Some(Value::Number(n)) => n
            .as_u64()
            .and_then(|v| u32::try_from(v).ok())
            .filter(|v| *v <= MAX_COORD)
            .ok_or(BridgeError::OutOfRange(key)),
        Some(_) => Err(BridgeError::WrongType(key)),
    }
}

/// Required `pattern`: a string of at most [`MAX_PATTERN_BYTES`], no control characters.
fn pattern(obj: &Map<String, Value>) -> Result<String, BridgeError> {
    plain_text(obj, "pattern", MAX_PATTERN_BYTES)
}

/// Required string field of at most `max` bytes without control characters.
fn plain_text(
    obj: &Map<String, Value>,
    key: &'static str,
    max: usize,
) -> Result<String, BridgeError> {
    match obj.get(key) {
        None => Err(BridgeError::MissingField(key)),
        Some(Value::String(s)) if s.len() > max => Err(BridgeError::TooLong(key)),
        Some(Value::String(s)) if s.chars().any(char::is_control) => {
            Err(BridgeError::ControlChars(key))
        }
        Some(Value::String(s)) => Ok(s.clone()),
        Some(_) => Err(BridgeError::WrongType(key)),
    }
}

/// Required `id`: a non-negative integer that fits in a [`TabId`].
fn id(obj: &Map<String, Value>) -> Result<TabId, BridgeError> {
    match obj.get("id") {
        None => Err(BridgeError::MissingField("id")),
        Some(Value::Number(n)) => n
            .as_u64()
            .and_then(|v| TabId::try_from(v).ok())
            .ok_or(BridgeError::OutOfRange("id")),
        Some(_) => Err(BridgeError::WrongType("id")),
    }
}

/// Optional string field (absent or `null` -> `None`), at most [`MAX_INPUT_BYTES`].
fn opt_text(obj: &Map<String, Value>, key: &'static str) -> Result<Option<String>, BridgeError> {
    match obj.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.len() > MAX_INPUT_BYTES => Err(BridgeError::TooLong(key)),
        Some(Value::String(s)) => Ok(Some(s.clone())),
        Some(_) => Err(BridgeError::WrongType(key)),
    }
}

/// One tab as shown by the UI (`tabs.changed` payload entry).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TabInfo {
    pub id: TabId,
    pub title: String,
    pub url: String,
    pub active: bool,
    pub loading: bool,
    pub can_go_back: bool,
    pub can_go_forward: bool,
    /// The tab's URL is in the bookmarks (the toolbar's star is filled).
    pub bookmarked: bool,
}

/// One bookmark as shown in the toolbar's bookmarks menu.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BookmarkInfo {
    pub title: String,
    pub url: String,
}

/// One blocklist entry as shown by the blocklist page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlocklistEntry {
    pub pattern: String,
    pub enabled: bool,
    /// Only HTTP(S) requests are blocked for it (WebSockets are not: see
    /// `blocklist_ops::ws_unblocked`).
    pub http_only: bool,
}

/// Reply to every `blocklist.*` op of the blocklist page: the whole list, so the page
/// re-renders from what Rust holds.
/// `{"entries":[{"pattern","enabled"}],"blocked":N,"disabled":M,"locked":null|"why",
///   "warning":null|"..."}`: `locked` is set while the file cannot be edited (the page
/// shows a banner and disables editing); `warning` follows an add whose pattern
/// WebSockets are not blocked for.
pub fn blocklist_state_json(
    entries: &[BlocklistEntry],
    locked: Option<&str>,
    warning: Option<&str>,
    ad_lists: &serde_json::Value,
) -> String {
    let disabled = entries.iter().filter(|e| !e.enabled).count();
    serde_json::json!({
        "entries": entries,
        "blocked": entries.len() - disabled,
        "disabled": disabled,
        "locked": locked,
        "warning": warning,
        "adLists": ad_lists,
    })
    .to_string()
}

/// `bookmarks.changed` event JSON: `{"type":"bookmarks.changed","bookmarks":[...]}`.
pub fn bookmarks_changed_event(bookmarks: &[BookmarkInfo]) -> String {
    serde_json::json!({ "type": "bookmarks.changed", "bookmarks": bookmarks }).to_string()
}

/// Reply to `bookmark.list`: the JSON array `[{"title","url"}, ...]`.
pub fn bookmarks_json(bookmarks: &[BookmarkInfo]) -> String {
    serde_json::json!(bookmarks).to_string()
}

/// `tabs.changed` event JSON: `{"type":"tabs.changed","tabs":[...]}`.
pub fn tabs_changed_event(tabs: &[TabInfo]) -> String {
    serde_json::json!({ "type": "tabs.changed", "tabs": tabs }).to_string()
}

/// Sent when the native bookmarks menu closes (the toolbar resets its button state).
pub const MENU_CLOSED_EVENT: &str = r#"{"type":"menu.closed"}"#;

/// `notice` event JSON: `{"type":"notice","text":"..."}`.
pub fn notice_event(text: &str) -> String {
    serde_json::json!({ "type": "notice", "text": text }).to_string()
}

/// `chrome.changed` event JSON: `{"type":"chrome.changed","lights_inset":80}`. The width
/// the tab strip leaves free at its left end for the traffic lights (0: lights hidden or
/// in macOS fullscreen).
pub fn chrome_event(lights_inset: i32) -> String {
    serde_json::json!({ "type": "chrome.changed", "lights_inset": lights_inset }).to_string()
}

/// JS statement delivering an event to the toolbar UI's global handler
/// (`window.__chipper.onEvent`, defined in `ui/js/app.js`).
///
/// `event_json` must come from one of the `*_event` functions of this module: serde_json
/// output is a valid JS object literal (strings are escaped, U+2028/2029 are legal in
/// JS string literals since ES2019), so user data is never spliced into code.
pub fn dispatch_js(event_json: &str) -> String {
    format!("window.__chipper&&window.__chipper.onEvent({event_json});")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ok(s: &str) -> Op {
        parse(s).unwrap_or_else(|e| panic!("expected Ok for {s}: {e}"))
    }
    fn err(s: &str) -> BridgeError {
        parse(s).expect_err(s)
    }

    #[test]
    fn navigate_parses() {
        assert_eq!(
            ok(r#"{"op":"tab.navigate","id":2,"input":"x.com"}"#),
            Op::TabNavigate {
                id: 2,
                input: "x.com".into()
            }
        );
    }

    #[test]
    fn unknown_op_is_err() {
        assert_eq!(
            err(r#"{"op":"tab.explode","id":1}"#),
            BridgeError::UnknownOp
        );
        assert_eq!(err(r#"{"op":""}"#), BridgeError::UnknownOp);
    }

    #[test]
    fn invalid_json_is_err() {
        assert_eq!(err(r#"{"op":"tab.new""#), BridgeError::InvalidJson);
        assert_eq!(err(""), BridgeError::InvalidJson);
        assert_eq!(err("not json"), BridgeError::InvalidJson);
    }

    #[test]
    fn non_object_roots_are_err() {
        assert_eq!(err("null"), BridgeError::NotAnObject);
        assert_eq!(err("[]"), BridgeError::NotAnObject);
        assert_eq!(err("42"), BridgeError::NotAnObject);
        assert_eq!(err(r#""tab.new""#), BridgeError::NotAnObject);
    }

    #[test]
    fn missing_or_wrong_op_is_err() {
        assert_eq!(err("{}"), BridgeError::MissingField("op"));
        assert_eq!(err(r#"{"op":null}"#), BridgeError::WrongType("op"));
        assert_eq!(err(r#"{"op":7}"#), BridgeError::WrongType("op"));
    }

    #[test]
    fn negative_id_is_err() {
        assert_eq!(
            err(r#"{"op":"tab.close","id":-1}"#),
            BridgeError::OutOfRange("id")
        );
    }

    #[test]
    fn string_id_is_err() {
        assert_eq!(
            err(r#"{"op":"tab.close","id":"2"}"#),
            BridgeError::WrongType("id")
        );
    }

    #[test]
    fn oversized_or_fractional_id_is_err() {
        assert_eq!(
            err(r#"{"op":"tab.close","id":4294967296}"#),
            BridgeError::OutOfRange("id")
        );
        assert_eq!(
            err(r#"{"op":"tab.close","id":1e300}"#),
            BridgeError::OutOfRange("id")
        );
        assert_eq!(
            err(r#"{"op":"tab.close","id":1.5}"#),
            BridgeError::OutOfRange("id")
        );
        assert_eq!(
            ok(r#"{"op":"tab.close","id":4294967295}"#),
            Op::TabClose { id: u32::MAX }
        );
    }

    #[test]
    fn missing_id_is_err() {
        assert_eq!(
            err(r#"{"op":"tab.activate"}"#),
            BridgeError::MissingField("id")
        );
        assert_eq!(
            err(r#"{"op":"tab.reload","id":null}"#),
            BridgeError::WrongType("id")
        );
    }

    #[test]
    fn missing_input_is_err() {
        assert_eq!(
            err(r#"{"op":"tab.navigate","id":2}"#),
            BridgeError::MissingField("input")
        );
        assert_eq!(
            err(r#"{"op":"tab.navigate","id":2,"input":3}"#),
            BridgeError::WrongType("input")
        );
    }

    #[test]
    fn input_of_9000_bytes_is_err() {
        let msg =
            serde_json::json!({"op":"tab.navigate","id":2,"input":"a".repeat(9000)}).to_string();
        assert_eq!(err(&msg), BridgeError::TooLong("input"));
        let at_limit =
            serde_json::json!({"op":"tab.navigate","id":2,"input":"a".repeat(MAX_INPUT_BYTES)})
                .to_string();
        assert!(matches!(ok(&at_limit), Op::TabNavigate { id: 2, .. }));
        // Bytes, not chars: 3000 x 3-byte char = 9000 bytes.
        let multibyte =
            serde_json::json!({"op":"tab.navigate","id":2,"input":"€".repeat(3000)}).to_string();
        assert_eq!(err(&multibyte), BridgeError::TooLong("input"));
    }

    #[test]
    fn huge_message_is_err() {
        let msg = format!(
            r#"{{"op":"tab.new","pad":"{}"}}"#,
            "a".repeat(MAX_MESSAGE_BYTES)
        );
        assert_eq!(err(&msg), BridgeError::MessageTooLarge);
    }

    #[test]
    fn extra_fields_are_ignored() {
        assert_eq!(
            ok(r#"{"op":"tab.back","id":3,"extra":{"deep":[1,2]},"x":null}"#),
            Op::TabBack { id: 3 }
        );
    }

    #[test]
    fn tab_new_with_and_without_url() {
        assert_eq!(ok(r#"{"op":"tab.new"}"#), Op::TabNew { url: None });
        assert_eq!(
            ok(r#"{"op":"tab.new","url":null}"#),
            Op::TabNew { url: None }
        );
        assert_eq!(
            ok(r#"{"op":"tab.new","url":"https://a.com"}"#),
            Op::TabNew {
                url: Some("https://a.com".into())
            }
        );
        assert_eq!(
            err(r#"{"op":"tab.new","url":5}"#),
            BridgeError::WrongType("url")
        );
        let long = serde_json::json!({"op":"tab.new","url":"a".repeat(9000)}).to_string();
        assert_eq!(err(&long), BridgeError::TooLong("url"));
    }

    #[test]
    fn every_op_parses() {
        assert_eq!(ok(r#"{"op":"tab.close","id":1}"#), Op::TabClose { id: 1 });
        assert_eq!(
            ok(r#"{"op":"tab.activate","id":1}"#),
            Op::TabActivate { id: 1 }
        );
        assert_eq!(ok(r#"{"op":"tab.back","id":1}"#), Op::TabBack { id: 1 });
        assert_eq!(
            ok(r#"{"op":"tab.forward","id":1}"#),
            Op::TabForward { id: 1 }
        );
        assert_eq!(ok(r#"{"op":"tab.reload","id":0}"#), Op::TabReload { id: 0 });
        assert_eq!(ok(r#"{"op":"bookmark.toggle"}"#), Op::BookmarkToggle);
        assert_eq!(ok(r#"{"op":"bookmark.list"}"#), Op::BookmarkList);
        assert_eq!(
            ok(r#"{"op":"os.fullscreen.toggle"}"#),
            Op::OsFullscreenToggle
        );
        assert_eq!(ok(r#"{"op":"blocklist.open"}"#), Op::BlocklistOpen);
    }

    #[test]
    fn op_names_are_case_sensitive() {
        assert_eq!(err(r#"{"op":"TAB.NEW"}"#), BridgeError::UnknownOp);
    }

    #[test]
    fn hostile_inputs_have_pinned_results() {
        // 60 000 nested arrays fit under the size cap: serde_json's depth limit (128)
        // rejects them without recursing deeply.
        assert_eq!(err(&"[".repeat(60_000)), BridgeError::InvalidJson);
        // 100 000 bytes: rejected before parsing.
        assert_eq!(err(&"[".repeat(100_000)), BridgeError::MessageTooLarge);
        assert_eq!(err("\u{0}"), BridgeError::InvalidJson);
        // Lone surrogate escape: not valid UTF-16, serde_json refuses it.
        assert_eq!(
            err(r#"{"op":"tab.navigate","id":2,"input":"\ud800"}"#),
            BridgeError::InvalidJson
        );
        // Beyond u64: parsed as a float, so not an integer id.
        assert_eq!(
            err(r#"{"op":"tab.navigate","id":18446744073709551616,"input":"x"}"#),
            BridgeError::OutOfRange("id")
        );
        // `-0` is parsed as the float -0.0: rejected (ids are non-negative integers).
        assert_eq!(
            err(r#"{"op":"tab.navigate","id":-0,"input":"x"}"#),
            BridgeError::OutOfRange("id")
        );
        assert_eq!(err(r#"{"op":["tab.new"]}"#), BridgeError::WrongType("op"));
    }

    #[test]
    fn tabs_changed_event_json() {
        let tabs = vec![TabInfo {
            id: 1,
            title: "A \"quoted\" </script> title".into(),
            url: "https://a.com/".into(),
            active: true,
            loading: false,
            can_go_back: true,
            can_go_forward: false,
            bookmarked: true,
        }];
        let ev: Value = serde_json::from_str(&tabs_changed_event(&tabs)).unwrap();
        assert_eq!(ev["type"], "tabs.changed");
        assert_eq!(ev["tabs"][0]["id"], 1);
        assert_eq!(ev["tabs"][0]["title"], "A \"quoted\" </script> title");
        assert_eq!(ev["tabs"][0]["canGoBack"], true);
        assert_eq!(ev["tabs"][0]["canGoForward"], false);
        assert_eq!(ev["tabs"][0]["active"], true);
        assert_eq!(ev["tabs"][0]["loading"], false);
        assert_eq!(ev["tabs"][0]["bookmarked"], true);
    }

    #[test]
    fn chrome_event_json() {
        let ev: Value = serde_json::from_str(&chrome_event(80)).unwrap();
        assert_eq!(ev["type"], "chrome.changed");
        assert_eq!(ev["lights_inset"], 80);
    }

    #[test]
    fn notice_event_and_js_call() {
        let ev = notice_event("bad'); alert(1); ('");
        let v: Value = serde_json::from_str(&ev).unwrap();
        assert_eq!(v["type"], "notice");
        assert_eq!(v["text"], "bad'); alert(1); ('");
        let js = dispatch_js(&ev);
        assert!(js.starts_with("window.__chipper&&window.__chipper.onEvent("));
        assert!(js.ends_with(");"));
        // The payload is embedded as a JSON (hence JS) object literal, verbatim.
        assert!(js.contains(&ev));
    }

    // ---------------------------------------------------------------- Task 7 ops

    fn pat_msg(op: &str, pattern: &str) -> String {
        serde_json::json!({"op": op, "pattern": pattern}).to_string()
    }

    #[test]
    fn blocklist_ops_parse() {
        assert_eq!(ok(r#"{"op":"blocklist.list"}"#), Op::BlocklistList);
        assert_eq!(
            ok(r#"{"op":"blocklist.add","pattern":"ads.example.com"}"#),
            Op::BlocklistAdd {
                pattern: "ads.example.com".into()
            }
        );
        assert_eq!(
            ok(r#"{"op":"blocklist.remove","pattern":"ads.example.com/x"}"#),
            Op::BlocklistRemove {
                pattern: "ads.example.com/x".into()
            }
        );
        assert_eq!(
            ok(r#"{"op":"blocklist.set_enabled","pattern":"a.example","enabled":false}"#),
            Op::BlocklistSetEnabled {
                pattern: "a.example".into(),
                enabled: false
            }
        );
        assert_eq!(
            ok(r#"{"op":"blocklist.set_enabled","pattern":"a.example","enabled":true,"x":1}"#),
            Op::BlocklistSetEnabled {
                pattern: "a.example".into(),
                enabled: true
            }
        );
        // The page's raw input is passed on untouched (the core normalizes it).
        assert_eq!(
            ok(r#"{"op":"blocklist.add","pattern":"  https://WWW.Ads.example/p?q  "}"#),
            Op::BlocklistAdd {
                pattern: "  https://WWW.Ads.example/p?q  ".into()
            }
        );
    }

    #[test]
    fn blocklist_pattern_missing_or_wrong_type() {
        for op in ["blocklist.add", "blocklist.remove", "blocklist.set_enabled"] {
            let m = format!(r#"{{"op":"{op}","enabled":true}}"#);
            assert_eq!(err(&m), BridgeError::MissingField("pattern"), "{op}");
            for bad in ["5", "null", "true", "[\"a.example\"]", "{\"p\":1}"] {
                let m = format!(r#"{{"op":"{op}","pattern":{bad},"enabled":true}}"#);
                assert_eq!(err(&m), BridgeError::WrongType("pattern"), "{op} {bad}");
            }
        }
    }

    #[test]
    fn blocklist_set_enabled_needs_a_bool() {
        assert_eq!(
            err(r#"{"op":"blocklist.set_enabled","pattern":"a.example"}"#),
            BridgeError::MissingField("enabled")
        );
        for bad in ["\"true\"", "1", "0", "null"] {
            let m = format!(
                r#"{{"op":"blocklist.set_enabled","pattern":"a.example","enabled":{bad}}}"#
            );
            assert_eq!(err(&m), BridgeError::WrongType("enabled"), "{bad}");
        }
    }

    #[test]
    fn blocklist_pattern_over_2048_bytes_is_err() {
        assert_eq!(MAX_PATTERN_BYTES, 2048);
        let at_limit = "a".repeat(2048);
        assert_eq!(
            ok(&pat_msg("blocklist.add", &at_limit)),
            Op::BlocklistAdd { pattern: at_limit }
        );
        assert_eq!(
            err(&pat_msg("blocklist.add", &"a".repeat(2049))),
            BridgeError::TooLong("pattern")
        );
        // Bytes, not chars: 683 x 3-byte char = 2049 bytes.
        assert_eq!(
            err(&pat_msg("blocklist.remove", &"€".repeat(683))),
            BridgeError::TooLong("pattern")
        );
        assert_eq!(
            err(&pat_msg("blocklist.set_enabled", &"a".repeat(5000))),
            BridgeError::TooLong("pattern")
        );
    }

    #[test]
    fn blocklist_pattern_with_control_chars_is_err() {
        for bad in [
            "a\u{0}b",
            "a.example\n",
            "\ta.example",
            "a\u{7f}",
            "a\u{85}b",
            "a\u{1b}[31m",
        ] {
            assert_eq!(
                err(&pat_msg("blocklist.add", bad)),
                BridgeError::ControlChars("pattern"),
                "{bad:?}"
            );
        }
        // Spaces and non-ASCII letters are not control characters (the core decides).
        assert_eq!(
            ok(&pat_msg("blocklist.add", "bücher.example")),
            Op::BlocklistAdd {
                pattern: "bücher.example".into()
            }
        );
    }

    #[test]
    fn unknown_blocklist_and_bookmark_ops_are_err() {
        for m in [
            r#"{"op":"blocklist.drop","pattern":"a"}"#,
            r#"{"op":"blocklist.ADD","pattern":"a"}"#,
            r#"{"op":"blocklist.set-enabled","pattern":"a","enabled":true}"#,
            r#"{"op":"blocklist","pattern":"a"}"#,
            r#"{"op":"bookmark.delete","url":"https://a.com/"}"#,
        ] {
            assert_eq!(err(m), BridgeError::UnknownOp, "{m}");
        }
    }

    #[test]
    fn bookmark_remove_parses_and_validates() {
        assert_eq!(
            ok(r#"{"op":"bookmark.remove","url":"https://a.com/x"}"#),
            Op::BookmarkRemove {
                url: "https://a.com/x".into()
            }
        );
        assert_eq!(
            err(r#"{"op":"bookmark.remove"}"#),
            BridgeError::MissingField("url")
        );
        assert_eq!(
            err(r#"{"op":"bookmark.remove","url":3}"#),
            BridgeError::WrongType("url")
        );
        let long = serde_json::json!({"op":"bookmark.remove","url":"a".repeat(9000)}).to_string();
        assert_eq!(err(&long), BridgeError::TooLong("url"));
        assert_eq!(
            err(r#"{"op":"bookmark.remove","url":"https://a.com/\u0007"}"#),
            BridgeError::ControlChars("url")
        );
    }

    #[test]
    fn tab_stop_and_bookmark_menu_parse() {
        assert_eq!(ok(r#"{"op":"tab.stop","id":4}"#), Op::TabStop { id: 4 });
        assert_eq!(err(r#"{"op":"tab.stop"}"#), BridgeError::MissingField("id"));
        assert_eq!(
            ok(r#"{"op":"bookmark.menu","x":812,"y":80}"#),
            Op::BookmarkMenu { x: 812, y: 80 }
        );
        assert_eq!(
            ok(r#"{"op":"bookmark.menu","x":100000,"y":0}"#),
            Op::BookmarkMenu { x: 100_000, y: 0 }
        );
        assert_eq!(
            err(r#"{"op":"bookmark.menu","y":80}"#),
            BridgeError::MissingField("x")
        );
        for (m, e) in [
            (
                r#"{"op":"bookmark.menu","x":100001,"y":0}"#,
                BridgeError::OutOfRange("x"),
            ),
            (
                r#"{"op":"bookmark.menu","x":-1,"y":0}"#,
                BridgeError::OutOfRange("x"),
            ),
            (
                r#"{"op":"bookmark.menu","x":1.5,"y":0}"#,
                BridgeError::OutOfRange("x"),
            ),
            (
                r#"{"op":"bookmark.menu","x":1,"y":"2"}"#,
                BridgeError::WrongType("y"),
            ),
        ] {
            assert_eq!(err(m), e, "{m}");
        }
    }

    /// One value of every op.
    fn all_ops() -> Vec<Op> {
        vec![
            Op::TabNew { url: None },
            Op::TabClose { id: 1 },
            Op::TabActivate { id: 1 },
            Op::TabNavigate {
                id: 1,
                input: "x".into(),
            },
            Op::TabBack { id: 1 },
            Op::TabForward { id: 1 },
            Op::TabReload { id: 1 },
            Op::TabStop { id: 1 },
            Op::BookmarkToggle,
            Op::BookmarkList,
            Op::BookmarkRemove { url: "u".into() },
            Op::BookmarkMenu { x: 1, y: 2 },
            Op::OsFullscreenToggle,
            Op::BlocklistOpen,
            Op::BlocklistList,
            Op::BlocklistAdd {
                pattern: "p".into(),
            },
            Op::BlocklistRemove {
                pattern: "p".into(),
            },
            Op::BlocklistSetEnabled {
                pattern: "p".into(),
                enabled: true,
            },
            Op::HomeGo {
                mode: chipper_core::home::Mode::Search,
                text: "t".into(),
            },
            Op::HomeGo {
                mode: chipper_core::home::Mode::Ask,
                text: "t".into(),
            },
        ]
    }

    #[test]
    fn op_matrix_by_sender() {
        let table: Vec<(Op, bool, bool, bool)> = all_ops()
            .into_iter()
            .map(|op| {
                let t = op_allowed(Sender::Toolbar, &op);
                let b = op_allowed(Sender::BlocklistPage, &op);
                let h = op_allowed(Sender::HomePage, &op);
                (op, t, b, h)
            })
            .collect();
        let expected = [
            // (toolbar, blocklist page, home page)
            (true, false, false), // tab.new
            (true, false, false), // tab.close
            (true, false, false), // tab.activate
            (true, false, false), // tab.navigate
            (true, false, false), // tab.back
            (true, false, false), // tab.forward
            (true, false, false), // tab.reload
            (true, false, false), // tab.stop
            (true, false, false), // bookmark.toggle
            (true, false, false), // bookmark.list
            (true, false, false), // bookmark.remove
            (true, false, false), // bookmark.menu
            (true, false, false), // os.fullscreen.toggle
            (true, false, false), // blocklist.open
            (false, true, false), // blocklist.list
            (false, true, false), // blocklist.add
            (false, true, false), // blocklist.remove
            (false, true, false), // blocklist.set_enabled
            (false, false, true), // home.go search
            (false, false, true), // home.go ask
        ];
        assert_eq!(table.len(), expected.len());
        for ((op, t, b, h), (et, eb, eh)) in table.iter().zip(expected) {
            assert_eq!((*t, *b, *h), (et, eb, eh), "{op:?}");
        }
    }

    #[test]
    fn home_go_parses() {
        use chipper_core::home::Mode;
        assert_eq!(
            ok(r#"{"op":"home.go","mode":"search","text":"rust lang"}"#),
            Op::HomeGo {
                mode: Mode::Search,
                text: "rust lang".into()
            }
        );
        // Newlines and tabs are fine (Ask), text is trimmed by the core, not here.
        assert_eq!(
            ok(r#"{"op":"home.go","mode":"ask","text":"l1\nl2"}"#),
            Op::HomeGo {
                mode: Mode::Ask,
                text: "l1\nl2".into()
            }
        );
        // Extra fields are ignored: a `url` from the page is never read.
        assert_eq!(
            ok(r#"{"op":"home.go","mode":"ask","text":"x","url":"https://evil.example/","id":3}"#),
            Op::HomeGo {
                mode: Mode::Ask,
                text: "x".into()
            }
        );
    }

    #[test]
    fn home_go_rejects_bad_input() {
        let e = |m: &str| parse(m).unwrap_err();
        // mode
        assert_eq!(
            e(r#"{"op":"home.go","text":"x"}"#),
            BridgeError::MissingField("mode")
        );
        assert_eq!(
            e(r#"{"op":"home.go","mode":1,"text":"x"}"#),
            BridgeError::WrongType("mode")
        );
        assert_eq!(
            e(r#"{"op":"home.go","mode":null,"text":"x"}"#),
            BridgeError::WrongType("mode")
        );
        for m in ["url", "Search", "ASK", "", "ask ", "go"] {
            assert_eq!(
                e(&format!(r#"{{"op":"home.go","mode":"{m}","text":"x"}}"#)),
                BridgeError::OutOfRange("mode"),
                "{m:?}"
            );
        }
        // text
        assert_eq!(
            e(r#"{"op":"home.go","mode":"ask"}"#),
            BridgeError::MissingField("text")
        );
        assert_eq!(
            e(r#"{"op":"home.go","mode":"ask","text":null}"#),
            BridgeError::WrongType("text")
        );
        assert_eq!(
            e(r#"{"op":"home.go","mode":"ask","text":5}"#),
            BridgeError::WrongType("text")
        );
        assert_eq!(
            e(r#"{"op":"home.go","mode":"ask","text":["x"]}"#),
            BridgeError::WrongType("text")
        );
        assert_eq!(
            e(r#"{"op":"home.go","mode":"ask","text":""}"#),
            BridgeError::Empty("text")
        );
        assert_eq!(
            e(r#"{"op":"home.go","mode":"ask","text":"  \n "}"#),
            BridgeError::Empty("text")
        );
        for bad in [r"a\u0000b", r"a\u0007b", r"a\rb", r"a\u001bb", r"a\u007fb"] {
            assert_eq!(
                e(&format!(
                    r#"{{"op":"home.go","mode":"ask","text":"{bad}"}}"#
                )),
                BridgeError::ControlChars("text"),
                "{bad}"
            );
        }
        let long = "x".repeat(4001);
        assert_eq!(
            e(&format!(
                r#"{{"op":"home.go","mode":"search","text":"{long}"}}"#
            )),
            BridgeError::TooLong("text")
        );
        let ok4000 = "é".repeat(4000);
        assert!(
            parse(&format!(
                r#"{{"op":"home.go","mode":"search","text":"{ok4000}"}}"#
            ))
            .is_ok()
        );
    }

    #[test]
    fn blocklist_state_json_exact() {
        let entries = vec![
            BlocklistEntry {
                pattern: "ads.example".into(),
                enabled: true,
                http_only: false,
            },
            BlocklistEntry {
                pattern: "t.example/p".into(),
                enabled: false,
                http_only: true,
            },
            BlocklistEntry {
                pattern: "x.example".into(),
                enabled: true,
                http_only: false,
            },
        ];
        assert_eq!(
            blocklist_state_json(
                &entries,
                None,
                None,
                &serde_json::json!({"starter":false,"lists":[]})
            ),
            r#"{"adLists":{"lists":[],"starter":false},"blocked":2,"disabled":1,"entries":[{"enabled":true,"httpOnly":false,"pattern":"ads.example"},{"enabled":false,"httpOnly":true,"pattern":"t.example/p"},{"enabled":true,"httpOnly":false,"pattern":"x.example"}],"locked":null,"warning":null}"#
        );
        assert_eq!(
            blocklist_state_json(
                &[],
                Some("locked </script>"),
                Some("ws \"note\""),
                &serde_json::Value::Null
            ),
            r#"{"adLists":null,"blocked":0,"disabled":0,"entries":[],"locked":"locked </script>","warning":"ws \"note\""}"#
        );
    }

    #[test]
    fn bookmark_events_exact() {
        let b = vec![BookmarkInfo {
            title: "A \"q\" </script>".into(),
            url: "https://a.com/".into(),
        }];
        assert_eq!(
            bookmarks_changed_event(&b),
            r#"{"bookmarks":[{"title":"A \"q\" </script>","url":"https://a.com/"}],"type":"bookmarks.changed"}"#
        );
        assert_eq!(
            bookmarks_json(&b),
            r#"[{"title":"A \"q\" </script>","url":"https://a.com/"}]"#
        );
        assert_eq!(bookmarks_json(&[]), "[]");
        assert_eq!(
            bookmarks_changed_event(&[]),
            r#"{"bookmarks":[],"type":"bookmarks.changed"}"#
        );
    }
}
