use chipper_core::pac::build_pac;

fn v(p: &[&str]) -> Vec<String> {
    p.iter().map(|x| x.to_string()).collect()
}

#[test]
fn contains_host_proxy_and_direct() {
    let s = build_pac(&v(&["evil.com"]));
    assert!(s.contains("FindProxyForURL"));
    assert!(s.contains("\"evil.com\""));
    assert!(s.contains("PROXY 127.0.0.1:9"));
    assert!(s.contains("DIRECT"));
    assert!(s.contains("host == B[i] || dnsDomainIs(host, '.' + B[i])"));
}

#[test]
fn pattern_with_path_is_ignored() {
    let s = build_pac(&v(&["x.net/banner", "evil.com"]));
    assert!(!s.contains("x.net"));
    assert!(s.contains("\"evil.com\""));
}

#[test]
fn hosts_are_lowercased() {
    let s = build_pac(&v(&["EVIL.com"]));
    assert!(s.contains("\"evil.com\""));
    assert!(!s.contains("EVIL"));
}

#[test]
fn empty_list_always_direct() {
    let s = build_pac(&[]);
    assert!(s.contains("FindProxyForURL"));
    assert!(s.contains("DIRECT"));
    assert!(!s.contains("PROXY"));
    assert!(!s.contains("dnsDomainIs"));
}

#[test]
fn only_unusable_patterns_behaves_like_empty() {
    assert_eq!(build_pac(&v(&["a.com/x", ""])), build_pac(&[]));
}

#[test]
fn quotes_and_backslashes_cannot_inject() {
    let s = build_pac(&v(&[
        "a\"b.com",
        "c\\d.com",
        "e.com\"; evil(); \"",
        "ok.com",
    ]));
    // Only the single valid host contributes quotes (its two delimiters).
    assert_eq!(s.matches('"').count(), 2);
    assert!(!s.contains('\\'));
    assert!(!s.contains("evil()"));
    assert!(s.contains("\"ok.com\""));
}

#[test]
fn script_close_tag_is_never_emitted() {
    let s = build_pac(&v(&["</script>.com", "</SCRIPT>", "a.com"]));
    assert!(!s.to_ascii_lowercase().contains("</script"));
}

#[test]
fn ipv6_odd_and_non_ascii_hosts_are_skipped() {
    let s = build_pac(&v(&[
        "[::1]",
        "::1",
        "a.com:8080",
        ".lead.com",
        "trail.com.",
        "a..b",
        "été.fr",
        "sp ace.com",
        "ok.com",
    ]));
    assert_eq!(s.matches('"').count(), 2);
    assert!(s.contains("\"ok.com\""));
}

#[test]
fn duplicates_collapse_and_order_is_kept() {
    let s = build_pac(&v(&["b.com", "a.com", "B.com"]));
    let b = s.find("\"b.com\"").unwrap();
    let a = s.find("\"a.com\"").unwrap();
    assert!(b < a);
    assert_eq!(s.matches("\"b.com\"").count(), 1);
}

#[test]
fn ipv4_literal_is_kept() {
    assert!(build_pac(&v(&["1.2.3.4"])).contains("\"1.2.3.4\""));
}

#[test]
fn deterministic() {
    let p = v(&["evil.com", "ads.net", "x.org/p", "A\"B"]);
    assert_eq!(build_pac(&p), build_pac(&p));
}

#[test]
fn property_hostile_inputs_never_leak() {
    // Every emitted quote pair corresponds to a validated host; nothing from the inputs can add
    // quotes, backslashes, angle brackets or line breaks.
    let alphabet: Vec<&str> = vec![
        "a", "B", ".", "-", "_", "\"", "\\", "'", "<", ">", "/", " ", "\n", "script", "é", "[",
        ":", "1",
    ];
    let mut seed: u64 = 0x2545F4914F6CDD1D;
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    for _ in 0..500 {
        let n = (next() % 6) as usize;
        let pats: Vec<String> = (0..n)
            .map(|_| {
                let len = (next() % 8) as usize;
                (0..len)
                    .map(|_| alphabet[(next() % alphabet.len() as u64) as usize])
                    .collect::<String>()
            })
            .collect();
        let s = build_pac(&pats);
        assert_eq!(s, build_pac(&pats));
        assert!(!s.contains("</script"));
        assert!(!s.contains('\\'));
        assert!(!s.contains('\n'));
        assert_eq!(s.matches('"').count() % 2, 0);
        // Hosts inside the array are strictly [a-z0-9._-].
        if let Some(start) = s.find("var B = [") {
            let rest = &s[start + 9..];
            let end = rest.find(']').unwrap();
            for h in rest[..end].split(',').filter(|x| !x.is_empty()) {
                let h = h.trim_matches('"');
                assert!(!h.is_empty());
                assert!(h
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b)));
            }
        }
    }
}

#[test]
fn exact_script_strips_trailing_dots_and_lowercases_host() {
    let s = build_pac(&v(&["Evil.com", "b.example"]));
    assert_eq!(
        s,
        "function FindProxyForURL(url, host) { host = host.toLowerCase().replace(/[.]+$/, ''); \
         var B = [\"evil.com\",\"b.example\"]; for (var i = 0; i < B.length; i++) { \
         if (host == B[i] || dnsDomainIs(host, '.' + B[i])) return 'PROXY 127.0.0.1:9'; } \
         return 'DIRECT'; }"
    );
}

#[test]
fn host_normalization_runs_before_matching() {
    // The JS normalizes `host` (lowercase, then every trailing dot: "a.com.", "a.com..",
    // "A.COM.") before the comparison loop.
    let s = build_pac(&v(&["a.com"]));
    let norm = s
        .find("host = host.toLowerCase().replace(/[.]+$/, '');")
        .unwrap();
    let cmp = s.find("host == B[i]").unwrap();
    assert!(norm < cmp);
}

#[test]
fn exact_empty_script() {
    assert_eq!(
        build_pac(&[]),
        "function FindProxyForURL(url, host) { return 'DIRECT'; }"
    );
}
