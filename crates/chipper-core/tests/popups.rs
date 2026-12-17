use chipper_core::popups::{decide_open, should_close_tab, OpenDecision};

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
fn blank_targets_are_denied() {
    for blank in ["about:blank", "", "  ", "ABOUT:BLANK", "about:blank#x"] {
        assert_eq!(decide_open(blank, &[]), OpenDecision::Deny, "{blank:?}");
    }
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

// ---- blocked main-frame navigation: close the tab or keep it? ----

use chipper_core::popups::{close_on_blocked_navigation, tab_to_activate_after_close};

#[test]
fn blocked_nav_closes_a_tab_that_never_loaded() {
    assert!(close_on_blocked_navigation(false, false));
}

#[test]
fn blocked_nav_keeps_a_loaded_tab_the_user_drives() {
    assert!(!close_on_blocked_navigation(true, false));
}

#[test]
fn blocked_nav_closes_an_untouched_popup_even_if_it_loaded() {
    // popup -> https://shortener/x (loaded) -> script redirect to a listed host.
    assert!(close_on_blocked_navigation(true, true));
    assert!(close_on_blocked_navigation(false, true));
}

#[test]
fn closing_the_foreground_popup_returns_to_its_opener_when_it_exists() {
    assert_eq!(tab_to_activate_after_close(true, Some(3), true), Some(3));
}

#[test]
fn closing_a_background_popup_never_steals_the_focus() {
    assert_eq!(tab_to_activate_after_close(false, Some(3), true), None);
}

#[test]
fn closed_or_unknown_opener_leaves_the_default_neighbour() {
    assert_eq!(tab_to_activate_after_close(true, Some(3), false), None);
    assert_eq!(tab_to_activate_after_close(true, None, false), None);
}
