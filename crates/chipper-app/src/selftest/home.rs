//! Home page part of the debug selftest (`chipper://home`, the new-tab page): who gets the
//! page and its bridge, the `home.go` op matrix, Search / Ask landing on the right URL
//! (asserted on the navigation the request handler saw; the engine and claude.ai hosts are
//! mapped to the local machine by the bench's host rules, so nothing leaves it), the
//! blocklist applying to the target, the toolbar's address field and favicon on the page,
//! the typography weights actually rendered, and screenshots in light and dark. Needs the
//! bench pages `t.html` and `/redir`, and `CHIPPER_SELFTEST_HOST_RULES` mapping
//! `duckduckgo.com` and `claude.ai` to 127.0.0.1. Ends the run (report + quit).

use super::task6::{Seq, activate_app, click, shot};
use super::task7::{
    bridge_sender_of, emulate_all, js_str, open_menu, page, query, refused, tab_count, theme,
    titled,
};
use super::{check, find, js_in_tab, js_in_toolbar, last_toolbar_title, log, rec, report};
use super::{set_var, var, var_u32};
use crate::blocklist_service::service;
use crate::bridge::Sender;
use crate::internal_pages::{HOME_URL, Page, auth};
use crate::tabs::TabManager;
use crate::window;
use cef::{ImplBrowser, ImplView};
use serde_json::{Value, json};

pub fn on_home_registered(browser: i32) {
    log(format!("home tab registered: b{browser}"));
}

// ------------------------------------------------------------------ helpers

fn navs_since(n: usize) -> Vec<(i32, String, bool, bool, String)> {
    rec(|r| {
        r.navigations
            .get(n..)
            .map(<[_]>::to_vec)
            .unwrap_or_default()
    })
    .unwrap_or_default()
}

fn nav_count() -> usize {
    rec(|r| r.navigations.len()).unwrap_or(0)
}

fn scheme_since(n: usize, prefix: &str) -> Vec<(String, i32)> {
    rec(|r| {
        r.scheme_requests
            .get(n..)
            .unwrap_or_default()
            .iter()
            .filter(|x| x.0.starts_with(prefix))
            .cloned()
            .collect()
    })
    .unwrap_or_default()
}

fn scheme_count() -> usize {
    rec(|r| r.scheme_requests.len()).unwrap_or(0)
}

fn bid(t: &TabManager, id: u32) -> i32 {
    t.browser(id).map(|b| b.identifier()).unwrap_or(-1)
}

fn home_sender(t: &TabManager, id: u32) -> bool {
    bridge_sender_of(t, id) == Some(Sender::HomePage)
}

fn registered_home(t: &TabManager, id: u32) -> bool {
    let b = bid(t, id);
    auth(|a| a.authorized_page(b, true, HOME_URL)) == Some(Page::Home)
}

fn active_id(t: &TabManager) -> u32 {
    t.active_id().unwrap_or(0)
}

/// The home page's state, into the title as `HD:<json>`.
const HD: &str = "(()=>{const g=i=>document.getElementById(i);const cs=e=>getComputedStyle(e);\
const segs=[...document.querySelectorAll('#mode [role=radio]')];\
document.title='HD:'+JSON.stringify({active:document.activeElement.id,focus:document.hasFocus(),\
checked:segs.map(s=>s.getAttribute('aria-checked')).join(','),tabs:segs.map(s=>s.tabIndex).join(','),\
group:g('mode').getAttribute('role'),goDisabled:g('go').getAttribute('aria-disabled'),ph:g('q').placeholder,\
label:g('q-label').textContent,hint:g('hint').textContent,ff:cs(document.body).fontFamily,\
fontOk:document.fonts.check('400 16px Nunito')&&document.fonts.check('700 32px Nunito'),\
wm:cs(document.querySelector('.wm-a')).fontWeight,wmb:cs(document.querySelector('.wm-b')).fontWeight,\
body:cs(document.body).fontWeight,seg:cs(segs[0]).fontWeight,qh:Math.round(g('q').getBoundingClientRect().height),\
boxh:Math.round(document.querySelector('.box').getBoundingClientRect().height),\
mark:(()=>{const i=document.querySelector('.mark');return i.complete&&i.naturalWidth>0})(),\
cef:typeof window.cefQuery,val:g('q').value})})()";

/// The toolbar's view of the active tab, into its title as `ADDR:<json>`.
const ADDR: &str = "document.title='ADDR:'+JSON.stringify({v:document.getElementById('address').value,\
ph:document.getElementById('address').placeholder,star:document.getElementById('star').disabled,\
glyph:document.getElementById('address-glyph').getAttribute('href'),\
title:(document.querySelector('.tab.active .tab-title')||{}).textContent,\
fav:!!document.querySelector('.tab.active .favicon-img'),\
focus:document.activeElement.id,notice:document.getElementById('notice').textContent})";

/// Computed font weights of every element that has text, by weight, into the title as
/// `<tag>:{"w":{weight:[names]},"ff":...}`.
macro_rules! weights {
    ($tag:literal) => {
        concat!(
            "(()=>{const m={};document.querySelectorAll('body *').forEach(e=>{\
if(![...e.childNodes].some(n=>n.nodeType===3&&n.textContent.trim()))return;\
const cs=getComputedStyle(e);if(cs.display==='none'||cs.visibility==='hidden')return;\
(m[cs.fontWeight]=m[cs.fontWeight]||[]).push(String(e.id||e.className||e.tagName).slice(0,24))});\
const w={};for(const k in m)w[k]=[...new Set(m[k])];\
document.title='",
            $tag,
            ":'+JSON.stringify({w,ff:getComputedStyle(document.body).fontFamily})})()"
        )
    };
}

const TB_WEIGHTS: &str = weights!("TBW");
const HOME_WEIGHTS: &str = weights!("HW");
const BL_WEIGHTS: &str = weights!("BW");

fn weight_keys(v: &Value) -> Vec<String> {
    v["w"]
        .as_object()
        .map(|o| o.keys().cloned().collect())
        .unwrap_or_default()
}

fn names(v: &Value, weight: &str) -> Vec<String> {
    v["w"][weight]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

/// Sets the mode and the text through the page's own controls, as a person would.
fn fill(t: &TabManager, id: u32, mode: &str, text: &str) {
    js_in_tab(
        t,
        id,
        &format!(
            "(()=>{{document.getElementById('seg-{mode}').click();const q=document.getElementById('q');\
             q.value={};q.dispatchEvent(new Event('input',{{bubbles:true}}))}})()",
            js_str(text)
        ),
    );
}

fn submit(t: &TabManager, id: u32) {
    js_in_tab(t, id, "document.getElementById('go').click()");
}

const ASK_SPECIAL: &str = "Résumé: A&B #1 100%\nline 2 😀";
const ASK_SPECIAL_URL: &str =
    "https://claude.ai/new?q=R%C3%A9sum%C3%A9%3A%20A%26B%20%231%20100%25%0Aline%202%20%F0%9F%98%80";

// ------------------------------------------------------------------ scenario

pub fn start(base: &str) {
    log("home scenario start");
    let base = base.to_string();
    let mut s = Seq(0);

    // ---------------------------------------------------------- new tabs load the home page
    s.then(0, |t| {
        activate_app(t);
        set_var("n_scheme0", json!(scheme_count()));
        let ids: Vec<u32> = t.snapshot().iter().map(|x| x.id).collect();
        // Closing the last tab opens a home tab.
        for id in ids {
            t.close(id);
        }
    });
    s.then(2200, |t| {
        let tabs = t.snapshot();
        let h = active_id(t);
        set_var("h1", json!(h));
        let from = var_u32("n_scheme0") as usize;
        let served = scheme_since(from, "chipper://home/");
        let ok200 = |u: &str| served.iter().any(|x| x.0 == u && x.1 == 200);
        check(
            "home_close_last_tab_opens_the_home_page",
            tabs.len() == 1
                && tabs[0].url == HOME_URL
                && tabs[0].active
                && tabs[0].title == "New tab",
            json!({"tabs": tabs}),
        );
        check(
            "home_page_served_with_its_files",
            [
                "chipper://home/",
                "chipper://home/js/home.js",
                "chipper://home/css/home.css",
                "chipper://home/css/tokens.css",
                "chipper://home/fonts/Nunito-Variable.woff2",
                "chipper://home/img/logo-mark.png",
            ]
            .iter()
            .all(|u| ok200(u))
                && served.iter().all(|x| x.1 == 200),
            json!(served),
        );
        check(
            "home_tab_gets_the_home_bridge_by_identity",
            home_sender(t, h) && registered_home(t, h),
            json!({"sender": format!("{:?}", bridge_sender_of(t, h))}),
        );
        js_in_tab(t, h, HD);
        js_in_toolbar(ADDR);
    });
    s.then(700, |t| {
        let h = var_u32("h1");
        let hd = page(t, h, "HD");
        let addr: Value = last_toolbar_title("ADDR:")
            .and_then(|s| serde_json::from_str(&s["ADDR:".len()..]).ok())
            .unwrap_or(Value::Null);
        check(
            "home_input_focused_and_nothing_else",
            hd["active"] == "q" && addr["focus"] != "address",
            json!({"page": hd["active"], "page_has_focus": hd["focus"], "toolbar_focus": addr["focus"]}),
        );
        check(
            "home_address_field_empty_with_placeholder_star_off_favicon_mark",
            addr["v"] == ""
                && addr["ph"] == "Search or enter address"
                && addr["star"] == true
                && addr["fav"] == true
                && addr["title"] == "New tab"
                && addr["glyph"] == "icons.svg#search",
            addr.clone(),
        );
        check(
            "home_page_semantics_fonts_weights",
            hd["group"] == "radiogroup"
                && hd["checked"] == "true,false"
                && hd["tabs"] == "0,-1"
                && hd["goDisabled"] == "true"
                && hd["ph"] == "Search the web"
                && hd["label"] == "Search the web"
                && hd["ff"].as_str().is_some_and(|f| f.contains("Nunito"))
                && hd["fontOk"] == true
                && hd["wm"] == "700"
                && hd["wmb"] == "400"
                && hd["body"] == "400"
                && hd["seg"] == "600"
                && hd["qh"] == 24
                && hd["boxh"] == 56
                && hd["mark"] == true
                && hd["cef"] == "function",
            hd.clone(),
        );
        // A second new tab, from the toolbar's "+".
        set_var("n_tabs", json!(tab_count(t)));
        js_in_toolbar("document.getElementById('new-tab').click()");
    });
    s.then(1800, |t| {
        let (h1, h2) = (var_u32("h1"), active_id(t));
        set_var("h2", json!(h2));
        check(
            "home_toolbar_plus_opens_a_home_tab",
            h2 != h1
                && tab_count(t) == var_u32("n_tabs") as usize + 1
                && find(t, h2)["url"] == HOME_URL
                && home_sender(t, h2)
                && home_sender(t, h1)
                && bid(t, h1) != bid(t, h2),
            json!({"tab": find(t, h2)}),
        );
        js_in_tab(t, h2, HD);
    });
    s.then(500, |t| {
        let hd = page(t, var_u32("h2"), "HD");
        check(
            "home_new_tab_also_focuses_the_page_input",
            hd["active"] == "q",
            hd,
        );
    });

    // Cmd+T opens a home tab, like "+" (the page has the keyboard).
    s.then(300, |t| {
        activate_app(t);
        super::task6::clear_keys();
        set_var("n_tabs", json!(tab_count(t)));
        set_var("h2_before", json!(active_id(t)));
    });
    s.then(1500, |t| {
        super::task6::ns_key(t, 0x11, "t", "t", super::task6::NS_COMMAND);
    });
    s.then(1800, |t| {
        let h = active_id(t);
        let k = super::task6::keys_seen(crate::fullscreen_plan::vk::T);
        check(
            "home_cmd_t_opens_a_home_tab",
            h != var_u32("h2_before")
                && tab_count(t) == var_u32("n_tabs") as usize + 1
                && find(t, h)["url"] == HOME_URL
                && home_sender(t, h)
                && k.iter().any(|x| x[4] == "Some(NewTab)"),
            json!({"tab": find(t, h), "keys": k}),
        );
        set_var("h2", json!(h));
    });

    // ---------------------------------------------------------- typing and keys on the page
    s.then(200, |t| {
        let h = var_u32("h2");
        set_var("n_nav", json!(nav_count()));
        js_in_tab(
            t,
            h,
            "(()=>{const q=document.getElementById('q'),r={};\
             document.getElementById('go').click();\
             r.shake=document.querySelector('.box').classList.contains('shake');r.val=q.value;\
             const k=(key,shift)=>{const e=new KeyboardEvent('keydown',{key,shiftKey:!!shift,bubbles:true,cancelable:true});\
             return q.dispatchEvent(e)};\
             r.enterEmptyPrevented=!k('Enter',false);\
             document.getElementById('seg-ask').click();\
             r.shiftEnterAskPrevented=!k('Enter',true);\
             document.getElementById('seg-search').click();\
             r.shiftEnterSearchPrevented=!k('Enter',true);\
             const sp=document.getElementById('seg-search');sp.focus();\
             sp.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}));\
             r.arrow=[document.getElementById('seg-ask').getAttribute('aria-checked'),document.activeElement.id,\
             document.getElementById('seg-ask').tabIndex,document.getElementById('seg-search').tabIndex].join();\
             q.value='l\\n'.repeat(10)+'x';q.dispatchEvent(new Event('input',{bubbles:true}));\
             r.grown=Math.round(document.querySelector('.box').getBoundingClientRect().height);\
             q.value='one';q.dispatchEvent(new Event('input',{bubbles:true}));\
             r.one=Math.round(document.querySelector('.box').getBoundingClientRect().height);\
             q.value='\\u00e9'.repeat(5000);q.dispatchEvent(new Event('input',{bubbles:true}));\
             r.cap=q.value.length;\
             q.value='a\\u0007b';q.dispatchEvent(new Event('input',{bubbles:true}));r.ctl=q.value;\
             document.getElementById('seg-ask').click();q.value='a\\nb';q.dispatchEvent(new Event('input',{bubbles:true}));\
             r.askKeepsNewline=q.value;\
             document.getElementById('seg-search').click();r.searchCollapses=q.value;\
             r.goEnabled=document.getElementById('go').getAttribute('aria-disabled');\
             q.value='';q.dispatchEvent(new Event('input',{bubbles:true}));\
             r.goDisabled=document.getElementById('go').getAttribute('aria-disabled');\
             document.title='KEYS:'+JSON.stringify(r)})()",
        );
    });
    s.then(900, |t| {
        let h = var_u32("h2");
        let k = page(t, h, "KEYS");
        let navs = navs_since(var_u32("n_nav") as usize);
        check(
            "home_empty_submit_does_nothing_shakes",
            k["shake"] == true
                && k["val"] == ""
                && k["enterEmptyPrevented"] == true
                && navs.is_empty()
                && find(t, h)["url"] == HOME_URL,
            json!({"keys": k, "navigations": navs}),
        );
        check(
            "home_keys_shift_enter_newline_in_ask_only_arrows_switch_mode",
            k["shiftEnterAskPrevented"] == false
                && k["shiftEnterSearchPrevented"] == true
                && k["arrow"] == "true,seg-ask,0,-1"
                && k["askKeepsNewline"] == "a\nb"
                && k["searchCollapses"] == "a b",
            k.clone(),
        );
        check(
            "home_textarea_autogrows_to_six_lines_caps_text_strips_control_chars",
            k["grown"] == 176
                && k["one"] == 56
                && k["cap"] == 4000
                && k["ctl"] == "ab"
                && k["goEnabled"] == "false"
                && k["goDisabled"] == "true",
            k,
        );
        js_in_tab(t, h, TB_PROBE_NONE);
    });

    // ---------------------------------------------------------- (matrix) who may call home.go
    let ops: [(&str, &str); 8] = [
        ("D1", r#"{"op":"tab.new"}"#),
        (
            "D2",
            r#"{"op":"tab.navigate","id":1,"input":"https://example.com/"}"#,
        ),
        ("D3", r#"{"op":"bookmark.list"}"#),
        ("D4", r#"{"op":"bookmark.toggle"}"#),
        ("D5", r#"{"op":"blocklist.list"}"#),
        (
            "D6",
            r#"{"op":"blocklist.add","pattern":"home.test.example"}"#,
        ),
        ("D7", r#"{"op":"blocklist.open"}"#),
        ("D8", r#"{"op":"os.fullscreen.toggle"}"#),
    ];
    s.then(300, |t| {
        set_var("tabs_d", json!(tab_count(t)));
        set_var("refused_d", json!(refused().len()));
        set_var("n_nav_d", json!(nav_count()));
    });
    for (tag, req) in ops {
        s.then(100, move |t| query(t, var_u32("h2"), tag, req));
        s.then(500, move |t| set_var(tag, page(t, var_u32("h2"), tag)));
    }
    s.then(100, |t| {
        let h = var_u32("h2");
        let forbidden = json!({"err": "forbidden"});
        let all = ["D1", "D2", "D3", "D4", "D5", "D6", "D7", "D8"].map(var);
        let new_refusals: Vec<(String, String)> =
            refused()[var_u32("refused_d") as usize..].to_vec();
        check(
            "home_page_cannot_call_tab_bookmark_blocklist_or_os_ops",
            all.iter().all(|v| *v == forbidden)
                && tab_count(t) == var_u32("tabs_d") as usize
                && new_refusals.len() == 8
                && new_refusals.iter().all(|r| r.0 == "HomePage")
                && !service()
                    .snapshot()
                    .iter()
                    .any(|p| p.contains("home.test.example"))
                && navs_since(var_u32("n_nav_d") as usize).is_empty(),
            json!({"replies": all, "refusals": new_refusals.len()}),
        );
        // Bad home.go from the real page: nothing loads, typed errors come back.
        let bad = [
            ("B1", r#"{"op":"home.go","mode":"url","text":"x"}"#),
            ("B2", r#"{"op":"home.go","mode":"ask","text":"a\u0007b"}"#),
            ("B3", r#"{"op":"home.go","mode":"ask"}"#),
            ("B4", r#"{"op":"home.go","mode":"search","text":"  "}"#),
        ];
        let _ = h;
        for (i, (tag, req)) in bad.into_iter().enumerate() {
            crate::window::later(i as i64 * 600, move || {
                crate::window::tabs_task(move |t| query(t, var_u32("h2"), tag, req))
            });
        }
    });
    s.then(2800, |t| {
        let h = var_u32("h2");
        // The replies were each overwritten in the title; re-read by asking once more.
        let _ = h;
        let navs = navs_since(var_u32("n_nav_d") as usize);
        check(
            "home_go_bad_input_loads_nothing",
            navs.is_empty() && find(t, h)["url"] == HOME_URL && home_sender(t, h),
            json!({"navigations": navs}),
        );
    });

    // Toolbar cannot call home.go.
    s.then(200, |t| {
        set_var("refused_t", json!(refused().len()));
        set_var("n_nav_t", json!(nav_count()));
        let _ = t;
        js_in_toolbar(
            "cefQuery({request:'{\"op\":\"home.go\",\"mode\":\"search\",\"text\":\"from the toolbar\"}',\
             onSuccess:x=>document.title='TBH:ok:'+x,onFailure:(c,m)=>document.title='TBH:err:'+m})",
        );
    });
    s.then(800, |t| {
        let tbh = last_toolbar_title("TBH:");
        let r = refused();
        let new = &r[var_u32("refused_t") as usize..];
        check(
            "home_toolbar_cannot_call_home_go",
            tbh.as_deref() == Some("TBH:err:forbidden")
                && new.len() == 1
                && new[0].0 == "Toolbar"
                && new[0].1.contains("HomeGo")
                && navs_since(var_u32("n_nav_t") as usize).is_empty()
                && find(t, var_u32("h2"))["url"] == HOME_URL,
            json!({"toolbar": tbh, "refused": new}),
        );
        // The blocklist page cannot either.
        js_in_toolbar("document.getElementById('blocklist').click()");
    });
    s.then(1800, |t| {
        let bl = super::task7::bl_id(t);
        set_var("bl", json!(bl));
        set_var("n_nav_b", json!(nav_count()));
        js_in_tab(t, bl, BL_WEIGHTS);
    });
    s.then(500, |t| {
        let bl = var_u32("bl");
        let bw = page(t, bl, "BW");
        let keys = weight_keys(&bw);
        check(
            "type_blocklist_weights_follow_the_scale",
            keys.iter()
                .all(|k| ["400", "500", "600", "700"].contains(&k.as_str()))
                && names(&bw, "700").iter().any(|n| n == "H1")
                && names(&bw, "700").iter().all(|n| n == "H1" || n == "list-h") // list-h: visually hidden
                && names(&bw, "500")
                    .iter()
                    .all(|n| n == "tag" || n == "tag ad-list-state")
                && names(&bw, "600")
                    .iter()
                    .all(|n| {
                        ["label", "add", "empty-title", "lists-h", "ad-list-name"].contains(&n.as_str())
                    })
                && !names(&bw, "400").is_empty()
                && bw["ff"].as_str().is_some_and(|f| f.contains("Nunito")),
            bw,
        );
        query(
            t,
            bl,
            "HG",
            r#"{"op":"home.go","mode":"ask","text":"from the blocklist page"}"#,
        );
    });
    s.then(800, |t| {
        let bl = var_u32("bl");
        let r = page(t, bl, "HG");
        check(
            "home_blocklist_page_cannot_call_home_go",
            r == json!({"err": "forbidden"}) && navs_since(var_u32("n_nav_b") as usize).is_empty(),
            r,
        );
        t.close(bl);
    });

    // A web page has no bridge at all, and cannot reach the home page.
    let b = base.clone();
    s.then(600, move |t| {
        set_var("n_nav_w", json!(nav_count()));
        set_var("scheme_w", json!(scheme_count()));
        set_var("w", json!(t.new_tab(&titled(&b, "Web"))));
    });
    s.then(1800, |t| {
        let w = var_u32("w");
        query(
            t,
            w,
            "W1",
            r#"{"op":"home.go","mode":"search","text":"from a web page"}"#,
        );
    });
    s.then(600, |t| {
        let w = var_u32("w");
        let r = page(t, w, "W1");
        check(
            "home_web_page_cannot_call_home_go",
            r == json!({"nobridge": true}) && bridge_sender_of(t, w).is_none(),
            r,
        );
        js_in_tab(
            t,
            w,
            "(()=>{const r={};fetch('chipper://home/js/home.js').then(()=>r.fetch='ok',()=>r.fetch='err');\
             const f=document.createElement('iframe');f.src='chipper://home/';f.onload=()=>r.iframe='loaded';document.body.append(f);\
             const s=document.createElement('script');s.src='chipper://home/js/home.js';s.onload=()=>r.script='ok';\
             s.onerror=()=>r.script='err';document.head.append(s);\
             const i=new Image();i.onload=()=>r.img='ok';i.onerror=()=>r.img='err';i.src='chipper://home/img/logo-mark.png';\
             r.cefQuery=typeof window.cefQuery;r.open=String(window.open('chipper://home/'));\
             setTimeout(()=>document.title='EVH:'+JSON.stringify(r),1200)})()",
        );
    });
    s.then(2200, |t| {
        let w = var_u32("w");
        let p = page(t, w, "EVH");
        let from = var_u32("scheme_w") as usize;
        let served = scheme_since(from, "chipper://home");
        check(
            "home_script_iframe_fetch_image_window_open_cannot_load_it",
            p["cefQuery"] == "undefined"
                && p["fetch"] == "err"
                && p["script"] == "err"
                && p["img"] == "err"
                && p["iframe"] != "loaded"
                && served.is_empty()
                && tab_count(t) == var_u32("tabs_d") as usize + 1,
            json!({"page": p, "scheme_requests": served, "tabs": tab_count(t)}),
        );
        set_var("n_nav_loc", json!(nav_count()));
        js_in_tab(t, w, "location.href='chipper://home'");
    });
    s.then(1500, |t| {
        let w = var_u32("w");
        set_var("w_after_loc", find(t, w));
        js_in_tab(t, w, "location.href='/redir?to=chipper://home/'");
    });
    s.then(2000, |t| {
        let w = var_u32("w");
        let a = var("w_after_loc");
        let b = find(t, w);
        let navs = navs_since(var_u32("n_nav_loc") as usize);
        let cancelled = navs
            .iter()
            .filter(|n| n.1.starts_with("chipper://home") && n.2 && n.4 == "DenyInternal")
            .count();
        let web = |v: &Value| v["url"].as_str().is_some_and(|u| u.starts_with("http"));
        check(
            "home_web_navigation_to_chipper_home_is_cancelled",
            web(&a)
                && web(&b)
                && cancelled >= 1
                && scheme_since(var_u32("scheme_w") as usize, "chipper://home").is_empty()
                && bridge_sender_of(t, w).is_none()
                && !navs
                    .iter()
                    .any(|n| n.1.starts_with("chipper://home") && n.4 == "Allow"),
            json!({"after_location": a, "after_redirect": b, "cancelled": cancelled}),
        );
    });

    // ---------------------------------------------------------- typed address, reload
    s.then(300, |t| {
        set_var("scheme_ty", json!(scheme_count()));
        t.navigate(var_u32("w"), "chipper://home");
    });
    s.then(1800, |t| {
        let w = var_u32("w");
        js_in_tab(t, w, HD);
        check(
            "home_typed_address_loads_it_with_the_bridge",
            find(t, w)["url"] == HOME_URL
                && home_sender(t, w)
                && scheme_since(var_u32("scheme_ty") as usize, "chipper://home/")
                    .iter()
                    .any(|x| x.0 == "chipper://home/" && x.1 == 200),
            find(t, w),
        );
        set_var("scheme_rl", json!(scheme_count()));
        t.reload(w);
    });
    s.then(1800, |t| {
        let w = var_u32("w");
        check(
            "home_reload_keeps_the_page_and_bridge",
            find(t, w)["url"] == HOME_URL
                && home_sender(t, w)
                && scheme_since(var_u32("scheme_rl") as usize, "chipper://home/")
                    .iter()
                    .any(|x| x.0 == "chipper://home/" && x.1 == 200),
            find(t, w),
        );
        t.close(w);
    });

    // ---------------------------------------------------------- navigated away, Back
    let b = base.clone();
    s.then(500, move |t| {
        let h = var_u32("h2");
        t.activate(h);
        // Typed in the address bar, as a person would (a script-made entry without a user
        // gesture can be skipped by Back).
        t.navigate(h, &format!("{b}/t.html?t=Away"));
    });
    s.then(1800, |t| {
        let h = var_u32("h2");
        set_var("away_tab", find(t, h));
        set_var(
            "away_sender",
            json!(format!("{:?}", bridge_sender_of(t, h))),
        );
        query(t, h, "AW", r#"{"op":"home.go","mode":"search","text":"x"}"#);
    });
    s.then(700, |t| {
        let h = var_u32("h2");
        let q = page(t, h, "AW");
        let tab = var("away_tab");
        check(
            "home_tab_navigated_away_loses_the_bridge",
            tab["url"].as_str().is_some_and(|u| u.starts_with("http"))
                && var("away_sender") == "None"
                && q == json!({"nobridge": true}),
            json!({"tab": tab, "sender": var("away_sender"), "query": q}),
        );
        // The page's own history.back() is a web-initiated navigation to chipper://home.
        set_var("n_nav_back", json!(nav_count()));
        js_in_tab(t, h, "history.back()");
    });
    s.then(1500, |t| {
        let h = var_u32("h2");
        let tab = find(t, h);
        let navs = navs_since(var_u32("n_nav_back") as usize);
        check(
            "home_pages_own_history_back_to_home_is_cancelled",
            tab["url"].as_str().is_some_and(|u| u.starts_with("http"))
                && bridge_sender_of(t, h).is_none()
                && !navs
                    .iter()
                    .any(|n| n.1.starts_with("chipper://home") && n.4 == "Allow"),
            json!({"tab": tab, "navigations": navs}),
        );
        js_in_toolbar(ADDR);
    });
    s.then(400, |t| {
        let n: Value = last_toolbar_title("ADDR:")
            .and_then(|s| serde_json::from_str(&s["ADDR:".len()..]).ok())
            .unwrap_or(Value::Null);
        check(
            "home_pages_own_history_back_is_cancelled_silently",
            !n["notice"]
                .as_str()
                .unwrap_or("x")
                .contains("Internal chipper://"),
            n,
        );
        // The toolbar's Back brings it back, armed by us.
        t.go_back(var_u32("h2"));
    });
    s.then(2000, |t| {
        let h = var_u32("h2");
        js_in_tab(t, h, HD);
        check(
            "home_toolbar_back_restores_the_page_and_bridge",
            find(t, h)["url"] == HOME_URL && home_sender(t, h),
            find(t, h),
        );
    });
    s.then(600, |t| {
        let hd = page(t, var_u32("h2"), "HD");
        check(
            "home_back_page_renders_again",
            hd["mark"] == true
                && hd["fontOk"] == true
                && hd["cef"] == "function"
                && hd["wm"] == "700",
            hd,
        );
    });

    // Chromium's Back skips an entry whose document pushed history without a user gesture:
    // home -> page (script pushState, no gesture) -> toolbar Back lands on home, not on the
    // skipped entry, and is allowed.
    let b0 = base.clone();
    s.then(300, move |t| {
        t.navigate(var_u32("h2"), &format!("{b0}/t.html?t=Skip"));
    });
    s.then(1800, |t| {
        js_in_tab(
            t,
            var_u32("h2"),
            "history.pushState({}, '', location.pathname + '?t=Skip#pushed')",
        )
    });
    s.then(600, |t| {
        set_var("skip_before", find(t, var_u32("h2")));
        set_var("n_nav_skip", json!(nav_count()));
        t.go_back(var_u32("h2"));
    });
    s.then(2000, |t| {
        let h = var_u32("h2");
        let tab = find(t, h);
        let navs = navs_since(var_u32("n_nav_skip") as usize);
        check(
            "home_toolbar_back_past_a_skipped_entry_reaches_home_with_the_bridge",
            var("skip_before")["url"]
                .as_str()
                .is_some_and(|u| u.ends_with("#pushed"))
                && tab["url"] == HOME_URL
                && home_sender(t, h)
                && navs
                    .iter()
                    .any(|n| n.1.starts_with("chipper://home") && n.4 == "Allow"),
            json!({"before": var("skip_before"), "tab": tab, "navigations": navs}),
        );
    });

    // The same-document Back scenario (the evil.com one of the blocklist page), for home.
    let b = base.clone();
    s.then(300, move |t| {
        t.navigate(var_u32("h2"), &format!("{b}/t.html?t=Evil"));
    });
    s.then(1800, |t| {
        js_in_tab(
            t,
            var_u32("h2"),
            "const a=document.createElement('a');a.href='#a';a.textContent='a';\
             a.style.cssText='position:fixed;left:0;top:0;width:300px;height:300px;display:block';\
             document.body.append(a)",
        )
    });
    s.then(500, |t| {
        activate_app(t);
        click(t, var_u32("h2"), 60, 60);
    });
    s.then(800, |t| {
        set_var("hh_before", find(t, var_u32("h2")));
        t.go_back(var_u32("h2"));
    });
    s.then(800, |t| {
        set_var("hh_after", find(t, var_u32("h2")));
        set_var("scheme_hh", json!(scheme_count()));
        set_var("n_nav_hh", json!(nav_count()));
        js_in_tab(t, var_u32("h2"), "location.href='chipper://home'");
    });
    s.then(1500, |t| {
        let h = var_u32("h2");
        let tab = find(t, h);
        let (before, after) = (var("hh_before"), var("hh_after"));
        let navs = navs_since(var_u32("n_nav_hh") as usize);
        check(
            "home_same_document_back_leaves_no_allowance",
            before["url"].as_str().is_some_and(|u| u.ends_with("#a"))
                && after["url"]
                    .as_str()
                    .is_some_and(|u| u.ends_with("t.html?t=Evil"))
                && tab["url"].as_str().is_some_and(|u| u.starts_with("http"))
                && scheme_since(var_u32("scheme_hh") as usize, "chipper://home").is_empty()
                && bridge_sender_of(t, h).is_none()
                && navs
                    .iter()
                    .any(|n| n.1.starts_with("chipper://home") && n.4 == "DenyInternal"),
            json!({"before": before, "after": after, "now": tab, "navigations": navs}),
        );
        t.close(h);
    });

    // ---------------------------------------------------------- Search lands on the engine
    s.then(500, |t| {
        set_var("n_nav_s", json!(nav_count()));
        set_var("hs", json!(t.new_home_tab()));
    });
    s.then(1800, |t| {
        let hs = var_u32("hs");
        set_var("hs_b", json!(bid(t, hs)));
        fill(t, hs, "search", "rust ownership");
        js_in_tab(
            t,
            hs,
            "document.title='S0:'+document.getElementById('q').value",
        );
    });
    s.then(500, |t| submit(t, var_u32("hs")));
    s.then(1500, |t| {
        let hs = var_u32("hs");
        let navs = navs_since(var_u32("n_nav_s") as usize);
        let want = "https://duckduckgo.com/?q=rust%20ownership";
        let hit = navs.iter().find(|n| n.1 == want).cloned();
        check(
            "home_go_search_navigates_this_tab_to_the_engine_url",
            hit.as_ref().is_some_and(|n| {
                n.0 == var("hs_b").as_i64().unwrap_or(-2) as i32 && n.2 && !n.3 && n.4 == "Allow"
            }) && find(t, hs)["url"] == want,
            json!({"navigation": hit, "tab": find(t, hs)}),
        );
        t.close(hs);
    });

    // ---------------------------------------------------------- Ask lands on claude.ai
    s.then(500, |t| {
        set_var("n_nav_a", json!(nav_count()));
        set_var("ha", json!(t.new_home_tab()));
    });
    s.then(1800, |t| {
        let ha = var_u32("ha");
        set_var("ha_b", json!(bid(t, ha)));
        fill(t, ha, "ask", ASK_SPECIAL);
    });
    s.then(500, |t| submit(t, var_u32("ha")));
    s.then(1500, |t| {
        let ha = var_u32("ha");
        let navs = navs_since(var_u32("n_nav_a") as usize);
        let hit = navs.iter().find(|n| n.1 == ASK_SPECIAL_URL).cloned();
        check(
            "home_go_ask_navigates_this_tab_to_the_claude_url",
            hit.as_ref().is_some_and(|n| {
                n.0 == var("ha_b").as_i64().unwrap_or(-2) as i32 && n.2 && !n.3 && n.4 == "Allow"
            }) && find(t, ha)["url"] == ASK_SPECIAL_URL,
            json!({"navigation": hit, "tab": find(t, ha)}),
        );
        t.close(ha);
    });

    // The page cannot choose the URL: an extra `url` field is ignored.
    s.then(500, |t| {
        set_var("n_nav_u", json!(nav_count()));
        set_var("hu", json!(t.new_home_tab()));
    });
    s.then(1800, |t| {
        let hu = var_u32("hu");
        set_var("hu_b", json!(bid(t, hu)));
        query(
            t,
            hu,
            "U1",
            r#"{"op":"home.go","mode":"ask","text":"x","url":"https://evil.example/steal","target":"https://evil.example/"}"#,
        );
    });
    s.then(1500, |t| {
        let navs = navs_since(var_u32("n_nav_u") as usize);
        check(
            "home_go_ignores_any_url_the_page_sends",
            navs.iter().any(|n| n.1 == "https://claude.ai/new?q=x")
                && !navs.iter().any(|n| n.1.contains("evil.example")),
            json!({"navigations": navs}),
        );
        t.close(var_u32("hu"));
    });

    // ---------------------------------------------------------- the blocklist applies
    s.then(500, |t| {
        service().edit(|l| {
            let _ = l.add("duckduckgo.com");
            let _ = l.add("claude.ai");
        });
        set_var("n_nav_l", json!(nav_count()));
        set_var("hl", json!(t.new_home_tab()));
    });
    s.then(1800, |t| {
        fill(t, var_u32("hl"), "search", "blocked search");
    });
    s.then(400, |t| submit(t, var_u32("hl")));
    s.then(900, |t| {
        let hl = var_u32("hl");
        set_var(
            "bl_search",
            json!({"tab": find(t, hl), "sender": format!("{:?}", bridge_sender_of(t, hl))}),
        );
        js_in_toolbar(ADDR);
    });
    s.then(500, |t| {
        let n: Value = last_toolbar_title("ADDR:")
            .and_then(|s| serde_json::from_str(&s["ADDR:".len()..]).ok())
            .unwrap_or(Value::Null);
        set_var("notice_search", n["notice"].clone());
        fill(t, var_u32("hl"), "ask", "blocked ask");
    });
    s.then(400, |t| submit(t, var_u32("hl")));
    s.then(900, |_| js_in_toolbar(ADDR));
    s.then(500, |t| {
        let hl = var_u32("hl");
        let navs = navs_since(var_u32("n_nav_l") as usize);
        let n: Value = last_toolbar_title("ADDR:")
            .and_then(|s| serde_json::from_str(&s["ADDR:".len()..]).ok())
            .unwrap_or(Value::Null);
        let first = var("bl_search");
        // The tab manager refuses a listed target before any navigation starts (the same
        // path as a typed address), so the request handler never even sees it.
        check(
            "home_go_target_on_a_listed_host_is_blocked_like_any_navigation",
            !navs.iter().any(|x| x.1.contains("duckduckgo") || x.1.contains("claude.ai"))
                && first["tab"]["url"] == HOME_URL
                && find(t, hl)["url"] == HOME_URL
                && home_sender(t, hl)
                && var("notice_search") == "Blocked: duckduckgo.com is in your blocklist."
                && n["notice"] == "Blocked: claude.ai is in your blocklist.",
            json!({"first": first, "navigations": navs, "notice_search": var("notice_search"), "notice_ask": n["notice"]}),
        );
        service().edit(|l| {
            let _ = l.remove("duckduckgo.com");
            let _ = l.remove("claude.ai");
        });
        t.close(hl);
    });

    // One-shot rules for tabs opened by a page are untouched: a popup target stays as asked.
    s.then(500, |t| {
        let h = t.new_home_tab();
        set_var("hp", json!(h));
    });
    s.then(1500, |t| {
        let hp = var_u32("hp");
        let n = t.new_popup_tab("about:blank", bid(t, hp), false);
        set_var("pop", json!(n));
    });
    s.then(1500, |t| {
        let pop = var_u32("pop");
        check(
            "home_popup_tabs_keep_their_own_target_and_no_bridge",
            pop != 0 && find(t, pop)["url"] == "about:blank" && bridge_sender_of(t, pop).is_none(),
            find(t, pop),
        );
        t.close(pop);
        t.close(var_u32("hp"));
    });

    // ---------------------------------------------------------- typography actually rendered
    let b = base.clone();
    s.then(500, move |t| {
        let h = t.new_home_tab();
        set_var("hw", json!(h));
        t.new_tab(&titled(&b, "A web page title"));
        t.activate(h);
    });
    s.then(1800, |t| {
        js_in_tab(t, var_u32("hw"), HOME_WEIGHTS);
        js_in_toolbar(TB_WEIGHTS);
    });
    s.then(700, |t| {
        let hw = page(t, var_u32("hw"), "HW");
        let tb: Value = last_toolbar_title("TBW:")
            .and_then(|s| serde_json::from_str(&s["TBW:".len()..]).ok())
            .unwrap_or(Value::Null);
        let hk = weight_keys(&hw);
        let tk = weight_keys(&tb);
        check(
            "type_home_weights_follow_the_scale",
            hk.iter()
                .all(|k| ["400", "600", "700"].contains(&k.as_str()))
                && names(&hw, "700")
                    .iter()
                    .all(|n| n == "wordmark" || n == "wm-a")
                && names(&hw, "600")
                    .iter()
                    .all(|n| n == "seg-search" || n == "seg-ask")
                && names(&hw, "400").iter().any(|n| n == "hint" || n == "wm-b"),
            hw,
        );
        check(
            "type_toolbar_weights_follow_the_scale",
            tk.iter().all(|k| ["400", "500"].contains(&k.as_str()))
                && names(&tb, "500").iter().all(|n| n.contains("tab-title"))
                && !names(&tb, "400").is_empty()
                && tb["ff"].as_str().is_some_and(|f| f.contains("Nunito")),
            tb,
        );
        let _ = t;
    });

    // ---------------------------------------------------------- screenshots
    for dark in [false, true] {
        shots(&mut s, &base, dark);
    }

    s.then(800, |_| {
        report();
        window::request_quit();
    });
    let _ = open_menu;
}

/// Placeholder probe (keeps the page title tidy between steps).
const TB_PROBE_NONE: &str = "document.title='New tab'";

fn shots(s: &mut Seq, base: &str, dark: bool) {
    let th = if dark { "dark" } else { "light" };
    let b = base.to_string();
    s.then(500, move |t| {
        let old: Vec<u32> = t.snapshot().iter().map(|x| x.id).collect();
        let h = t.new_home_tab();
        for id in old {
            t.close(id);
        }
        set_var("sh", json!(h));
        theme(t, dark);
    });
    s.then(1800, move |t| {
        emulate_all(t, dark);
        js_in_tab(t, var_u32("sh"), "document.getElementById('q').blur()");
    });
    s.then(700, move |t| shot(t, &format!("{th}-20-home-default")));
    s.then(100, move |t| {
        js_in_tab(t, var_u32("sh"), "document.getElementById('q').focus()");
        let _ = t;
    });
    s.then(500, move |t| {
        shot(t, &format!("{th}-21-home-input-focused"))
    });
    s.then(100, move |t| {
        fill(t, var_u32("sh"), "ask", "");
        js_in_tab(t, var_u32("sh"), "document.getElementById('q').focus()");
    });
    s.then(500, move |t| shot(t, &format!("{th}-22-home-ask-mode")));
    s.then(100, move |t| {
        fill(
            t,
            var_u32("sh"),
            "ask",
            "Draft a short, friendly reply to the customer who asked about the delayed order.\nMention the new delivery date, apologise once, and offer a discount code for the next purchase.\nKeep it under 120 words.\nUse the same tone as the previous messages in this thread.\nEnd with the support phone number.\nAnd sign it with the team's first names.",
        );
    });
    s.then(500, move |t| shot(t, &format!("{th}-23-home-long-prompt")));
    s.then(100, move |t| {
        fill(t, var_u32("sh"), "search", "");
        let w = t.window().bounds();
        set_var("w_before", json!([w.x, w.y, w.width, w.height]));
        t.window().set_bounds(Some(&cef::Rect {
            x: w.x,
            y: w.y,
            width: 900,
            height: w.height,
        }));
    });
    s.then(1200, move |t| {
        js_in_tab(t, var_u32("sh"), "document.getElementById('q').focus()");
        shot(t, &format!("{th}-24-home-900px"))
    });
    s.then(300, move |t| {
        let w = var("w_before");
        let n = |i: usize| w[i].as_i64().unwrap_or(0) as i32;
        t.window().set_bounds(Some(&cef::Rect {
            x: n(0),
            y: n(1),
            width: n(2),
            height: n(3),
        }));
        for name in ["Release notes", "Quarterly planning notes"] {
            t.new_tab(&titled(&b, name));
        }
        t.activate(var_u32("sh"));
    });
    s.then(1800, move |t| {
        emulate_all(t, dark);
    });
    s.then(500, move |t| shot(t, &format!("{th}-25-home-with-tabs")));
}
