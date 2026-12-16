//! UI <-> Rust bridge: messages from the toolbar UI and events pushed back to it.
//!
//! Pure module: no CEF types, so it is tested with a plain `cargo test`.
//! Incoming messages are JSON objects `{"op": "...", ...}` (see [`Op`]); anything
//! malformed is an `Err`, never a panic. Outgoing events are built with serde_json
//! and wrapped in a call to the global handler defined by `ui/js/app.js`.

use serde::Serialize;
use serde_json::{Map, Value};
use std::fmt;

/// Tab identifier (monotonically increasing, never reused during a run).
pub type TabId = u32;

/// Longest accepted address-bar input / URL, in bytes.
pub const MAX_INPUT_BYTES: usize = 8192;
/// Longest accepted raw message, in bytes (checked before JSON parsing).
pub const MAX_MESSAGE_BYTES: usize = 64 * 1024;

/// An operation requested by the toolbar UI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Op {
    TabNew { url: Option<String> },
    TabClose { id: TabId },
    TabActivate { id: TabId },
    TabNavigate { id: TabId, input: String },
    TabBack { id: TabId },
    TabForward { id: TabId },
    TabReload { id: TabId },
    BookmarkToggle,
    BookmarkList,
    OsFullscreenToggle,
    BlocklistOpen,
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
        "bookmark.toggle" => Op::BookmarkToggle,
        "bookmark.list" => Op::BookmarkList,
        "os.fullscreen.toggle" => Op::OsFullscreenToggle,
        "blocklist.open" => Op::BlocklistOpen,
        _ => return Err(BridgeError::UnknownOp),
    })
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
}

/// `tabs.changed` event JSON: `{"type":"tabs.changed","tabs":[...]}`.
pub fn tabs_changed_event(tabs: &[TabInfo]) -> String {
    serde_json::json!({ "type": "tabs.changed", "tabs": tabs }).to_string()
}

/// `notice` event JSON: `{"type":"notice","text":"..."}`.
pub fn notice_event(text: &str) -> String {
    serde_json::json!({ "type": "notice", "text": text }).to_string()
}

/// JS statement delivering an event to the toolbar UI's global handler
/// (`window.__shiper.onEvent`, defined in `ui/js/app.js`).
///
/// `event_json` must come from [`tabs_changed_event`] / [`notice_event`]: serde_json
/// output is a valid JS object literal (strings are escaped, U+2028/2029 are legal in
/// JS string literals since ES2019), so user data is never spliced into code.
pub fn dispatch_js(event_json: &str) -> String {
    format!("window.__shiper&&window.__shiper.onEvent({event_json});")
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
        }];
        let ev: Value = serde_json::from_str(&tabs_changed_event(&tabs)).unwrap();
        assert_eq!(ev["type"], "tabs.changed");
        assert_eq!(ev["tabs"][0]["id"], 1);
        assert_eq!(ev["tabs"][0]["title"], "A \"quoted\" </script> title");
        assert_eq!(ev["tabs"][0]["canGoBack"], true);
        assert_eq!(ev["tabs"][0]["canGoForward"], false);
        assert_eq!(ev["tabs"][0]["active"], true);
        assert_eq!(ev["tabs"][0]["loading"], false);
    }

    #[test]
    fn notice_event_and_js_call() {
        let ev = notice_event("bad'); alert(1); ('");
        let v: Value = serde_json::from_str(&ev).unwrap();
        assert_eq!(v["type"], "notice");
        assert_eq!(v["text"], "bad'); alert(1); ('");
        let js = dispatch_js(&ev);
        assert!(js.starts_with("window.__shiper&&window.__shiper.onEvent("));
        assert!(js.ends_with(");"));
        // The payload is embedded as a JSON (hence JS) object literal, verbatim.
        assert!(js.contains(&ev));
    }
}
