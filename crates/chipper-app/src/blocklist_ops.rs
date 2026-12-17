//! The blocklist page's bridge ops (`blocklist.list/add/remove/set_enabled`).
//!
//! Runs on the CEF UI thread (the bridge dispatcher; edits refuse any other thread in
//! the app, see `app::dispatch`). Every edit goes through [`BlocklistService::edit`], whose
//! listener re-applies the PAC and closes listed tabs; the request handlers read the same
//! list, so a change applies to the next request. Every reply is the whole list
//! ([`bridge::blocklist_state_json`]) so the page re-renders from what Rust holds; an error
//! is a sentence for the page to show under its field.
//!
//! No CEF types: tested with a plain `cargo test` on a temporary list file.

use crate::blocklist_service::BlocklistService;
use crate::bridge::{self, BlocklistEntry, Op};
use crate::proxy::pac_hosts;
use chipper_core::blocklist::{BlocklistError, normalize_pattern};

/// Reply to a blocklist page another Blocklist tab took over (the page shows it).
pub const REPLACED: &str = "This page was replaced by another Blocklist tab.";
/// Shown after adding a pattern the PAC cannot express (`host/path`, IPv6 literal).
pub const WS_WARNING: &str =
    "WebSocket connections to this pattern are not blocked; only HTTP(S) requests are.";

/// Error for input that is not a host or a web address.
pub fn invalid_message(input: &str) -> String {
    const HINT: &str = "Enter a host such as ads.example.com, or paste a link.";
    let input = input.trim();
    if input.is_empty() {
        return HINT.to_string();
    }
    // At most 60 characters of the input are quoted back.
    let shown: String = input.chars().take(60).collect();
    let more = if shown.len() < input.len() {
        "\u{2026}"
    } else {
        ""
    };
    format!("\u{201c}{shown}{more}\u{201d} is not a web address or host name. {HINT}")
}

/// Error when the list could not be written.
pub const SAVE_FAILED: &str = "The blocklist could not be saved. Nothing was changed.";

/// Error when the list cannot be edited and the service gave no reason.
pub const LOCKED: &str = "The blocklist cannot be edited right now.";

/// Whether WebSockets to `pattern` (as stored) are left unblocked: the PAC, which is the
/// only thing that sees ws/wss, cannot express it.
pub fn ws_unblocked(pattern: &str) -> bool {
    !pac_hosts(&[pattern.to_string()]).skipped.is_empty()
}

/// The page's view of the list: `blocklist.list` reply.
pub fn state(svc: &BlocklistService, warning: Option<&str>) -> String {
    let entries: Vec<BlocklistEntry> = svc.read(|l| {
        l.entries()
            .into_iter()
            .map(|e| BlocklistEntry {
                http_only: ws_unblocked(&e.pattern),
                pattern: e.pattern,
                enabled: e.enabled,
            })
            .collect()
    });
    bridge::blocklist_state_json(
        &entries,
        svc.warning(),
        warning,
        &crate::adblock_runtime::lists_json(),
    )
}

/// Runs one blocklist op. `Ok` = the reply JSON, `Err` = a message for the page.
/// Any other op is refused (the dispatcher only sends list ops here).
pub fn run(svc: &BlocklistService, op: &Op) -> Result<String, String> {
    let edit =
        |f: &dyn Fn(&mut chipper_core::blocklist::Blocklist) -> Result<(), BlocklistError>| {
            // A locked list (unreadable / not UTF-8 / never loaded) is refused up front, with
            // the reason the page shows in its banner.
            if let Some(why) = svc.warning() {
                return Err(why.to_string());
            }
            svc.edit(|l| f(l)).map_err(|e| match e {
                BlocklistError::Io(_) => SAVE_FAILED.to_string(),
                _ => LOCKED.to_string(),
            })
        };
    match op {
        Op::BlocklistList => Ok(state(svc, None)),
        Op::BlocklistAdd { pattern } => {
            let Some(stored) = normalize_pattern(pattern) else {
                return Err(invalid_message(pattern));
            };
            edit(&|l| l.add(pattern))?;
            Ok(state(svc, ws_unblocked(&stored).then_some(WS_WARNING)))
        }
        Op::BlocklistRemove { pattern } => {
            edit(&|l| l.remove(pattern).map_err(BlocklistError::Io))?;
            Ok(state(svc, None))
        }
        Op::BlocklistSetEnabled { pattern, enabled } => {
            edit(&|l| l.set_enabled(pattern, *enabled).map_err(BlocklistError::Io))?;
            Ok(state(svc, None))
        }
        _ => Err("not a blocklist op".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn loaded(content: &str) -> (tempfile::TempDir, std::path::PathBuf, BlocklistService) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("blocklist.txt");
        std::fs::write(&path, content).unwrap();
        let svc = BlocklistService::empty();
        svc.load_from(path.clone()).unwrap();
        (dir, path, svc)
    }

    fn add(p: &str) -> Op {
        Op::BlocklistAdd { pattern: p.into() }
    }

    /// A reply as JSON, without `adLists` (the process-wide ad-list status, which other
    /// tests of the process may change).
    fn v(s: &str) -> Value {
        let mut v: Value = serde_json::from_str(s).unwrap();
        assert!(v["adLists"]["lists"].is_array(), "adLists is always sent");
        v.as_object_mut().unwrap().remove("adLists");
        v
    }

    #[test]
    fn list_reflects_the_file() {
        let (_d, _p, svc) = loaded("# mine\nads.example\n#off t.example/p\n\nx.example\n");
        assert_eq!(
            v(&run(&svc, &Op::BlocklistList).unwrap()),
            json!({
                "entries": [
                    {"pattern": "ads.example", "enabled": true, "httpOnly": false},
                    {"pattern": "t.example/p", "enabled": false, "httpOnly": true},
                    {"pattern": "x.example", "enabled": true, "httpOnly": false}
                ],
                "blocked": 2, "disabled": 1, "locked": null, "warning": null
            })
        );
        let (_d, _p, empty) = loaded("");
        assert_eq!(
            v(&run(&empty, &Op::BlocklistList).unwrap()),
            json!({"blocked":0,"disabled":0,"entries":[],"locked":null,"warning":null})
        );
    }

    #[test]
    fn add_normalizes_writes_and_blocks_at_once() {
        let (_d, path, svc) = loaded("");
        assert!(!svc.is_listed("http://ads.example/x"));
        let r = v(&run(&svc, &add("  https://WWW.Ads.Example:8080/?q=1 ")).unwrap());
        assert_eq!(
            r["entries"],
            json!([{"pattern": "ads.example", "enabled": true, "httpOnly": false}])
        );
        assert_eq!(
            (r["blocked"].clone(), r["warning"].clone()),
            (json!(1), Value::Null)
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "ads.example\n");
        assert!(svc.is_listed("http://ads.example/x"));
        assert!(svc.is_listed("wss://sub.ads.example/s"));
        // Adding it again changes nothing.
        let again = v(&run(&svc, &add("ads.example")).unwrap());
        assert_eq!(again["entries"], r["entries"]);
    }

    #[test]
    fn add_warns_when_websockets_stay_open() {
        let (_d, _p, svc) = loaded("");
        for (input, stored) in [("t.example/path/", "t.example/path"), ("[::1]", "[::1]")] {
            let r = v(&run(&svc, &add(input)).unwrap());
            assert_eq!(r["warning"], json!(WS_WARNING), "{input}");
            assert!(
                r["entries"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|e| e["pattern"] == stored),
                "{input}"
            );
        }
        // A leading wildcard is stored as the host, which the PAC covers (subdomains too).
        let r = v(&run(&svc, &add("*.w.example")).unwrap());
        assert_eq!(r["warning"], Value::Null);
        assert!(
            r["entries"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["pattern"] == "w.example")
        );
        // The list reply never repeats the warning.
        assert_eq!(
            v(&run(&svc, &Op::BlocklistList).unwrap())["warning"],
            Value::Null
        );
    }

    #[test]
    fn ws_unblocked_matches_the_pac() {
        assert!(ws_unblocked("t.example/p"));
        assert!(ws_unblocked("[2001:db8::1]"));
        assert!(!ws_unblocked("ads.example"));
        assert!(!ws_unblocked("10.0.0.1"));
        assert!(!ws_unblocked("xn--bcher-kva.example"));
    }

    #[test]
    fn invalid_input_is_a_typed_message_and_changes_nothing() {
        let (_d, path, svc) = loaded("a.example\n");
        for bad in [
            "",
            "   ",
            "not a host",
            "ftp://files.example/",
            "javascript:alert(1)",
            "a*b.example",
        ] {
            assert_eq!(run(&svc, &add(bad)), Err(invalid_message(bad)), "{bad:?}");
        }
        assert_eq!(
            invalid_message("not a host"),
            "\u{201c}not a host\u{201d} is not a web address or host name. Enter a host such as ads.example.com, or paste a link."
        );
        assert_eq!(
            invalid_message("   "),
            "Enter a host such as ads.example.com, or paste a link."
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "a.example\n");
    }

    #[test]
    fn disable_enable_and_remove() {
        let (_d, path, svc) = loaded("a.example\nb.example/x\n");
        let off = Op::BlocklistSetEnabled {
            pattern: "b.example/x".into(),
            enabled: false,
        };
        let r = v(&run(&svc, &off).unwrap());
        assert_eq!(
            (r["blocked"].clone(), r["disabled"].clone()),
            (json!(1), json!(1))
        );
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "a.example\n#off b.example/x\n"
        );
        assert!(!svc.is_listed("http://b.example/x/y"));
        let on = Op::BlocklistSetEnabled {
            pattern: "b.example/x".into(),
            enabled: true,
        };
        run(&svc, &on).unwrap();
        assert!(svc.is_listed("http://b.example/x/y"));
        let r = v(&run(
            &svc,
            &Op::BlocklistRemove {
                pattern: "a.example".into(),
            },
        )
        .unwrap());
        assert_eq!(
            r["entries"],
            json!([{"pattern": "b.example/x", "enabled": true, "httpOnly": true}])
        );
        assert!(!svc.is_listed("http://a.example/"));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "b.example/x\n");
        // Unknown pattern: a no-op, still the whole list.
        let r = v(&run(
            &svc,
            &Op::BlocklistRemove {
                pattern: "zz.example".into(),
            },
        )
        .unwrap());
        assert_eq!(r["blocked"], json!(1));
    }

    #[test]
    fn locked_list_shows_why_and_refuses_edits() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("blocklist.txt");
        std::fs::write(&path, b"ads.example\n\xff\n").unwrap();
        let svc = BlocklistService::empty();
        svc.load_from(path.clone()).unwrap();
        let why = svc.warning().unwrap();
        let r = v(&run(&svc, &Op::BlocklistList).unwrap());
        assert_eq!(r["locked"], json!(why));
        assert_eq!(
            r["entries"],
            json!([{"pattern": "ads.example", "enabled": true, "httpOnly": false}])
        );
        for op in [
            add("b.example"),
            Op::BlocklistRemove {
                pattern: "ads.example".into(),
            },
            Op::BlocklistSetEnabled {
                pattern: "ads.example".into(),
                enabled: false,
            },
        ] {
            assert_eq!(run(&svc, &op), Err(why.to_string()), "{op:?}");
        }
        assert_eq!(std::fs::read(&path).unwrap(), b"ads.example\n\xff\n");
        // Never loaded at all (no reason given by the service): the generic message.
        let unloaded = BlocklistService::empty();
        assert_eq!(run(&unloaded, &add("b.example")), Err(LOCKED.to_string()));
    }

    #[test]
    fn write_failure_is_reported() {
        let (dir, _path, svc) = loaded("a.example\n");
        // Make the directory read-only so the atomic write cannot create its temp file.
        use std::os::unix::fs::PermissionsExt;
        let set =
            |mode| std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(mode));
        set(0o500).unwrap();
        let r = run(&svc, &add("b.example"));
        set(0o700).unwrap();
        assert_eq!(r, Err(SAVE_FAILED.to_string()));
        assert!(!svc.is_listed("http://b.example/"));
    }

    #[test]
    fn other_ops_are_refused() {
        let (_d, _p, svc) = loaded("");
        assert_eq!(
            run(&svc, &Op::BookmarkToggle),
            Err("not a blocklist op".to_string())
        );
    }
}
