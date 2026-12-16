//! Task 6 part of the debug selftest: HTML fullscreen inside the window, F11 / Ctrl+Cmd+F
//! / the toolbar button (OS fullscreen), the native macOS route (green button), Escape,
//! tab close / crash / switch during a video, cross-origin iframes. Needs the bench pages
//! `fs.html` (a looping `clip.webm` `<video>`, a `<div>`, a cross-origin
//! `<iframe allow="fullscreen">` and one without it) and `frame.html`, served at the
//! `SHIPER_SELFTEST` base URL, with `SHIPER_SELFTEST_HOST_RULES` mapping
//! `*.test.example` to the bench server. `SHIPER_SELFTEST_SHOTS=<dir>`: a window
//! screenshot (`screencapture -l`) per state. Ends the run (report + quit).

use super::{at, check, find, js_in_tab, log, report, set_var, var, var_u32};
use crate::client::Kind;
use crate::fullscreen_plan::{KeyAction, Step, flags, vk};
use crate::tabs::TabManager;
use crate::window;
use cef::*;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{ClassType, msg_send};
use objc2_app_kit::{NSView, NSWindow, NSWindowStyleMask};
use serde_json::{Value, json};
use std::sync::Mutex;

#[derive(Default)]
struct Rec6 {
    /// (kind, browser, key code, modifiers, action)
    keys: Vec<Value>,
    /// (browser, fullscreen)
    html: Vec<(i32, bool)>,
    terminated: Vec<i32>,
    steps: Vec<String>,
    /// (completed, is_fullscreen, bounds)
    transitions: Vec<Value>,
}

static REC6: Mutex<Option<Rec6>> = Mutex::new(None);

fn rec6<R>(f: impl FnOnce(&mut Rec6) -> R) -> Option<R> {
    super::base()?;
    let mut g = REC6.lock().ok()?;
    Some(f(g.get_or_insert_with(Rec6::default)))
}

fn r(b: &Rect) -> Value {
    json!([b.x, b.y, b.width, b.height])
}

fn same(a: &Rect, b: &Rect) -> bool {
    (a.x, a.y, a.width, a.height) == (b.x, b.y, b.width, b.height)
}

// ------------------------------------------------------------------ hooks

pub fn on_html_fullscreen(browser: i32, on: bool) {
    log(format!(
        "on_fullscreen_mode_change b{browser} fullscreen={on}"
    ));
    rec6(|r| r.html.push((browser, on)));
}

pub fn on_render_terminated(browser: i32) {
    log(format!("on_render_process_terminated b{browser}"));
    rec6(|r| r.terminated.push(browser));
}

pub fn on_fullscreen_key(
    kind: Kind,
    browser: i32,
    code: i32,
    mods: u32,
    action: Option<KeyAction>,
) {
    log(format!(
        "fullscreen key {kind:?} b{browser} vk={code:#x} mods={mods:#x} -> {action:?}"
    ));
    rec6(|r| {
        r.keys.push(json!([
            format!("{kind:?}"),
            browser,
            code,
            mods,
            format!("{action:?}")
        ]))
    });
}

pub fn on_fullscreen_steps(steps: &[Step]) {
    log(format!("fullscreen steps {steps:?}"));
    rec6(|r| r.steps.extend(steps.iter().map(|s| format!("{s:?}"))));
}

pub fn on_window_fullscreen_transition(completed: bool, is_fullscreen: bool, bounds: &Rect) {
    log(format!(
        "window fullscreen transition completed={completed} is_fullscreen={is_fullscreen} bounds={:?}",
        (bounds.x, bounds.y, bounds.width, bounds.height)
    ));
    rec6(|x| {
        x.transitions
            .push(json!([completed, is_fullscreen, r(bounds)]))
    });
}

// ------------------------------------------------------------------ helpers

/// The NSWindow behind the CEF window (`window_handle()` is its content NSView on macOS).
pub(super) fn ns_window(w: &Window) -> Option<Retained<NSWindow>> {
    let h = w.window_handle() as *mut AnyObject;
    // SAFETY: CEF hands out a live Cocoa object (or null); its class is checked first.
    let obj = unsafe { h.as_ref()? };
    let is_window: bool = unsafe { msg_send![obj, isKindOfClass: NSWindow::class()] };
    if is_window {
        return unsafe { Retained::retain(h as *mut NSWindow) };
    }
    let is_view: bool = unsafe { msg_send![obj, isKindOfClass: NSView::class()] };
    if !is_view {
        return None;
    }
    unsafe { &*(h as *const NSView) }.window()
}

fn behavior(w: &Window) -> Option<usize> {
    ns_window(w).map(|n| unsafe { msg_send![&*n, collectionBehavior] })
}

fn ns_fullscreen(w: &Window) -> Option<bool> {
    ns_window(w).map(|n| n.styleMask().contains(NSWindowStyleMask::FullScreen))
}

/// The native green button: `-[NSButton performClick:]` on the window's zoom button
/// (`NSWindowZoomButton` = 2), i.e. what a click on it does.
fn native_toggle(w: &Window) {
    let Some(n) = ns_window(w) else { return };
    let behavior: usize = unsafe { msg_send![&*n, collectionBehavior] };
    let class = n.class().name().to_string_lossy().to_string();
    let button: *mut AnyObject = unsafe { msg_send![&*n, standardWindowButton: 2usize] };
    log(format!(
        "native green button: window class {class}, collectionBehavior {behavior:#x}, zoom button {}",
        !button.is_null()
    ));
    if let Some(b) = unsafe { button.as_ref() } {
        let _: () = unsafe { msg_send![b, performClick: std::ptr::null::<AnyObject>()] };
    }
}

fn frontmost_app() -> String {
    std::process::Command::new("/bin/sh")
        .arg("-c")
        .arg("lsappinfo info -only name \"$(lsappinfo front)\"")
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .unwrap_or_default()
}

/// Brings the app and its window to the front, as the user's own click does.
/// `activateIgnoringOtherApps:` has no effect on recent macOS (cooperative activation),
/// so the running bundle is "opened" through LaunchServices, which activates it.
pub(super) fn activate_app(t: &TabManager) {
    let active: bool = objc2::MainThreadMarker::new()
        .map(|m| unsafe { msg_send![&*objc2_app_kit::NSApp(m), isActive] })
        .unwrap_or(false);
    log(format!(
        "app active={active}, frontmost: {}",
        frontmost_app()
    ));
    // Never without the bench profile: a process started by LaunchServices would then
    // hit this instance's profile lock and hand over to it (no second instance).
    if !active
        && let Some(profile) = std::env::var_os("SHIPER_PROFILE_DIR")
        && let Some(bundle) = std::env::current_exe()
            .ok()
            .and_then(|e| e.ancestors().nth(3).map(|p| p.to_path_buf()))
    {
        let mut env = std::ffi::OsString::from("SHIPER_PROFILE_DIR=");
        env.push(profile);
        let _ = std::process::Command::new("/usr/bin/open")
            .arg("--env")
            .arg(env)
            .arg(&bundle)
            .status();
    }
    t.window().activate();
}

/// Window screenshot into `SHIPER_SELFTEST_SHOTS` (if set).
pub(super) fn shot(t: &TabManager, name: &str) {
    let Some(dir) = std::env::var_os("SHIPER_SELFTEST_SHOTS") else {
        return;
    };
    let Some(n) = ns_window(t.window()) else {
        return;
    };
    let path = std::path::Path::new(&dir).join(format!("{name}.png"));
    // Synchronous: the capture must show this state, not the next step's.
    let res = std::process::Command::new("/usr/sbin/screencapture")
        .arg("-x")
        .arg("-o")
        .arg(format!("-l{}", n.windowNumber()))
        .arg(&path)
        .status();
    log(format!(
        "screenshot {} ({:?})",
        path.display(),
        res.map(|s| s.success())
    ));
}

/// Screenshots of every window of the app (the main window and any child window, such as a
/// Views overlay), `<name>-<n>.png`. Only the app's own windows are captured.
pub(super) fn shot_all(t: &TabManager, name: &str) {
    let Some(dir) = std::env::var_os("SHIPER_SELFTEST_SHOTS") else {
        return;
    };
    let _ = t;
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        return;
    };
    let app = objc2_app_kit::NSApp(mtm);
    let windows: Retained<AnyObject> = unsafe { msg_send![&*app, windows] };
    let n: usize = unsafe { msg_send![&*windows, count] };
    for i in 0..n {
        let w: Retained<AnyObject> = unsafe { msg_send![&*windows, objectAtIndex: i] };
        let num: isize = unsafe { msg_send![&*w, windowNumber] };
        let visible: bool = unsafe { msg_send![&*w, isVisible] };
        let frame: objc2_foundation::NSRect = unsafe { msg_send![&*w, frame] };
        log(format!(
            "window {i}: number={num} visible={visible} frame={:?}",
            (
                frame.origin.x,
                frame.origin.y,
                frame.size.width,
                frame.size.height
            )
        ));
        if visible && num > 0 {
            let path = std::path::Path::new(&dir).join(format!("{name}-{i}.png"));
            let _ = std::process::Command::new("/usr/sbin/screencapture")
                .arg("-x")
                .arg("-o")
                .arg(format!("-l{num}"))
                .arg(&path)
                .status();
        }
    }
}

/// Forgets the key log (a part of the bench starting from a clean slate).
pub(super) fn clear_keys() {
    rec6(|r| r.keys.clear());
}

/// A click as a user makes it: the view gets the keyboard focus, then the mouse events.
pub(super) fn click(t: &TabManager, id: u32, x: i32, y: i32) {
    if let Some(v) = t.view(id) {
        v.request_focus();
    }
    if let Some(host) = t.browser(id).and_then(|b| b.host()) {
        host.set_focus(1);
        let e = MouseEvent { x, y, modifiers: 0 };
        host.send_mouse_move_event(Some(&e), 0);
        host.send_mouse_click_event(Some(&e), MouseButtonType::LEFT, 0, 1);
        host.send_mouse_click_event(Some(&e), MouseButtonType::LEFT, 1, 1);
    }
}

pub(super) fn key(t: &TabManager, code: i32, mods: u32) {
    log(format!(
        "Window::send_key_press vk={code:#x} flags={mods:#x}"
    ));
    t.window().send_key_press(code, mods);
}

/// A real AppKit key press (keyDown + keyUp `NSEvent`s posted to the app queue), for
/// shortcuts `Window::send_key_press` cannot express (it has no Cmd flag).
/// `mac_code`: kVK_* virtual key; `flags`: NSEventModifierFlags.
pub(super) fn ns_key(t: &TabManager, mac_code: u16, chars: &str, plain: &str, flags: usize) {
    let Some(n) = ns_window(t.window()) else {
        return;
    };
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        return;
    };
    let app = objc2_app_kit::NSApp(mtm);
    log(format!("NSEvent key kVK={mac_code:#x} flags={flags:#x}"));
    for kind in [10usize, 11usize] {
        // NSEventTypeKeyDown = 10, NSEventTypeKeyUp = 11.
        let c = objc2_foundation::NSString::from_str(chars);
        let p = objc2_foundation::NSString::from_str(plain);
        let ev: *mut AnyObject = unsafe {
            msg_send![objc2_app_kit::NSEvent::class(),
                keyEventWithType: kind,
                location: objc2_foundation::NSPoint::new(10.0, 10.0),
                modifierFlags: flags,
                timestamp: 0.0f64,
                windowNumber: n.windowNumber(),
                context: std::ptr::null::<AnyObject>(),
                characters: &*c,
                charactersIgnoringModifiers: &*p,
                isARepeat: false,
                keyCode: mac_code]
        };
        if let Some(ev) = unsafe { ev.as_ref() } {
            let _: () = unsafe { msg_send![&*app, postEvent: ev, atStart: false] };
        }
    }
}

/// NSEventModifierFlags.
const NS_CONTROL: usize = 1 << 18;
pub(super) const NS_COMMAND: usize = 1 << 20;
const NS_FUNCTION: usize = 1 << 23;
/// kVK_ANSI_F, kVK_F11.
const KVK_F: u16 = 0x03;
const KVK_F11: u16 = 0x67;

pub(super) fn devtools(t: &TabManager, id: u32, msg: &str) {
    if let Some(host) = t.browser(id).and_then(|b| b.host()) {
        let ok = host.send_dev_tools_message(Some(msg.as_bytes()));
        log(format!("devtools -> tab {id}: {msg} (sent={ok})"));
    }
}

fn page(t: &TabManager, id: u32, tag: &str) -> Value {
    find(t, id)["title"]
        .as_str()
        .and_then(|s| s.strip_prefix(&format!("{tag}:")))
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or(Value::Null)
}

/// Window, toolbar, active tab and controller state.
fn layout(t: &TabManager) -> Value {
    let w = t.window();
    let client = w.client_area_bounds_in_screen();
    let active = t.active_id();
    let view = active.and_then(|id| t.view(id));
    let tab = view.map(|v| v.bounds_in_screen());
    let below = Rect {
        x: client.x,
        y: client.y + window::TOOLBAR_HEIGHT,
        width: client.width,
        height: client.height - window::TOOLBAR_HEIGHT,
    };
    let st = t.fullscreen().state();
    let focused = w
        .focused_view()
        .and_then(|v| v.as_browser_view())
        .and_then(|b| b.browser())
        .map(|b| b.identifier());
    json!({
        "collection_behavior": behavior(w),
        "focused_browser": focused,
        "toolbar_browser": t.toolbar().browser().map(|b| b.identifier()),
        "active_browser": active.and_then(|id| t.browser(id)).map(|b| b.identifier()),
        "window": r(&w.bounds()),
        "client": r(&client),
        "tab": tab.as_ref().map(r),
        "toolbar_visible": t.toolbar().is_visible() == 1,
        "window_is_fullscreen": w.is_fullscreen() == 1,
        "ns_style_fullscreen": ns_fullscreen(w),
        "tab_fills_window": tab.as_ref().is_some_and(|b| same(b, &client)),
        "tab_below_toolbar": tab.as_ref().is_some_and(|b| same(b, &below)),
        "tab_has_focus": view.map(|v| v.has_focus() == 1),
        "active": active,
        "html_tab": st.html_fullscreen_tab,
        "user_os": st.user_os_fullscreen,
        "os": st.os_fullscreen,
    })
}

/// In-window HTML fullscreen: OS window untouched, toolbar hidden, tab = content area.
fn in_window(l: &Value, tab: u32) -> bool {
    l["window_is_fullscreen"] == false
        && l["ns_style_fullscreen"] == false
        && l["toolbar_visible"] == false
        && l["tab_fills_window"] == true
        && l["html_tab"] == tab
}

/// Normal layout: toolbar shown, the tab exactly below it, focus on the tab.
fn normal(l: &Value) -> bool {
    l["toolbar_visible"] == true
        && l["tab_below_toolbar"] == true
        && l["html_tab"].is_null()
        && l["tab_has_focus"] == true
}

fn os_on(l: &Value) -> bool {
    l["window_is_fullscreen"] == true
        && l["ns_style_fullscreen"] == true
        && l["os"] == true
        && l["user_os"] == true
}

fn os_off(l: &Value) -> bool {
    l["window_is_fullscreen"] == false
        && l["ns_style_fullscreen"] == false
        && l["os"] == false
        && l["user_os"] == false
}

fn steps_since(mark: &str) -> Vec<String> {
    let n = var(mark).as_u64().unwrap_or(0) as usize;
    rec6(|r| r.steps.iter().skip(n).cloned().collect()).unwrap_or_default()
}

fn mark(name: &str) {
    let n = rec6(|r| r.steps.len()).unwrap_or(0);
    set_var(name, json!(n));
}

pub(super) fn keys_seen(code: i32) -> Vec<Value> {
    rec6(|r| r.keys.iter().filter(|k| k[2] == code).cloned().collect()).unwrap_or_default()
}

/// Absolute schedule: each step runs `delay` ms after the previous one.
pub(super) struct Seq(pub(super) i64);

impl Seq {
    pub(super) fn then(&mut self, delay: i64, f: impl FnOnce(&mut TabManager) + 'static) {
        self.0 += delay;
        at(self.0, f);
    }
}

pub(super) const VIDEO: (i32, i32) = (240, 135);
const DIV: (i32, i32) = (600, 75);
const IFRAME_ALLOW: (i32, i32) = (240, 435);
const IFRAME_NO_ALLOW: (i32, i32) = (650, 400);
/// macOS fullscreen animations take about a second.
pub(super) const OS_WAIT: i64 = 3000;

// ------------------------------------------------------------------ scenario

pub fn start(base: &str) {
    log("task6 scenario start");
    let base = base.to_string();
    let mut s = Seq(0);

    let b = base.clone();
    s.then(0, move |t| {
        // Window-level keys and user activation need the key window of the active app
        // (a long run on a machine in use can lose it, measured in the chained run).
        activate_app(t);
        set_var("orig_bounds", r(&t.window().bounds()));
        set_var("a6", json!(t.new_tab(&format!("{b}/fs.html"))));
        set_var("base6", json!(b));
    });
    s.then(3500, |t| {
        let a = var_u32("a6");
        log(format!(
            "frontmost before the first click: {}",
            frontmost_app()
        ));
        let l = layout(t);
        check(
            "fs_baseline_normal_layout",
            normal(&l) && os_off(&l) && t.active_id() == Some(a),
            l,
        );
        shot(t, "0-normal");
        click(t, a, VIDEO.0, VIDEO.1);
    });
    // (a) <video> requestFullscreen: in the window, not the OS.
    s.then(1500, |t| js_in_tab(t, var_u32("a6"), "report('A1')"));
    s.then(500, |t| {
        let a = var_u32("a6");
        let l = layout(t);
        let p = page(t, a, "A1");
        let tab_w = l["tab"][2].clone();
        let tab_h = l["tab"][3].clone();
        check(
            "a_video_fullscreen_fills_window_not_os",
            in_window(&l, a)
                && p["fs"] == "v"
                && p["w"] == tab_w
                && p["h"] == tab_h
                && p["vw"] == tab_w
                && p["vt"].as_f64().is_some_and(|x| x > 0.0)
                && p["paused"] == false
                && l["tab_has_focus"] == true,
            json!({"layout": l, "page": p}),
        );
        shot(t, "a-video-in-window");
        // (b) resize the window during the video.
        let o = &var("orig_bounds");
        let nb = Rect {
            x: o[0].as_i64().unwrap_or(0) as i32 + 40,
            y: o[1].as_i64().unwrap_or(0) as i32 + 40,
            width: 1000,
            height: 640,
        };
        t.window().set_bounds(Some(&nb));
    });
    s.then(1200, |t| js_in_tab(t, var_u32("a6"), "report('A2')"));
    s.then(500, |t| {
        let a = var_u32("a6");
        let l = layout(t);
        let p = page(t, a, "A2");
        check(
            "b_resize_during_video_tab_still_fills",
            in_window(&l, a)
                && l["window"][2] == 1000
                && p["fs"] == "v"
                && p["w"] == l["tab"][2]
                && p["h"] == l["tab"][3]
                && p["vw"] == l["tab"][2],
            json!({"layout": l, "page": p}),
        );
        shot(t, "b-resized-video");
        // (c) Escape, synthesized at the window level (the focused view gets it).
        key(t, vk::ESCAPE, 0);
    });
    s.then(1500, |t| js_in_tab(t, var_u32("a6"), "report('A3')"));
    s.then(500, |t| {
        let a = var_u32("a6");
        let l = layout(t);
        let p = page(t, a, "A3");
        let esc = keys_seen(vk::ESCAPE);
        check(
            "c_escape_exits_video_toolbar_back",
            normal(&l)
                && p["fs"].is_null()
                && p["h"] == l["tab"][3]
                && esc
                    .iter()
                    .any(|k| k[0] == "Tab" && k[4] == "Some(ExitHtmlFullscreen)"),
            json!({"layout": l, "page": p, "escape_keys": esc}),
        );
        shot(t, "c-after-escape");
        let o = var("orig_bounds");
        let ob = Rect {
            x: o[0].as_i64().unwrap_or(0) as i32,
            y: o[1].as_i64().unwrap_or(0) as i32,
            width: o[2].as_i64().unwrap_or(0) as i32,
            height: o[3].as_i64().unwrap_or(0) as i32,
        };
        t.window().set_bounds(Some(&ob));
        js_in_tab(t, a, "window.mode='div'");
    });
    s.then(800, |t| click(t, var_u32("a6"), DIV.0, DIV.1));
    s.then(1500, |t| js_in_tab(t, var_u32("a6"), "report('A4')"));
    s.then(500, |t| {
        let a = var_u32("a6");
        let l = layout(t);
        let p = page(t, a, "A4");
        check(
            "c_div_fullscreen_in_window",
            in_window(&l, a) && p["fs"] == "d" && p["w"] == l["tab"][2] && p["h"] == l["tab"][3],
            json!({"layout": l, "page": p}),
        );
        shot(t, "c-div-in-window");
        js_in_tab(t, a, "document.exitFullscreen()");
    });
    s.then(1500, |t| js_in_tab(t, var_u32("a6"), "report('A5')"));
    s.then(500, |t| {
        let a = var_u32("a6");
        let l = layout(t);
        let p = page(t, a, "A5");
        check(
            "c_document_exit_fullscreen_toolbar_back",
            normal(&l) && p["fs"].is_null() && p["h"] == l["tab"][3],
            json!({"layout": l, "page": p}),
        );
        // (d) F11.
        set_var("pre_f11", r(&t.window().bounds()));
        js_in_tab(t, a, "window.mode='video'");
        key(t, vk::F11, 0);
    });
    s.then(OS_WAIT, |t| {
        let l = layout(t);
        let f11 = keys_seen(vk::F11);
        check(
            "d_f11_enters_os_fullscreen",
            os_on(&l)
                && l["toolbar_visible"] == true
                && f11
                    .iter()
                    .any(|k| k[4] == "Some(ToggleOsFullscreen)"),
            json!({"layout": l, "f11_keys": f11, "saved": format!("{:?}", t.fullscreen().saved_bounds())}),
        );
        shot(t, "d1-f11-os-fullscreen");
        click(t, var_u32("a6"), VIDEO.0, VIDEO.1);
    });
    s.then(1500, |t| js_in_tab(t, var_u32("a6"), "report('A6')"));
    s.then(500, |t| {
        let a = var_u32("a6");
        let l = layout(t);
        let p = page(t, a, "A6");
        check(
            "d_video_inside_f11_fills_screen",
            os_on(&l)
                && l["toolbar_visible"] == false
                && l["tab_fills_window"] == true
                && l["html_tab"] == a
                && p["fs"] == "v"
                && p["w"] == l["tab"][2]
                && p["h"] == l["tab"][3],
            json!({"layout": l, "page": p}),
        );
        shot(t, "d2-video-inside-f11");
        js_in_tab(t, a, "document.exitFullscreen()");
    });
    s.then(1500, |t| {
        let l = layout(t);
        check(
            "d_video_exit_keeps_os_fullscreen",
            os_on(&l)
                && l["toolbar_visible"] == true
                && l["html_tab"].is_null()
                && l["tab_below_toolbar"] == true,
            l,
        );
        shot(t, "d3-video-exit-still-f11");
        // Escape without a video must not leave OS fullscreen.
        key(t, vk::ESCAPE, 0);
    });
    s.then(1500, |t| {
        let l = layout(t);
        check("d_escape_without_video_keeps_os_fullscreen", os_on(&l), l);
        mark("before_f11_off");
        key(t, vk::F11, 0);
    });
    s.then(OS_WAIT, |t| {
        let l = layout(t);
        let pre = var("pre_f11");
        check(
            "d_f11_exit_restores_pre_f11_bounds_exactly",
            os_off(&l) && l["window"] == pre && normal(&l),
            json!({"layout": l, "pre_f11": pre, "steps": steps_since("before_f11_off")}),
        );
        shot(t, "d4-after-f11-off");
        // Ctrl+Cmd+F as a real AppKit event (send_key_press has no Cmd flag).
        set_var("pre_ccf", r(&t.window().bounds()));
        ns_key(t, KVK_F, "\u{6}", "f", NS_CONTROL | NS_COMMAND);
    });
    s.then(OS_WAIT, |t| {
        let l = layout(t);
        let k = keys_seen(vk::F);
        set_var("ccf_on", json!(os_on(&l)));
        let both = flags::CONTROL | flags::COMMAND;
        check(
            "ctrl_cmd_f_enters_os_fullscreen",
            os_on(&l)
                && k.iter().any(|k| {
                    k[3].as_u64().is_some_and(|m| m as u32 & both == both)
                        && k[4] == "Some(ToggleOsFullscreen)"
                }),
            json!({"layout": l, "keys": k}),
        );
        ns_key(t, KVK_F, "\u{6}", "f", NS_CONTROL | NS_COMMAND);
    });
    s.then(OS_WAIT, |t| {
        let l = layout(t);
        let pre = var("pre_ccf");
        check(
            "ctrl_cmd_f_exits_and_restores_bounds",
            os_off(&l) && l["window"] == pre,
            json!({"layout": l, "pre": pre}),
        );
        // F11 while the toolbar has the keyboard focus.
        t.toolbar().request_focus();
        if let Some(h) = t.toolbar().browser().and_then(|b| b.host()) {
            h.set_focus(1);
        }
        set_var("pre_tb", r(&t.window().bounds()));
    });
    s.then(500, |t| {
        set_var("toolbar_focused", json!(t.toolbar().has_focus() == 1));
        key(t, vk::F11, 0);
    });
    s.then(OS_WAIT, |t| {
        let l = layout(t);
        let k = keys_seen(vk::F11);
        check(
            "f11_with_toolbar_focus_toggles_os_fullscreen",
            var("toolbar_focused") == true
                && os_on(&l)
                && k.iter()
                    .any(|k| k[0] == "Toolbar" && k[4] == "Some(ToggleOsFullscreen)"),
            json!({"layout": l, "toolbar_focused": var("toolbar_focused"), "keys": k}),
        );
        // Leave with an AppKit F11 event (fn flag set, as on a Mac keyboard).
        ns_key(t, KVK_F11, "\u{F70E}", "\u{F70E}", NS_FUNCTION);
    });
    s.then(OS_WAIT, |t| {
        let l = layout(t);
        check(
            "f11_with_toolbar_focus_exits",
            os_off(&l) && l["window"] == var("pre_tb"),
            json!({"layout": l, "pre": var("pre_tb")}),
        );
        // (g) the toolbar button -> bridge op os.fullscreen.toggle.
        set_var("pre_g", r(&t.window().bounds()));
        super::js_in_toolbar("document.getElementById('fullscreen').click()");
    });
    s.then(OS_WAIT, |t| {
        let l = layout(t);
        check("g_toolbar_button_bridge_enters_os_fullscreen", os_on(&l), l);
        shot(t, "g-bridge-os-fullscreen");
        super::js_in_toolbar("document.getElementById('fullscreen').click()");
    });
    s.then(OS_WAIT, |t| {
        let l = layout(t);
        check(
            "g_toolbar_button_bridge_exits_and_restores",
            os_off(&l) && l["window"] == var("pre_g"),
            json!({"layout": l, "pre": var("pre_g")}),
        );
        // Native macOS route (what the green button does).
        set_var("pre_native", r(&t.window().bounds()));
        mark("before_native");
        native_toggle(t.window());
    });
    s.then(OS_WAIT, |t| {
        let l = layout(t);
        let steps = steps_since("before_native");
        check(
            "native_green_button_route_is_a_user_os_fullscreen",
            os_on(&l) && !steps.iter().any(|s| s.starts_with("SetWindowFullscreen")),
            json!({"layout": l, "steps": steps}),
        );
        mark("before_native_video");
        click(t, var_u32("a6"), VIDEO.0, VIDEO.1);
    });
    s.then(1500, |t| js_in_tab(t, var_u32("a6"), "report('AN')"));
    s.then(500, |t| {
        let a = var_u32("a6");
        let l = layout(t);
        log(format!("native video page: {}", page(t, a, "AN")));
        let steps = steps_since("before_native_video");
        check(
            "native_route_then_video_not_reverted",
            os_on(&l)
                && l["html_tab"] == a
                && l["toolbar_visible"] == false
                && l["tab_fills_window"] == true
                && !steps.iter().any(|s| s.starts_with("SetWindowFullscreen")),
            json!({"layout": l, "steps": steps}),
        );
        shot(t, "native-video-in-os-fullscreen");
        // Native exit while the video is still in (window) fullscreen.
        mark("before_native_exit");
        native_toggle(t.window());
    });
    s.then(OS_WAIT, |t| {
        let a = var_u32("a6");
        let l = layout(t);
        let pre = var("pre_native");
        check(
            "native_exit_restores_bounds_video_stays_in_window",
            os_off(&l) && l["window"] == pre && in_window(&l, a),
            json!({"layout": l, "pre": pre, "steps": steps_since("before_native_exit")}),
        );
        shot(t, "native-exit-video-in-window");
        key(t, vk::ESCAPE, 0);
    });
    s.then(1500, |t| {
        let l = layout(t);
        check("native_sequence_escape_toolbar_back", normal(&l), l);
        // (e1) close a tab during its video.
        let b = var("base6").as_str().unwrap_or_default().to_string();
        set_var("b6", json!(t.new_tab(&format!("{b}/fs.html"))));
    });
    s.then(3000, |t| click(t, var_u32("b6"), VIDEO.0, VIDEO.1));
    s.then(1500, |t| {
        let b = var_u32("b6");
        let l = layout(t);
        set_var("b6_in_window", json!(in_window(&l, b)));
        shot(t, "e1-before-close");
        t.close(b);
    });
    s.then(1000, |t| {
        let l = layout(t);
        check(
            "e_close_tab_during_video_toolbar_back",
            var("b6_in_window") == true && normal(&l) && l["active"] == var("a6"),
            json!({"layout": l, "was_in_window": var("b6_in_window")}),
        );
        shot(t, "e1-after-close");
        let b = var("base6").as_str().unwrap_or_default().to_string();
        set_var("c6", json!(t.new_tab(&format!("{b}/fs.html"))));
    });
    // (e2) crash the renderer during the video.
    s.then(3000, |t| click(t, var_u32("c6"), VIDEO.0, VIDEO.1));
    s.then(1500, |t| {
        let c = var_u32("c6");
        set_var("c6_in_window", json!(in_window(&layout(t), c)));
        set_var("c6_bid", json!(t.browser(c).map(|b| b.identifier())));
        devtools(t, c, r#"{"id":9601,"method":"Page.crash"}"#);
    });
    s.then(2000, |t| {
        let c = var_u32("c6");
        let l = layout(t);
        let bid = var("c6_bid");
        let term = rec6(|r| r.terminated.clone()).unwrap_or_default();
        check(
            "e_crash_tab_during_video_toolbar_back",
            var("c6_in_window") == true
                && term.iter().any(|x| json!(x) == bid)
                && l["toolbar_visible"] == true
                && l["html_tab"].is_null()
                && l["active"] == c,
            json!({"layout": l, "was_in_window": var("c6_in_window"), "terminated": term, "crashed_browser": bid}),
        );
        shot(t, "e2-after-crash");
        t.close(c);
        let b = var("base6").as_str().unwrap_or_default().to_string();
        set_var("d6", json!(t.new_tab(&format!("{b}/fs.html"))));
    });
    // Control: the same switch without any fullscreen (d6 focused -> a6 -> d6).
    s.then(3000, |t| {
        t.activate(var_u32("a6"));
    });
    s.then(300, |t| {
        let l = layout(t);
        check(
            "control_switch_without_fullscreen_keeps_focus",
            l["tab_has_focus"] == true && l["focused_browser"] == l["active_browser"],
            l,
        );
        t.activate(var_u32("d6"));
    });
    // (e3) switch tabs during the video.
    s.then(500, |t| click(t, var_u32("d6"), VIDEO.0, VIDEO.1));
    s.then(1500, |t| {
        let d = var_u32("d6");
        set_var("d6_in_window", json!(in_window(&layout(t), d)));
        mark("before_switch");
        t.activate(var_u32("a6"));
        log(format!("after activate: {}", layout(t)));
    });
    // The focus must stay on the newly active tab (the toolbar took it within 30 ms when
    // the old tab was hidden before its fullscreen exit).
    for (delay, tag) in [(30, "f30"), (50, "f80"), (70, "f150"), (150, "f300")] {
        s.then(delay, move |t| {
            let l = layout(t);
            set_var(tag, json!(l["focused_browser"] == l["active_browser"]));
        });
    }
    s.then(900, |t| {
        js_in_tab(t, var_u32("d6"), "report('D1')");
        js_in_tab(t, var_u32("a6"), "report('AF')");
    });
    s.then(500, |t| {
        let d = var_u32("d6");
        let l = layout(t);
        let p = page(t, d, "D1");
        let pa = page(t, var_u32("a6"), "AF");
        log(format!("switch: active page focus {}", pa["focus"]));
        let steps = steps_since("before_switch");
        check(
            "e_switch_tab_exits_old_video_toolbar_back",
            var("d6_in_window") == true
                && ["f30", "f80", "f150", "f300"].iter().all(|k| var(k) == true)
                && normal(&l)
                && l["active"] == var("a6")
                && p["fs"].is_null()
                && steps.first().map(String::as_str) == Some(&format!("ExitHtmlFullscreen({d})")),
            json!({"layout": l, "old_tab_page": p, "steps": steps}),
        );
        shot(t, "e3-after-switch");
        // A hidden tab asking for fullscreen (user gesture via DevTools) is refused.
        mark("before_hidden");
        devtools(
            t,
            d,
            r#"{"id":9602,"method":"Runtime.evaluate","params":{"expression":"document.getElementById('v').requestFullscreen().then(()=>window.rf2='ok',e=>window.rf2='err:'+e.name)","userGesture":true}}"#,
        );
    });
    s.then(1500, |t| js_in_tab(t, var_u32("d6"), "report('D2')"));
    s.then(500, |t| {
        let d = var_u32("d6");
        let l = layout(t);
        let p = page(t, d, "D2");
        let steps = steps_since("before_hidden");
        let html = rec6(|r| r.html.clone()).unwrap_or_default();
        // Either Chromium refuses a hidden page by itself (rf2 = err, no CEF event) or
        // the reducer refuses it (ExitHtmlFullscreen). Never a layout change.
        let by_chromium = p["rf2"].as_str().is_some_and(|x| x.starts_with("err:"));
        let by_reducer = steps.contains(&format!("ExitHtmlFullscreen({d})"));
        check(
            "e_hidden_tab_fullscreen_refused",
            normal(&l)
                && (by_chromium || by_reducer)
                && !steps.iter().any(|s| s.starts_with("Chrome"))
                && p["fs"].is_null(),
            json!({"layout": l, "hidden_page": p, "steps": steps, "html_events": html.len(),
                   "refused_by_chromium": by_chromium, "refused_by_reducer": by_reducer}),
        );
        t.close(d);
    });
    // (f) cross-origin iframe with allow="fullscreen".
    s.then(1000, |t| {
        click(t, var_u32("a6"), IFRAME_ALLOW.0, IFRAME_ALLOW.1)
    });
    s.then(1500, |t| js_in_tab(t, var_u32("a6"), "report('A7')"));
    s.then(500, |t| {
        let a = var_u32("a6");
        let l = layout(t);
        let p = page(t, a, "A7");
        let frame_ok = p["frames"]
            .as_array()
            .is_some_and(|f| f.iter().any(|m| m["who"] == "allow" && m["rf"] == "ok"));
        check(
            "f_cross_origin_iframe_allow_fullscreen_in_window",
            in_window(&l, a) && p["fs"] == "fx" && frame_ok,
            json!({"layout": l, "page": p}),
        );
        shot(t, "f-iframe-in-window");
        key(t, vk::ESCAPE, 0);
    });
    s.then(1500, |t| js_in_tab(t, var_u32("a6"), "report('A8')"));
    s.then(500, |t| {
        let a = var_u32("a6");
        let l = layout(t);
        let p = page(t, a, "A8");
        let frame_left = p["frames"].as_array().is_some_and(|f| {
            f.iter()
                .any(|m| m["who"] == "allow" && m["change"] == false)
        });
        check(
            "f_cross_origin_iframe_escape_exits",
            normal(&l) && p["fs"].is_null() && frame_left,
            json!({"layout": l, "page": p}),
        );
        mark("before_noallow");
        click(t, a, IFRAME_NO_ALLOW.0, IFRAME_NO_ALLOW.1);
    });
    s.then(1500, |t| js_in_tab(t, var_u32("a6"), "report('A9')"));
    s.then(500, |t| {
        let a = var_u32("a6");
        let l = layout(t);
        let p = page(t, a, "A9");
        let refused = p["frames"].as_array().is_some_and(|f| {
            f.iter()
                .any(|m| m["who"] == "noallow" && m["rf"].as_str().is_some_and(|x| x.starts_with("err:")))
        });
        check(
            "f_cross_origin_iframe_without_allow_refused",
            normal(&l) && p["fs"].is_null() && refused && steps_since("before_noallow").is_empty(),
            json!({"layout": l, "page": p}),
        );
        log(format!("INFO mp4 (H.264) in this CEF build: {}", p["mp4"]));
        set_var("mp4", p["mp4"].clone());
        let all = rec6(|r| {
            json!({"transitions": r.transitions, "html_events": r.html.len(), "keys": r.keys.len()})
        });
        log(format!("task6 trace {}", all.unwrap_or(Value::Null)));
    });
    s.then(500, |_| {
        if std::env::var("SHIPER_SELFTEST_ONLY").as_deref() == Ok("task6") {
            report();
            window::request_quit();
        } else {
            // Task 7 runs next and ends the run.
            super::task7::start(var("base6").as_str().unwrap_or_default());
        }
    });
}
