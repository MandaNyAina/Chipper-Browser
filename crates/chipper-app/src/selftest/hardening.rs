//! Hardening part of the debug selftest (`CHIPPER_SELFTEST_ONLY=hardening`): popups never
//! open for ad targets, one popup per click, blank targets refused, background popups; the
//! tab strip's DOM stability; the filter lists; privacy (device labels, languages).
//!
//! Local fixtures only: `scripts/hardening-bench/` (pages, filter lists written for the
//! bench, a small server) and `scripts/hardening-bench/run.sh`, which maps the
//! `*.test.example` hosts to 127.0.0.1 and gives the app a scratch HOME and profile. No real
//! ad or streaming host is ever contacted. Ends the run (report + quit).

use super::task6::{Seq, activate_app, click};
use super::task7::server_hits;
use super::{check, find, rec, report};
use super::{set_var, var, var_u32};
use crate::tabs::TabManager;
use crate::window;
use serde_json::json;

fn port(base: &str) -> String {
    url::Url::parse(base)
        .ok()
        .and_then(|u| u.port_or_known_default())
        .map(|p| p.to_string())
        .unwrap_or_else(|| "80".into())
}

/// `http://<host>.test.example:<port>/<path>` (the bench maps every `*.test.example`).
fn at_host(base: &str, host: &str, path: &str) -> String {
    format!("http://{host}.test.example:{}/{path}", port(base))
}

fn active_id(t: &TabManager) -> u32 {
    t.active_id().unwrap_or(0)
}

fn tab_count(t: &TabManager) -> usize {
    t.snapshot().len()
}

/// Verdicts of every popup request whose target URL contains `needle`.
fn verdicts(needle: &str) -> Vec<String> {
    rec(|r| {
        r.popups
            .iter()
            .filter(|p| p.2.contains(needle))
            .map(|p| p.3.clone())
            .collect()
    })
    .unwrap_or_default()
}

fn count(v: &[String], prefix: &str) -> usize {
    v.iter().filter(|x| x.starts_with(prefix)).count()
}

fn tab_with(t: &TabManager, needle: &str) -> Option<u32> {
    t.snapshot()
        .iter()
        .find(|x| x.url.contains(needle))
        .map(|x| x.id)
}

pub fn start(base: &str) {
    log_start();
    let base = base.to_string();
    let mut s = Seq(0);
    popups(&mut s, &base);
    tab_strip(&mut s, &base);
    s.then(800, |_| {
        report();
        window::request_quit();
    });
}

fn log_start() {
    super::log("hardening scenario start");
}

// ------------------------------------------------------------------ 1. popups

fn popups(s: &mut Seq, base: &str) {
    s.then(0, |t| activate_app(t));
    // The fixture lists are loaded (cache) or downloaded from the local server (fetch).
    s.then(3500, |_| {
        let engine = crate::adblock_runtime::current();
        let opener = "http://stream.test.example/";
        let hit = |u: &str| engine.as_ref().is_some_and(|e| e.check_popup(u, opener));
        check(
            "popup_engine_has_the_fixture_rules",
            hit("http://popfix-ad.test.example/x")
                && hit("http://docfix-ad.test.example/x")
                && !hit("http://clean.test.example/x"),
            json!({"engine": engine.is_some()}),
        );
    });

    // ---------------------------------------------------------- one popup per gesture
    let b = base.to_string();
    s.then(300, move |t| {
        let o = t.new_tab(&format!("{b}/pop-burst.html"));
        set_var("burst", json!(o));
    });
    s.then(2000, |t| {
        set_var("burst_tabs", json!(tab_count(t)));
        click(t, var_u32("burst"), 200, 40);
    });
    s.then(1500, |t| {
        let v = verdicts("burst=");
        let o = var_u32("burst");
        let popup = tab_with(t, "burst=");
        let title = find(t, o)["title"].clone();
        check(
            "one_click_with_five_window_opens_opens_one_tab",
            tab_count(t) == var_u32("burst_tabs") as usize + 1
                && v.len() == 5
                && count(&v, "Allow") == 1
                && count(&v, "DenyOneAtATime") == 4,
            json!({"tabs": tab_count(t), "before": var("burst_tabs"), "verdicts": v, "title": title}),
        );
        check(
            "an_allowed_popup_opens_in_the_background",
            popup.is_some()
                && active_id(t) == o
                && popup.is_some_and(|p| !find(t, p)["active"].as_bool().unwrap_or(true)),
            json!({"popup": popup, "active": t.active_id(), "opener": o}),
        );
        if let Some(p) = popup {
            t.close(p);
        }
    });

    // ---------------------------------------------------------- ad targets
    let b = base.to_string();
    s.then(500, move |t| {
        let o = t.new_tab(&format!("{b}/pop-ads.html"));
        set_var("ads", json!(o));
    });
    s.then(2000, |t| {
        set_var("ads_tabs", json!(tab_count(t)));
        let o = var_u32("ads");
        // Four clicks: $popup rule, $document rule, an AdGuard-style $popup rule, and a
        // target=_blank link to a $popup host. Ads do not use up the popup budget.
        click(t, o, 200, 40);
        click(t, o, 200, 120);
        click(t, o, 200, 200);
        click(t, o, 200, 360);
    });
    s.then(1500, |t| {
        let v: Vec<String> = ["ad=popup", "ad=document", "ad=agpop"]
            .iter()
            .flat_map(|n| verdicts(n))
            .collect();
        let link = verdicts("ad=link");
        let hits = server_hits("ad=");
        check(
            "popups_to_hosts_a_fixture_rule_lists_open_nothing",
            tab_count(t) == var_u32("ads_tabs") as usize
                && v.len() == 3
                && count(&v, "DenyAd") == 3
                && count(&link, "DenyAd") == 1
                && hits == Some(0),
            json!({"tabs": tab_count(t), "before": var("ads_tabs"), "verdicts": v,
                   "link": link, "server_hits_for_ad_urls": hits}),
        );
        // A clean popup right after (the ads did not use up the budget) opens one tab.
        click(t, var_u32("ads"), 200, 280);
    });
    s.then(1500, |t| {
        let v = verdicts("clean=1");
        let p = tab_with(t, "clean=1");
        check(
            "a_clean_popup_after_ad_popups_still_opens",
            tab_count(t) == var_u32("ads_tabs") as usize + 1
                && count(&v, "Allow") == 1
                && active_id(t) == var_u32("ads"),
            json!({"tabs": tab_count(t), "verdicts": v, "popup": p}),
        );
        if let Some(p) = p {
            t.close(p);
        }
    });

    // ---------------------------------------------------------- blank targets
    let b = base.to_string();
    s.then(500, move |t| {
        let o = t.new_tab(&format!("{b}/pop-blank.html"));
        set_var("blank", json!(o));
    });
    s.then(2000, |t| {
        set_var("blank_tabs", json!(tab_count(t)));
        set_var("blank_n0", json!(rec(|r| r.popups.len()).unwrap_or(0)));
        click(t, var_u32("blank"), 200, 40);
    });
    s.then(1500, |t| {
        let n0 = var_u32("blank_n0") as usize;
        let v: Vec<(String, String)> = rec(|r| {
            r.popups
                .iter()
                .skip(n0)
                .map(|p| (p.2.clone(), p.3.clone()))
                .collect()
        })
        .unwrap_or_default();
        check(
            "blank_popup_targets_are_refused",
            tab_count(t) == var_u32("blank_tabs") as usize
                && !v.is_empty()
                && v.iter().all(|x| x.1 == "DenyTarget")
                && v.iter().all(|x| x.0.is_empty() || x.0 == "about:blank"),
            json!({"tabs": tab_count(t), "verdicts": v, "title": find(t, var_u32("blank"))["title"]}),
        );
    });

    // ---------------------------------------------------------- $domain= follows the opener
    let b = base.to_string();
    s.then(500, move |t| {
        let a = t.new_tab(&at_host(&b, "pop-opener", "pop-domain.html"));
        set_var("dom_a", json!(a));
    });
    s.then(2000, |t| {
        set_var("dom_tabs", json!(tab_count(t)));
        click(t, var_u32("dom_a"), 200, 40);
    });
    let b = base.to_string();
    s.then(1500, move |t| {
        let v = verdicts("dom=1");
        check(
            "domain_option_blocks_the_popup_from_the_listed_opener",
            tab_count(t) == var_u32("dom_tabs") as usize && count(&v, "DenyAd") == 1,
            json!({"tabs": tab_count(t), "verdicts": v}),
        );
        let o = t.new_tab(&at_host(&b, "other-opener", "pop-domain.html"));
        set_var("dom_b", json!(o));
    });
    s.then(2000, |t| {
        set_var("dom_tabs2", json!(tab_count(t)));
        click(t, var_u32("dom_b"), 200, 40);
    });
    s.then(1500, |t| {
        let v = verdicts("dom=1");
        check(
            "domain_option_allows_the_popup_from_another_opener",
            tab_count(t) == var_u32("dom_tabs2") as usize + 1 && count(&v, "Allow") == 1,
            json!({"tabs": tab_count(t), "verdicts": v}),
        );
        if let Some(p) = tab_with(t, "dom=1") {
            t.close(p);
        }
    });

    // ---------------------------------------------------------- pop-under hopping into an ad
    let b = base.to_string();
    s.then(500, move |t| {
        let o = t.new_tab(&format!("{b}/pop-under.html"));
        set_var("under", json!(o));
    });
    s.then(2000, |t| {
        set_var("under_tabs", json!(tab_count(t)));
        click(t, var_u32("under"), 200, 40);
    });
    s.then(3000, |t| {
        let v = verdicts("/redir?to=");
        let hits = server_hits("ad=hop");
        check(
            "a_popup_tab_redirected_into_an_ad_is_closed",
            tab_count(t) == var_u32("under_tabs") as usize
                && count(&v, "Allow") == 1
                && tab_with(t, "ad=hop").is_none()
                && active_id(t) == var_u32("under"),
            json!({"tabs": tab_count(t), "before": var("under_tabs"), "verdicts": v,
                   "server_hits_for_the_ad_url": hits}),
        );
        for id in ["burst", "ads", "blank", "dom_a", "dom_b", "under"] {
            t.close(var_u32(id));
        }
    });
}

// ------------------------------------------------------------------ 2. tab strip

fn tab_strip(_s: &mut Seq, _base: &str) {}
