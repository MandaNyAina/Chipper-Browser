use shiper_core::popups::{decide_open, should_close_tab, OpenDecision};

fn pats(p: &[&str]) -> Vec<String> {
    p.iter().map(|x| x.to_string()).collect()
}

#[test]
fn blocked_host_is_denied() {
    assert_eq!(
        decide_open("https://evil.com/x", &pats(&["evil.com"])),
        OpenDecision::Deny
    );
}

#[test]
fn blocked_subdomain_is_denied() {
    assert_eq!(
        decide_open("https://a.evil.com/x", &pats(&["evil.com"])),
        OpenDecision::Deny
    );
}

#[test]
fn unlisted_url_opens_a_tab() {
    assert_eq!(
        decide_open("https://good.com/", &pats(&["evil.com"])),
        OpenDecision::OpenTab
    );
}

#[test]
fn about_blank_opens_a_tab() {
    assert_eq!(
        decide_open("about:blank", &pats(&["evil.com"])),
        OpenDecision::OpenTab
    );
}

#[test]
fn empty_pattern_list_opens_a_tab() {
    assert_eq!(
        decide_open("https://evil.com/x", &[]),
        OpenDecision::OpenTab
    );
}

#[test]
fn closes_tab_on_blocked_subdomain() {
    assert!(should_close_tab(
        "https://sub.evil.com/x",
        &pats(&["evil.com"])
    ));
}

#[test]
fn keeps_tab_on_unlisted_url() {
    assert!(!should_close_tab("https://good.com/", &pats(&["evil.com"])));
}

#[test]
fn empty_url_does_not_close_tab() {
    assert!(!should_close_tab("", &pats(&["evil.com"])));
}

#[test]
fn non_web_schemes_and_garbage_are_denied() {
    for u in [
        "file:///etc/passwd",
        "data:text/html,x",
        "javascript:alert(1)",
        "chrome://settings",
        "about:config",
        "about:blank#x",
        "not a url",
        "",
    ] {
        assert_eq!(decide_open(u, &[]), OpenDecision::Deny, "{u}");
    }
}
