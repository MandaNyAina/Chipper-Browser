//! Debug-only end-to-end self test of the shell. Compiled out of release builds
//! (`#[cfg(debug_assertions)]` in lib.rs) and inert unless `CHIPPER_SELFTEST` is set to
//! the base URL of a local test server serving `page1.html`, `page2.html`,
//! `noquery.html` and `popup.html`. Drives the real `TabManager`, the real toolbar bridge
//! and page browsers, then prints one `SELFTEST_REPORT {json}` line and quits.
//! Task 5 adds [`task5`] (blocking, popups, permissions), run after the shell steps; it
//! needs the bench server and `CHIPPER_SELFTEST_HOST_RULES` (see that module). Task 6 adds
//! [`task6`] (fullscreen), run last; `CHIPPER_SELFTEST_ONLY=task6` runs it alone.

use crate::client::Kind;
use crate::tabs::TabManager;
use crate::window::{self, later, shell_task, tabs_task};
use cef::*;
use serde_json::{Value, json};
use std::sync::{Mutex, OnceLock};

mod final_fix;
mod hardening;
mod home;
mod task5;
mod task6;
mod task7;
mod titlebar;

pub use final_fix::on_fs_notice;
pub use home::on_home_registered;
pub use task6::{
    on_fullscreen_key, on_fullscreen_steps, on_html_fullscreen, on_render_terminated,
    on_window_fullscreen_transition,
};
pub use task7::{on_blocklist_registered, on_bookmarks_menu, on_bridge_dropped, on_op_refused};
pub use titlebar::on_title_bar_unified;

static BASE: OnceLock<Option<String>> = OnceLock::new();

#[derive(Default)]
struct Rec {
    checks: Vec<Value>,
    toolbar_titles: Vec<String>,
    load_ends: Vec<(String, i32, String, i32)>,
    scheme_requests: Vec<(String, i32)>,
    created: Vec<i32>,
    popups: Vec<(i32, bool, String, String)>,
    closed: Vec<i32>,
    vars: serde_json::Map<String, Value>,
    pac: Vec<(Vec<String>, bool)>,
    /// (handler, kind, origin, mask, allowed)
    permissions: Vec<(String, String, String, u32, bool)>,
    /// (browser, url, main frame, redirect, decision)
    navigations: Vec<(i32, String, bool, bool, String)>,
    /// (url, source, type, blocked, via "tab" | "context")
    resources: Vec<(String, String, String, bool, String)>,
    prefs: Vec<(String, bool)>,
}

static REC: Mutex<Option<Rec>> = Mutex::new(None);

fn base() -> Option<&'static str> {
    BASE.get().and_then(|b| b.as_deref())
}

fn rec<R>(f: impl FnOnce(&mut Rec) -> R) -> Option<R> {
    base()?;
    let mut g = REC.lock().ok()?;
    Some(f(g.get_or_insert_with(Rec::default)))
}

fn log(msg: impl AsRef<str>) {
    if base().is_some() {
        println!("[selftest] {}", msg.as_ref());
    }
}

fn check(name: &str, pass: bool, detail: Value) {
    log(format!(
        "{} {name} {detail}",
        if pass { "PASS" } else { "FAIL" }
    ));
    rec(|r| {
        r.checks
            .push(json!({ "name": name, "pass": pass, "detail": detail }))
    });
}

fn set_var(k: &str, v: Value) {
    rec(|r| r.vars.insert(k.to_string(), v));
}

fn var(k: &str) -> Value {
    rec(|r| r.vars.get(k).cloned())
        .flatten()
        .unwrap_or(Value::Null)
}

fn var_u32(k: &str) -> u32 {
    var(k)
        .as_u64()
        .and_then(|v| u32::try_from(v).ok())
        .unwrap_or(0)
}

// ------------------------------------------------------------------ hooks

pub fn init() {
    BASE.get_or_init(|| {
        std::env::var("CHIPPER_SELFTEST")
            .ok()
            .filter(|s| !s.is_empty())
    });
    log(format!("enabled, base={:?}", base()));
}

pub fn on_scheme_request(url: &str, status: i32) {
    log(format!("scheme {status} {url}"));
    rec(|r| r.scheme_requests.push((url.to_string(), status)));
}

pub fn on_toolbar_title(title: String) {
    log(format!("toolbar title: {title}"));
    rec(|r| r.toolbar_titles.push(title));
}

pub fn on_main_frame_load_end(kind: Kind, browser_id: i32, url: &str, status: i32) {
    log(format!(
        "load_end {kind:?} b{browser_id} status={status} {url}"
    ));
    rec(|r| {
        r.load_ends
            .push((format!("{kind:?}"), browser_id, url.to_string(), status))
    });
}

pub fn on_popup(
    source: i32,
    gesture: bool,
    url: &str,
    verdict: crate::handlers::popup_policy::Verdict,
) {
    rec(|r| {
        r.popups
            .push((source, gesture, url.to_string(), format!("{verdict:?}")))
    });
}

/// A main-frame navigation was cancelled by the tab-under guard.
pub fn on_tab_under(browser: i32, url: &str) {
    log(format!("tab-under cancelled b{browser} {url}"));
    rec(|r| {
        r.navigations
            .push((browser, url.to_string(), true, false, "DenyTabUnder".into()))
    });
}

pub fn on_pac_applied(hosts: &[String], ok: bool) {
    log(format!("PAC applied ok={ok} hosts={hosts:?}"));
    rec(|r| r.pac.push((hosts.to_vec(), ok)));
}

pub fn on_permission(handler: &str, kind: Kind, origin: &str, mask: u32, allowed: bool) {
    log(format!(
        "permission {handler} {kind:?} {origin} mask={mask:#x} allowed={allowed}"
    ));
    rec(|r| {
        r.permissions.push((
            handler.to_string(),
            format!("{kind:?}"),
            origin.to_string(),
            mask,
            allowed,
        ))
    });
}

pub fn on_tab_navigation(
    browser: i32,
    url: &str,
    main: bool,
    redirect: bool,
    d: crate::handlers::request::NavDecision,
) {
    if d != crate::handlers::request::NavDecision::Allow {
        log(format!(
            "navigation cancelled b{browser} main={main} redirect={redirect} {d:?} {url}"
        ));
    }
    rec(|r| {
        r.navigations
            .push((browser, url.to_string(), main, redirect, format!("{d:?}")))
    });
}

pub fn on_resource(url: &str, source: &str, rtype: &str, blocked: bool, via: &str) {
    if blocked {
        log(format!(
            "blocked {rtype} {url} (source {source}, via {via})"
        ));
    }
    rec(|r| {
        r.resources.push((
            url.to_string(),
            source.to_string(),
            rtype.to_string(),
            blocked,
            via.to_string(),
        ))
    });
}

pub fn on_pref(what: &str, ok: bool) {
    log(format!("preferences {what} ok={ok}"));
    rec(|r| r.prefs.push((what.to_string(), ok)));
}

pub fn on_browser_created(id: i32) {
    rec(|r| r.created.push(id));
}

pub fn on_browser_closed(id: i32) {
    rec(|r| r.closed.push(id));
}

// ------------------------------------------------------------------ helpers

fn js_in_toolbar(code: &'static str) {
    shell_task(move |s| {
        if let Some(f) = s
            .toolbar
            .as_ref()
            .and_then(|t| t.browser())
            .and_then(|b| b.main_frame())
        {
            f.execute_java_script(Some(&CefString::from(code)), None, 0);
        }
    });
}

fn js_in_tab(t: &TabManager, id: u32, code: &str) {
    if let Some(f) = t.browser(id).and_then(|b| b.main_frame()) {
        f.execute_java_script(Some(&CefString::from(code)), None, 0);
    }
}

fn tab_json(t: &TabManager) -> Value {
    serde_json::to_value(t.snapshot()).unwrap_or(Value::Null)
}

fn find(t: &TabManager, id: u32) -> Value {
    tab_json(t)
        .as_array()
        .and_then(|a| a.iter().find(|x| x["id"] == id).cloned())
        .unwrap_or(Value::Null)
}

fn last_toolbar_title(prefix: &str) -> Option<String> {
    rec(|r| {
        r.toolbar_titles
            .iter()
            .rev()
            .find(|t| t.starts_with(prefix))
            .cloned()
    })
    .flatten()
}

/// Steps run at absolute times (ms after window creation).
fn at(ms: i64, f: impl FnOnce(&mut TabManager) + 'static) {
    later(ms, move || tabs_task(f));
}

// ------------------------------------------------------------------ scenario

/// Section 4b of the main scenario (also `CHIPPER_SELFTEST_ONLY=poploop`): `o` shifts every
/// step in time.
fn popup_abuse(base: &str, o: i64) {
    let base = base.to_string();
    // 4b. Popup abuse: a page calling window.open in a loop without a gesture opens
    // nothing (one notice); 7 separate user clicks within a few ms each open their own tab
    // (one popup per input event, see handlers::popup_policy; a script burst after ONE
    // click is checked in selftest/hardening.rs).
    let b4 = base.clone();
    at(27000 + o, move |t| {
        set_var("count_before_loop", json!(t.snapshot().len()));
        let l = t.new_tab(&format!("{b4}/popup-loop.html"));
        set_var("l", json!(l));
    });
    js_at(
        29500 + o,
        "document.title='NOTICE:'+document.getElementById('notice').textContent",
    );
    at(30000 + o, |t| {
        let l = var_u32("l");
        let src = t.browser(l).map(|b| b.identifier()).unwrap_or(-2);
        set_var("l_bid", json!(src));
        let tabs = t.snapshot();
        let before = var_u32("count_before_loop") as usize;
        let no_gesture =
            rec(|r| r.popups.iter().filter(|p| p.0 == src && !p.1).count()).unwrap_or(0);
        // The page sets its title to LOOP:<attempts>:<times window.open returned null>.
        let page = find(t, l);
        let counts: Vec<u64> = page["title"]
            .as_str()
            .and_then(|x| x.strip_prefix("LOOP:"))
            .map(|x| x.split(':').filter_map(|n| n.parse().ok()).collect())
            .unwrap_or_default();
        let attempted = counts.first().copied().unwrap_or(0);
        let all_null = counts.len() == 2 && counts[0] == counts[1];
        let notice = last_toolbar_title("NOTICE:");
        // No-gesture opens are either stopped by Chromium's popup blocker before
        // on_before_popup (no notice then), or denied by our policy (a notice is due).
        let notice_ok = no_gesture == 0
            || notice.as_deref() == Some("NOTICE:Pop-up blocked (it was not opened by a click).");
        check(
            "popup_loop_without_gesture_opens_nothing",
            tabs.len() == before + 1 && attempted > 50 && all_null && notice_ok,
            json!({
                "tabs": tabs.len(), "expected": before + 1, "page_title": page["title"],
                "attempts": attempted, "all_returned_null": all_null,
                "reached_on_before_popup": no_gesture, "notice": notice,
            }),
        );
        set_var("count_before_clicks", json!(tabs.len()));
    });
    // 7 separate user clicks, 400 ms apart: each window.open is processed (and counted
    // against its own input event) before the next click.
    for k in 0..7 {
        at(30500 + k * 400 + o, move |t| {
            if let Some(host) = t.browser(var_u32("l")).and_then(|x| x.host()) {
                let e = MouseEvent {
                    x: 200,
                    y: 200,
                    modifiers: 0,
                };
                host.send_mouse_move_event(Some(&e), 0);
                crate::input::note(); // a synthetic click counts as a user input event
                host.send_mouse_click_event(Some(&e), MouseButtonType::LEFT, 0, 1);
                host.send_mouse_click_event(Some(&e), MouseButtonType::LEFT, 1, 1);
            }
        });
    }
    at(34000 + o, |t| {
        let src = var("l_bid").as_i64().unwrap_or(-2) as i32;
        let tabs = t.snapshot();
        let before = var_u32("count_before_clicks") as usize;
        let burst = tabs.iter().filter(|x| x.url.contains("burst=")).count();
        let verdicts: Vec<String> = rec(|r| {
            r.popups
                .iter()
                .filter(|p| p.0 == src && p.1)
                .map(|p| p.3.clone())
                .collect()
        })
        .unwrap_or_default();
        check(
            "separate_user_clicks_each_open_a_tab",
            burst == 7
                && tabs.len() == before + 7
                && verdicts.len() == 7
                && verdicts.iter().all(|v| v == "Allow"),
            json!({"burst_tabs": burst, "tabs": tabs.len(), "before": before, "gesture_verdicts": verdicts}),
        );
    });
}

pub fn start() {
    let Some(base) = base() else { return };
    let base = base.to_string();
    if std::env::var_os("CHIPPER_SELFTEST_LOSSY").is_some() {
        later(3000, move || task5::start_lossy(&base));
        return;
    }
    if std::env::var("CHIPPER_SELFTEST_ONLY").as_deref() == Ok("final") {
        later(3000, move || final_fix::start(&base));
        return;
    }
    if std::env::var("CHIPPER_SELFTEST_ONLY").as_deref() == Ok("hardening") {
        later(3000, move || hardening::start(&base));
        return;
    }
    if std::env::var("CHIPPER_SELFTEST_ONLY").as_deref() == Ok("home") {
        later(3000, move || home::start(&base));
        return;
    }
    if std::env::var("CHIPPER_SELFTEST_ONLY").as_deref() == Ok("titlebar") {
        later(3000, move || titlebar::start(&base));
        return;
    }
    if std::env::var("CHIPPER_SELFTEST_ONLY").as_deref() == Ok("task7") {
        later(3000, move || task7::start(&base));
        return;
    }
    if std::env::var("CHIPPER_SELFTEST_ONLY").as_deref() == Ok("task6") {
        later(3000, move || task6::start(&base));
        return;
    }
    if std::env::var("CHIPPER_SELFTEST_ONLY").as_deref() == Ok("poploop") {
        popup_abuse(&base, -25000);
        later(12000, || {
            report();
            window::request_quit();
        });
        return;
    }
    log("scenario start");

    // 1. Toolbar loaded from chipper://ui/index.html, UI rendered the initial tab.
    at(2500, |t| {
        let ok = rec(|r| {
            r.load_ends
                .iter()
                .any(|(k, _, u, s)| k == "Toolbar" && u == "chipper://ui/index.html" && *s == 200)
        })
        .unwrap_or(false);
        check(
            "toolbar_loaded_from_chipper_ui",
            ok,
            json!(rec(|r| r.load_ends.clone())),
        );
        let tabs = tab_json(t);
        let one_home = tabs.as_array().map(|a| a.len()) == Some(1)
            && tabs[0]["url"] == crate::internal_pages::HOME_URL;
        check("initial_single_home_tab", one_home, tabs.clone());
        set_var("first_id", tabs[0]["id"].clone());
        let assets_ok = rec(|r| {
            [
                "chipper://ui/index.html",
                "chipper://ui/js/app.js",
                "chipper://ui/css/app.css",
            ]
            .iter()
            .all(|u| r.scheme_requests.iter().any(|(x, s)| x == u && *s == 200))
        })
        .unwrap_or(false);
        check(
            "ui_assets_served_200",
            assets_ok,
            json!(rec(|r| r.scheme_requests.clone())),
        );
    });
    js_at(
        2600,
        "document.title='DOMTABS:'+document.querySelectorAll('#tabs .tab').length",
    );
    later(3000, || {
        let t = last_toolbar_title("DOMTABS:");
        check(
            "toolbar_dom_renders_tabs_changed",
            t.as_deref() == Some("DOMTABS:1"),
            json!(t),
        );
    });

    // 2. new_tab -> navigate (address-bar style input) -> back.
    let b = base.clone();
    at(3200, move |t| {
        let id = t.new_tab(&format!("{b}/page1.html"));
        set_var("a", json!(id));
    });
    let b = base.clone();
    at(5500, move |t| {
        let a = var_u32("a");
        let tab = find(t, a);
        check(
            "new_tab_loaded_and_active",
            tab["active"] == true && tab["title"] == "Page 1" && tab["loading"] == false,
            tab,
        );
        // Input without scheme, as typed in the address bar (resolve_input adds http://).
        let input = b.trim_start_matches("http://").to_string() + "/page2.html";
        t.navigate(a, &input);
    });
    at(8000, |t| {
        let a = var_u32("a");
        let tab = find(t, a);
        let ok = tab["title"] == "Page 2"
            && tab["url"]
                .as_str()
                .is_some_and(|u| u.ends_with("/page2.html"))
            && tab["canGoBack"] == true;
        check("navigate_resolves_input_and_tracks_state", ok, tab);
        t.go_back(a);
    });
    at(10000, |t| {
        let a = var_u32("a");
        let tab = find(t, a);
        check(
            "go_back",
            tab["title"] == "Page 1" && tab["canGoForward"] == true,
            tab,
        );
        t.activate(var_u32("first_id"));
    });
    at(10500, |t| {
        let first = var_u32("first_id");
        check(
            "activate",
            t.active_id() == Some(first),
            json!({"active": t.active_id(), "expected": first}),
        );
        set_var("count_before_bridge", json!(t.snapshot().len()));
    });

    // 3. The real bridge from the toolbar page: a valid op and an invalid one.
    let q = format!(
        "window.cefQuery({{request: JSON.stringify({{op:'tab.new',url:'{base}/noquery.html'}}),\
         onSuccess: r => document.title='Q1:ok:'+r, onFailure: (c,m) => document.title='Q1:fail:'+m}});"
    );
    let q: &'static str = Box::leak(q.into_boxed_str());
    js_at(11000, q);
    js_at(
        11500,
        "window.cefQuery({request:'{\"op\":\"tab.explode\"}',onSuccess:r=>document.title='Q2:ok:'+r,\
         onFailure:(c,m)=>document.title='Q2:fail:'+m});",
    );
    at(14000, |t| {
        let q1 = last_toolbar_title("Q1:");
        let q2 = last_toolbar_title("Q2:");
        let before = var_u32("count_before_bridge") as usize;
        let tabs = t.snapshot();
        check(
            "bridge_tab_new_from_toolbar",
            q1.as_deref() == Some("Q1:ok:ok") && tabs.len() == before + 1,
            json!({"q1": q1, "tabs": tabs.len(), "before": before}),
        );
        check(
            "bridge_rejects_unknown_op",
            q2.as_deref() == Some("Q2:fail:unknown op"),
            json!(q2),
        );
        // The page reports `typeof window.cefQuery` in its title.
        let b = tabs.iter().find(|x| x.url.ends_with("/noquery.html"));
        check(
            "web_page_has_no_cefQuery",
            b.is_some_and(|b| b.title == "cefQuery:undefined"),
            json!(b.map(|b| &b.title)),
        );
        if let Some(b) = b {
            set_var("b", json!(b.id));
            set_var("b_url", json!(b.url));
            // Task 5 ruling: a tab may never show a chipper:// page. Typed input is
            // refused by TabManager::navigate (notice + real URL restored).
            t.navigate(b.id, "chipper://ui/index.html");
        }
        set_var("count_before_ui_in_tab", json!(tabs.len()));
    });
    js_at(
        15000,
        "document.title='NOTICE:'+document.getElementById('notice').textContent",
    );
    at(15500, |t| {
        let b = var_u32("b");
        let tab = find(t, b);
        let notice = last_toolbar_title("NOTICE:");
        let before = var_u32("count_before_ui_in_tab") as usize;
        check(
            "typed_chipper_url_refused_in_tab",
            tab["url"] == var("b_url")
                && t.snapshot().len() == before
                && notice.as_deref()
                    == Some("NOTICE:Internal chipper:// pages cannot be opened in a tab."),
            json!({"tab": tab, "notice": notice}),
        );
        // Web-initiated navigation (location=) to the UI page: cancelled in
        // on_before_browse.
        js_in_tab(t, b, "location.href='chipper://ui/index.html';");
    });
    at(18000, |t| {
        let b = var_u32("b");
        let tab = find(t, b);
        let browser_id = t.browser(b).map(|x| x.identifier()).unwrap_or(-2);
        let (cancelled, loaded) = rec(|r| {
            (
                r.navigations.iter().any(|n| {
                    n.0 == browser_id && n.1 == "chipper://ui/index.html" && n.4 == "DenyInternal"
                }),
                r.load_ends
                    .iter()
                    .any(|(_, id, u, _)| *id == browser_id && u.starts_with("chipper:")),
            )
        })
        .unwrap_or((false, true));
        check(
            "web_initiated_chipper_navigation_cancelled",
            cancelled && !loaded && tab["url"] == var("b_url"),
            json!({"tab": tab, "on_before_browse_cancelled": cancelled, "chipper_load_end": loaded}),
        );
    });

    // 4. window.open (on load and on a real click) -> new tab, never a native window.
    let b2 = base.clone();
    at(21000, move |t| {
        let b = var_u32("b");
        set_var("count_before_popup", json!(t.snapshot().len()));
        t.activate(b);
        t.navigate(b, &format!("{b2}/popup.html"));
    });
    at(23500, |t| {
        let b = var_u32("b");
        if let Some(host) = t.browser(b).and_then(|x| x.host()) {
            let e = MouseEvent {
                x: 200,
                y: 200,
                modifiers: 0,
            };
            host.send_mouse_move_event(Some(&e), 0);
            crate::input::note(); // a synthetic click counts as a user input event
            host.send_mouse_click_event(Some(&e), MouseButtonType::LEFT, 0, 1);
            host.send_mouse_click_event(Some(&e), MouseButtonType::LEFT, 1, 1);
        }
    });
    at(26500, |t| {
        let before = var_u32("count_before_popup") as usize;
        let tabs = t.snapshot();
        let popups: Vec<_> = tabs
            .iter()
            .filter(|x| x.url.contains("page1.html?popup="))
            .collect();
        let alive = rec(|r| r.created.len() as i64 - r.closed.len() as i64).unwrap_or(-1);
        let expected_alive = 1 + t.all_views().len() as i64;
        check(
            "window_open_becomes_tab_not_window",
            !popups.is_empty()
                && tabs.len() == before + popups.len()
                && window::windows_created() == 1
                && alive == expected_alive,
            json!({
                "popup_tabs": popups.iter().map(|p| &p.url).collect::<Vec<_>>(),
                "tabs": tabs.len(), "before": before,
                "windows_created": window::windows_created(),
                "browsers_alive": alive, "expected_alive": expected_alive,
            }),
        );
    });

    popup_abuse(&base, 0);

    // 5. Focus trap (spike report section 2): open two tabs back to back, so the hidden
    // one finishes loading after the active one was shown; the active page must keep
    // the keyboard focus.
    let b3 = base.clone();
    at(35000, move |t| {
        let c = t.new_tab(&format!("{b3}/page1.html?focus=hidden"));
        let d = t.new_tab(&format!("{b3}/page2.html?focus=active"));
        set_var("c", json!(c));
        set_var("d", json!(d));
    });
    at(38000, |t| {
        for k in ["c", "d"] {
            js_in_tab(t, var_u32(k), "document.title='F:'+document.hasFocus()");
        }
    });
    at(39000, |t| {
        let (c, d) = (find(t, var_u32("c")), find(t, var_u32("d")));
        check(
            "active_tab_keeps_focus_when_hidden_tab_loads",
            d["active"] == true && d["title"] == "F:true" && c["title"] == "F:false",
            json!({"hidden": c, "active": d}),
        );
        let tabs = t.snapshot();
        set_var("max_id", json!(tabs.iter().map(|x| x.id).max()));
        // 6. Close every tab; closing the last one opens a home tab.
        for id in tabs.iter().map(|x| x.id) {
            t.close(id);
        }
    });
    at(42000, |t| {
        let tabs = t.snapshot();
        let max_id = var_u32("max_id");
        let alive = rec(|r| r.created.len() as i64 - r.closed.len() as i64).unwrap_or(-1);
        check(
            "close_last_tab_opens_home_tab",
            tabs.len() == 1
                && tabs[0].url == crate::internal_pages::HOME_URL
                && tabs[0].active
                && tabs[0].id > max_id,
            json!({"tabs": tabs}),
        );
        check(
            "closed_tab_browsers_destroyed",
            alive == 2 && t.all_views().len() == 1,
            json!({"browsers_alive": alive, "expected": 2}),
        );
    });
    js_at(
        42200,
        "document.title='DOMTABS:'+document.querySelectorAll('#tabs .tab').length",
    );
    let base_for_task5 = base.clone();
    later(42700, move || {
        let t = last_toolbar_title("DOMTABS:");
        check(
            "toolbar_dom_after_close_all",
            t.as_deref() == Some("DOMTABS:1"),
            json!(t),
        );
        task5::start(&base_for_task5);
    });
}

pub(crate) fn js_at(ms: i64, code: &'static str) {
    later(ms, move || js_in_toolbar(code));
}

pub(crate) fn report() {
    let out = rec(|r| {
        let all = r.checks.iter().all(|c| c["pass"] == true);
        json!({
            "all_pass": all,
            "passed": r.checks.iter().filter(|c| c["pass"] == true).count(),
            "total": r.checks.len(),
            "checks": r.checks,
            "toolbar_titles": r.toolbar_titles,
            "popup_requests": r.popups.len(),
        })
    });
    if let Some(out) = out {
        println!("SELFTEST_REPORT {out}");
    }
}
