use chipper_core::adblock::AdEngine;
use chipper_core::blocklist::Blocklist;
use chipper_core::decision::should_block;

const SRC: &str = "https://news.example.org/";

fn custom(patterns: &[&str]) -> (tempfile::TempDir, Blocklist) {
    let dir = tempfile::tempdir().unwrap();
    let mut b = Blocklist::open(dir.path().join("blocklist.txt"));
    b.load().unwrap();
    for p in patterns {
        b.add(p).unwrap();
    }
    (dir, b)
}

#[test]
fn custom_list_works_without_ad_engine() {
    let (_d, b) = custom(&["evil.com"]);
    assert!(should_block(&b, None, "https://evil.com/x", SRC, "script"));
    assert!(!should_block(&b, None, "https://good.com/x", SRC, "script"));
}

#[test]
fn ad_engine_works_with_empty_custom_list() {
    let (_d, b) = custom(&[]);
    let e = AdEngine::from_rules("||ads.example.com^");
    assert!(should_block(
        &b,
        Some(&e),
        "https://ads.example.com/x",
        SRC,
        "script"
    ));
    assert!(!should_block(
        &b,
        Some(&e),
        "https://example.com/",
        SRC,
        "script"
    ));
}

#[test]
fn custom_list_still_applies_when_engine_present() {
    let (_d, b) = custom(&["evil.com"]);
    let e = AdEngine::from_rules("||ads.example.com^");
    assert!(should_block(
        &b,
        Some(&e),
        "https://evil.com/",
        SRC,
        "script"
    ));
}

#[test]
fn non_web_urls_never_blocked() {
    let (_d, b) = custom(&["blocklist", "blank"]);
    let e = AdEngine::from_rules("*");
    for u in ["about:blank", "data:text/html,x", "chipper://blocklist"] {
        assert!(!should_block(&b, Some(&e), u, SRC, "document"), "{u}");
        assert!(!should_block(&b, None, u, SRC, "document"), "{u}");
    }
}

#[test]
fn websocket_blocked() {
    let (_d, b) = custom(&[]);
    let e = AdEngine::from_rules("||ads.example.com^");
    assert!(should_block(
        &b,
        Some(&e),
        "wss://ads.example.com/s",
        SRC,
        "websocket"
    ));
}

#[test]
fn custom_list_blocks_documents_but_ad_engine_does_not() {
    let u = "https://ads.example.com/";
    let (_d, b) = custom(&["ads.example.com"]);
    assert!(should_block(&b, None, u, "", "document"));
    let (_d2, empty) = custom(&[]);
    let e = AdEngine::from_rules("||ads.example.com^");
    assert!(!should_block(&empty, Some(&e), u, "", "document"));
}
