//! Final-review part of the debug selftest, run after Task 7 (`CHIPPER_SELFTEST_ONLY=final`
//! runs it alone). Needs the bench pages `popunder.html`, `short.html`, `short-meta.html`
//! (a popup that hops through a "shortener" page which redirects to a listed host, by
//! script or by `<meta refresh>`) and `fs.html`, plus the bench server and host rules (see
//! `task5`). Covers: pop-under closing (A), Cmd+W (B), the fullscreen notice (C), the
//! ad-engine rebuild (E) and the data directory mode (F). Ends the run.

use super::task6::{NS_COMMAND, Seq, VIDEO, activate_app, click, key, keys_seen, ns_key, shot};
use super::{check, find, log, rec, report, set_var, var, var_u32};
use crate::fullscreen_plan::vk;
use crate::tabs::TabManager;
use crate::window;
use cef::*;
use objc2::msg_send;
use objc2::rc::Retained;
use objc2::runtime::{AnyObject, Sel};
use serde_json::{Value, json};
use std::sync::Mutex;

/// (notice shown?, overlay created?) per `on_fs_notice` call: `(true, ok)` / `(false, false)`.
static NOTICES: Mutex<Vec<(bool, bool)>> = Mutex::new(Vec::new());

pub fn on_fs_notice(on: bool, shown: bool) {
    log(format!("fullscreen notice on={on} shown={shown}"));
    if let Ok(mut v) = NOTICES.lock() {
        v.push((on, shown));
    }
}

fn notices() -> Vec<(bool, bool)> {
    NOTICES.lock().map(|v| v.clone()).unwrap_or_default()
}

fn ids(t: &TabManager) -> Vec<u32> {
    t.snapshot().iter().map(|x| x.id).collect()
}

/// The id of the tab whose URL contains `needle`.
fn tab_with(t: &TabManager, needle: &str) -> Option<u32> {
    t.snapshot()
        .iter()
        .find(|x| x.url.contains(needle))
        .map(|x| x.id)
}

/// A navigation to `needle` that the policy cancelled, in a browser that did load a page
/// from `loaded_needle` first.
fn cancelled_after_load(needle: &str, loaded_needle: &str) -> Value {
    rec(|r| {
        let nav = r
            .navigations
            .iter()
            .find(|n| n.2 && n.1.contains(needle) && n.4 == "DenyListed");
        let loaded = nav.is_some_and(|n| {
            r.load_ends
                .iter()
                .any(|(_, b, u, s)| *b == n.0 && u.contains(loaded_needle) && *s == 200)
        });
        json!({"cancelled": nav.is_some(), "page_had_loaded": loaded})
    })
    .unwrap_or(Value::Null)
}

/// File and App menu items as (title, key equivalent, action) for every item with an
/// action or a key equivalent, depth first.
fn menu_items() -> Vec<(String, String, String)> {
    fn walk(menu: &AnyObject, out: &mut Vec<(String, String, String)>) {
        let arr: Retained<AnyObject> = unsafe { msg_send![menu, itemArray] };
        let n: usize = unsafe { msg_send![&*arr, count] };
        for i in 0..n {
            let item: Retained<AnyObject> = unsafe { msg_send![&*arr, objectAtIndex: i] };
            let title: Retained<objc2_foundation::NSString> = unsafe { msg_send![&*item, title] };
            let keq: Retained<objc2_foundation::NSString> =
                unsafe { msg_send![&*item, keyEquivalent] };
            let action: Option<Sel> = unsafe { msg_send![&*item, action] };
            out.push((
                title.to_string(),
                keq.to_string(),
                action
                    .map(|s| s.name().to_string_lossy().into_owned())
                    .unwrap_or_default(),
            ));
            let sub: Option<Retained<AnyObject>> = unsafe { msg_send![&*item, submenu] };
            if let Some(sub) = sub {
                walk(&sub, out);
            }
        }
    }
    let mut out = Vec::new();
    if let Some(mtm) = objc2::MainThreadMarker::new() {
        let app = objc2_app_kit::NSApp(mtm);
        let menu: Option<Retained<AnyObject>> = unsafe { msg_send![&*app, mainMenu] };
        if let Some(m) = menu {
            walk(&m, &mut out);
        }
    }
    out
}

/// `[NSApp sendAction:@selector(closeTab:) to:nil from:nil]`, what the menu item does.
fn menu_close_tab() -> bool {
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        return false;
    };
    let app = objc2_app_kit::NSApp(mtm);
    unsafe {
        msg_send![&*app, sendAction: objc2::sel!(closeTab:), to: std::ptr::null::<AnyObject>(), from: std::ptr::null::<AnyObject>()]
    }
}

const KVK_W: u16 = 0x0D;
const CMD_W: i32 = vk::W;

pub fn start(base: &str) {
    log("final-fix scenario start");
    let base = base.to_string();
    let mut s = Seq(0);
    // `CHIPPER_SELFTEST_FF=c` (letters of the parts to run) runs only those parts.
    let only = std::env::var("CHIPPER_SELFTEST_FF").ok();
    let want = |p: &str| only.as_deref().is_none_or(|o| o.contains(p));

    s.then(0, |t| activate_app(t));
    if want("f") {
        // ------------------------------------------------------------ F: data directory mode
        s.then(0, |t| {
            activate_app(t);
            let dir = std::env::var_os("CHIPPER_PROFILE_DIR").map(std::path::PathBuf::from);
            let modes: Vec<(String, Option<u32>)> = dir
                .iter()
                .flat_map(|d| [d.clone(), d.join("Profile")])
                .map(|p| {
                    use std::os::unix::fs::PermissionsExt;
                    let m = std::fs::metadata(&p)
                        .ok()
                        .map(|m| m.permissions().mode() & 0o777);
                    (p.display().to_string(), m)
                })
                .collect();
            check(
                "f_data_and_profile_dirs_are_0700",
                !modes.is_empty() && modes.iter().all(|(_, m)| *m == Some(0o700)),
                json!(modes),
            );
        });
    }
    if want("e") {
        // ------------------------------------------------------------ E: ad engine rebuild
        s.then(300, |_| {
            let shared = crate::adblock_runtime::shared();
            let before = shared.current();
            let discarded = before.as_ref().is_some_and(|e| shared.discard(e));
            let gone = shared.current().is_none();
            crate::adblock_runtime::rebuild_in_background();
            set_var(
                "e_state",
                json!({"had_engine": before.is_some(), "discarded": discarded, "gone": gone}),
            );
        });
        s.then(1500, |_| {
        let e = crate::adblock_runtime::current();
        let blocks = e.as_ref().is_some_and(|e| {
            e.check(
                "https://www.google-analytics.com/analytics.js",
                "https://news.example/",
                "script",
            )
        });
        check(
            "e_engine_rebuilt_at_once_after_a_discard",
            var("e_state")["discarded"] == true && var("e_state")["gone"] == true && blocks,
            json!({"state": var("e_state"), "engine_back": e.is_some(), "blocks_known_tracker": blocks}),
        );
    });
    }
    if want("a") {
        // ------------------------------------------------------------ A: pop-under
        let b = base.clone();
        s.then(300, move |t| {
            // A control tab, so that the popup's closing can be told from "focus stays".
            set_var(
                "a_other",
                json!(t.new_tab(&format!("{b}/page2.html?other=1"))),
            );
            set_var("a_opener", json!(t.new_tab(&format!("{b}/popunder.html"))));
        });
        s.then(2500, |t| {
            set_var("a_count", json!(t.snapshot().len()));
            click(t, var_u32("a_opener"), 200, 45);
        });
        s.then(500, |t| {
            let p = tab_with(t, "short.html?d=600");
            check(
                "a_popup_opens_in_the_background",
                p.is_some() && t.active_id() == Some(var_u32("a_opener")),
                json!({"popup": p, "active": t.active_id()}),
            );
        });
        s.then(3000, |t| {
            let opener = var_u32("a_opener");
            let info = cancelled_after_load("/leak/pop-under-600", "short.html?d=600");
            check(
                "a_popup_hopping_through_a_loaded_page_to_a_listed_host_is_closed",
                info["cancelled"] == true
                    && info["page_had_loaded"] == true
                    && tab_with(t, "short.html?d=600").is_none()
                    && t.snapshot().len() as u64 == var_u32("a_count") as u64
                    && t.active_id() == Some(opener),
                json!({"info": info, "tabs": t.snapshot().len(), "before": var("a_count"),
                   "active": t.active_id(), "opener": opener}),
            );
            // Variant: `<meta http-equiv=refresh>`.
            click(t, opener, 200, 225);
        });
        s.then(4500, |t| {
            let opener = var_u32("a_opener");
            let info = cancelled_after_load("/leak/pop-under-meta", "short-meta.html");
            check(
                "a_meta_refresh_pop_under_is_closed_too",
                info["cancelled"] == true
                    && info["page_had_loaded"] == true
                    && tab_with(t, "short-meta.html").is_none()
                    && t.snapshot().len() as u64 == var_u32("a_count") as u64
                    && t.active_id() == Some(opener),
                json!({"info": info, "tabs": t.snapshot().len(), "active": t.active_id()}),
            );
            // Control: the user navigates the popup tab themselves, then the page redirects
            // to a listed host: the tab stays (notice only).
            click(t, opener, 200, 135);
        });
        s.then(1200, |t| {
            let p = tab_with(t, "short.html?d=2500");
            set_var("a_user_tab", json!(p));
            if let Some(p) = p {
                // Address-bar entry on the popup tab (same host as the bench pages).
                let url = find(t, p)["url"]
                    .as_str()
                    .unwrap_or_default()
                    .replace("d=2500", "d=400");
                t.navigate(p, &url);
            }
        });
        s.then(3500, |t| {
            let p = var_u32("a_user_tab");
            let tab = find(t, p);
            let info = cancelled_after_load("/leak/pop-under-400", "short.html?d=400");
            check(
                "a_popup_the_user_navigated_is_kept_on_a_blocked_redirect",
                p != 0
                    && info["cancelled"] == true
                    && tab["url"]
                        .as_str()
                        .is_some_and(|u| u.contains("short.html?d=400"))
                    && t.snapshot().len() as u64 == var_u32("a_count") as u64 + 1,
                json!({"tab": tab, "info": info, "tabs": t.snapshot().len()}),
            );
            t.close(p);
            // A background popup: the user switched to another tab while it hopped.
            click(t, var_u32("a_opener"), 200, 135);
        });
        s.then(900, |t| {
            let other = var_u32("a_other");
            t.activate(other);
        });
        s.then(3500, |t| {
            let other = var_u32("a_other");
            check(
                "a_closing_a_background_popup_keeps_the_active_tab",
                tab_with(t, "short.html?d=2500").is_none()
                    && t.active_id() == Some(other)
                    && t.snapshot().len() as u64 == var_u32("a_count") as u64,
                json!({"active": t.active_id(), "expected": other, "tabs": t.snapshot().len()}),
            );
        });
    }
    if want("b") {
        // ------------------------------------------------------------ B: Cmd+W
        let b = base.clone();
        s.then(500, move |t| {
            let items = menu_items();
            let close: Vec<_> = items.iter().filter(|(_, k, _)| k == "w").collect();
            let perform_close = items.iter().any(|(_, _, a)| a == "performClose:");
            check(
                "b_menu_close_item_is_close_tab_never_perform_close",
                close.len() == 1
                    && close[0].0 == "Close Tab"
                    && close[0].2 == "closeTab:"
                    && !perform_close,
                json!({"items_with_w": close, "any_performClose": perform_close}),
            );
            for i in 0..3 {
                t.new_tab(&format!("{b}/page1.html?cmdw={i}"));
            }
            activate_app(t);
            set_var("b_ids", json!(ids(t)));
        });
        s.then(2500, |t| {
            // The page has the keyboard focus.
            let before = t.snapshot().len();
            let active = t.active_id();
            set_var("b_n", json!(before));
            set_var("b_active", json!(active));
            mark_keys();
            ns_key(t, KVK_W, "w", "w", NS_COMMAND);
        });
        s.then(1200, |t| {
            let n = var_u32("b_n") as usize;
            let active = var("b_active").as_u64().map(|a| a as u32);
            let k = keys_seen(CMD_W);
            check(
                "b_cmd_w_closes_the_active_tab_once_and_not_the_window",
                t.snapshot().len() == n - 1
                    && active.is_some_and(|a| find(t, a).is_null())
                    && window::windows_created() == 1
                    && t.window().is_valid() == 1
                    && k.iter().any(|x| x[0] == "Tab" && x[4] == "Some(CloseTab)")
                    && k.len() == 1,
                json!({"tabs": t.snapshot().len(), "before": n, "keys": k}),
            );
            // Now with the toolbar holding the keyboard focus.
            t.toolbar().request_focus();
            if let Some(h) = t.toolbar().browser().and_then(|b| b.host()) {
                h.set_focus(1);
            }
            set_var("b_n", json!(t.snapshot().len()));
            set_var("b_active", json!(t.active_id()));
        });
        s.then(500, |t| {
            ns_key(t, KVK_W, "w", "w", NS_COMMAND);
        });
        s.then(1200, |t| {
            let n = var_u32("b_n") as usize;
            let active = var("b_active").as_u64().map(|a| a as u32);
            let k = keys_seen(CMD_W);
            check(
                "b_cmd_w_works_with_the_toolbar_focused",
                t.snapshot().len() == n - 1
                    && active.is_some_and(|a| find(t, a).is_null())
                    && k.iter()
                        .any(|x| x[0] == "Toolbar" && x[4] == "Some(CloseTab)")
                    && window::windows_created() == 1,
                json!({"tabs": t.snapshot().len(), "before": n, "keys": k}),
            );
            set_var("b_n", json!(t.snapshot().len()));
            set_var("b_active", json!(t.active_id()));
            // The menu's own path (what a click on File > Close Tab does).
            let sent = menu_close_tab();
            set_var("b_sent", json!(sent));
        });
        s.then(800, |t| {
            let n = var_u32("b_n") as usize;
            let active = var("b_active").as_u64().map(|a| a as u32);
            check(
                "b_menu_close_tab_action_closes_the_active_tab",
                var("b_sent") == true
                    && t.snapshot().len() == n - 1
                    && active.is_some_and(|a| find(t, a).is_null()),
                json!({"sent": var("b_sent"), "tabs": t.snapshot().len(), "before": n}),
            );
            // Down to the last tab.
            let all = ids(t);
            for id in all.iter().skip(1) {
                t.close(*id);
            }
        });
        s.then(1200, |t| {
            let before = ids(t);
            set_var("b_last", json!(before));
            set_var("b_max", json!(before.iter().max()));
            ns_key(t, KVK_W, "w", "w", NS_COMMAND);
        });
        s.then(1500, |t| {
            let now = t.snapshot();
            check(
                "b_cmd_w_on_the_last_tab_opens_a_home_tab_and_keeps_the_app",
                now.len() == 1
                    && now[0].url == crate::internal_pages::HOME_URL
                    && now[0].active
                    && now[0].id > var_u32("b_max")
                    && window::windows_created() == 1
                    && t.window().is_valid() == 1,
                json!({"before": var("b_last"), "after": now}),
            );
        });
    }
    if want("c") {
        // ------------------------------------------------------------ C: fullscreen notice
        let b = base.clone();
        s.then(500, move |t| {
            set_var("c_tab", json!(t.new_tab(&format!("{b}/fs.html"))));
            set_var("c_other", json!(t.new_tab("about:blank")));
            t.activate(var_u32("c_tab"));
        });
        s.then(3500, |t| {
            let c = var_u32("c_tab");
            shot(t, "fsn-0-normal");
            click(t, c, VIDEO.0, VIDEO.1);
        });
        s.then(800, |t| {
            let c = var_u32("c_tab");
            let n = notices();
            check(
                "c_notice_shown_when_a_page_goes_fullscreen",
                t.fullscreen().is_html_fullscreen(c)
                    && t.toolbar().is_visible() == 0
                    && t.fs_notice_visible()
                    && n.last() == Some(&(true, true)),
                json!({"notices": n, "toolbar_visible": t.toolbar().is_visible()}),
            );
            shot(t, "fsn-1-notice");
            super::task6::shot_all(t, "fsn-1-notice-windows");
        });
        s.then(3400, |t| {
            let c = var_u32("c_tab");
            check(
                "c_notice_removed_after_3s_page_stays_fullscreen",
                t.fullscreen().is_html_fullscreen(c)
                    && !t.fs_notice_visible()
                    && t.toolbar().is_visible() == 0,
                json!({"notices": notices()}),
            );
            shot(t, "fsn-2-after-timeout");
            key(t, vk::ESCAPE, 0);
        });
        s.then(1200, |t| {
            let c = var_u32("c_tab");
            check(
                "c_escape_leaves_fullscreen_toolbar_back",
                !t.fullscreen().is_html_fullscreen(c)
                    && t.toolbar().is_visible() == 1
                    && !t.fs_notice_visible(),
                json!({"notices": notices()}),
            );
            // Re-enter: the notice is shown again; leave before its timeout.
            click(t, var_u32("c_tab"), VIDEO.0, VIDEO.1);
        });
        s.then(900, |t| {
            let up = t.fs_notice_visible();
            set_var("c_reshown", json!(up));
            key(t, vk::ESCAPE, 0);
        });
        s.then(1000, |t| {
            check(
                "c_notice_shown_again_on_re_enter_and_hidden_at_once_on_exit",
                var("c_reshown") == true && !t.fs_notice_visible() && t.toolbar().is_visible() == 1,
                json!({"reshown": var("c_reshown"), "notices": notices()}),
            );
        });
        s.then(3500, |t| {
            // The first show's timer fired in the meantime: it must not have touched anything.
            check(
                "c_stale_timeout_does_nothing",
                !t.fs_notice_visible() && t.toolbar().is_visible() == 1,
                json!({"notices": notices()}),
            );
            // Switching tab while in fullscreen removes the notice with the toolbar's return.
            click(t, var_u32("c_tab"), VIDEO.0, VIDEO.1);
        });
        s.then(900, |t| {
            let up = t.fs_notice_visible();
            set_var("c_up2", json!(up));
            t.activate(var_u32("c_other"));
        });
        s.then(1200, |t| {
            check(
                "c_notice_removed_when_the_tab_changes",
                var("c_up2") == true && !t.fs_notice_visible() && t.toolbar().is_visible() == 1,
                json!({"notices": notices()}),
            );
            let ups = notices().iter().filter(|n| n.0).count();
            let downs = notices().iter().filter(|n| !n.0).count();
            check(
                "c_every_notice_shown_was_removed",
                ups == downs && ups >= 3,
                json!({"shown": ups, "removed": downs}),
            );
        });
    }
    let base_tb = base.to_string();
    s.then(500, move |_| {
        if std::env::var("CHIPPER_SELFTEST_ONLY").as_deref() == Ok("final") {
            report();
            window::request_quit();
        } else {
            // The unified title bar part runs last and ends the run.
            super::titlebar::start(&base_tb);
        }
    });
}

/// Starts the Cmd+W key log from a clean slate (keys of the earlier parts are ignored).
fn mark_keys() {
    super::task6::clear_keys();
}
