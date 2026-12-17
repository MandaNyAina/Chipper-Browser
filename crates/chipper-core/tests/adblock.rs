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

// ------------------------------------------------------------------ popup engine

const OPENER: &str = "https://stream.example/watch";

#[test]
fn popup_rules_are_effective_for_popup_targets() {
    let e = AdEngine::from_rules("||omg10.com^$popup\n||example.org^$document\n");
    assert!(e.check_popup("https://omg10.com/afu.php?zoneid=1", OPENER));
    assert!(e.check_popup("https://sub.omg10.com/x", OPENER));
    assert!(e.check_popup("https://example.org/", OPENER));
    assert!(!e.check_popup("https://other.example/", OPENER));
    assert!(!e.check_popup("https://notomg10.com/", OPENER));
    // Non-web targets are not the engine's business (the policy denies them).
    assert!(!e.check_popup("about:blank", OPENER));
    assert!(!e.check_popup("javascript:alert(1)", OPENER));
    assert!(!e.check_popup("", OPENER));
}

#[test]
fn popup_rules_do_not_leak_into_the_subresource_engine() {
    let e = AdEngine::from_rules("||omg10.com^$popup\n||example.org^$document\n");
    // A page may load scripts and images from these hosts: only the popup / navigation is an ad.
    assert!(!e.check("https://omg10.com/lib.js", OPENER, "script"));
    assert!(!e.check("https://example.org/a.png", OPENER, "image"));
    assert!(!e.check("https://omg10.com/", OPENER, "main_frame"));
}

#[test]
fn plain_resource_rules_do_not_make_popups_blocked() {
    let e = AdEngine::from_rules("||ads.example^\n||trk.example^$script\n/banner$image\n");
    assert!(e.check("https://ads.example/x.js", OPENER, "script"));
    assert!(!e.check_popup("https://ads.example/x", OPENER));
    assert!(!e.check_popup("https://trk.example/x", OPENER));
}

#[test]
fn popup_options_third_party_and_domain_use_the_opener() {
    let e = AdEngine::from_rules(
        "||tp.example^$popup,third-party\n||fp.example^$popup,~third-party\n||only.example^$popup,domain=stream.example|b.example\n||not.example^$popup,domain=~stream.example\n",
    );
    // third-party: the target's site differs from the opener's.
    assert!(e.check_popup("https://tp.example/a", OPENER));
    assert!(!e.check_popup("https://tp.example/a", "https://tp.example/page"));
    assert!(!e.check_popup("https://fp.example/a", OPENER));
    assert!(e.check_popup("https://fp.example/a", "https://fp.example/page"));
    // $domain= is matched against the opener page.
    assert!(e.check_popup("https://only.example/a", OPENER));
    assert!(!e.check_popup("https://only.example/a", "https://news.example/"));
    assert!(!e.check_popup("https://not.example/a", OPENER));
    assert!(e.check_popup("https://not.example/a", "https://news.example/"));
}

#[test]
fn popup_exception_rules_allow_the_popup() {
    let e = AdEngine::from_rules("||ad.example^$popup\n@@||ad.example/ok^$popup\n");
    assert!(e.check_popup("https://ad.example/x", OPENER));
    assert!(!e.check_popup("https://ad.example/ok/x", OPENER));
    let e =
        AdEngine::from_rules("||ad.example^$popup\n@@||ad.example^$popup,domain=stream.example\n");
    assert!(!e.check_popup("https://ad.example/x", OPENER));
    assert!(e.check_popup("https://ad.example/x", "https://news.example/"));
}

#[test]
fn popup_rules_rewrite_and_filter() {
    use chipper_core::adblock::popup_rules;
    let list =
        "[Adblock Plus 2.0]\n! comment\n||omg10.com^$popup\n||a.example^$popup,third-party\n\
||b.example^$document,domain=x.example\n||c.example^$all\n@@||d.example^$popup\n\
||e.example^$script\n||f.example^$popup,script\n||g.example^$popup,csp=default-src 'none'\n\
example.com##.banner\n||h.example^\n||i.example^$popup,redirect=noop.js\n";
    let out = popup_rules(list);
    let lines: Vec<&str> = out.lines().collect();
    assert_eq!(
        lines,
        [
            "||omg10.com^$document",
            "||a.example^$document,third-party",
            "||b.example^$document,domain=x.example",
            "||c.example^$document",
            "@@||d.example^$document",
        ]
    );
}

#[test]
fn serialized_engine_keeps_the_popup_engine() {
    let e = AdEngine::from_rules("||omg10.com^$popup\n||ads.example^\n");
    let r = AdEngine::from_serialized(&e.serialize()).unwrap();
    assert!(r.check_popup("https://omg10.com/x", OPENER));
    assert!(r.check("https://ads.example/x.js", OPENER, "script"));
    // Truncated or foreign data is refused, never a panic.
    let bytes = e.serialize();
    assert!(AdEngine::from_serialized(&bytes[..bytes.len() / 2]).is_err());
    assert!(AdEngine::from_serialized(&bytes[..10]).is_err());
}
