use chipper_core::blocklist::{
    is_blocked_url, normalize_pattern, normalize_request_path, Blocklist, BlocklistError, Entry,
};
use std::fs;
use std::path::{Path, PathBuf};

fn n(s: &str) -> Option<String> {
    normalize_pattern(s)
}
fn s(x: &str) -> Option<String> {
    Some(x.to_string())
}
fn pats(p: &[&str]) -> Vec<String> {
    p.iter().map(|x| x.to_string()).collect()
}
fn e(p: &str, enabled: bool) -> Entry {
    Entry {
        pattern: p.to_string(),
        enabled,
    }
}
fn setup() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("blocklist.txt");
    (dir, file)
}
fn opened(file: &Path) -> Blocklist {
    let mut b = Blocklist::open(file.to_path_buf());
    b.load().unwrap();
    b
}

// ---- normalize_pattern ----

#[test]
fn normalize_basics() {
    assert_eq!(n("https://Evil.com/"), s("evil.com"));
    assert_eq!(n("http://www.x.net/banner?a=1#f"), s("x.net/banner"));
    assert_eq!(n("evil.com:8080"), s("evil.com"));
    assert_eq!(n("*.doubleclick.net"), s("doubleclick.net"));
    assert_eq!(n(".evil.com"), s("evil.com"));
    assert_eq!(n("https://*.evil.com/ads"), s("evil.com/ads"));
    assert_eq!(n("bücher.de"), s("xn--bcher-kva.de"));
    assert_eq!(n("evil.com."), s("evil.com"));
    assert_eq!(n("  evil.com/  "), s("evil.com"));
    assert_eq!(
        n("HTTPS://WWW.Ads.X.net:8443/Banner/?q#h"),
        s("ads.x.net/Banner")
    );
    assert_eq!(n("https://user:pw@Evil.com:81/x"), s("evil.com/x"));
    assert_eq!(n("wss://evil.com/s"), s("evil.com/s"));
    assert_eq!(n("//evil.com"), s("evil.com"));
}

#[test]
fn normalize_rejects() {
    for bad in [
        "ftp://x.com",
        "",
        "   ",
        "a.com/x\ny.com",
        "javascript:alert(1)",
        "file:///x",
        "a b.com",
        "a*b.com",
        "a..com",
        "http://",
        "https://",
        "*.",
        ".",
        "/",
        "?a=1",
        "a.com/x\ty",
        "a.com\u{0}",
        "a.com/x\u{7f}",
        "evil.com:99999",
        "data:text/html,x",
    ] {
        assert_eq!(n(bad), None, "{bad:?}");
    }
}

#[test]
fn normalize_ip_hosts() {
    assert_eq!(n("[::1]"), s("[::1]"));
    assert_eq!(n("::1"), s("[::1]"));
    assert_eq!(n("http://[2001:db8::1]:8080/x"), s("[2001:db8::1]/x"));
    assert_eq!(n("192.168.1.1:8080"), s("192.168.1.1"));
}

#[test]
fn normalize_www_rules() {
    assert_eq!(n("www.www.x.com"), s("x.com"));
    assert_eq!(n("www.com"), s("www.com"));
}

#[test]
fn normalize_is_idempotent() {
    for x in [
        "www.www.x.com",
        "https://WWW.Ads.X.net:8443/Banner/?q#h",
        "*.evil.com.",
        "bücher.de",
        "::1",
        "www.com",
        "a.com/b//",
        "http://[::1]:80/P",
        "www.www.com",
        "x.com/a://b",
        "Évil.com/Ü",
    ] {
        let a = n(x).unwrap_or_else(|| panic!("{x:?} rejected"));
        assert_eq!(n(&a), Some(a.clone()), "{x:?}");
    }
}

// ---- is_blocked_url ----

#[test]
fn blocks_host_and_subdomains() {
    let p = pats(&["evil.com"]);
    for u in [
        "https://sub.evil.com/a",
        "https://evil.com",
        "https://EVIL.com",
        "https://www.evil.com",
        "http://evil.com/x",
        "https://evil.com./x",
        "https://evil.com:8443/x",
    ] {
        assert!(is_blocked_url(u, &p), "{u}");
    }
    assert!(is_blocked_url("http://evil.com/x", &pats(&["EVIL.com"])));
}

#[test]
fn does_not_block_lookalikes() {
    let p = pats(&["evil.com"]);
    assert!(!is_blocked_url("https://notevil.com", &p));
    assert!(!is_blocked_url("https://evil.com.other.org", &p));
    assert!(!is_blocked_url("https://evil.com", &[]));
}

#[test]
fn ws_and_wss_are_blocked_like_http() {
    let p = pats(&["evil.com"]);
    assert!(is_blocked_url("wss://evil.com/s", &p));
    assert!(is_blocked_url("ws://sub.evil.com", &p));
    assert!(!is_blocked_url("wss://good.com", &p));
    let p = pats(&["ads.x.net/banner"]);
    assert!(is_blocked_url("wss://ads.x.net/banner/ws", &p));
    assert!(!is_blocked_url("wss://ads.x.net/other", &p));
}

#[test]
fn path_patterns_match_on_segment_boundary() {
    let p = pats(&["x.net/banner"]);
    for u in [
        "https://x.net/banner",
        "https://x.net/banner/",
        "https://x.net/banner/a",
        "https://x.net/banner?x=1",
        "https://www.x.net/banner/1.png",
        "https://sub.x.net/banner#f",
    ] {
        assert!(is_blocked_url(u, &p), "{u}");
    }
    for u in [
        "https://x.net/bannerx",
        "https://x.net/other",
        "https://y.net/banner",
        "https://x.net/Banner",
    ] {
        assert!(!is_blocked_url(u, &p), "{u}");
    }
}

#[test]
fn never_blocks_other_schemes_or_garbage() {
    let p = pats(&["evil.com", "blank", "blocklist", "text/html,x"]);
    for u in [
        "about:blank",
        "data:text/html,x",
        "data:text/html,evil.com",
        "file:///evil.com/a",
        "chipper://blocklist",
        "pas une url",
        "",
        "ftp://evil.com",
        "http://",
        "https://[",
        "\u{0}",
        "http://%zz",
    ] {
        assert!(!is_blocked_url(u, &p), "{u:?}");
    }
    // garbage patterns do not panic either
    assert!(!is_blocked_url(
        "https://a.com",
        &pats(&["", "  ", "/", "é", "[::"])
    ));
}

#[test]
fn ipv6_hosts_can_be_blocked() {
    assert!(is_blocked_url("http://[::1]:3000/", &pats(&["[::1]"])));
}

// ---- Blocklist ----

#[test]
fn missing_file_is_empty_list() {
    let (_d, f) = setup();
    let b = opened(&f);
    assert!(b.patterns().is_empty());
    assert!(b.entries().is_empty());
    assert!(!b.is_blocked("https://evil.com"));
    assert!(!f.exists());
}

#[test]
fn add_persists_normalizes_and_dedupes() {
    let (_d, f) = setup();
    let mut b = opened(&f);
    b.add("https://Evil.com/").unwrap();
    b.add("http://www.x.net/banner?a=1#f").unwrap();
    b.add("evil.com:8080").unwrap();
    b.add("  evil.com ").unwrap();
    assert_eq!(b.patterns(), vec!["evil.com", "x.net/banner"]);
    assert!(b.is_blocked("https://a.evil.com"));
    assert_eq!(fs::read_to_string(&f).unwrap(), "evil.com\nx.net/banner\n");
    assert_eq!(opened(&f).patterns(), vec!["evil.com", "x.net/banner"]);
}

#[test]
fn add_rejects_garbage_and_writes_nothing() {
    let (_d, f) = setup();
    let mut b = opened(&f);
    for bad in [
        "ftp://x.com",
        "a b",
        "",
        "https://",
        "/",
        "a.com\nb.com",
        "a.com\r\nb.com",
        "a\u{0}.com",
    ] {
        assert!(b.add(bad).is_err(), "{bad:?}");
    }
    assert!(b.entries().is_empty());
    assert!(!f.exists());
}

#[test]
fn remove_accepts_pasted_form() {
    let (_d, f) = setup();
    let mut b = opened(&f);
    b.add("a.com").unwrap();
    b.add("b.com").unwrap();
    b.remove("https://www.a.com/").unwrap();
    assert_eq!(b.patterns(), vec!["b.com"]);
    assert_eq!(opened(&f).patterns(), vec!["b.com"]);
}

#[test]
fn off_lines_are_disabled_entries() {
    let (_d, f) = setup();
    fs::write(&f, "# comment\nevil.com\n#off ads.net\n#offering nothing\n").unwrap();
    let b = opened(&f);
    assert_eq!(b.entries(), vec![e("evil.com", true), e("ads.net", false)]);
    assert_eq!(b.patterns(), vec!["evil.com"]);
    assert!(!b.is_blocked("https://ads.net"));
    assert!(b.is_blocked("https://evil.com"));
}

#[test]
fn set_enabled_touches_only_the_line() {
    let (_d, f) = setup();
    fs::write(&f, "# my list\n\nevil.com\n# note\nads.net\n").unwrap();
    let mut b = opened(&f);
    b.set_enabled("evil.com", false).unwrap();
    assert_eq!(
        fs::read_to_string(&f).unwrap(),
        "# my list\n\n#off evil.com\n# note\nads.net\n"
    );
    assert_eq!(b.patterns(), vec!["ads.net"]);
    b.set_enabled("evil.com", true).unwrap();
    assert_eq!(
        fs::read_to_string(&f).unwrap(),
        "# my list\n\nevil.com\n# note\nads.net\n"
    );
    assert_eq!(opened(&f).patterns(), vec!["evil.com", "ads.net"]);
}

#[test]
fn add_and_remove_preserve_comments_and_blanks() {
    let (_d, f) = setup();
    fs::write(&f, "# my list\nevil.com\n\n# trailing note\n").unwrap();
    let mut b = opened(&f);
    b.add("new.org").unwrap();
    assert_eq!(
        fs::read_to_string(&f).unwrap(),
        "# my list\nevil.com\n\n# trailing note\nnew.org\n"
    );
    b.remove("evil.com").unwrap();
    assert_eq!(
        fs::read_to_string(&f).unwrap(),
        "# my list\n\n# trailing note\nnew.org\n"
    );
}

#[test]
fn add_reenables_disabled_entry_and_remove_deletes_it() {
    let (_d, f) = setup();
    fs::write(&f, "#off ads.net\n").unwrap();
    let mut b = opened(&f);
    b.add("ads.net").unwrap();
    assert_eq!(b.entries(), vec![e("ads.net", true)]);
    assert_eq!(fs::read_to_string(&f).unwrap(), "ads.net\n");
    b.set_enabled("ads.net", false).unwrap();
    b.remove("ads.net").unwrap();
    assert!(b.entries().is_empty());
    assert_eq!(fs::read_to_string(&f).unwrap(), "");
}

#[test]
fn set_enabled_and_remove_on_unknown_are_noops() {
    let (_d, f) = setup();
    let mut b = opened(&f);
    b.set_enabled("nope.com", false).unwrap();
    b.remove("nope.com").unwrap();
    b.remove("ftp://garbage").unwrap();
    assert!(!f.exists());
}

#[test]
fn crlf_files_are_read_and_style_is_kept() {
    let (_d, f) = setup();
    fs::write(&f, "a.com\r\n  # note\r\n\r\nb.com\r\n").unwrap();
    let mut b = opened(&f);
    assert_eq!(b.patterns(), vec!["a.com", "b.com"]);
    b.add("c.com").unwrap();
    assert_eq!(
        fs::read_to_string(&f).unwrap(),
        "a.com\r\n  # note\r\n\r\nb.com\r\nc.com\r\n"
    );
    b.set_enabled("a.com", false).unwrap();
    assert_eq!(
        fs::read_to_string(&f).unwrap(),
        "#off a.com\r\n  # note\r\n\r\nb.com\r\nc.com\r\n"
    );
}

#[test]
fn file_without_trailing_newline_is_read() {
    let (_d, f) = setup();
    fs::write(&f, "a.com\nb.com").unwrap();
    let mut b = opened(&f);
    assert_eq!(b.patterns(), vec!["a.com", "b.com"]);
    b.add("c.com").unwrap();
    assert_eq!(fs::read_to_string(&f).unwrap(), "a.com\nb.com\nc.com\n");
}

#[test]
fn normalized_line_is_stable_on_reload() {
    let (_d, f) = setup();
    let mut b = opened(&f);
    b.add("www.www.x.com").unwrap();
    assert_eq!(opened(&f).patterns(), b.patterns());
}

#[test]
fn writes_are_atomic_and_create_parent() {
    let (d, _) = setup();
    let nested = d.path().join("sub").join("blocklist.txt");
    let mut b = Blocklist::open(nested.clone());
    b.load().unwrap();
    b.add("x.com").unwrap();
    assert_eq!(fs::read_to_string(&nested).unwrap(), "x.com\n");
    let names: Vec<_> = fs::read_dir(nested.parent().unwrap())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(names.len(), 1);
}

#[test]
fn reload_picks_up_hand_edits() {
    let (_d, f) = setup();
    let mut b = opened(&f);
    b.add("a.com").unwrap();
    fs::write(&f, "b.com\n").unwrap();
    b.load().unwrap();
    assert_eq!(b.patterns(), vec!["b.com"]);
}

#[test]
fn unreadable_file_locks_edits() {
    let (_d, f) = setup();
    fs::create_dir(&f).unwrap(); // reading a directory: not NotFound
    let mut b = Blocklist::open(f.clone());
    assert!(b.load().is_err());
    assert!(b.add("x.com").is_err());
    assert!(b.remove("x.com").is_err());
    assert!(b.set_enabled("x.com", false).is_err());
    assert!(f.is_dir());
}

#[test]
fn any_enabled_line_makes_the_pattern_enabled() {
    let (_d, f) = setup();
    fs::write(&f, "#off a.com\na.com\n").unwrap();
    let mut b = opened(&f);
    assert_eq!(b.entries(), vec![e("a.com", true)]);
    assert!(b.is_blocked("https://a.com"));
    b.set_enabled("a.com", false).unwrap();
    assert_eq!(fs::read_to_string(&f).unwrap(), "#off a.com\n#off a.com\n");
    assert!(!b.is_blocked("https://a.com"));
    b.remove("a.com").unwrap();
    assert_eq!(fs::read_to_string(&f).unwrap(), "");
}

#[test]
fn edits_are_refused_until_load_is_called() {
    let (_d, f) = setup();
    fs::write(&f, "# keep\nold.com\n").unwrap();
    let mut b = Blocklist::open(f.clone());
    assert!(b.add("new.com").is_err());
    assert!(b.remove("old.com").is_err());
    assert!(b.set_enabled("old.com", false).is_err());
    assert_eq!(fs::read_to_string(&f).unwrap(), "# keep\nold.com\n");
    b.load().unwrap();
    b.add("new.com").unwrap();
    assert_eq!(
        fs::read_to_string(&f).unwrap(),
        "# keep\nold.com\nnew.com\n"
    );
}

#[test]
fn utf8_bom_is_ignored_and_dropped_on_rewrite() {
    let (_d, f) = setup();
    fs::write(&f, "\u{feff}a.com\nb.com\n").unwrap();
    let mut b = opened(&f);
    assert_eq!(b.patterns(), vec!["a.com", "b.com"]);
    assert!(b.is_blocked("https://a.com"));
    b.add("c.com").unwrap();
    assert_eq!(fs::read_to_string(&f).unwrap(), "a.com\nb.com\nc.com\n");
}

#[test]
fn non_utf8_file_still_blocks_and_locks_edits() {
    let (_d, f) = setup();
    let bytes = b"evil.com\n# caf\xe9 comment\nbad\xffhost.com\nads.example/x\n";
    fs::write(&f, bytes).unwrap();
    let mut b = Blocklist::open(f.clone());
    assert!(b.load().is_ok());
    assert!(b.is_lossy());
    assert_eq!(b.patterns(), pats(&["evil.com", "ads.example/x"]));
    assert!(b.is_blocked("https://www.evil.com/"));
    assert!(b.is_blocked("https://ads.example/x/1"));
    assert!(matches!(b.add("x.com"), Err(BlocklistError::NotUtf8)));
    assert!(b.remove("evil.com").is_err());
    assert!(b.set_enabled("evil.com", false).is_err());
    assert_eq!(
        fs::read(&f).unwrap(),
        bytes.to_vec(),
        "file never rewritten"
    );
    // Fixed by hand: reload clears the lock.
    fs::write(&f, "evil.com\n").unwrap();
    b.load().unwrap();
    assert!(!b.is_lossy());
    b.add("x.com").unwrap();
    assert_eq!(fs::read_to_string(&f).unwrap(), "evil.com\nx.com\n");
}

#[test]
fn io_error_on_reload_keeps_previous_patterns_and_locks() {
    let (_d, f) = setup();
    fs::write(&f, "evil.com\n").unwrap();
    let mut b = opened(&f);
    fs::remove_file(&f).unwrap();
    fs::create_dir(&f).unwrap(); // now unreadable as a file
    assert!(b.load().is_err());
    assert!(b.load_failed());
    assert_eq!(b.patterns(), pats(&["evil.com"]));
    assert!(matches!(b.add("x.com"), Err(BlocklistError::Unreadable)));
}

#[test]
fn first_load_io_error_is_empty_and_locked() {
    let (_d, f) = setup();
    fs::create_dir(&f).unwrap();
    let mut b = Blocklist::open(f.clone());
    assert!(b.load().is_err());
    assert!(b.patterns().is_empty());
    assert!(b.load_failed());
    assert!(!b.is_lossy());
}

#[test]
fn request_path_normalization_exact_values() {
    let cases = [
        ("/%62locked", "/blocked"),
        ("/%62%6C%6f%63ked/x", "/blocked/x"),
        ("/blocke%64", "/blocked"),
        ("/%7E%2D%2E%5F", "/~-._"),
        ("/%2Fblocked", "/%2Fblocked"),
        ("/blocked%20", "/blocked%20"),
        ("/%G1%6", "/%G1%6"),
        ("/%", "/%"),
        ("/blocked;jsessionid=1/x;y=2", "/blocked/x"),
        ("/;a/b;", "//b"),
        ("/", "/"),
        ("", ""),
        ("/caf%C3%A9", "/caf%C3%A9"),
    ];
    for (input, want) in cases {
        assert_eq!(normalize_request_path(input), want, "{input}");
    }
}

#[test]
fn encoded_or_param_paths_cannot_evade_path_patterns() {
    let p = pats(&["ads.example/blocked"]);
    for u in [
        "https://ads.example/%62locked",
        "https://ads.example/%62locked/x.js",
        "https://ads.example/blocke%64?q=1",
        "https://ads.example/blocked;x=1",
        "https://ads.example/blocked;x/y",
        "wss://ads.example/%62locked",
    ] {
        assert!(is_blocked_url(u, &p), "{u}");
    }
    for u in [
        "https://ads.example/%2Fblocked",
        "https://ads.example/blockedx",
        "https://ads.example/blocked%20",
        "https://ads.example/Blocked",
        "https://ads.example/other/blocked",
    ] {
        assert!(!is_blocked_url(u, &p), "{u}");
    }
    // Patterns are compared in the same form.
    assert!(is_blocked_url(
        "https://ads.example/blocked/1",
        &pats(&["ads.example/%62locked"])
    ));
}
