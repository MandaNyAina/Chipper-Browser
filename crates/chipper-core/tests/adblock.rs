use chipper_core::adblock::{cache_is_stale, retry_delay, AdEngine};
use std::time::{Duration, SystemTime};

const RULE: &str = "||ads.example.com^";
const SRC: &str = "https://news.example.org/";

/// Tiny EasyList-like fixture (the real lists are fetched/bundled in Task 5).
const EASYLIST: &str = "[Adblock Plus 2.0]\n! comment\n||ads.example.com^\n||tracker.test^$third-party\n/banner/*/img^\n@@||ads.example.com/ok^\nexample.org##.ad\n";
const PRIVACY: &str = "||metrics.example.net^\n";

#[test]
fn blocks_listed_host_only() {
    let e = AdEngine::from_rules(RULE);
    assert!(e.check("https://ads.example.com/x", SRC, "script"));
    assert!(!e.check("https://example.com/", SRC, "script"));
}

#[test]
fn serialize_round_trip() {
    let e = AdEngine::from_rules(RULE);
    let r = AdEngine::from_serialized(&e.serialize()).unwrap();
    assert!(r.check("https://ads.example.com/x", SRC, "script"));
    assert!(!r.check("https://example.com/", SRC, "script"));
}

#[test]
fn garbage_bytes_are_an_error() {
    assert!(AdEngine::from_serialized(&[1, 2, 3]).is_err());
    assert!(AdEngine::from_serialized(&[]).is_err());
}

#[test]
fn third_party_rule_does_not_block_first_party_main_frame() {
    let e = AdEngine::from_rules("||ads.example.com^$third-party");
    let u = "https://ads.example.com/";
    assert!(!e.check(u, u, "document"));
    assert!(!e.check(u, u, "main_frame"));
    assert!(!e.check(u, "", "document"));
    assert!(!e.check(u, "about:blank", "document"));
    assert!(e.check("https://ads.example.com/a.js", SRC, "script"));
}

#[test]
fn websocket_type() {
    let e = AdEngine::from_rules(RULE);
    assert!(e.check("wss://ads.example.com/s", SRC, "websocket"));
}

#[test]
fn resource_type_names_are_accepted() {
    let e = AdEngine::from_rules("||ads.example.com^$image");
    assert!(e.check("https://ads.example.com/a.png", SRC, "image"));
    assert!(!e.check("https://ads.example.com/a.js", SRC, "script"));
    let s = AdEngine::from_rules("||ads.example.com^$subdocument");
    assert!(s.check("https://ads.example.com/f", SRC, "sub_frame"));
    assert!(s.check("https://ads.example.com/f", SRC, "subdocument"));
    let x = AdEngine::from_rules("||ads.example.com^$xmlhttprequest");
    for t in ["xhr", "xmlhttprequest", "fetch"] {
        assert!(x.check("https://ads.example.com/a", SRC, t), "{t}");
    }
    let o = AdEngine::from_rules(RULE);
    for t in [
        "stylesheet",
        "font",
        "media",
        "ping",
        "other",
        "weird-unknown",
        "",
    ] {
        assert!(o.check("https://ads.example.com/a", SRC, t), "{t}");
    }
}

#[test]
fn non_web_and_garbage_urls_are_false() {
    let e = AdEngine::from_rules("*");
    for u in [
        "about:blank",
        "data:text/html,x",
        "file:///etc/passwd",
        "chipper://blocklist",
        "not a url",
        "",
        "http://",
        "https://[::1",
    ] {
        assert!(!e.check(u, SRC, "script"), "{u}");
    }
    assert!(!e.check("https://ads.example.com/", "garbage\u{0}", "\u{1}"));
}

#[test]
fn filter_lists_are_combined() {
    let e = AdEngine::from_filter_lists(&[EASYLIST, PRIVACY]);
    assert!(e.check("https://ads.example.com/x", SRC, "script"));
    assert!(e.check("https://metrics.example.net/p", SRC, "image"));
    assert!(e.check("https://tracker.test/t.js", SRC, "script"));
    assert!(!e.check(
        "https://tracker.test/t.js",
        "https://tracker.test/",
        "script"
    ));
    assert!(!e.check("https://ads.example.com/ok", SRC, "script"));
    assert!(!e.check("https://example.com/", SRC, "script"));
}

#[test]
fn empty_engine_blocks_nothing() {
    let e = AdEngine::from_filter_lists(&[]);
    assert!(!e.check("https://ads.example.com/x", SRC, "script"));
}

#[test]
fn staleness_threshold() {
    let now = SystemTime::now();
    let day = Duration::from_secs(86_400);
    let hour = Duration::from_secs(3600);
    assert!(!cache_is_stale(now - (7 * day - hour), now));
    assert!(cache_is_stale(now - (7 * day + hour), now));
    assert!(!cache_is_stale(now + day, now));
    assert!(!cache_is_stale(now, now));
}

#[test]
fn retry_delays() {
    let m = |n: u64| Duration::from_secs(60 * n);
    let got: Vec<_> = (0..=4).map(retry_delay).collect();
    assert_eq!(got, vec![m(1), m(5), m(30), m(30), m(30)]);
    assert_eq!(retry_delay(u32::MAX), m(30));
}

#[test]
fn plain_rule_never_blocks_documents_but_blocks_third_party_script() {
    let e = AdEngine::from_rules(RULE);
    let u = "https://ads.example.com/";
    assert!(!e.check(u, SRC, "document"));
    assert!(!e.check(u, SRC, "main_frame"));
    assert!(e.check("https://ads.example.com/x.js", SRC, "script"));
}

#[test]
fn empty_or_non_web_source_is_first_party() {
    let u = "https://ads.example.com/x.js";
    let third = AdEngine::from_rules("||ads.example.com^$third-party");
    for src in ["", "about:blank"] {
        assert!(!third.check(u, src, "script"), "{src:?}");
    }
    let plain = AdEngine::from_rules(RULE);
    assert!(plain.check(u, "", "script"));
    assert!(plain.check(u, "about:blank", "sub_frame"));
}

#[test]
fn object_types_are_mapped() {
    let e = AdEngine::from_rules("||ads.example.com^$object");
    assert!(e.check("https://ads.example.com/a", SRC, "object"));
    assert!(e.check("https://ads.example.com/a", SRC, "object_subrequest"));
    assert!(!e.check("https://ads.example.com/a", SRC, "script"));
}
