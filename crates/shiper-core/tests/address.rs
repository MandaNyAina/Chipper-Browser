use shiper_core::address::resolve_input;

const DDG: &str = "https://duckduckgo.com/?q=";

#[test]
fn bare_domain_gets_https() {
    assert_eq!(resolve_input("example.com"), "https://example.com");
}

#[test]
fn domain_with_port_and_path_gets_https() {
    assert_eq!(
        resolve_input("example.com:8080/a?b=1"),
        "https://example.com:8080/a?b=1"
    );
}

#[test]
fn http_and_https_urls_are_kept() {
    assert_eq!(resolve_input("https://a.b/c"), "https://a.b/c");
    assert_eq!(resolve_input("http://a.b/c"), "http://a.b/c");
}

#[test]
fn uppercase_scheme_is_lowercased_rest_untouched() {
    assert_eq!(resolve_input("HTTPS://X.COM"), "https://X.COM");
    assert_eq!(resolve_input("Http://X.com/A"), "http://X.com/A");
}

#[test]
fn input_is_trimmed() {
    assert_eq!(resolve_input("  example.com \n"), "https://example.com");
}

#[test]
fn phrase_becomes_search() {
    assert_eq!(
        resolve_input("hello world"),
        "https://duckduckgo.com/?q=hello%20world"
    );
}

#[test]
fn search_query_is_percent_encoded() {
    assert_eq!(
        resolve_input("a&b=c d#e"),
        format!("{DDG}a%26b%3Dc%20d%23e")
    );
    assert_eq!(resolve_input("café"), format!("{DDG}caf%C3%A9"));
}

#[test]
fn single_word_is_a_search() {
    assert_eq!(resolve_input("rust"), format!("{DDG}rust"));
}

#[test]
fn localhost_uses_http() {
    assert_eq!(resolve_input("localhost"), "http://localhost");
    assert_eq!(resolve_input("localhost:3000"), "http://localhost:3000");
    assert_eq!(resolve_input("LOCALHOST:3000/x"), "http://LOCALHOST:3000/x");
}

#[test]
fn ipv4_uses_http_with_or_without_port() {
    assert_eq!(resolve_input("192.168.1.1"), "http://192.168.1.1");
    assert_eq!(resolve_input("192.168.1.1:8080"), "http://192.168.1.1:8080");
    assert_eq!(resolve_input("10.0.0.1/admin"), "http://10.0.0.1/admin");
}

#[test]
fn out_of_range_ipv4_is_treated_as_a_domain() {
    assert_eq!(resolve_input("999.1.1.1"), "https://999.1.1.1");
}

#[test]
fn empty_or_blank_is_about_blank() {
    assert_eq!(resolve_input(""), "about:blank");
    assert_eq!(resolve_input("   \t"), "about:blank");
}

#[test]
fn about_blank_and_shiper_pass_through() {
    assert_eq!(resolve_input("about:blank"), "about:blank");
    assert_eq!(resolve_input("ABOUT:BLANK"), "about:blank");
    assert_eq!(resolve_input("shiper://bookmarks"), "shiper://bookmarks");
}

#[test]
fn dangerous_schemes_are_never_loaded_they_become_searches() {
    assert_eq!(
        resolve_input("javascript:alert(1)"),
        format!("{DDG}javascript%3Aalert(1)")
    );
    assert_eq!(
        resolve_input("file:///etc/passwd"),
        format!("{DDG}file%3A%2F%2F%2Fetc%2Fpasswd")
    );
    for bad in [
        "data:text/html,<b>x</b>",
        "chrome://settings",
        "devtools://devtools/bundled/x.html",
        "ftp://example.com/f",
        "view-source:https://a.b",
        "about:config",
        "JaVaScRiPt:alert(1)",
    ] {
        let r = resolve_input(bad);
        assert!(r.starts_with(DDG), "{bad} -> {r}");
    }
}

#[test]
fn http_without_slashes_is_a_search() {
    assert!(resolve_input("http:example.com").starts_with(DDG));
}
