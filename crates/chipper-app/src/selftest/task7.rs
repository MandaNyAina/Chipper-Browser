//! Task 7 part of the debug selftest: the blocklist page (who can open it, who can talk
//! to the bridge, edits taking effect on the network at once), per-sender op sets,
//! bookmarks (star, native menu, `bookmarks.json`), the toolbar notice, and screenshots of
//! the toolbar and the blocklist page in light and dark and at 900 px. Needs the bench
//! pages `t.html` (title from `?t=`) and `evil.html` (tries every way of loading
//! `chipper://blocklist`) at the `CHIPPER_SELFTEST` base URL, and `/hits` on the bench
//! server (requests it saw, to prove a blocked request never left). Ends the run.

use super::task6::{activate_app, click, devtools, shot};
use super::{at, check, find, js_in_tab, js_in_toolbar, last_toolbar_title, log, rec, report};
use super::{set_var, var, var_u32};
use crate::blocklist_service::service;
use crate::bookmarks_menu::Line;
use crate::bridge::{Op, Sender};
use crate::internal_pages::{BLOCKLIST_URL, auth};
use crate::tabs::TabManager;
use crate::window;
use cef::*;
use objc2::msg_send;
use objc2::runtime::AnyObject;
use serde_json::{Value, json};
use std::sync::Mutex;

#[derive(Default)]
struct Rec7 {
    dropped: Vec<i32>,
    refused: Vec<(String, String)>,
    registered: Vec<(u32, i32)>,
    menus: Vec<Vec<Line>>,
}

static REC7: Mutex<Option<Rec7>> = Mutex::new(None);

fn rec7<R>(f: impl FnOnce(&mut Rec7) -> R) -> Option<R> {
    rec(|_| ())?;
    let mut g = REC7.lock().ok()?;
    Some(f(g.get_or_insert_with(Rec7::default)))
}

pub fn on_bridge_dropped(browser: i32) {
    log(format!("bridge message dropped from b{browser}"));
    rec7(|r| r.dropped.push(browser));
}

pub fn on_op_refused(sender: Sender, op: &Op) {
    log(format!("op refused for {sender:?}: {op:?}"));
    rec7(|r| r.refused.push((format!("{sender:?}"), format!("{op:?}"))));
}

pub fn on_blocklist_registered(tab: u32, browser: i32) {
    log(format!("blocklist tab registered: tab {tab} b{browser}"));
    rec7(|r| r.registered.push((tab, browser)));
}

pub fn on_bookmarks_menu(plan: &[Line]) {
    log(format!("bookmarks menu shown: {plan:?}"));
    rec7(|r| r.menus.push(plan.to_vec()));
    if rec(|_| ()).is_some() {
        close_menu_soon();
    }
}

// The native menu runs a nested AppKit loop in which CEF tasks do not run, so the bench
// closes it from a CoreFoundation timer in the common run loop modes (which do fire while
// a menu is tracking), after an optional screenshot.

thread_local! {
    /// (screenshot name or "", window) for the menu being shown.
    static MENU: std::cell::RefCell<Option<(String, Window)>> = const { std::cell::RefCell::new(None) };
}

#[allow(non_upper_case_globals)]
unsafe extern "C" {
    fn CFRunLoopGetMain() -> *mut std::ffi::c_void;
    fn CFAbsoluteTimeGetCurrent() -> f64;
    fn CFRunLoopTimerCreate(
        alloc: *const std::ffi::c_void,
        fire: f64,
        interval: f64,
        flags: u64,
        order: isize,
        callout: extern "C" fn(*mut std::ffi::c_void, *mut std::ffi::c_void),
        context: *mut std::ffi::c_void,
    ) -> *mut std::ffi::c_void;
    fn CFRunLoopAddTimer(
        rl: *mut std::ffi::c_void,
        timer: *mut std::ffi::c_void,
        mode: *const std::ffi::c_void,
    );
    fn CFRelease(cf: *const std::ffi::c_void);
    static kCFRunLoopCommonModes: *const std::ffi::c_void;
}

extern "C" fn menu_timer(_timer: *mut std::ffi::c_void, _info: *mut std::ffi::c_void) {
    let Some((name, w)) = MENU.with(|m| m.borrow_mut().take()) else {
        return;
    };
    if !name.is_empty()
        && let Some(dir) = std::env::var_os("CHIPPER_SELFTEST_SHOTS")
    {
        // Two captures, each of one window only (never the rest of the screen): the
        // browser window, and the menu's own window (pop-up menu level).
        let dir = std::path::Path::new(&dir);
        let mut targets = vec![];
        if let Some(n) = super::task6::ns_window(&w) {
            targets.push((n.windowNumber(), dir.join(format!("{name}-window.png"))));
        }
        if let Some(n) = menu_window_number() {
            targets.push((n, dir.join(format!("{name}.png"))));
        }
        for (n, path) in targets {
            let res = std::process::Command::new("/usr/sbin/screencapture")
                .arg("-x")
                .arg(format!("-l{n}"))
                .arg(&path)
                .status();
            log(format!(
                "menu screenshot {} ({:?})",
                path.display(),
                res.map(|s| s.success())
            ));
        }
    }
    log("closing the bookmarks menu (bench)");
    w.cancel_menu();
}

/// The window number of the open menu: our process's on-screen window at the pop-up menu
/// level (CGWindowList; AppKit does not list menu windows in `NSApp.windows`).
fn menu_window_number() -> Option<isize> {
    use std::ffi::c_void;
    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> *const c_void;
        static kCGWindowOwnerPID: *const c_void;
        static kCGWindowLayer: *const c_void;
        static kCGWindowNumber: *const c_void;
    }
    unsafe extern "C" {
        fn CFArrayGetCount(a: *const c_void) -> isize;
        fn CFArrayGetValueAtIndex(a: *const c_void, i: isize) -> *const c_void;
        fn CFDictionaryGetValue(d: *const c_void, k: *const c_void) -> *const c_void;
        fn CFNumberGetValue(n: *const c_void, kind: isize, out: *mut c_void) -> u8;
    }
    // kCGWindowListOptionOnScreenOnly = 1; kCFNumberSInt64Type = 4.
    let num = |d: *const c_void, k: *const c_void| -> Option<i64> {
        let v = unsafe { CFDictionaryGetValue(d, k) };
        let mut out = 0i64;
        (!v.is_null() && unsafe { CFNumberGetValue(v, 4, (&mut out as *mut i64).cast()) } != 0)
            .then_some(out)
    };
    let pid = i64::from(std::process::id());
    unsafe {
        let list = CGWindowListCopyWindowInfo(1, 0);
        if list.is_null() {
            return None;
        }
        let found = (0..CFArrayGetCount(list)).find_map(|i| {
            let d = CFArrayGetValueAtIndex(list, i);
            (num(d, kCGWindowOwnerPID) == Some(pid) && num(d, kCGWindowLayer) == Some(101))
                .then(|| num(d, kCGWindowNumber))
                .flatten()
        });
        CFRelease(list);
        found.map(|n| n as isize)
    }
}

fn close_menu_soon() {
    if MENU.with(|m| m.borrow().is_none()) {
        return;
    }
    unsafe {
        let timer = CFRunLoopTimerCreate(
            std::ptr::null(),
            CFAbsoluteTimeGetCurrent() + 0.9,
            0.0,
            0,
            0,
            menu_timer,
            std::ptr::null_mut(),
        );
        if !timer.is_null() {
            CFRunLoopAddTimer(CFRunLoopGetMain(), timer, kCFRunLoopCommonModes);
            CFRelease(timer);
        }
    }
}

/// Clicks the toolbar's bookmarks button; the menu it opens is captured as `name` (if
/// not empty) and closed.
pub(super) fn open_menu(t: &TabManager, name: &str) {
    MENU.with(|m| *m.borrow_mut() = Some((name.to_string(), t.window().clone())));
    js_in_toolbar("document.getElementById('bookmarks').click()");
}

// ------------------------------------------------------------------ helpers

fn registered() -> usize {
    rec7(|r| r.registered.len()).unwrap_or(0)
}

pub(super) fn refused() -> Vec<(String, String)> {
    rec7(|r| r.refused.clone()).unwrap_or_default()
}

fn menus() -> Vec<Vec<Line>> {
    rec7(|r| r.menus.clone()).unwrap_or_default()
}

/// The registered blocklist tab, if it still exists.
pub(super) fn bl_id(t: &TabManager) -> u32 {
    auth(|a| a.blocklist_tab())
        .and_then(|b| t.id_for_browser(b))
        .unwrap_or(0)
}

pub(super) fn js_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_default()
}

/// `TAG:<json>` from a tab's title.
pub(super) fn page(t: &TabManager, id: u32, tag: &str) -> Value {
    find(t, id)["title"]
        .as_str()
        .and_then(|s| s.strip_prefix(&format!("{tag}:")))
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or(Value::Null)
}

/// Sends `request` (JSON) through the page's own `cefQuery`; the result lands in the
/// title as `TAG:{"ok":...}`, `TAG:{"err":...}` or `TAG:{"nobridge":true}`.
pub(super) fn query(t: &TabManager, id: u32, tag: &str, request: &str) {
    js_in_tab(
        t,
        id,
        &format!(
            "window.cefQuery?cefQuery({{request:{r},persistent:false,\
             onSuccess:x=>document.title='{tag}:'+JSON.stringify({{ok:x}}),\
             onFailure:(c,m)=>document.title='{tag}:'+JSON.stringify({{err:m}})}})\
             :(document.title='{tag}:'+JSON.stringify({{nobridge:true}}))",
            r = js_str(request)
        ),
    );
}

/// The blocklist page's rendered state, into the title as `DOM:<json>`.
const DOM: &str = "(()=>{const g=i=>document.getElementById(i);const s={count:g('count').textContent,\
rows:[...document.querySelectorAll('#list .row')].map(r=>({p:r.querySelector('.pattern').textContent,\
on:r.querySelector('.switch').getAttribute('aria-checked'),http:!!r.querySelector('.tag')})),\
err:g('pattern-error').hidden?null:g('pattern-error-text').textContent,\
note:g('pattern-note').hidden?null:g('pattern-note-text').textContent,\
empty:!g('empty').hidden,locked:!g('locked').hidden,addDisabled:g('add').disabled,\
focus:((document.activeElement.closest('.row')||{dataset:{}}).dataset.pattern||document.activeElement.id)+'|'+document.activeElement.className};\
document.title='DOM:'+JSON.stringify(s)})()";

fn ui_add(t: &TabManager, id: u32, pattern: &str) {
    js_in_tab(
        t,
        id,
        &format!(
            "document.getElementById('pattern').value={};document.getElementById('add').click()",
            js_str(pattern)
        ),
    );
}

/// Clicks `sel` (".switch" or ".icon-btn") in the row of `pattern`.
fn ui_row(t: &TabManager, id: u32, pattern: &str, sel: &str) {
    js_in_tab(
        t,
        id,
        &format!(
            "[...document.querySelectorAll('#list .row')].find(r=>r.querySelector('.pattern')\
             .textContent==={p}).querySelector('{sel}').click()",
            p = js_str(pattern)
        ),
    );
}

fn fetch_probe(t: &TabManager, id: u32, url: &str, tag: &str) {
    js_in_tab(
        t,
        id,
        &format!(
            "fetch({u},{{cache:'no-store'}}).then(()=>document.title='{tag}:\"ok\"',\
             ()=>document.title='{tag}:\"err\"')",
            u = js_str(url)
        ),
    );
}

/// Requests the bench server saw whose path contains `needle` (its `/hits` log).
pub(super) fn server_hits(needle: &str) -> Option<usize> {
    use std::io::{Read, Write};
    let addr = super::base()?.strip_prefix("http://")?.to_string();
    let mut s = std::net::TcpStream::connect(&addr).ok()?;
    s.set_read_timeout(Some(std::time::Duration::from_secs(3)))
        .ok()?;
    write!(
        s,
        "GET /hits HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n"
    )
    .ok()?;
    let mut body = String::new();
    s.read_to_string(&mut body).ok()?;
    let json = body.split_once("\r\n\r\n")?.1;
    let hits: Vec<Value> = serde_json::from_str(json).ok()?;
    Some(
        hits.iter()
            .filter(|h| h["path"].as_str().is_some_and(|p| p.contains(needle)))
            .count(),
    )
}

fn profile_file(name: &str) -> String {
    std::env::var_os("CHIPPER_PROFILE_DIR")
        .map(|d| std::path::Path::new(&d).join(name))
        .and_then(|p| std::fs::read_to_string(p).ok())
        .unwrap_or_default()
}

pub(super) fn bridge_sender_of(t: &TabManager, id: u32) -> Option<Sender> {
    let b = t.browser(id)?;
    let f = b.main_frame()?;
    crate::client::bridge_sender(Some(&b), Some(&f))
}

pub(super) fn tab_count(t: &TabManager) -> usize {
    t.snapshot().len()
}

fn blocklist_tabs(t: &TabManager) -> Vec<u32> {
    t.snapshot()
        .iter()
        .filter(|x| x.url.starts_with("chipper://blocklist"))
        .map(|x| x.id)
        .collect()
}

/// Light or dark: the app's NSAppearance (traffic lights, native menu) plus, for the pages,
/// the DevTools `prefers-color-scheme` emulation on the toolbar and every tab.
pub(super) fn theme(t: &TabManager, dark: bool) {
    if let Some(mtm) = objc2::MainThreadMarker::new()
        && let Some(cls) = objc2::runtime::AnyClass::get(c"NSAppearance")
    {
        let name = objc2_foundation::NSString::from_str(if dark {
            "NSAppearanceNameDarkAqua"
        } else {
            "NSAppearanceNameAqua"
        });
        let ap: *mut AnyObject = unsafe { msg_send![cls, appearanceNamed: &*name] };
        let app = objc2_app_kit::NSApp(mtm);
        let _: () = unsafe { msg_send![&*app, setAppearance: ap] };
    }
    emulate_all(t, dark);
}

fn emulate_msg(dark: bool) -> String {
    format!(
        r#"{{"id":9701,"method":"Emulation.setEmulatedMedia","params":{{"features":[{{"name":"prefers-color-scheme","value":"{}"}}]}}}}"#,
        if dark { "dark" } else { "light" }
    )
}

pub(super) fn emulate_all(t: &TabManager, dark: bool) {
    let msg = emulate_msg(dark);
    if let Some(host) = t.toolbar().browser().and_then(|b| b.host()) {
        host.send_dev_tools_message(Some(msg.as_bytes()));
    }
    for x in t.snapshot() {
        devtools(t, x.id, &msg);
    }
}

/// Absolute schedule: each step runs `delay` ms after the previous one.
struct Seq(i64);

impl Seq {
    fn then(&mut self, delay: i64, f: impl FnOnce(&mut TabManager) + 'static) {
        self.0 += delay;
        at(self.0, f);
    }
}

/// Every visible button / input answers a hit 17 px from its centre in the four
/// directions, and at (±12, ±12) (a 36 px target with rounded corners: Chromium hit-tests
/// the border radius). Measured with elementFromPoint, so pseudo-element hit areas count.
/// Inactive tabs' hidden close buttons are skipped.
const TARGETS: &str = "(()=>{const bad=[];document.querySelectorAll('button,input').forEach(el=>{\
const r=el.getBoundingClientRect();const cs=getComputedStyle(el);\
if(!r.width||!r.height||cs.visibility==='hidden'||cs.opacity==='0'||el.closest('[hidden]'))return;\
const cx=r.left+r.width/2,cy=r.top+r.height/2;\
for(const [dx,dy] of [[-17,0],[17,0],[0,-17],[0,17],[-12,-12],[12,-12],[-12,12],[12,12]]){const h=document.elementFromPoint(cx+dx,cy+dy);\
if(!h||!(h===el||el.contains(h))){bad.push((el.id||el.className)+'@'+dx+','+dy+'->'+(h?(h.id||h.className||h.tagName):'none'));break;}}});\
document.title='TARGETS:'+JSON.stringify(bad)})()";

const WS: &str =
    "WebSocket connections to this pattern are not blocked; only HTTP(S) requests are.";

// ------------------------------------------------------------------ scenario

pub fn start(base: &str) {
    log("task7 scenario start");
    let base = base.to_string();
    set_var("base7", json!(base));
    let mut s = Seq(0);
    let probe_host = base.replace("127.0.0.1", "added.test.example");

    // ---------------------------------------------------------- (b) open from the toolbar
    let b = base.clone();
    s.then(0, move |t| {
        activate_app(t);
        // An ordinary tab first: the probe tab of the network checks.
        set_var("p7", json!(t.new_tab(&format!("{b}/t.html?t=Probe"))));
    });
    s.then(1500, |t| {
        set_var("n0", json!(tab_count(t)));
        set_var("reg0", json!(registered()));
        js_in_toolbar("document.getElementById('blocklist').click()");
    });
    s.then(2500, |t| {
        let bl = bl_id(t);
        set_var("bl", json!(bl));
        let tabs = blocklist_tabs(t);
        let me = find(t, bl);
        check(
            "t7_b_toolbar_opens_one_blocklist_tab",
            bl != 0
                && tabs == vec![bl]
                && tab_count(t) == var_u32("n0") as usize + 1
                && me["active"] == true
                && me["url"] == BLOCKLIST_URL
                && registered() == var_u32("reg0") as usize + 1,
            json!({"blocklist_tabs": tabs, "tab": me, "tabs": tab_count(t)}),
        );
        check(
            "t7_b_page_bridge_authorized_by_identity",
            bridge_sender_of(t, bl) == Some(Sender::BlocklistPage)
                && bridge_sender_of(t, var_u32("p7")).is_none(),
            json!({"blocklist": format!("{:?}", bridge_sender_of(t, bl)),
                   "other": format!("{:?}", bridge_sender_of(t, var_u32("p7")))}),
        );
        js_in_tab(t, bl, DOM);
    });
    s.then(700, |t| {
        let bl = var_u32("bl");
        let d = page(t, bl, "DOM");
        let rows: Vec<String> = d["rows"]
            .as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|r| r["p"].as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let held: Vec<String> =
            service().read(|l| l.entries().into_iter().map(|e| e.pattern).collect());
        check(
            "t7_page_shows_exactly_the_rust_list",
            !rows.is_empty()
                && rows == held
                && d["count"] == format!("{} blocked / 0 disabled", held.len()),
            json!({"dom": d, "rust": held}),
        );
        // Second click while another tab is active: the same tab comes back.
        t.activate(var_u32("p7"));
        js_in_toolbar("document.getElementById('blocklist').click()");
    });
    s.then(1500, |t| {
        let bl = var_u32("bl");
        check(
            "t7_b_second_click_reuses_the_tab",
            blocklist_tabs(t) == vec![bl]
                && t.active_id() == Some(bl)
                && tab_count(t) == var_u32("n0") as usize + 1
                && registered() == var_u32("reg0") as usize + 1,
            json!({"blocklist_tabs": blocklist_tabs(t), "active": t.active_id(), "registered": registered()}),
        );
    });

    // ---------------------------------------------------------- (a) web pages cannot get in
    let b = base.clone();
    s.then(300, move |t| {
        set_var(
            "scheme0",
            json!(rec(|r| r.scheme_requests.len()).unwrap_or(0)),
        );
        set_var("tabs_before_evil", json!(tab_count(t)));
        set_var("e7", json!(t.new_tab(&format!("{b}/evil.html"))));
    });
    s.then(3500, |t| {
        let e = var_u32("e7");
        let p = page(t, e, "EVIL");
        let from = var_u32("scheme0") as usize;
        let new_scheme: Vec<(String, i32)> = rec(|r| {
            r.scheme_requests[from..]
                .iter()
                .filter(|x| x.0.starts_with("chipper://blocklist"))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
        set_var("evil_first", p.clone());
        check(
            "t7_a_script_iframe_fetch_window_open_cannot_load_it",
            p["cefQuery"] == "undefined"
                && p["fetch"] == "err"
                && p["script"] == "err"
                && p["iframe"] != "loaded"
                && new_scheme.is_empty()
                && blocklist_tabs(t) == vec![var_u32("bl")]
                && registered() == var_u32("reg0") as usize + 1,
            json!({"page": p, "scheme_requests": new_scheme, "blocklist_tabs": blocklist_tabs(t)}),
        );
        // Link click (a real navigation of the main frame).
        js_in_tab(t, e, "document.getElementById('a').click()");
    });
    s.then(1500, |t| {
        let e = var_u32("e7");
        set_var("evil_after_link", find(t, e));
        js_in_tab(t, e, "location.href='chipper://blocklist'");
    });
    s.then(1500, |t| {
        let e = var_u32("e7");
        set_var("evil_after_location", find(t, e));
        js_in_tab(t, e, "location.href='/redir?to=chipper://blocklist/'");
    });
    s.then(2000, |t| {
        let e = var_u32("e7");
        let after = find(t, e);
        let link = var("evil_after_link");
        let loc = var("evil_after_location");
        let not_bl = |v: &Value| v["url"].as_str().is_some_and(|u| !u.starts_with("chipper:"));
        let from = var_u32("scheme0") as usize;
        let new_scheme: Vec<(String, i32)> = rec(|r| {
            r.scheme_requests[from..]
                .iter()
                .filter(|x| x.0.starts_with("chipper://blocklist"))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
        check(
            "t7_a_link_location_redirect_cancelled",
            not_bl(&link) && not_bl(&loc) && not_bl(&after) && new_scheme.is_empty()
                && blocklist_tabs(t) == vec![var_u32("bl")]
                && tab_count(t) == var_u32("tabs_before_evil") as usize + 1
                && bridge_sender_of(t, e).is_none(),
            json!({"link": link, "location": loc, "redirect": after, "scheme_requests": new_scheme}),
        );
        t.activate(var_u32("bl"));
    });

    // ---------------------------------------------------------- (e) per-sender op sets
    s.then(800, |t| {
        set_var("tabs_e", json!(tab_count(t)));
        set_var("refused0", json!(refused().len()));
        query(
            t,
            var_u32("bl"),
            "E1",
            r#"{"op":"tab.new","url":"https://example.com/"}"#,
        );
    });
    s.then(700, |t| {
        set_var("e1", page(t, var_u32("bl"), "E1"));
        query(t, var_u32("bl"), "E2", r#"{"op":"bookmark.list"}"#)
    });
    s.then(700, |t| {
        set_var("e2", page(t, var_u32("bl"), "E2"));
        query(t, var_u32("bl"), "E3", r#"{"op":"blocklist.open"}"#)
    });
    s.then(700, |t| {
        set_var("e3", page(t, var_u32("bl"), "E3"));
        js_in_toolbar(
            "cefQuery({request:'{\"op\":\"blocklist.add\",\"pattern\":\"toolbar.test.example\"}',\
             onSuccess:x=>document.title='TBQ:ok:'+x,onFailure:(c,m)=>document.title='TBQ:err:'+m})",
        );
    });
    s.then(800, |t| {
        let forbidden = json!({"err": "forbidden"});
        let tbq = last_toolbar_title("TBQ:");
        let n = refused().len() - var_u32("refused0") as usize;
        check(
            "t7_e_blocklist_page_cannot_call_tab_or_bookmark_ops",
            var("e1") == forbidden
                && var("e2") == forbidden
                && var("e3") == forbidden
                && tab_count(t) == var_u32("tabs_e") as usize,
            json!({"tab.new": var("e1"), "bookmark.list": var("e2"), "blocklist.open": var("e3")}),
        );
        check(
            "t7_e_toolbar_cannot_call_blocklist_ops",
            tbq.as_deref() == Some("TBQ:err:forbidden")
                && !service()
                    .snapshot()
                    .iter()
                    .any(|p| p.contains("toolbar.test.example"))
                && n == 4,
            json!({"toolbar": tbq, "refused_events": n}),
        );
    });

    // ---------------------------------------------------------- (c) edits hit the network
    s.then(300, |t| ui_add(t, var_u32("bl"), "added.test.example"));
    s.then(1000, |t| js_in_tab(t, var_u32("bl"), DOM));
    let ph = probe_host.clone();
    s.then(500, move |t| {
        let d = page(t, var_u32("bl"), "DOM");
        set_var("dom_added", d);
        set_var("file_added", json!(profile_file("blocklist.txt")));
        fetch_probe(t, var_u32("p7"), &format!("{ph}/t7c-added"), "C1");
    });
    s.then(2000, |t| {
        let d = var("dom_added");
        let hits = server_hits("t7c-added");
        let has_row = d["rows"].as_array().is_some_and(|r| {
            r.iter()
                .any(|x| x["p"] == "added.test.example" && x["on"] == "true")
        });
        check(
            "t7_c_added_host_blocked_at_once",
            has_row
                && d["err"].is_null()
                && var("file_added")
                    .as_str()
                    .is_some_and(|f| f.lines().any(|l| l.trim() == "added.test.example"))
                && page(t, var_u32("p7"), "C1") == "err"
                && hits == Some(0),
            json!({"dom": d, "probe": page(t, var_u32("p7"), "C1"), "server_hits": hits}),
        );
        ui_add(t, var_u32("bl"), "paths.test.example/t7path");
    });
    s.then(1000, |t| js_in_tab(t, var_u32("bl"), DOM));
    s.then(500, |t| {
        let d = page(t, var_u32("bl"), "DOM");
        let row = d["rows"].as_array().and_then(|r| {
            r.iter()
                .find(|x| x["p"] == "paths.test.example/t7path")
                .cloned()
        });
        check(
            "t7_c_path_pattern_warns_websockets_unblocked",
            d["note"] == WS && row.as_ref().is_some_and(|r| r["http"] == true),
            json!({"dom": d}),
        );
        ui_row(t, var_u32("bl"), "added.test.example", ".switch");
    });
    let ph = probe_host.clone();
    s.then(1500, move |t| {
        js_in_tab(t, var_u32("bl"), DOM);
        fetch_probe(t, var_u32("p7"), &format!("{ph}/t7c-paused"), "C2");
    });
    s.then(2000, move |t| {
        let d = page(t, var_u32("bl"), "DOM");
        set_var("focus_after_toggle", d["focus"].clone());
        let hits = server_hits("t7c-paused");
        let off = d["rows"].as_array().is_some_and(|r| {
            r.iter()
                .any(|x| x["p"] == "added.test.example" && x["on"] == "false")
        });
        check(
            "t7_c_disabled_pattern_lets_requests_through",
            off && d["count"]
                .as_str()
                .is_some_and(|c| c.ends_with("/ 1 disabled"))
                && page(t, var_u32("p7"), "C2") == "ok"
                && hits == Some(1),
            json!({"dom": d, "probe": page(t, var_u32("p7"), "C2"), "server_hits": hits}),
        );
        ui_row(t, var_u32("bl"), "added.test.example", ".switch");
    });
    let ph = probe_host.clone();
    s.then(1500, move |t| {
        fetch_probe(t, var_u32("p7"), &format!("{ph}/t7c-on-again"), "C3")
    });
    s.then(2000, |t| {
        let hits = server_hits("t7c-on-again");
        check(
            "t7_c_enabled_again_blocks_again",
            page(t, var_u32("p7"), "C3") == "err" && hits == Some(0),
            json!({"probe": page(t, var_u32("p7"), "C3"), "server_hits": hits}),
        );
        ui_row(t, var_u32("bl"), "added.test.example", ".icon-btn");
    });
    let ph = probe_host.clone();
    s.then(1500, move |t| {
        set_var("file_removed", json!(profile_file("blocklist.txt")));
        fetch_probe(t, var_u32("p7"), &format!("{ph}/t7c-removed"), "C4");
        js_in_tab(t, var_u32("bl"), DOM);
    });
    s.then(2000, |t| {
        let hits = server_hits("t7c-removed");
        check(
            "t7_c_removed_host_passes",
            page(t, var_u32("p7"), "C4") == "ok"
                && hits == Some(1)
                && !service()
                    .snapshot()
                    .iter()
                    .any(|p| p == "added.test.example")
                && var("file_removed")
                    .as_str()
                    .is_some_and(|f| !f.contains("added.test.example")),
            json!({"probe": page(t, var_u32("p7"), "C4"), "server_hits": hits}),
        );
        // Keyboard focus after an edit: the toggled row's switch; after a removal, the
        // same control of the row that took its place.
        let removed_dom = page(t, var_u32("bl"), "DOM");
        check(
            "t7_focus_restored_after_toggle_and_remove",
            var("focus_after_toggle") == "added.test.example|switch"
                && removed_dom["focus"] == "paths.test.example/t7path|icon-btn",
            json!({"after_toggle": var("focus_after_toggle"), "after_remove": removed_dom["focus"]}),
        );
        ui_row(t, var_u32("bl"), "paths.test.example/t7path", ".icon-btn");
    });
    s.then(1000, |t| ui_add(t, var_u32("bl"), "not a host!!"));
    s.then(1000, |t| js_in_tab(t, var_u32("bl"), DOM));
    s.then(500, |t| {
        let d = page(t, var_u32("bl"), "DOM");
        check(
            "t7_c_invalid_pattern_error_under_field",
            d["err"] == crate::blocklist_ops::invalid_message("not a host!!")
                && !service()
                    .snapshot()
                    .iter()
                    .any(|p| p.contains("not a host")),
            json!({"dom": d}),
        );
    });

    // ---------------------------------------------------------- (d) navigating away
    let b = base.clone();
    s.then(300, move |t| {
        // The person types another address in the blocklist tab.
        t.navigate(var_u32("bl"), &format!("{b}/t.html?t=Elsewhere"));
    });
    s.then(2000, |t| {
        let bl = var_u32("bl");
        set_var("d_away", find(t, bl));
        set_var(
            "d_sender_away",
            json!(format!("{:?}", bridge_sender_of(t, bl))),
        );
        set_var("dropped0", json!(rec7(|r| r.dropped.len()).unwrap_or(0)));
        query(t, bl, "D1", r#"{"op":"blocklist.list"}"#);
    });
    s.then(800, |t| {
        set_var("d_query_away", page(t, var_u32("bl"), "D1"));
        // The page itself goes back: not armed, so refused.
        js_in_tab(t, var_u32("bl"), "history.back()");
    });
    s.then(1500, |t| {
        let bl = var_u32("bl");
        let away = var("d_away");
        let back_by_page = find(t, bl);
        check(
            "t7_d_navigated_away_tab_loses_the_bridge",
            away["url"]
                .as_str()
                .is_some_and(|u| u.contains("t.html?t=Elsewhere"))
                && var("d_sender_away") == "None"
                && var("d_query_away") == json!({"nobridge": true})
                && back_by_page["url"]
                    .as_str()
                    .is_some_and(|u| u.contains("t.html?t=Elsewhere")),
            json!({"away": away, "sender": var("d_sender_away"), "query": var("d_query_away"),
                   "after_page_history_back": back_by_page}),
        );
        // The toolbar's back button may bring the page back (re-armed by the toolbar).
        t.go_back(bl);
    });
    s.then(2000, |t| {
        let bl = var_u32("bl");
        query(t, bl, "D2", r#"{"op":"blocklist.list"}"#);
    });
    s.then(800, |t| {
        let bl = var_u32("bl");
        let back = find(t, bl);
        let q = page(t, bl, "D2");
        check(
            "t7_d_toolbar_back_restores_the_page_and_bridge",
            back["url"] == BLOCKLIST_URL
                && bridge_sender_of(t, bl) == Some(Sender::BlocklistPage)
                && q["ok"].as_str().is_some_and(|s| s.contains("\"entries\"")),
            json!({"tab": back, "query": q}),
        );
    });

    // ---------------------------------------------------------- leftover allowance
    // The person types an address in the blocklist tab; the page adds a same-document
    // history entry (#a); the toolbar's Back only changes the fragment (no
    // on_before_browse); the page then tries location='chipper://blocklist'.
    let b = base.clone();
    s.then(300, move |t| {
        t.navigate(var_u32("bl"), &format!("{b}/t.html?t=Evil"))
    });
    // A link to #a clicked with a (synthetic) user gesture, so Chromium keeps the entry.
    s.then(1800, |t| {
        js_in_tab(
            t,
            var_u32("bl"),
            "const a=document.createElement('a');a.href='#a';a.textContent='a';\
             a.style.cssText='position:fixed;left:0;top:0;width:300px;height:300px;display:block';\
             document.body.append(a)",
        )
    });
    s.then(500, |t| {
        activate_app(t);
        click(t, var_u32("bl"), 60, 60);
    });
    s.then(800, |t| {
        set_var("h_before_back", find(t, var_u32("bl")));
        t.go_back(var_u32("bl"));
    });
    s.then(800, |t| {
        set_var("h_after_back", find(t, var_u32("bl")));
        set_var(
            "scheme_h",
            json!(rec(|r| r.scheme_requests.len()).unwrap_or(0)),
        );
        js_in_tab(t, var_u32("bl"), "location.href='chipper://blocklist'");
    });
    s.then(1500, |t| {
        let bl = var_u32("bl");
        let tab = find(t, bl);
        let from = var_u32("scheme_h") as usize;
        let served: usize = rec(|r| {
            r.scheme_requests[from..]
                .iter()
                .filter(|x| x.0.starts_with("chipper://blocklist"))
                .count()
        })
        .unwrap_or(0);
        query(t, bl, "H1", r#"{"op":"blocklist.list"}"#);
        set_var("h_tab", tab.clone());
        set_var("h_served", json!(served));
    });
    s.then(700, |t| {
        let bl = var_u32("bl");
        let tab = var("h_tab");
        let back = var("h_after_back");
        check(
            "t7_h_same_document_back_leaves_no_allowance",
            var("h_before_back")["url"].as_str().is_some_and(|u| u.ends_with("t.html?t=Evil#a"))
                && back["url"].as_str().is_some_and(|u| u.ends_with("t.html?t=Evil"))
                && tab["url"].as_str().is_some_and(|u| u.contains("t.html?t=Evil"))
                && var("h_served") == 0
                && bridge_sender_of(t, bl).is_none()
                && page(t, bl, "H1") == json!({"nobridge": true}),
            json!({"before_back": var("h_before_back"), "after_back": back, "after_script": tab, "served": var("h_served"),
                   "query": page(t, bl, "H1")}),
        );
    });

    // ---------------------------------------------------------- notice (auto-dismiss)
    s.then(300, |t| t.notice("Task 7 notice check"));
    s.then(600, |_| {
        js_in_toolbar("document.title='NOTICE7:'+document.getElementById('notice').textContent")
    });
    s.then(5600, |_| {
        js_in_toolbar("document.title='NOTICE7B:'+document.getElementById('notice').textContent")
    });
    s.then(500, |_| {
        let a = last_toolbar_title("NOTICE7:");
        let b = last_toolbar_title("NOTICE7B:");
        check(
            "t7_notice_shown_then_dismissed_after_5s",
            a.as_deref() == Some("NOTICE7:Task 7 notice check")
                && b.as_deref() == Some("NOTICE7B:"),
            json!({"shown": a, "after_6s": b}),
        );
    });

    // ---------------------------------------------------------- (f) bookmarks
    let b = base.clone();
    s.then(200, move |t| {
        // Start from no bookmark, then star two pages.
        for x in t.bookmarks() {
            let _ = t.remove_bookmark(&x.url);
        }
        let p = var_u32("p7");
        t.navigate(p, &format!("{b}/t.html?t=Release%20notes"));
        t.activate(p);
    });
    s.then(1500, |t| open_menu(t, ""));
    s.then(1800, |_| {
        js_in_toolbar("document.getElementById('star').click()")
    });
    s.then(1000, |_| {
        js_in_toolbar(
            "document.title='STAR:'+document.getElementById('star').getAttribute('aria-pressed')",
        )
    });
    let b = base.clone();
    s.then(500, move |t| {
        let p = var_u32("p7");
        set_var("star_dom", json!(last_toolbar_title("STAR:")));
        set_var("bm_tab", find(t, p));
        t.navigate(p, &format!("{b}/t.html?t=Design%20review"));
    });
    s.then(1500, |_| {
        js_in_toolbar("document.getElementById('star').click()")
    });
    s.then(800, |t| open_menu(t, ""));
    s.then(1800, |t| {
        let file = profile_file("bookmarks.json");
        let mem = t.bookmarks();
        let fresh = std::env::var_os("CHIPPER_PROFILE_DIR")
            .map(|d| crate::bookmark_store::BookmarkStore::open(std::path::Path::new(&d).join("bookmarks.json")).list())
            .unwrap_or_default();
        let m = menus();
        let empty_menu = m.len() >= 2
            && m[m.len() - 2]
                == crate::bookmarks_menu::plan(&[]);
        let full_menu = m.last().is_some_and(|l| {
            matches!(&l[..], [Line::Item { label: a, .. }, Line::Item { label: b, .. }, Line::Separator, Line::Sub { items, .. }]
                if a == "Release notes" && b == "Design review" && items.len() == 2)
        });
        check(
            "t7_f_star_bookmarks_and_persists",
            var("star_dom") == "STAR:true"
                && var("bm_tab")["bookmarked"] == true
                && mem.len() == 2
                && fresh == mem
                && file.contains("t.html?t=Release%20notes")
                && file.contains("t.html?t=Design%20review"),
            json!({"star": var("star_dom"), "tab": var("bm_tab"), "memory": mem, "reloaded_from_disk": fresh}),
        );
        check(
            "t7_f_native_menu_lists_bookmarks",
            empty_menu && full_menu,
            json!({"menus": format!("{m:?}")}),
        );
        js_in_toolbar(
            "cefQuery({request:'{\"op\":\"bookmark.list\"}',onSuccess:x=>document.title='BML:'+x,\
             onFailure:(c,m)=>document.title='BML:err:'+m})",
        );
    });
    s.then(600, |t| {
        set_var("bml", json!(last_toolbar_title("BML:")));
        let url = t
            .bookmarks()
            .first()
            .map(|b| b.url.clone())
            .unwrap_or_default();
        set_var("bm_removed", json!(url));
        let code = format!(
            "cefQuery({{request:JSON.stringify({{op:'bookmark.remove',url:{u}}}),\
             onSuccess:x=>document.title='BMR:'+x,onFailure:(c,m)=>document.title='BMR:err:'+m}})",
            u = js_str(&url)
        );
        if let Some(f) = t.toolbar().browser().and_then(|b| b.main_frame()) {
            f.execute_java_script(Some(&CefString::from(code.as_str())), None, 0);
        }
    });
    s.then(800, |t| {
        let removed = var("bm_removed").as_str().unwrap_or_default().to_string();
        let file = profile_file("bookmarks.json");
        let mem = t.bookmarks();
        let bml = var("bml");
        check(
            "t7_f_list_and_remove_round_trip",
            bml.as_str()
                .is_some_and(|s| s.starts_with("BML:[") && s.contains("Release notes"))
                && last_toolbar_title("BMR:").as_deref() == Some("BMR:ok")
                && mem.len() == 1
                && !removed.is_empty()
                && !file.contains(&removed)
                && find(t, var_u32("p7"))["bookmarked"] == true,
            json!({"list_reply": bml, "removed": removed, "left": mem}),
        );
    });

    // ---------------------------------------------------------- replaced page
    // The blocklist page in tab bl, then the address typed in another tab: that tab
    // becomes the Blocklist tab and the first page says it was replaced.
    s.then(300, |_| {
        js_in_toolbar("document.getElementById('blocklist').click()")
    });
    s.then(1800, |t| {
        set_var("r_old", json!(var_u32("bl")));
        let n = t.new_tab("about:blank");
        set_var("r_new", json!(n));
    });
    s.then(1200, |t| {
        t.navigate(var_u32("r_new"), "chipper://blocklist")
    });
    s.then(1800, |t| {
        js_in_tab(t, var_u32("r_old"), DOM);
        query(t, var_u32("r_old"), "R1", r#"{"op":"blocklist.list"}"#);
    });
    s.then(800, |t| {
        let old = var_u32("r_old");
        let q = page(t, old, "R1");
        set_var("r_query", q);
        js_in_tab(t, old, "document.title='BANNER:'+JSON.stringify(document.getElementById('locked-text').textContent+'|'+document.getElementById('pattern').disabled)");
    });
    s.then(600, |t| {
        let (old, new) = (var_u32("r_old"), var_u32("r_new"));
        let banner = page(t, old, "BANNER");
        check(
            "t7_replaced_page_says_so",
            bl_id(t) == new
                && var("r_query") == json!({"err": crate::blocklist_ops::REPLACED})
                && banner.as_str().is_some_and(|b| {
                    b.starts_with(crate::blocklist_ops::REPLACED) && b.ends_with("|true")
                })
                && find(t, new)["url"] == BLOCKLIST_URL,
            json!({"query": var("r_query"), "banner": banner, "new_tab": find(t, new)}),
        );
    });

    // ---------------------------------------------------------- screenshots
    for dark in [false, true] {
        shots(&mut s, &base, dark);
    }

    let base_final = base.to_string();
    s.then(1000, move |_| {
        log(format!(
            "task7 trace {}",
            rec7(|r| json!({"dropped": r.dropped, "refused": r.refused.len(), "registered": r.registered}))
                .unwrap_or(Value::Null)
        ));
        if std::env::var("CHIPPER_SELFTEST_ONLY").as_deref() == Ok("task7") {
            report();
            window::request_quit();
        } else {
            // The final-fix part runs last and ends the run.
            super::final_fix::start(&base_final);
        }
    });
}

pub(super) fn titled(base: &str, title: &str) -> String {
    format!("{base}/t.html?t={}", title.replace(' ', "%20"))
}

/// One theme's screenshots. Leaves 3 ordinary tabs and the blocklist list as the bench
/// file had it.
fn shots(s: &mut Seq, base: &str, dark: bool) {
    let th = if dark { "dark" } else { "light" };
    let b = base.to_string();
    s.then(500, move |t| {
        let old: Vec<u32> = t.snapshot().iter().map(|x| x.id).collect();
        let first = t.new_tab(&titled(&b, "Release notes"));
        for id in old {
            t.close(id);
        }
        set_var("s1", json!(first));
        theme(t, dark);
    });
    s.then(500, move |t| {
        js_in_toolbar(
            "document.title='SCHEME:'+matchMedia('(prefers-color-scheme: dark)').matches",
        );
        log(format!(
            "INFO {th}: app appearance + emulation set, tabs={}",
            tab_count(t)
        ));
    });
    s.then(1500, move |t| {
        emulate_all(t, dark);
        log(format!(
            "INFO {th}: toolbar reports {:?}",
            last_toolbar_title("SCHEME:")
        ));
        shot(t, &format!("{th}-01-toolbar-1-tab"));
        let b = var("base7").as_str().unwrap_or_default().to_string();
        set_var(
            "s2",
            json!(t.new_tab(&titled(&b, "Quarterly planning notes"))),
        );
        set_var(
            "s3",
            json!(t.new_tab(&titled(&b, "Design review: tab strip and address field"))),
        );
        t.activate(var_u32("s2"));
    });
    s.then(1800, move |t| {
        emulate_all(t, dark);
    });
    s.then(500, move |t| {
        shot(t, &format!("{th}-02-toolbar-3-tabs"));
        t.toolbar().request_focus();
        js_in_toolbar("document.getElementById('address').focus()");
    });
    s.then(600, move |t| {
        shot(t, &format!("{th}-03-address-focused"));
        js_in_toolbar("document.getElementById('address').blur()");
        let id = var_u32("s2");
        t.navigate(id, "http://ads.test.example/");
    });
    s.then(700, move |t| {
        shot(t, &format!("{th}-04-notice"));
        if !dark {
            js_in_toolbar(TARGETS);
        }
        for x in t.bookmarks() {
            let _ = t.remove_bookmark(&x.url);
        }
        open_menu(t, &format!("{th}-05-bookmarks-menu-empty"));
    });
    s.then(2200, move |t| {
        t.activate(var_u32("s1"));
    });
    s.then(600, move |t| {
        if !dark {
            let r = last_toolbar_title("TARGETS:");
            check(
                "t7_toolbar_targets_at_least_36px",
                r.as_deref() == Some("TARGETS:[]"),
                json!(r),
            );
        }
        let _ = t.toggle_bookmark();
        t.activate(var_u32("s3"));
    });
    s.then(600, move |t| {
        let _ = t.toggle_bookmark();
    });
    s.then(500, move |t| {
        open_menu(t, &format!("{th}-06-bookmarks-menu-entries"));
    });
    s.then(2200, move |t| {
        shot(t, &format!("{th}-07-star-on"));
        // Blocklist page with entries: one disabled, one with a path (HTTP only).
        service().edit(|l| {
            let _ = l.add("tracker.example.net");
            let _ = l.set_enabled("tracker.example.net", false);
        });
        js_in_toolbar("document.getElementById('blocklist').click()");
    });
    s.then(1500, move |t| {
        // Fresh page (the checks above wrote into its title), in this theme.
        t.reload(bl_id(t));
    });
    s.then(1200, move |t| {
        emulate_all(t, dark);
        ui_add(t, bl_id(t), "cdn.example.org/pixel");
    });
    s.then(900, move |t| {
        shot(t, &format!("{th}-08-blocklist-entries"));
        if !dark {
            js_in_tab(t, bl_id(t), TARGETS);
        }
    });
    s.then(300, move |t| {
        if !dark {
            let r = find(t, bl_id(t))["title"].clone();
            check(
                "t7_blocklist_targets_at_least_36px",
                r == "TARGETS:[]",
                json!(r),
            );
        }
        ui_add(t, bl_id(t), "not a host!!")
    });
    s.then(800, move |t| {
        shot(t, &format!("{th}-09-blocklist-error"));
        let all: Vec<String> =
            service().read(|l| l.entries().into_iter().map(|e| e.pattern).collect());
        set_var("bl_saved", json!(all));
        service().edit(|l| {
            for p in &all {
                let _ = l.remove(p);
            }
        });
        t.reload(bl_id(t));
    });
    s.then(1500, move |t| {
        shot(t, &format!("{th}-10-blocklist-empty"));
        // Back to the bench list.
        service().edit(|l| {
            for p in ["ads.test.example", "paths.test.example/blocked"] {
                let _ = l.add(p);
            }
        });
        let b = var("base7").as_str().unwrap_or_default().to_string();
        let names = [
            "Inbox",
            "Calendar",
            "Docs",
            "Release notes",
            "Roadmap",
            "Changelog",
            "Status",
            "Design system",
            "Weekly sync",
            "Hiring plan",
            "Budget",
            "Incident review",
            "Search results",
            "Maps",
            "Translate",
            "Weather",
            "News",
            "Wiki",
            "Forum",
            "Video",
            "Music",
            "Shop",
        ];
        for n in names {
            t.new_tab(&titled(&b, n));
        }
    });
    s.then(3000, move |t| {
        emulate_all(t, dark);
    });
    s.then(500, move |t| {
        shot(t, &format!("{th}-11-toolbar-{}-tabs", tab_count(t)));
        let w = t.window().bounds();
        set_var("w_before", json!([w.x, w.y, w.width, w.height]));
        t.window().set_bounds(Some(&Rect {
            x: w.x,
            y: w.y,
            width: 900,
            height: w.height,
        }));
    });
    s.then(1200, move |t| {
        shot(t, &format!("{th}-12-900px-{}-tabs", tab_count(t)));
        let ids: Vec<u32> = t.snapshot().iter().map(|x| x.id).collect();
        // Keep the first three ordinary tabs.
        for id in ids.into_iter().skip(3) {
            t.close(id);
        }
    });
    s.then(1200, move |t| {
        shot(t, &format!("{th}-13-900px-3-tabs"));
        let w = var("w_before");
        let n = |i: usize| w[i].as_i64().unwrap_or(0) as i32;
        t.window().set_bounds(Some(&Rect {
            x: n(0),
            y: n(1),
            width: n(2),
            height: n(3),
        }));
        for x in t.bookmarks() {
            let _ = t.remove_bookmark(&x.url);
        }
    });
    s.then(800, |_| ());
}
