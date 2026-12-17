//! Hardening part of the debug selftest (`CHIPPER_SELFTEST_ONLY=hardening`): popups never
//! open for ad targets, one popup per click, blank targets refused, background popups; the
//! tab strip's DOM stability; the filter lists; privacy (device labels, languages).
//!
//! Local fixtures only: `scripts/hardening-bench/` (pages, filter lists written for the
//! bench, a small server) and `scripts/hardening-bench/run.sh`, which maps the
//! `*.test.example` hosts to 127.0.0.1 and gives the app a scratch HOME and profile. No real
//! ad or streaming host is ever contacted. Ends the run (report + quit).

use super::task6::{Seq, activate_app, click, shot};
use super::task7::{emulate_all, server_hits, theme, titled};
use super::{check, find, last_toolbar_title, rec, report};
use super::{set_var, var, var_u32};
use crate::tabs::TabManager;
use crate::window;
use cef::{ImplBrowser, ImplBrowserView, ImplFrame};
use serde_json::{Value, json};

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
    tab_under(&mut s, &base);
    tab_strip(&mut s, &base);
    filter_lists(&mut s, &base);
    privacy(&mut s, &base);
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
    s.then(5500, |_| {
        let engine = crate::adblock_runtime::current();
        let opener = "http://stream.test.example/";
        let hit = |u: &str| engine.as_ref().is_some_and(|e| e.check_popup(u, opener));
        check(
            "popup_engine_has_the_fixture_rules",
            hit("http://popfix-ad.test.example/x")
                && hit("http://docfix-ad.test.example/x")
                && hit("http://plainad.test.example/x")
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
        let hits: usize = ["ad=popup", "ad=document", "ad=agpop"]
            .iter()
            .map(|n| server_hits(n).unwrap_or(99))
            .sum();
        // Script-opened popups to listed hosts open nothing, and neither does a hovered,
        // clicked cross-site target=_blank link to a listed host (an invisible overlay
        // would look the same); the throttled notice is shown for it.
        let link_tab = tab_with(t, "ad=link");
        check(
            "script_popups_and_cross_site_hovered_ad_links_to_listed_hosts_open_nothing",
            tab_count(t) == var_u32("ads_tabs") as usize
                && v.len() == 3
                && count(&v, "DenyAd") == 3
                && count(&link, "DenyAd") == 1
                && link_tab.is_none()
                && server_hits("ad=link") == Some(0)
                && hits == 0,
            json!({"tabs": tab_count(t), "before": var("ads_tabs"), "verdicts": v,
                   "link": link, "server_hits_for_ad_urls": hits}),
        );
        if let Some(p) = link_tab {
            t.close(p);
        }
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

    // ---------------------------------------------------------- same-site clicked link
    let b = base.to_string();
    s.then(500, move |t| {
        let o = t.new_tab(&at_host(&b, "sameopen", "pop-same.html"));
        set_var("same", json!(o));
    });
    s.then(2000, |t| {
        set_var("same_tabs", json!(tab_count(t)));
        click(t, var_u32("same"), 200, 40);
    });
    s.then(1500, |t| {
        let v = verdicts("ad=same");
        let p = tab_with(t, "ad=same");
        check(
            "same_site_target_blank_link_to_a_listed_host_opens",
            tab_count(t) == var_u32("same_tabs") as usize + 1
                && count(&v, "Allow") == 1
                && p.is_some(),
            json!({"tabs": tab_count(t), "before": var("same_tabs"), "verdicts": v, "popup": p}),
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

    // ---------------------------------------------------------- delayed calls of one click
    // The click's activation lasts ~5 s in Chromium, so calls at 2.1 s and 4.2 s still
    // report a user gesture: one click must still open one tab.
    let b = base.to_string();
    s.then(500, move |t| {
        let o = t.new_tab(&format!("{b}/pop-delayed.html"));
        set_var("delayed", json!(o));
    });
    s.then(2000, |t| {
        set_var("delayed_tabs", json!(tab_count(t)));
        click(t, var_u32("delayed"), 200, 40);
    });
    s.then(7500, |t| {
        let v = verdicts("delayed=");
        check(
            "one_click_with_window_open_at_0_2_1_and_4_2_seconds_opens_one_tab",
            tab_count(t) == var_u32("delayed_tabs") as usize + 1
                && v.len() == 3
                && count(&v, "Allow") == 1
                && count(&v, "DenyOneAtATime") == 2,
            json!({"tabs": tab_count(t), "before": var("delayed_tabs"), "verdicts": v}),
        );
        if let Some(p) = tab_with(t, "delayed=") {
            t.close(p);
        }
        t.close(var_u32("delayed"));
    });

    // ---------------------------------------------------------- separate clicks
    let b = base.to_string();
    s.then(500, move |t| {
        let o = t.new_tab(&format!("{b}/pop-multi.html"));
        set_var("multi", json!(o));
    });
    s.then(2000, |t| {
        set_var("multi_tabs", json!(tab_count(t)));
        click(t, var_u32("multi"), 200, 40);
    });
    s.then(300, |t| click(t, var_u32("multi"), 200, 40));
    s.then(300, |t| click(t, var_u32("multi"), 200, 40));
    s.then(1500, |t| {
        let v = verdicts("multi=");
        check(
            "three_separate_clicks_300_ms_apart_each_open_a_tab",
            tab_count(t) == var_u32("multi_tabs") as usize + 3
                && v.len() == 3
                && count(&v, "Allow") == 3,
            json!({"tabs": tab_count(t), "before": var("multi_tabs"), "verdicts": v}),
        );
        for _ in 0..3 {
            if let Some(p) = tab_with(t, "multi=") {
                t.close(p);
            }
        }
        t.close(var_u32("multi"));
    });

    // ---------------------------------------------------------- real AppKit key presses
    // Goes through NSApplication.sendEvent (the real input counter), not the synthetic
    // helper: each key press opens one tab though its handler calls window.open twice.
    let b = base.to_string();
    s.then(500, move |t| {
        let o = t.new_tab(&format!("{b}/pop-key.html"));
        set_var("keys", json!(o));
    });
    s.then(2000, |t| {
        set_var("keys_tabs", json!(tab_count(t)));
        click(t, var_u32("keys"), 200, 200);
    });
    s.then(500, |t| {
        activate_app(t); // real key events go to the frontmost application
        click(t, var_u32("keys"), 200, 200);
    });
    s.then(500, |t| super::task6::ns_key(t, 0, "a", "a", 0));
    // The new background tab may take the key focus: give it back to the page first.
    s.then(600, |t| click(t, var_u32("keys"), 200, 200));
    s.then(400, |t| super::task6::ns_key(t, 0, "a", "a", 0));
    s.then(1500, |t| {
        let v = verdicts("key=");
        // The page counts the key presses it really received (title KEYS:<n>). A run in
        // which none arrived (Chipper not frontmost) tested nothing: it FAILS, it does not
        // pass.
        let keys_seen: usize = find(t, var_u32("keys"))["title"]
            .as_str()
            .and_then(|x| x.strip_prefix("KEYS:"))
            .and_then(|x| x.parse().ok())
            .unwrap_or(0);
        check(
            "real_key_presses_each_open_one_tab_though_the_handler_opens_twice",
            keys_seen >= 1
                && v.len() == 2 * keys_seen
                && count(&v, "Allow") == keys_seen
                && count(&v, "DenyOneAtATime") == keys_seen
                && tab_count(t) == var_u32("keys_tabs") as usize + keys_seen,
            json!({"keys_seen_by_the_page": keys_seen, "tabs": tab_count(t),
                   "before": var("keys_tabs"), "verdicts": v}),
        );
        for _ in 0..2 {
            if let Some(p) = tab_with(t, "key=") {
                t.close(p);
            }
        }
        t.close(var_u32("keys"));
    });

    // ---------------------------------------------------------- a link the user clicks in a popup
    let b = base.to_string();
    s.then(500, move |t| {
        let o = t.new_tab(&format!("{b}/pop-link.html"));
        set_var("plink", json!(o));
    });
    s.then(2000, |t| {
        set_var("plink_tabs", json!(tab_count(t)));
        click(t, var_u32("plink"), 200, 40);
    });
    s.then(1500, |t| {
        // The clean popup opened in the background; the user switches to it and clicks the
        // link it holds, whose target matches a $popup/$document rule.
        let p = tab_with(t, "inner-link.html").unwrap_or(0);
        set_var("plink_popup", json!(p));
        t.activate(p);
    });
    s.then(2000, |t| click(t, var_u32("plink_popup"), 200, 40));
    s.then(2500, |t| {
        let p = var_u32("plink_popup");
        let url = find(t, p)["url"].as_str().unwrap_or("").to_string();
        let hits = server_hits("ad=userlink");
        check(
            "a_link_the_user_clicks_in_a_shown_popup_is_never_closed_by_the_popup_engine",
            p != 0
                && tab_count(t) == var_u32("plink_tabs") as usize + 1
                && url.contains("ad=userlink")
                && hits.unwrap_or(0) >= 1,
            json!({"popup": p, "url": url, "tabs": tab_count(t), "server_hits": hits}),
        );
        t.close(p);
        t.close(var_u32("plink"));
    });
}

// ------------------------------------------------------------------ 1b. tab-under guard

/// Hosts under `other-site.example` are another site than the `127.0.0.1` fixture pages.
fn tab_under(s: &mut Seq, base: &str) {
    // A refused ad popup, then a timer sends the tab to another site: cancelled.
    let b = base.to_string();
    s.then(500, move |t| {
        let o = t.new_tab(&format!("{b}/tu-refused.html"));
        set_var("tu_a", json!(o));
    });
    s.then(2000, |t| {
        click(t, var_u32("tu_a"), 200, 40);
    });
    s.then(2500, move |t| {
        let nav = navs("tu=refused");
        let v = verdicts("tu=ad");
        let o = var_u32("tu_a");
        check(
            "redirect_after_a_refused_ad_popup_is_cancelled",
            count(&nav, "DenyTabUnder") == 1
                && count(&v, "DenyAd") == 1
                && server_hits("tu=refused") == Some(0)
                && find(t, o)["url"]
                    .as_str()
                    .is_some_and(|u| u.contains("tu-refused.html")),
            json!({"navigations": nav, "verdicts": v, "hits": server_hits("tu=refused"),
                   "url": find(t, o)["url"]}),
        );
    });
    // A typed navigation of that same tab, right after: allowed.
    let b = base.to_string();
    s.then(300, move |t| {
        t.navigate(
            var_u32("tu_a"),
            &format!(
                "http://hop.other-site.example:{}/target.html?tu=typed",
                port_of(&b)
            ),
        );
    });
    s.then(2000, |t| {
        let nav = navs("tu=typed");
        check(
            "typed_navigation_right_after_a_refused_popup_is_allowed",
            count(&nav, "DenyTabUnder") == 0
                && nav.iter().any(|n| n == "Allow")
                && find(t, var_u32("tu_a"))["url"]
                    .as_str()
                    .is_some_and(|u| u.contains("tu=typed")),
            json!({"navigations": nav, "url": find(t, var_u32("tu_a"))["url"]}),
        );
        t.close(var_u32("tu_a"));
    });
    // The same redirect without a refused popup before it: allowed.
    let b = base.to_string();
    s.then(500, move |t| {
        let o = t.new_tab(&format!("{b}/tu-plain.html"));
        set_var("tu_b", json!(o));
    });
    s.then(3500, |t| {
        let nav = navs("tu=plain");
        check(
            "cross_site_hop_without_a_refused_popup_is_allowed",
            count(&nav, "DenyTabUnder") == 0
                && find(t, var_u32("tu_b"))["url"]
                    .as_str()
                    .is_some_and(|u| u.contains("tu=plain")),
            json!({"navigations": nav, "url": find(t, var_u32("tu_b"))["url"]}),
        );
        t.close(var_u32("tu_b"));
    });
    // A link the user clicks right after a refused ad popup: allowed.
    let b = base.to_string();
    s.then(500, move |t| {
        let o = t.new_tab(&format!("{b}/tu-click.html"));
        set_var("tu_c", json!(o));
    });
    s.then(2000, |t| {
        click(t, var_u32("tu_c"), 200, 40);
    });
    s.then(700, |t| {
        click(t, var_u32("tu_c"), 200, 140);
    });
    s.then(2000, |t| {
        let nav = navs("tu=click");
        let v = verdicts("tu=ad2");
        check(
            "link_the_user_clicks_right_after_a_refused_popup_is_allowed",
            count(&v, "DenyAd") == 1
                && count(&nav, "DenyTabUnder") == 0
                && find(t, var_u32("tu_c"))["url"]
                    .as_str()
                    .is_some_and(|u| u.contains("tu=click")),
            json!({"navigations": nav, "verdicts": v, "url": find(t, var_u32("tu_c"))["url"]}),
        );
        t.close(var_u32("tu_c"));
    });
    // A script sends the tab to a host the ad lists name: cancelled, with no popup before.
    let b = base.to_string();
    s.then(500, move |t| {
        let o = t.new_tab(&format!("{b}/tu-adnav.html"));
        set_var("tu_d", json!(o));
    });
    s.then(3500, |t| {
        let nav = navs("tu=adnav");
        check(
            "script_navigation_to_an_ad_host_is_cancelled",
            count(&nav, "DenyTabUnder") == 1
                && server_hits("tu=adnav") == Some(0)
                && find(t, var_u32("tu_d"))["url"]
                    .as_str()
                    .is_some_and(|u| u.contains("tu-adnav.html")),
            json!({"navigations": nav, "hits": server_hits("tu=adnav"),
                   "url": find(t, var_u32("tu_d"))["url"]}),
        );
        t.close(var_u32("tu_d"));
    });
}

/// Decisions recorded for main-frame navigations to URLs containing `needle`.
fn navs(needle: &str) -> Vec<String> {
    rec(|r| {
        r.navigations
            .iter()
            .filter(|n| n.1.contains(needle))
            .map(|n| n.4.clone())
            .collect()
    })
    .unwrap_or_default()
}

/// The port of a `http://host:port` base URL.
fn port_of(base: &str) -> String {
    base.rsplit(':')
        .next()
        .unwrap_or("")
        .trim_end_matches('/')
        .to_string()
}

// ------------------------------------------------------------------ 2. tab strip

/// Runs `code` in the toolbar page (the bench's own probes; never page-derived text).
fn toolbar_js(code: String) {
    window::shell_task(move |sh| {
        if let Some(f) = sh
            .toolbar
            .as_ref()
            .and_then(|t| t.browser())
            .and_then(|b| b.main_frame())
        {
            f.execute_java_script(Some(&cef::CefString::from(code.as_str())), None, 0);
        }
    });
}

/// Starts counting the DOM nodes added to / removed from the tab strip.
const OBSERVE: &str = "(()=>{const m=window.__m={rec:0,added:0,removed:0,tabAdded:0,tabRemoved:0};\
if(window.__mo)window.__mo.disconnect();\
window.__mo=new MutationObserver(l=>{for(const r of l){m.rec++;\
for(const n of r.addedNodes){m.added++;if(n.classList&&n.classList.contains('tab'))m.tabAdded++}\
for(const n of r.removedNodes){m.removed++;if(n.classList&&n.classList.contains('tab'))m.tabRemoved++}}});\
window.__mo.observe(document.getElementById('tabs'),{childList:true,subtree:true});\
window.__ref=[...document.querySelectorAll('#tabs .tab')];\
window.__rects=window.__ref.map(e=>{const r=e.getBoundingClientRect();return [r.x,r.width,r.height]})})()";

/// Reads the counters into the toolbar title as `SM:<json>`, with whether every tab node
/// that existed when [`OBSERVE`] ran is still the same node, and whether the rectangles
/// of the tabs that existed are unchanged.
const READ: &str = "(()=>{const now=[...document.querySelectorAll('#tabs .tab')];\
const same=window.__ref.every((e,i)=>now[i]===e&&e.isConnected);\
const rects=window.__ref.map(e=>{const r=e.getBoundingClientRect();return [r.x,r.width,r.height]});\
const moved=rects.filter((r,i)=>r[0]!==window.__rects[i][0]||r[1]!==window.__rects[i][1]||r[2]!==window.__rects[i][2]).length;\
const st=document.getElementById('tabs');\
document.title='SM:'+JSON.stringify(Object.assign({},window.__m,{same,moved,tabs:now.length,scrollLeft:st.scrollLeft,\
focus:document.activeElement.id,titles:now.map(e=>e.querySelector('.tab-title').textContent)}))})()";

/// A tab-strip probe's result.
fn sm() -> Value {
    last_toolbar_title("SM:")
        .and_then(|t| serde_json::from_str(&t["SM:".len()..]).ok())
        .unwrap_or(Value::Null)
}

fn close_all_but(t: &mut TabManager, keep: u32) {
    for x in t.snapshot() {
        if x.id != keep {
            t.close(x.id);
        }
    }
}

/// Opens `n` tabs on titled bench pages (the first one reuses `first`).
fn open_tabs(t: &mut TabManager, base: &str, n: usize) {
    for i in 0..n {
        t.new_tab(&titled(base, &format!("Bench page {}", i + 1)));
    }
}

fn tab_strip(s: &mut Seq, base: &str) {
    // ---------------------------------------------------------- O(changed tabs) per page load
    s.then(500, |t| {
        let home = t.new_home_tab();
        close_all_but(t, home);
        set_var("strip", json!(home));
    });
    s.then(800, |_| toolbar_js(OBSERVE.to_string()));
    let b = base.to_string();
    s.then(300, move |t| {
        // One page load in a single tab, address bar style.
        t.navigate(var_u32("strip"), &titled(&b, "Loaded once"));
    });
    s.then(1800, |_| toolbar_js(READ.to_string()));
    s.then(300, |_| {
        let m = sm();
        set_var("sm_one", m.clone());
        check(
            "strip_one_page_load_replaces_no_tab_and_few_nodes_with_1_tab",
            m["tabAdded"] == 0
                && m["tabRemoved"] == 0
                && m["same"] == true
                && m["tabs"] == 1
                && m["added"].as_u64().unwrap_or(99) <= 4
                && m["removed"].as_u64().unwrap_or(99) <= 4,
            m,
        );
    });
    // The same load with 26 tabs: the number of replaced nodes does not grow with the tabs.
    let b = base.to_string();
    s.then(300, move |t| {
        open_tabs(t, &b, 25);
    });
    s.then(4500, |t| {
        t.activate(var_u32("strip"));
    });
    // The strip scrolls to reveal the active tab: let it settle before measuring.
    s.then(800, |_| toolbar_js(OBSERVE.to_string()));
    let b = base.to_string();
    s.then(500, move |t| {
        set_var("tabs26", json!(tab_count(t)));
        t.navigate(var_u32("strip"), &titled(&b, "Loaded with twenty six tabs"));
    });
    s.then(1800, |_| toolbar_js(READ.to_string()));
    s.then(300, |_| {
        let m = sm();
        let one = var("sm_one");
        check(
            "strip_one_page_load_replaces_the_same_few_nodes_with_26_tabs",
            var_u32("tabs26") == 26
                && m["tabs"] == 26
                && m["tabAdded"] == 0
                && m["tabRemoved"] == 0
                && m["same"] == true
                && m["moved"] == 0
                && m["added"].as_u64().unwrap_or(99) <= one["added"].as_u64().unwrap_or(0)
                && m["removed"].as_u64().unwrap_or(99) <= one["removed"].as_u64().unwrap_or(0),
            json!({"with_26": m, "with_1": one}),
        );
    });

    // ---------------------------------------------------------- stable under a title change
    s.then(200, |_| {
        // Scroll the strip, focus a tab button, then change a title elsewhere.
        toolbar_js(
            "(()=>{const st=document.getElementById('tabs');st.scrollLeft=300;\
document.querySelector('#tabs .tab:nth-child(12) .tab-main').focus()})()"
                .to_string(),
        );
    });
    s.then(500, |_| toolbar_js(OBSERVE.to_string()));
    s.then(300, |t| {
        // A title change in another tab (document.title from the page).
        let ids: Vec<u32> = t.snapshot().iter().map(|x| x.id).collect();
        let other = ids[20];
        set_var("other", json!(other));
        super::js_in_tab(
            t,
            other,
            "document.title='A much longer title than before, to see whether the strip moves'",
        );
    });
    s.then(900, |_| toolbar_js(READ.to_string()));
    s.then(300, |_| {
        let m = sm();
        let other = var_u32("other");
        let titles_ok = m["titles"][20]
            .as_str()
            .is_some_and(|x| x.starts_with("A much longer title"));
        check(
            "strip_title_change_patches_one_tab_keeps_scroll_focus_and_layout",
            m["rec"].as_u64().unwrap_or(99) <= 2
                && m["added"] == 0
                && m["removed"] == 0
                && m["same"] == true
                && m["moved"] == 0
                && titles_ok
                && m["scrollLeft"].as_f64().unwrap_or(0.0) > 100.0
                && m["focus"].as_str().is_some_and(|f| f.starts_with("tab-")),
            json!({"probe": m, "other": other}),
        );
    });

    // ---------------------------------------------------------- closing a foreground popup
    s.then(300, |t| {
        let keep = var_u32("strip");
        close_all_but(t, keep);
        let o = t.new_tab("about:blank");
        set_var("o", json!(o));
        let y = t.new_tab("about:blank");
        set_var("y", json!(y));
    });
    s.then(1200, |t| {
        // Tabs: strip, o (the opener), y; the popup of `o` goes to the end, so its left
        // neighbour is `y`, not its opener.
        t.activate(var_u32("o"));
        let ob = t
            .browser(var_u32("o"))
            .map(|b| b.identifier())
            .unwrap_or(-1);
        let p = t.new_popup_tab(&at_host(&base_of(), "ok", "target.html?close=1"), ob, false);
        set_var("p", json!(p));
    });
    s.then(1500, |t| {
        let (o, p) = (var_u32("o"), var_u32("p"));
        check(
            "a_popup_tab_opens_behind_the_opener",
            p != 0 && t.active_id() == Some(o),
            json!({"popup": p, "active": t.active_id()}),
        );
        // The user switches to the popup, then closes it: back to its opener, not to the
        // tab next to it.
        t.activate(p);
    });
    s.then(500, |t| {
        t.close(var_u32("p"));
    });
    s.then(500, |t| {
        let (o, y) = (var_u32("o"), var_u32("y"));
        check(
            "closing_the_foreground_popup_returns_to_its_opener",
            t.active_id() == Some(o) && t.active_id() != Some(y),
            json!({"active": t.active_id(), "opener": o, "neighbour": y}),
        );
    });
    s.then(300, |t| {
        // A background popup closes: the active tab does not change.
        let (o, y) = (var_u32("o"), var_u32("y"));
        let ob = t.browser(o).map(|b| b.identifier()).unwrap_or(-1);
        let p = t.new_popup_tab(&at_host(&base_of(), "ok", "target.html?close=2"), ob, false);
        t.activate(y);
        set_var("p2", json!(p));
    });
    s.then(1000, |t| {
        t.close(var_u32("p2"));
    });
    s.then(500, |t| {
        check(
            "closing_a_background_popup_keeps_the_active_tab",
            t.active_id() == Some(var_u32("y")),
            json!({"active": t.active_id(), "expected": var("y")}),
        );
    });

    // ---------------------------------------------------------- screenshots
    for dark in [false, true] {
        strip_shots(s, base, dark);
    }
}

fn base_of() -> String {
    super::base().unwrap_or_default().to_string()
}

fn strip_shots(s: &mut Seq, base: &str, dark: bool) {
    let th = if dark { "dark" } else { "light" };
    for (n, wait) in [(1usize, 1500i64), (3, 2500), (26, 6500)] {
        let b = base.to_string();
        s.then(500, move |t| {
            let first = t.new_tab(&titled(&b, "Release notes"));
            for x in t.snapshot() {
                if x.id != first {
                    t.close(x.id);
                }
            }
            let names = [
                "Quarterly planning notes",
                "A rather long title that has to be cut with an ellipsis at the tab edge",
            ];
            for i in 1..n {
                let name = names
                    .get(i - 1)
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("Bench page {i}"));
                t.new_tab(&titled(&b, &name));
            }
            if n > 3 {
                // The active tab in the middle, to show the strip scrolled.
                let ids: Vec<u32> = t.snapshot().iter().map(|x| x.id).collect();
                t.activate(ids[ids.len() / 2]);
            }
            theme(t, dark);
        });
        s.then(wait, move |t| {
            emulate_all(t, dark);
        });
        s.then(600, move |t| shot(t, &format!("{th}-strip-{n}-tabs")));
    }
}

// ------------------------------------------------------------------ 3. filter lists

/// The blocklist page's rendered ad lists, into the tab's title as `ADL:<json>`.
const ADL: &str = "document.title='ADL:'+JSON.stringify([...document.querySelectorAll('#ad-lists .ad-list')].map(r=>({id:r.dataset.id,name:r.querySelector('.ad-list-name').textContent,state:r.querySelector('.ad-list-state').textContent,detail:r.querySelector('.ad-list-detail').textContent})))";

fn filter_lists(s: &mut Seq, base: &str) {
    // The app fetched the fixture lists from the local server (LISTS_MODE=fetch): the five
    // that exist are active, the one the server answers 404 for is failed.
    s.then(500, |_| {
        let st = crate::adblock_runtime::list_status();
        let by = |id: &str| st.iter().find(|x| x.id == id).cloned();
        let state = |id: &str| by(id).map(|x| x.state).unwrap_or("missing");
        check(
            "lists_fixture_lists_active_and_the_failed_one_reported",
            st.len() == 6
                && [
                    "easylist",
                    "easyprivacy",
                    "adguard-base",
                    "adguard-popups",
                    "adguard-tracking",
                ]
                .iter()
                .all(|id| state(id) == "active")
                && state("adguard-french") == "failed"
                && by("adguard-french")
                    .and_then(|x| x.error)
                    .is_some_and(|e| e.contains("404")),
            json!(
                st.iter()
                    .map(|x| json!([x.id, x.state, x.bytes, x.error]))
                    .collect::<Vec<_>>()
            ),
        );
    });
    // A rule of each fixture list blocks, although one list failed.
    let b = base.to_string();
    s.then(300, move |t| {
        set_var("lists_n0", json!(rec(|r| r.resources.len()).unwrap_or(0)));
        let l = t.new_tab(&format!("{b}/lists.html"));
        set_var("lists_tab", json!(l));
    });
    s.then(2500, |t| {
        let page = find(t, var_u32("lists_tab"));
        let res: Value = page["title"]
            .as_str()
            .and_then(|x| x.strip_prefix("L:"))
            .and_then(|x| serde_json::from_str(x).ok())
            .unwrap_or(Value::Null);
        check(
            "lists_rules_of_every_active_list_block_and_a_control_loads",
            res["easyprivacy"] == "blocked"
                && res["adguardBase"] == "blocked"
                && res["adguardTracking"] == "blocked"
                && res["easylist"] == "blocked"
                && res["regex"] == "blocked"
                && res["control"] == "loaded",
            res,
        );
        t.close(var_u32("lists_tab"));
    });
    // The Blocklist page shows which lists are active.
    s.then(500, |t| {
        t.open_blocklist();
    });
    s.then(1800, |t| {
        let id = t
            .snapshot()
            .iter()
            .find(|x| x.url.starts_with("chipper://blocklist"))
            .map(|x| x.id)
            .unwrap_or(0);
        set_var("bl", json!(id));
        super::js_in_tab(t, id, ADL);
    });
    s.then(500, |t| {
        let rows: Value = find(t, var_u32("bl"))["title"]
            .as_str()
            .and_then(|x| x.strip_prefix("ADL:"))
            .and_then(|x| serde_json::from_str(x).ok())
            .unwrap_or(Value::Null);
        let tag = |id: &str| {
            rows.as_array()
                .and_then(|a| a.iter().find(|r| r["id"] == id))
                .map(|r| r["state"].as_str().unwrap_or("").to_string())
        };
        check(
            "lists_blocklist_page_shows_which_lists_are_active",
            rows.as_array().map(|a| a.len()) == Some(6)
                && tag("easylist").as_deref() == Some("Active")
                && tag("adguard-base").as_deref() == Some("Active")
                && tag("adguard-popups").as_deref() == Some("Active")
                && tag("adguard-tracking").as_deref() == Some("Active")
                && tag("easyprivacy").as_deref() == Some("Active")
                && tag("adguard-french").as_deref() == Some("Failed"),
            rows,
        );
    });
    // R1: the lookahead rule of the fixture list cannot compile; it is dropped and counted,
    // and the page says so.
    s.then(300, |t| {
        super::js_in_tab(
            t,
            var_u32("bl"),
            "const d=document.getElementById('ad-dropped');document.title='DRP:'+(d.hidden?'hidden':d.textContent)",
        );
    });
    s.then(500, |t| {
        let title = find(t, var_u32("bl"))["title"]
            .as_str()
            .unwrap_or("")
            .to_string();
        let dropped = crate::adblock_runtime::current().map_or(0, |e| e.dropped_regex());
        check(
            "lists_uncompilable_regex_rule_is_dropped_counted_and_shown",
            dropped == 1 && title.starts_with("DRP:1 rule of these lists"),
            json!({"dropped": dropped, "page": title}),
        );
    });
    for dark in [false, true] {
        let th = if dark { "dark" } else { "light" };
        s.then(300, move |t| {
            theme(t, dark);
        });
        s.then(700, move |t| {
            emulate_all(t, dark);
        });
        s.then(500, move |t| {
            super::js_in_tab(t, var_u32("bl"), "window.scrollTo(0, 100000)");
            shot(t, &format!("{th}-blocklist-lists"));
        });
    }
}

// ------------------------------------------------------------------ 4. privacy

/// What the page `priv.html` found out, from the tab's title (`PRIV:<json>`).
fn priv_result(t: &TabManager) -> Value {
    find(t, var_u32("priv_tab"))["title"]
        .as_str()
        .and_then(|x| x.strip_prefix("PRIV:"))
        .and_then(|x| serde_json::from_str(x).ok())
        .unwrap_or(Value::Null)
}

fn privacy(s: &mut Seq, base: &str) {
    let b = base.to_string();
    s.then(300, move |t| {
        let id = t.new_tab(&format!("{b}/priv.html"));
        set_var("priv_tab", json!(id));
    });
    s.then(5000, |t| {
        let r = priv_result(t);
        // No camera or microphone was ever granted: enumerateDevices must not name or
        // identify a single device.
        let devices = r["devices"].as_array().cloned().unwrap_or_default();
        let labels_empty = devices.iter().all(|d| d["label"] == "");
        let ids_empty = devices.iter().all(|d| d["id"] == "" && d["group"] == "");
        // Chromium lists at most one entry per kind before a grant, not every device.
        let mut per_kind = std::collections::BTreeMap::new();
        for d in &devices {
            *per_kind.entry(d["kind"].as_str().unwrap_or("?")).or_insert(0) += 1;
        }
        let frame = r["frameDevices"].as_array().cloned();
        let frame_blank = frame.as_ref().is_some_and(|f| {
            f.iter()
                .all(|d| d["label"] == "" && d["id"] == "" && d["group"] == "")
        });
        check(
            "privacy_enumerate_devices_reveals_no_label_id_or_device_list_without_a_grant",
            r["secure"] == true
                && frame_blank
                && r["devicesError"].is_null()
                && labels_empty
                && ids_empty
                && per_kind.values().all(|n| *n <= 1),
            json!({"devices": devices, "perKind": per_kind, "secure": r["secure"], "err": r["devicesError"], "frame": frame}),
        );
        // Languages come from the macOS preferred list (or en-US), in the header and in JS.
        let expected = chipper_core::languages::accept_language_list(&crate::mac::preferred_languages());
        let expected = std::env::var("CHIPPER_LANGUAGES")
            .map(|v| {
                chipper_core::languages::accept_language_list(
                    &v.split(',').map(str::to_string).collect::<Vec<_>>(),
                )
            })
            .unwrap_or(expected);
        let js: Vec<String> = r["languages"]
            .as_array()
            .map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect())
            .unwrap_or_default();
        let header = r["acceptLanguage"].as_str().unwrap_or("");
        let header_tags: Vec<&str> = header
            .split(',')
            .map(|x| x.split(';').next().unwrap_or("").trim())
            .collect();
        let want: Vec<&str> = expected.split(',').collect();
        check(
            "privacy_accept_language_and_navigator_languages_follow_the_macos_list",
            js == want && header_tags == want && r["language"] == want[0],
            json!({"expected": expected, "navigator.languages": js, "Accept-Language": header}),
        );
        // The UA stays honest: Chromium's own, matching the embedded version, no
        // "Google Chrome" brand, and no spoofed hardware.
        let ua = r["userAgent"].as_str().unwrap_or("");
        let brands = r["brands"].as_array().cloned().unwrap_or_default();
        let major = cef::sys::CHROME_VERSION_MAJOR;
        check(
            "privacy_user_agent_is_honest_and_matches_the_embedded_chromium",
            ua == r["navUA"].as_str().unwrap_or("-")
                && ua.contains(&format!("Chrome/{major}."))
                && ua.contains("Macintosh")
                && !brands.iter().any(|b| b.as_str().is_some_and(|x| x.starts_with("Google Chrome")))
                && brands.iter().any(|b| b.as_str().is_some_and(|x| x.starts_with(&format!("Chromium/{major}")))),
            json!({"ua": ua, "brands": brands, "major": major}),
        );
        t.close(var_u32("priv_tab"));
    });
}
