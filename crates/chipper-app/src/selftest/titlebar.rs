//! Unified title bar part of the debug selftest, run last (`CHIPPER_SELFTEST_ONLY=titlebar`
//! runs it alone). Needs the bench pages `t.html` and `fs.html`. Covers: the NSWindow style
//! (full-size content view, transparent title bar, title still set), the toolbar at the very
//! top of the window, the tab strip's inset past the traffic lights, the draggable regions
//! registered with the window (and that they leave every control out), the traffic lights in
//! page fullscreen and macOS fullscreen, and screenshots (light and dark). Ends the run.

use super::task6::{OS_WAIT, Seq, VIDEO, activate_app, click, key, shot};
use super::task7::{emulate_all, theme, titled};
use super::{check, js_in_toolbar, last_toolbar_title, log, report, set_var, var, var_u32};
use crate::chrome_layout::is_draggable;
use crate::fullscreen_plan::vk;
use crate::mac;
use crate::tabs::TabManager;
use crate::window;
use cef::*;
use objc2_app_kit::NSWindowStyleMask;
use serde_json::{Value, json};

pub fn on_title_bar_unified(inset: i32) {
    log(format!("title bar unified, tab strip inset {inset}"));
    set_var("tb_inset", json!(inset));
}

/// Strip geometry as the page sees it.
const STRIP: &str = "(()=>{const s=document.querySelector('.strip');const cs=getComputedStyle(s);\
const t=document.querySelector('.tab');const bar=document.querySelector('.bar');\
const nt=document.getElementById('new-tab').getBoundingClientRect();\
document.title='STRIP:'+JSON.stringify({pl:parseFloat(cs.paddingLeft),\
tab:t?t.getBoundingClientRect().left:null,top:s.getBoundingClientRect().top,\
bar_top:bar.getBoundingClientRect().top,region:cs.getPropertyValue('-webkit-app-region')||cs.webkitAppRegion,\
nt_right:nt.right,w:innerWidth,var:getComputedStyle(document.documentElement).getPropertyValue('--lights-inset')})})()";

/// Centres of every visible control and tab.
const CONTROLS: &str = "(()=>{const pts=[];document.querySelectorAll('button,input,.tab').forEach(el=>{\
const r=el.getBoundingClientRect();if(!r.width||!r.height||getComputedStyle(el).visibility==='hidden'||el.closest('[hidden]'))return;\
const cx=Math.round(r.left+r.width/2),cy=Math.round(r.top+r.height/2);\
if(cx<0||cy<0||cx>=innerWidth||cy>=innerHeight)return;\
pts.push([cx,cy,el.id||el.className]);});document.title='CTRL:'+JSON.stringify(pts)})()";

/// Centre lines of the tab row's parts as the page sees them (CSS px from the top).
const GEOM: &str = "(()=>{const c=(el)=>{if(!el)return null;const r=el.getBoundingClientRect();\
return {top:r.top,bottom:r.bottom,mid:r.top+r.height/2,h:r.height}};\
const strip=c(document.querySelector('.strip'));\
document.title='GEOM:'+JSON.stringify({strip,active:c(document.querySelector('.tab.active')),\
tab:c(document.querySelector('.tab')),plus:c(document.getElementById('new-tab')),\
close:c(document.querySelector('.tab.active .tab-close')),\
fl:getComputedStyle(document.querySelector('.tab.active'),'::after').opacity})})()";

/// Native lights vs the page's tab row: every light, the active tab pill and the "+" share
/// the strip's centre line within 1 px, and the pill floats with an equal margin above
/// and below.
fn geometry_check(t: &TabManager, name: &str) {
    let g = parsed("GEOM:");
    let centres = mac::ns_window(t.window())
        .map(|w| mac::lights_centres_from_top(&w))
        .unwrap_or_default();
    let mid = g["strip"]["mid"].as_f64().unwrap_or(f64::NAN);
    let near = |v: f64| (v - mid).abs() <= 1.0;
    let m = |k: &str| g[k]["mid"].as_f64().unwrap_or(f64::NAN);
    let (top, bottom) = (
        g["active"]["top"].as_f64().unwrap_or(f64::NAN)
            - g["strip"]["top"].as_f64().unwrap_or(f64::NAN),
        g["strip"]["bottom"].as_f64().unwrap_or(f64::NAN)
            - g["active"]["bottom"].as_f64().unwrap_or(f64::NAN),
    );
    check(
        name,
        centres.len() == 3
            && centres.iter().all(|c| near(*c))
            && near(m("active"))
            && near(m("plus"))
            && (top - bottom).abs() <= 1.0
            && top >= 4.0,
        json!({"strip_mid": mid, "lights": centres, "active_mid": m("active"),
               "plus_mid": m("plus"), "margin_top": top, "margin_bottom": bottom, "geom": g}),
    );
}

fn parsed(prefix: &str) -> Value {
    last_toolbar_title(prefix)
        .and_then(|s| serde_json::from_str(&s[prefix.len()..]).ok())
        .unwrap_or(Value::Null)
}

fn n(v: &Value) -> i32 {
    v.as_f64().unwrap_or(f64::NAN).round() as i32
}

fn lights_hidden(t: &TabManager) -> Option<bool> {
    mac::ns_window(t.window()).and_then(|w| mac::lights_hidden(&w))
}

fn right_edge(t: &TabManager) -> f64 {
    mac::ns_window(t.window())
        .and_then(|w| mac::lights_right_edge(&w))
        .unwrap_or(f64::NAN)
}

/// Asks the bench runner for a real (HID level) mouse drag: press at screen point
/// (`x`, `y`), drag by (`dx`, `dy`), release. The app itself may not post such events (no
/// accessibility permission), so the runner script does, from a file request in the
/// screenshot directory. No-op without `CHIPPER_SELFTEST_SHOTS`.
fn request_drag(tag: &str, x: i32, y: i32, dx: i32, dy: i32) {
    request_mouse(tag, &format!("{x} {y} {dx} {dy}"));
}

fn request_mouse(tag: &str, args: &str) {
    if let Some(dir) = std::env::var_os("CHIPPER_SELFTEST_SHOTS") {
        let _ = std::fs::write(
            std::path::Path::new(&dir).join(format!("drag-req-{tag}")),
            args,
        );
    }
}

/// Moves the pointer (for the page only) to (`x`, `y`) in the toolbar page, so `:hover`
/// applies there. DevTools `Input.dispatchMouseEvent`.
fn hover_toolbar(t: &TabManager, x: i32, y: i32) {
    let msg = format!(
        r#"{{"id":9702,"method":"Input.dispatchMouseEvent","params":{{"type":"mouseMoved","x":{x},"y":{y}}}}}"#
    );
    if let Some(host) = t.toolbar().browser().and_then(|b| b.host()) {
        host.send_dev_tools_message(Some(msg.as_bytes()));
    }
}

pub fn start(base: &str) {
    log("titlebar scenario start");
    let base = base.to_string();
    set_var("base_tb", json!(base));
    let mut s = Seq(0);

    // ---------------------------------------------------------- style and geometry
    let b = base.clone();
    s.then(0, move |t| {
        activate_app(t);
        let old: Vec<u32> = t.snapshot().iter().map(|x| x.id).collect();
        let first = t.new_tab(&titled(&b, "Release notes"));
        for id in old {
            t.close(id);
        }
        set_var("tb1", json!(first));
        theme(t, false);
    });
    s.then(1500, |t| {
        let win = mac::ns_window(t.window());
        let st = win.as_ref().map(|w| mac::title_bar_state(w));
        let mask = win.as_ref().map(|w| w.styleMask());
        let title = win.as_ref().map(|w| w.title().to_string());
        let has = |m: NSWindowStyleMask| mask.is_some_and(|x| x.contains(m));
        check(
            "tb_a_style_full_size_content_view_and_transparent_title_bar",
            st == Some((true, true, true)),
            json!({"full_size_content, transparent, title hidden": st}),
        );
        check(
            "tb_a_window_keeps_title_resizable_closable_miniaturizable",
            title
                .as_deref()
                .is_some_and(|t| t.ends_with(window::APP_NAME))
                && has(NSWindowStyleMask::Titled)
                && has(NSWindowStyleMask::Resizable)
                && has(NSWindowStyleMask::Closable)
                && has(NSWindowStyleMask::Miniaturizable),
            json!({"title": title, "mask": mask.map(|m| m.0)}),
        );
        let w = t.window().bounds_in_screen();
        let client = t.window().client_area_bounds_in_screen();
        let tb = t.toolbar().bounds_in_screen();
        let tab = t
            .active_id()
            .and_then(|id| t.view(id))
            .map(|v| v.bounds_in_screen());
        let r = |x: &Rect| json!([x.x, x.y, x.width, x.height]);
        check(
            "tb_b_toolbar_at_the_very_top_of_the_window",
            tb.y == w.y && tb.x == w.x && tb.height == window::TOOLBAR_HEIGHT && client.y == w.y,
            json!({"window": r(&w), "client": r(&client), "toolbar": r(&tb)}),
        );
        check(
            "tb_b_tab_content_directly_below_the_toolbar",
            tab.as_ref().is_some_and(|b| {
                b.y == tb.y + tb.height && b.height == w.height - tb.height && b.width == w.width
            }),
            json!({"tab": tab.as_ref().map(r)}),
        );
        js_in_toolbar(STRIP);
    });
    s.then(500, |t| {
        let d = parsed("STRIP:");
        let right = right_edge(t);
        let inset = t.strip_inset();
        check(
            "tb_c_tab_strip_inset_clears_the_traffic_lights",
            right.is_finite()
                && n(&d["pl"]) as f64 >= right
                && n(&d["tab"]) as f64 >= right
                && n(&d["pl"]) == inset
                && d["top"] == 0
                && d["bar_top"] == 44,
            json!({"strip": d, "lights_right_edge": right, "inset": inset}),
        );
        js_in_toolbar(CONTROLS);
    });
    s.then(500, |_| {
        let regions = window::drag_regions();
        let ctrl = parsed("CTRL:");
        let pts: Vec<(i64, i64, String)> = ctrl
            .as_array()
            .map(|a| {
                a.iter()
                    .map(|p| {
                        (
                            p[0].as_i64().unwrap_or(-1),
                            p[1].as_i64().unwrap_or(-1),
                            p[2].as_str().unwrap_or("").to_string(),
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();
        let bad: Vec<&(i64, i64, String)> = pts
            .iter()
            .filter(|p| is_draggable(&regions, p.0 as i32, p.1 as i32))
            .collect();
        check(
            "tb_d_drag_regions_registered_and_exclude_every_control",
            !regions.is_empty()
                && regions.iter().any(|r| r.draggable)
                && !pts.is_empty()
                && bad.is_empty(),
            json!({"regions": regions.len(), "controls": pts.len(), "draggable_controls": format!("{bad:?}")}),
        );
        let d = parsed("STRIP:");
        let empty_x = n(&d["nt_right"]) + 40;
        check(
            "tb_d_empty_strip_is_draggable_and_the_nav_bar_is_not",
            is_draggable(&regions, empty_x, 22)
                && is_draggable(&regions, 20, 30)
                && !is_draggable(&regions, empty_x, 66),
            json!({"empty_x": empty_x, "regions": regions.iter().map(|r| json!([r.x, r.y, r.width, r.height, r.draggable])).collect::<Vec<_>>()}),
        );
    });

    // A real mouse drag on the empty strip moves the window; one on a tab does not.
    s.then(300, |t| {
        let w = t.window().bounds_in_screen();
        set_var("tb_drag0", json!([w.x, w.y]));
        request_drag("strip", w.x + 600, w.y + 22, 60, 40);
    });
    s.then(2500, |t| {
        let w = t.window().bounds_in_screen();
        let from = var("tb_drag0");
        let (x0, y0) = (
            from[0].as_i64().unwrap_or(0) as i32,
            from[1].as_i64().unwrap_or(0) as i32,
        );
        let moved = (w.x - x0, w.y - y0);
        check(
            "tb_g_mouse_drag_on_the_empty_strip_moves_the_window",
            moved == (60, 40),
            json!({"moved": [moved.0, moved.1], "from": from}),
        );
        // Back where it was, then the same drag starting on the active tab.
        t.window().set_position(Some(&Point { x: x0, y: y0 }));
    });
    s.then(500, |t| {
        let w = t.window().bounds_in_screen();
        set_var("tb_drag1", json!([w.x, w.y]));
        request_drag("tab", w.x + 150, w.y + 26, 60, 40);
    });
    s.then(2500, |t| {
        let w = t.window().bounds_in_screen();
        let from = var("tb_drag1");
        let moved = (
            w.x - from[0].as_i64().unwrap_or(0) as i32,
            w.y - from[1].as_i64().unwrap_or(0) as i32,
        );
        check(
            "tb_g_mouse_drag_on_a_tab_does_not_move_the_window",
            moved == (0, 0),
            json!({"moved": [moved.0, moved.1]}),
        );
    });

    // Double-click on the empty strip: what the system setting says (zoom or minimize).
    s.then(500, |t| {
        let w = t.window().bounds_in_screen();
        set_var("tb_dbl0", json!([w.x, w.y, w.width, w.height]));
        request_mouse("dbl", &format!("{} {} 0 0 dbl", w.x + 600, w.y + 22));
    });
    s.then(2500, |t| {
        let w = t.window().bounds_in_screen();
        let mini = mac::ns_window(t.window()).map(|n| n.isMiniaturized());
        let zoomed = mac::ns_window(t.window()).map(|n| n.isZoomed());
        let before = var("tb_dbl0");
        let changed = before != json!([w.x, w.y, w.width, w.height]);
        log(format!(
            "double-click on the strip: before {before} after {:?} miniaturized {mini:?} zoomed {zoomed:?}",
            (w.x, w.y, w.width, w.height)
        ));
        check(
            "tb_h_double_click_on_the_empty_strip_zooms_or_minimizes",
            changed || mini == Some(true),
            json!({"before": before, "after": [w.x, w.y, w.width, w.height], "miniaturized": mini, "zoomed": zoomed}),
        );
        if let Some(n) = mac::ns_window(t.window()) {
            if n.isMiniaturized() {
                n.deminiaturize(None);
            } else if n.isZoomed() {
                n.zoom(None);
            }
        }
        let b = var("tb_dbl0");
        t.window().set_bounds(Some(&Rect {
            x: b[0].as_i64().unwrap_or(0) as i32,
            y: b[1].as_i64().unwrap_or(0) as i32,
            width: b[2].as_i64().unwrap_or(0) as i32,
            height: b[3].as_i64().unwrap_or(0) as i32,
        }));
    });
    s.then(1500, |_| {});

    // ---------------------------------------------------------- HTML fullscreen
    let b = base.clone();
    s.then(300, move |t| {
        set_var("tb_fs", json!(t.new_tab(&format!("{b}/fs.html"))));
    });
    s.then(3000, |t| click(t, var_u32("tb_fs"), VIDEO.0, VIDEO.1));
    s.then(1800, |t| {
        let hidden = lights_hidden(t);
        check(
            "tb_e_lights_hidden_in_page_fullscreen",
            hidden == Some(true)
                && t.fullscreen().state().html_fullscreen_tab.is_some()
                && t.strip_inset() == 0,
            json!({"lights_hidden": hidden, "inset": t.strip_inset()}),
        );
        shot(t, "tb-fs-html-light");
        key(t, vk::ESCAPE, 0);
    });
    s.then(1500, |t| {
        let hidden = lights_hidden(t);
        check(
            "tb_e_lights_visible_again_after_page_fullscreen",
            hidden == Some(false) && t.strip_inset() > 0,
            json!({"lights_hidden": hidden, "inset": t.strip_inset()}),
        );
        js_in_toolbar(STRIP);
    });
    s.then(400, |t| {
        let d = parsed("STRIP:");
        check(
            "tb_e_toolbar_inset_restored_after_page_fullscreen",
            n(&d["pl"]) == t.strip_inset() && n(&d["pl"]) as f64 >= right_edge(t),
            json!({"strip": d}),
        );
        t.close(var_u32("tb_fs"));
    });

    // ---------------------------------------------------------- macOS fullscreen
    s.then(800, |t| t.toggle_os_fullscreen());
    s.then(OS_WAIT, |t| {
        js_in_toolbar(STRIP);
        shot(t, "tb-fs-os-light");
    });
    s.then(500, |t| {
        let d = parsed("STRIP:");
        check(
            "tb_f_no_inset_in_macos_fullscreen",
            t.window().is_fullscreen() == 1 && t.strip_inset() == 0 && n(&d["pl"]) == 8,
            json!({"fullscreen": t.window().is_fullscreen(), "strip": d}),
        );
        t.toggle_os_fullscreen();
    });
    s.then(OS_WAIT, |t| {
        js_in_toolbar(STRIP);
        let w = t.window().bounds_in_screen();
        let tb = t.toolbar().bounds_in_screen();
        check(
            "tb_f_layout_back_after_macos_fullscreen",
            t.window().is_fullscreen() == 0 && tb.y == w.y && t.strip_inset() > 0,
            json!({"window_y": w.y, "toolbar_y": tb.y, "inset": t.strip_inset()}),
        );
    });
    s.then(500, |t| {
        let d = parsed("STRIP:");
        check(
            "tb_f_inset_restored_after_macos_fullscreen",
            n(&d["pl"]) == t.strip_inset() && n(&d["pl"]) as f64 >= right_edge(t),
            json!({"strip": d}),
        );
    });

    // ---------------------------------------------------------- lights vs tab row
    s.then(300, |_| js_in_toolbar(GEOM));
    s.then(400, |t| {
        geometry_check(t, "tb_i_lights_tabs_plus_share_the_row_centre_line")
    });
    s.then(100, |t| {
        t.window().set_size(Some(&Size {
            width: 1100,
            height: 720,
        }));
    });
    s.then(900, |_| js_in_toolbar(GEOM));
    s.then(400, |t| {
        geometry_check(t, "tb_i_centre_line_holds_after_a_window_resize");
        t.window().set_size(Some(&Size {
            width: 900,
            height: 650,
        }));
    });
    s.then(900, |_| js_in_toolbar(GEOM));
    s.then(400, |t| {
        geometry_check(t, "tb_i_centre_line_holds_after_a_second_resize_to_900");
        theme(t, true);
    });
    s.then(900, |_| js_in_toolbar(GEOM));
    s.then(400, |t| {
        geometry_check(t, "tb_i_centre_line_holds_after_switching_to_dark");
        theme(t, false);
    });
    s.then(500, |t| t.toggle_os_fullscreen());
    s.then(OS_WAIT, |t| t.toggle_os_fullscreen());
    s.then(OS_WAIT, |_| js_in_toolbar(GEOM));
    s.then(600, |t| {
        geometry_check(t, "tb_i_centre_line_holds_after_fullscreen_exit")
    });

    // ---------------------------------------------------------- screenshots
    for dark in [false, true] {
        shots(&mut s, &base, dark);
    }

    let base_home = base.clone();
    s.then(1000, move |_| {
        if std::env::var("CHIPPER_SELFTEST_ONLY").as_deref() == Ok("titlebar") {
            report();
            window::request_quit();
        } else {
            // The home-page part runs last and ends the run.
            super::home::start(&base_home);
        }
    });
}

fn shots(s: &mut Seq, base: &str, dark: bool) {
    let th = if dark { "dark" } else { "light" };
    let b = base.to_string();
    s.then(500, move |t| {
        let old: Vec<u32> = t.snapshot().iter().map(|x| x.id).collect();
        let first = t.new_tab(&titled(&b, "Release notes"));
        for id in old {
            t.close(id);
        }
        set_var("tb1", json!(first));
        theme(t, dark);
        t.window().set_size(Some(&Size {
            width: 1280,
            height: 800,
        }));
    });
    s.then(1800, move |t| {
        emulate_all(t, dark);
    });
    s.then(500, move |t| shot(t, &format!("tb-{th}-1-tab")));
    let b = base.to_string();
    s.then(100, move |t| {
        set_var(
            "tb2",
            json!(t.new_tab(&titled(&b, "Quarterly planning notes"))),
        );
        set_var(
            "tb3",
            json!(t.new_tab(&titled(&b, "Design review: tab strip and address field"))),
        );
    });
    s.then(1800, move |t| emulate_all(t, dark));
    s.then(500, move |t| shot(t, &format!("tb-{th}-3-tabs")));
    // Hover over the second (inactive) tab: a DevTools mouse move into the toolbar page.
    s.then(300, |t| hover_toolbar(t, 190, 22));
    s.then(500, move |t| shot(t, &format!("tb-{th}-3-tabs-hover")));
    s.then(200, |t| hover_toolbar(t, 700, 70));
    let b = base.to_string();
    s.then(100, move |t| {
        for i in 0..23 {
            t.new_tab(&titled(&b, &format!("Tab number {i} with a long title")));
        }
    });
    s.then(3000, move |t| emulate_all(t, dark));
    s.then(600, move |t| shot(t, &format!("tb-{th}-26-tabs")));
    s.then(100, move |t| {
        t.window().set_size(Some(&Size {
            width: 900,
            height: 700,
        }));
    });
    s.then(1200, move |t| shot(t, &format!("tb-{th}-900px")));
    s.then(100, move |t| {
        t.window().set_size(Some(&Size {
            width: 1280,
            height: 800,
        }));
        let ids: Vec<u32> = t.snapshot().iter().map(|x| x.id).collect();
        for id in ids.into_iter().skip(1) {
            t.close(id);
        }
    });
    let b = base.to_string();
    s.then(800, move |t| {
        set_var("tb_fs", json!(t.new_tab(&format!("{b}/fs.html"))));
    });
    s.then(3000, move |t| click(t, var_u32("tb_fs"), VIDEO.0, VIDEO.1));
    s.then(1800, move |t| {
        shot(t, &format!("tb-{th}-html-fullscreen"));
        key(t, vk::ESCAPE, 0);
    });
    s.then(1200, move |t| t.toggle_os_fullscreen());
    s.then(OS_WAIT, move |t| {
        emulate_all(t, dark);
        shot(t, &format!("tb-{th}-os-fullscreen"));
        t.toggle_os_fullscreen();
    });
    s.then(OS_WAIT, move |_| {});
}
