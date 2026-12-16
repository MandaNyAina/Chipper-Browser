//! Task 5 part of the debug selftest: network blocking, popups, `shiper://` in tabs,
//! permissions, live blocklist changes. Driven against the bench server (scratchpad,
//! not committed) at the `SHIPER_SELFTEST` base URL, with
//! `SHIPER_SELFTEST_HOST_RULES="MAP *.test.example 127.0.0.1, MAP *.doubleclick.net 127.0.0.1"`
//! and a profile whose `blocklist.txt` lists `ads.test.example` and
//! `paths.test.example/blocked`. The server-side assertion (zero requests reached for
//! listed URLs) is made by the bench runner from the server log.

use super::{at, check, find, js_at, last_toolbar_title, rec, report, set_var, var, var_u32};
use crate::tabs::TabManager;
use crate::window::{self, later};
use cef::*;
use serde_json::{Value, json};

fn port(base: &str) -> String {
    url::Url::parse(base)
        .ok()
        .and_then(|u| u.port_or_known_default())
        .map(|p| p.to_string())
        .unwrap_or_else(|| "80".into())
}

fn click(t: &TabManager, id: u32, x: i32, y: i32, modifiers: u32) {
    if let Some(host) = t.browser(id).and_then(|b| b.host()) {
        let e = MouseEvent { x, y, modifiers };
        host.send_mouse_move_event(Some(&e), 0);
        host.send_mouse_click_event(Some(&e), MouseButtonType::LEFT, 0, 1);
        host.send_mouse_click_event(Some(&e), MouseButtonType::LEFT, 1, 1);
    }
}

fn bid(t: &TabManager, id: u32) -> i32 {
    t.browser(id).map(|b| b.identifier()).unwrap_or(-2)
}

fn title_json(tab: &Value, prefix: &str) -> Value {
    tab["title"]
        .as_str()
        .and_then(|s| s.strip_prefix(prefix))
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or(Value::Null)
}

fn blocked_resources(pred: impl Fn(&str) -> bool) -> Vec<Value> {
    rec(|r| {
        r.resources
            .iter()
            .filter(|x| x.3 && pred(&x.0))
            .map(|x| json!({"url": x.0, "source": x.1, "type": x.2}))
            .collect()
    })
    .unwrap_or_default()
}

fn notice_probe(ms: i64) {
    js_at(
        ms,
        "document.title='NOTICE:'+document.getElementById('notice').textContent",
    );
}

pub fn start(base: &str) {
    let p = port(base);
    let site = format!("http://site.test.example:{p}");
    let base = base.to_string();
    super::log("task5 scenario start");

    // A. Startup state: PAC set before the first load, ad engine (seed) loaded.
    let s1 = site.clone();
    at(0, move |t| {
        let pac = rec(|r| r.pac.clone()).unwrap_or_default();
        let first = pac.first().cloned();
        check(
            "pac_applied_at_startup",
            first
                .as_ref()
                .is_some_and(|(h, ok)| *ok && h == &["ads.test.example"]),
            json!({"pac_calls": pac}),
        );
        let engine = crate::adblock_runtime::current();
        check(
            "ad_engine_loaded_seed_offline",
            engine.is_some(),
            json!({"loaded": engine.is_some(), "fetch_disabled": std::env::var("SHIPER_NO_ADLIST_FETCH").ok()}),
        );
        set_var("bench", json!(t.new_tab(&format!("{s1}/bench.html"))));
    });

    // B. Bench page: every request kind to the listed host, path pattern, redirects,
    // seed list, controls. The page reports in its title after 3 s.
    at(5000, |t| {
        let tab = find(t, var_u32("bench"));
        let r = title_json(&tab, "BENCH:");
        let blocked = |k: &str| r[k].as_str().is_some_and(|v| v != "LOADED" && v != "OPEN");
        let listed: Vec<&str> = vec![
            "fetch",
            "img",
            "script",
            "ws",
            "wss_sub",
            "worker_fetch",
            "worker_ws",
        ];
        check(
            "listed_host_all_request_kinds_fail_in_page",
            r.is_object() && listed.iter().all(|k| blocked(k)),
            r.clone(),
        );
        let handler = blocked_resources(|u| u.contains("ads.test.example"));
        let kinds: Vec<&str> = handler.iter().filter_map(|x| x["type"].as_str()).collect();
        // The iframe is a sub-frame navigation: on_before_browse cancels it before any
        // resource request exists.
        let iframe = rec(|r| {
            r.navigations
                .iter()
                .any(|n| n.1.ends_with("/leak/iframe.html") && !n.2 && n.4 == "DenyListed")
        })
        .unwrap_or(false);
        check(
            "listed_host_http_cancelled_by_handlers",
            ["xhr", "image", "script"].iter().all(|k| kinds.contains(k))
                && handler.iter().any(|x| {
                    x["url"]
                        .as_str()
                        .is_some_and(|u| u.ends_with("/leak/worker-fetch"))
                })
                && iframe,
            json!({"resource_handler": handler, "iframe_cancelled_in_on_before_browse": iframe}),
        );
        check(
            "path_pattern_blocked_also_after_redirect",
            blocked("path")
                && blocked("redirect_to_path")
                && blocked("redirect_to_host")
                && r["path_control"] == "LOADED",
            json!({"path": r["path"], "redirect_to_path": r["redirect_to_path"],
                   "redirect_to_host": r["redirect_to_host"], "path_control": r["path_control"],
                   "handler": blocked_resources(|u| u.contains("paths.test.example"))}),
        );
        let seed = blocked_resources(|u| u.contains("doubleclick.net"));
        check(
            "seed_list_blocks_third_party_script_and_image",
            blocked("seed_script")
                && blocked("seed_img")
                && seed.iter().any(|x| x["type"] == "script")
                && seed.iter().any(|x| x["type"] == "image")
                && seed.iter().all(|x| {
                    x["source"]
                        .as_str()
                        .is_some_and(|s| s.starts_with("http://site.test.example"))
                }),
            json!(seed),
        );
        check(
            "unlisted_controls_load",
            r["control_fetch"] == "LOADED"
                && r["control_img"] == "LOADED"
                && r["control_ws"] == "OPEN",
            json!({"fetch": r["control_fetch"], "img": r["control_img"], "ws": r["control_ws"]}),
        );
    });

    // C. Popups from a real click: listed targets open nothing, unlisted opens a tab,
    // a popup whose first navigation redirects to a listed URL is closed.
    let s2 = site.clone();
    at(5500, move |t| {
        set_var("pp", json!(t.new_tab(&format!("{s2}/popups.html"))));
    });
    at(8000, |t| {
        let pp = var_u32("pp");
        set_var("pp_bid", json!(bid(t, pp)));
        set_var("tabs_before_popups", json!(t.snapshot().len()));
        set_var(
            "closed_before_popups",
            json!(rec(|r| r.closed.len()).unwrap_or(0)),
        );
        for y in [45, 135, 225, 315] {
            click(t, pp, 300, y, 0);
        }
    });
    at(11500, |t| {
        let src = var("pp_bid").as_i64().unwrap_or(-2) as i32;
        let tabs = t.snapshot();
        let verdicts: Vec<Value> = rec(|r| {
            r.popups
                .iter()
                .filter(|p| p.0 == src)
                .map(|p| json!([p.2, p.3]))
                .collect()
        })
        .unwrap_or_default();
        let unlisted: Vec<_> = tabs
            .iter()
            .filter(|x| x.url.contains("unlisted=1"))
            .collect();
        let listed_tabs = tabs
            .iter()
            .filter(|x| x.url.contains("ads.test.example"))
            .count();
        let redirect_cancel = rec(|r| {
            r.navigations
                .iter()
                .find(|n| n.1.contains("/leak/popup-redirect") && n.3 && n.4 == "DenyListed")
                .map(|n| n.0)
        })
        .flatten();
        let redirect_tab_closed =
            redirect_cancel.is_some_and(|b| rec(|r| r.closed.contains(&b)).unwrap_or(false));
        let denied_targets = verdicts
            .iter()
            .filter(|v| {
                v[1] == "DenyTarget"
                    && v[0]
                        .as_str()
                        .is_some_and(|u| u.contains("ads.test.example"))
            })
            .count();
        check(
            "popups_to_listed_host_open_nothing",
            denied_targets == 2 && listed_tabs == 0,
            json!({"verdicts": verdicts, "listed_tabs": listed_tabs}),
        );
        check(
            "popup_to_unlisted_host_opens_tab",
            unlisted.len() == 1,
            json!(unlisted.iter().map(|x| &x.url).collect::<Vec<_>>()),
        );
        check(
            "popup_tab_redirected_to_listed_host_closed",
            redirect_tab_closed && tabs.len() == var_u32("tabs_before_popups") as usize + 1,
            json!({"cancelled_in_browser": redirect_cancel, "closed": redirect_tab_closed,
                   "tabs": tabs.len(), "before": var("tabs_before_popups")}),
        );
        if let Some(u) = unlisted.first() {
            set_var("unlisted_tab", json!(u.id));
        }
        // Back to the popups tab; a link to shiper://ui (same tab).
        let pp = var_u32("pp");
        t.activate(pp);
        set_var("pp_url", find(t, pp)["url"].clone());
    });
    at(12500, |t| click(t, var_u32("pp"), 300, 405, 0));
    at(14500, |t| {
        let pp = var_u32("pp");
        let tab = find(t, pp);
        let b = bid(t, pp);
        let cancelled = rec(|r| {
            r.navigations
                .iter()
                .any(|n| n.0 == b && n.1 == "shiper://ui/index.html" && n.4 == "DenyInternal")
        })
        .unwrap_or(false);
        check(
            "link_to_shiper_ui_cancelled_in_tab",
            tab["url"] == var("pp_url"),
            json!({"tab_url": tab["url"], "reached_on_before_browse": cancelled}),
        );
        set_var("tabs_before_cmd", json!(t.snapshot().len()));
        // Cmd+click: unlisted (new tab expected), then listed (nothing).
        click(t, pp, 300, 495, 128); // EVENTFLAG_COMMAND_DOWN
        click(t, pp, 300, 585, 128);
    });
    at(17500, |t| {
        let pp = var_u32("pp");
        let tabs = t.snapshot();
        let cmd: Vec<_> = tabs
            .iter()
            .filter(|x| x.url.contains("cmdclick=1"))
            .collect();
        let listed = tabs
            .iter()
            .filter(|x| x.url.contains("ads.test.example"))
            .count();
        check(
            "cmd_click_opens_unlisted_tab_not_listed",
            cmd.len() == 1 && listed == 0 && find(t, pp)["url"] == var("pp_url"),
            json!({"cmd_tabs": cmd.iter().map(|x| &x.url).collect::<Vec<_>>(), "listed_tabs": listed,
                   "source_url": find(t, pp)["url"], "tabs": tabs.len(), "before": var("tabs_before_cmd")}),
        );
        // D. Typed address on the user's list: not loaded, notice, URL restored.
        t.activate(pp);
        let p2 = var("port").as_str().unwrap_or("80").to_string();
        t.navigate(pp, &format!("ads.test.example:{p2}/leak/typed"));
    });
    notice_probe(18500);
    at(19000, |t| {
        let pp = var_u32("pp");
        let tab = find(t, pp);
        let notice = last_toolbar_title("NOTICE:");
        check(
            "typed_listed_address_blocked_notice_url_restored",
            tab["url"] == var("pp_url")
                && notice.as_deref()
                    == Some("NOTICE:Blocked: ads.test.example is in your blocklist."),
            json!({"tab_url": tab["url"], "notice": notice}),
        );
        // A main-frame server redirect to a listed host, in a tab that already loaded.
        let p2 = var("port").as_str().unwrap_or("80").to_string();
        t.navigate(
            pp,
            &format!("http://site.test.example:{p2}/redir?to=http%3A%2F%2Fads.test.example%3A{p2}%2Fleak%2Fnav-redirect"),
        );
    });
    at(21500, |t| {
        let pp = var_u32("pp");
        let tab = find(t, pp);
        let b = bid(t, pp);
        let cancelled = rec(|r| {
            r.navigations.iter().any(|n| {
                n.0 == b && n.1.contains("/leak/nav-redirect") && n.3 && n.4 == "DenyListed"
            })
        })
        .unwrap_or(false);
        check(
            "main_frame_redirect_to_listed_cancelled_tab_kept",
            cancelled && tab["url"] == var("pp_url") && t.contains(pp),
            json!({"tab": tab, "cancelled_redirect": cancelled}),
        );
        // E. First-party navigation to a seed-listed host that is not in the custom list.
        let p2 = var("port").as_str().unwrap_or("80").to_string();
        t.navigate(
            pp,
            &format!("http://ad.doubleclick.net:{p2}/firstparty.html"),
        );
    });
    at(24500, |t| {
        let tab = find(t, var_u32("pp"));
        check(
            "first_party_navigation_to_seed_listed_host_loads",
            tab["title"] == "FIRSTPARTY"
                && tab["url"]
                    .as_str()
                    .is_some_and(|u| u.contains("ad.doubleclick.net")),
            tab,
        );
        // F. Permissions (secure context: http://127.0.0.1).
        let b = var("base").as_str().unwrap_or_default().to_string();
        set_var("perm", json!(t.new_tab(&format!("{b}/perm.html"))));
    });
    at(27000, |t| click(t, var_u32("perm"), 300, 300, 0));
    at(34500, |t| {
        let tab = find(t, var_u32("perm"));
        let r = title_json(&tab, "PERM:");
        let perms = rec(|r| r.permissions.clone()).unwrap_or_default();
        let any_allowed = perms.iter().any(|p| p.4);
        let prompt_masks: Vec<u32> = perms
            .iter()
            .filter(|p| p.0 == "prompt")
            .map(|p| p.3)
            .collect();
        let denied = |k: &str| {
            r[k].as_str()
                .is_some_and(|v| v != "GRANTED" && v != "granted" && v != "timeout")
        };
        check(
            "permissions_denied_geolocation_notifications_clipboard_camera",
            denied("geolocation")
                && r["notification"] == "denied"
                && denied("clipboard_read")
                && denied("camera")
                && !any_allowed,
            json!({"page": r, "handler_calls": perms, "prompt_masks": prompt_masks}),
        );
        // G. Live blocklist change (Task 7 path): add the unlisted host.
        crate::blocklist_service::service()
            .edit(|l| l.add("other.test.example"))
            .map_err(|e| super::log(format!("edit failed: {e}")))
            .ok();
        set_var(
            "pac_calls_after_add",
            json!(rec(|r| r.pac.len()).unwrap_or(0)),
        );
    });
    at(36000, |t| {
        let pac = rec(|r| r.pac.clone()).unwrap_or_default();
        let last = pac.last().cloned();
        let unlisted_tab = var_u32("unlisted_tab");
        let gone = !t.contains(unlisted_tab);
        check(
            "blocklist_change_reapplies_pac_and_closes_listed_tabs",
            last.as_ref()
                .is_some_and(|(h, ok)| *ok && h.contains(&"other.test.example".to_string()))
                && gone
                && t.snapshot()
                    .iter()
                    .all(|x| !x.url.contains("other.test.example")),
            json!({"last_pac": last, "unlisted_tab_closed": gone, "tabs": t.snapshot()}),
        );
        crate::blocklist_service::service()
            .edit(|l| l.remove("other.test.example"))
            .map_err(|e| super::log(format!("edit failed: {e}")))
            .ok();
    });
    // H. The toolbar (shiper://ui, no blocking handler) still works.
    js_at(
        36500,
        "document.title='DOMTABS:'+document.querySelectorAll('#tabs .tab').length",
    );
    at(37500, |t| {
        let dom = last_toolbar_title("DOMTABS:");
        let toolbar_ok = rec(|r| {
            r.load_ends
                .iter()
                .any(|(k, _, u, s)| k == "Toolbar" && u == "shiper://ui/index.html" && *s == 200)
        })
        .unwrap_or(false);
        check(
            "toolbar_still_loaded_and_rendering",
            toolbar_ok && dom == Some(format!("DOMTABS:{}", t.snapshot().len())),
            json!({"dom": dom, "tabs": t.snapshot().len()}),
        );
    });
    later(38000, || {
        report();
        window::request_quit();
    });
    set_var("port", json!(p));
    set_var("base", json!(base));
}
