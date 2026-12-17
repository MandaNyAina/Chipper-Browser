//! The top-level CEF Views window: toolbar BrowserView (88 px, at the very top: the title
//! bar is unified with it, see `mac::unify_title_bar`) above a FillLayout panel of stacked
//! tab BrowserViews. Also owns the UI-thread state ([`Shell`]) and the
//! task helpers every handler uses to reach it.
//!
//! Threading: everything here runs on the browser-process UI thread. CEF handlers never
//! touch [`Shell`] directly; they post a [`shell_task`], so a CEF call made while the
//! shell is borrowed (which may re-enter a handler synchronously) never double-borrows.

use crate::assets::UI_INDEX_URL;
use crate::client::{self, Kind};
use crate::tabs::TabManager;
use cef::wrapper::message_router::BrowserSideRouter;
use cef::*;
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;

pub const WINDOW_WIDTH: i32 = 1280;
pub const WINDOW_HEIGHT: i32 = 800;
/// Toolbar view height: tab row 44 (8 + 36 px tabs) + navigation row 44 (4 + 36 + 4).
pub const TOOLBAR_HEIGHT: i32 = 88;
pub const APP_NAME: &str = "Chipper Browser";

/// UI-thread state of the shell.
#[derive(Default)]
pub struct Shell {
    pub window: Option<Window>,
    pub toolbar: Option<BrowserView>,
    pub tabs: Option<TabManager>,
    pub router: Option<Arc<BrowserSideRouter>>,
    pub open_browsers: i32,
    pub quitting: bool,
}

thread_local! {
    static SHELL: RefCell<Shell> = RefCell::new(Shell::default());
    /// Browser id of the toolbar (-1 until created). Read synchronously by the bridge
    /// guard, so kept out of the `Shell` RefCell.
    static TOOLBAR_ID: Cell<i32> = const { Cell::new(-1) };
    /// Number of top-level windows created (selftest: must stay 1).
    /// Draggable regions of the toolbar page (`-webkit-app-region`), as last reported. Not
    /// in the `Shell` RefCell: the selftest reads them from inside a shell task.
    static DRAG_REGIONS: RefCell<Vec<crate::chrome_layout::Region>> = const { RefCell::new(Vec::new()) };
    static WINDOWS_CREATED: Cell<u32> = const { Cell::new(0) };
}

pub fn toolbar_browser_id() -> i32 {
    TOOLBAR_ID.with(|c| c.get())
}

pub fn set_toolbar_browser_id(id: i32) {
    TOOLBAR_ID.with(|c| c.set(id));
}

pub fn windows_created() -> u32 {
    WINDOWS_CREATED.with(|c| c.get())
}

// ------------------------------------------------------------------ tasks

type OnceFn = Rc<RefCell<Option<Box<dyn FnOnce()>>>>;

wrap_task! {
    struct OnceTask { f: OnceFn }
    impl Task {
        fn execute(&self) {
            if let Some(f) = self.f.borrow_mut().take() {
                f();
            }
        }
    }
}

/// Runs `f` later on the UI thread (after `delay_ms`).
pub fn later(delay_ms: i64, f: impl FnOnce() + 'static) {
    let mut task = OnceTask::new(Rc::new(RefCell::new(Some(Box::new(f)))));
    if delay_ms <= 0 {
        post_task(ThreadId::UI, Some(&mut task));
    } else {
        post_delayed_task(ThreadId::UI, Some(&mut task), delay_ms);
    }
}

/// Runs `f` with the shell on the UI thread, as a posted task. If the shell happens to
/// be borrowed when the task runs, it is re-posted.
pub fn shell_task(f: impl FnOnce(&mut Shell) + 'static) {
    later(0, move || run_or_repost(Box::new(f)));
}

fn run_or_repost(f: Box<dyn FnOnce(&mut Shell)>) {
    let pending = SHELL.with(|s| match s.try_borrow_mut() {
        Ok(mut shell) => {
            f(&mut shell);
            None
        }
        Err(_) => Some(f),
    });
    if let Some(f) = pending {
        later(0, move || run_or_repost(f));
    }
}

/// Runs `f` with the tab manager (if the window is up), as a posted task.
pub fn tabs_task(f: impl FnOnce(&mut TabManager) + 'static) {
    shell_task(move |s| {
        if let Some(t) = s.tabs.as_mut() {
            f(t);
        }
    });
}

// ------------------------------------------------------------------ creation

/// Called from `BrowserProcessHandler::on_context_initialized`.
pub fn create(router: Arc<BrowserSideRouter>) {
    let mut toolbar_client = client::new_client(Kind::Toolbar, Some(router.clone()));
    let mut del = ShellBrowserViewDelegate::new(TOOLBAR_HEIGHT, false);
    let toolbar = browser_view_create(
        Some(&mut toolbar_client),
        Some(&CefString::from(UI_INDEX_URL)),
        Some(&BrowserSettings::default()),
        None,
        None,
        Some(&mut del),
    );
    let Some(toolbar) = toolbar else {
        eprintln!("{APP_NAME}: could not create the toolbar view");
        quit_message_loop();
        return;
    };
    SHELL.with(|s| {
        let mut s = s.borrow_mut();
        s.toolbar = Some(toolbar);
        s.router = Some(router);
    });
    let mut wdel = ShellWindowDelegate::new();
    window_create_top_level(Some(&mut wdel));
}

// Delegate shared by the toolbar and tab views: Alloy style (the Chrome style refuses a
// second BrowserView in one window) and a preferred height (toolbar: 88, tabs: flex).
wrap_browser_view_delegate! {
    pub struct ShellBrowserViewDelegate { pref_height: i32, home: bool }

    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: WINDOW_WIDTH, height: self.pref_height }
        }
    }

    impl BrowserViewDelegate {
        fn browser_runtime_style(&self) -> RuntimeStyle {
            RuntimeStyle::ALLOY
        }

        fn on_browser_created(&self, _view: Option<&mut BrowserView>, browser: Option<&mut Browser>) {
            // A tab our own code opened on the home page: register its browser for it (and
            // arm its first navigation) now, before that navigation reaches the request
            // handler. Only the tab manager's `new_home_tab` sets `home`.
            if self.home && let Some(b) = browser {
                let id = b.identifier();
                crate::internal_pages::auth(|a| {
                    a.register(crate::internal_pages::Page::Home, id, crate::internal_pages::now_ms())
                });
                crate::selftest_hook!(on_home_registered(id));
            }
        }
    }
}

wrap_window_delegate! {
    struct ShellWindowDelegate {}

    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: WINDOW_WIDTH, height: WINDOW_HEIGHT }
        }
    }

    impl PanelDelegate {}

    impl WindowDelegate {
        fn on_window_created(&self, window: Option<&mut Window>) {
            if let Some(w) = window {
                on_window_created(w.clone());
            }
        }

        fn on_window_destroyed(&self, _window: Option<&mut Window>) {
            // Drop our view references; the browsers finish closing on their own.
            shell_task(|s| {
                s.window = None;
                s.toolbar = None;
                s.tabs = None;
            });
        }

        fn can_close(&self, _window: Option<&mut Window>) -> i32 {
            can_close()
        }

        // cef-rs' trait defaults return 0 where CEF's C++ defaults return true: without
        // these the window has no traffic-light buttons, cannot be resized, minimized or
        // zoomed by the user, and Views does not make it fullscreen-capable (the green
        // button and the system "Enter Full Screen" then do nothing).
        fn with_standard_window_buttons(&self, _window: Option<&mut Window>) -> i32 {
            1
        }

        fn can_resize(&self, _window: Option<&mut Window>) -> i32 {
            1
        }

        fn can_maximize(&self, _window: Option<&mut Window>) -> i32 {
            1
        }

        fn can_minimize(&self, _window: Option<&mut Window>) -> i32 {
            1
        }

        fn on_window_fullscreen_transition(&self, window: Option<&mut Window>, is_completed: i32) {
            // macOS: called at the start (0) and the end (1) of every OS-fullscreen
            // transition, ours (set_fullscreen) or native (green button). Bounds and state
            // are read now; the TabManager saves / restores the windowed bounds.
            let Some(w) = window else { return };
            let (completed, is_fs, bounds) = (is_completed != 0, w.is_fullscreen() != 0, w.bounds());
            crate::selftest_hook!(on_window_fullscreen_transition(completed, is_fs, &bounds));
            tabs_task(move |t| t.on_window_fullscreen_transition(completed, is_fs, bounds));
        }

        fn initial_bounds(&self, _window: Option<&mut Window>) -> Rect {
            centered_bounds()
        }

        fn window_runtime_style(&self) -> RuntimeStyle {
            RuntimeStyle::ALLOY
        }
    }
}

fn centered_bounds() -> Rect {
    let area = display_get_primary()
        .map(|d| d.work_area())
        .unwrap_or(Rect {
            x: 0,
            y: 0,
            width: WINDOW_WIDTH,
            height: WINDOW_HEIGHT,
        });
    let width = WINDOW_WIDTH.min(area.width.max(1));
    let height = WINDOW_HEIGHT.min(area.height.max(1));
    Rect {
        x: area.x + (area.width - width) / 2,
        y: area.y + (area.height - height) / 2,
        width,
        height,
    }
}

fn on_window_created(window: Window) {
    WINDOWS_CREATED.with(|c| c.set(c.get() + 1));
    let views = SHELL.with(|s| {
        s.try_borrow()
            .ok()
            .and_then(|s| Some((s.toolbar.clone()?, s.router.clone()?)))
    });
    let Some((toolbar, router)) = views else {
        return;
    };
    let Some(content) = panel_create(None) else {
        eprintln!("{APP_NAME}: could not create the tab panel");
        window.close();
        return;
    };
    window.set_title(Some(&CefString::from(APP_NAME)));

    // Vertical BoxLayout: toolbar (preferred height, flex 0) + content panel (flex 1).
    let settings = BoxLayoutSettings {
        horizontal: 0,
        cross_axis_alignment: AxisAlignment::STRETCH,
        ..Default::default()
    };
    let Some(layout) = window.set_to_box_layout(Some(&settings)) else {
        eprintln!("{APP_NAME}: could not set the window layout");
        window.close();
        return;
    };
    window.add_child_view(Some(&mut View::from(&toolbar)));
    let mut content_view = View::from(&content);
    window.add_child_view(Some(&mut content_view));
    layout.set_flex_for_view(Some(&mut content_view), 1);
    // Tabs are stacked in a FillLayout panel; only the active one is visible.
    content.set_to_fill_layout();

    // Tabs get the router too, for the blocklist page only (`client::bridge_sender`).
    let tab_client = client::new_client(Kind::Tab, Some(router));
    let mut tabs = TabManager::new(window.clone(), content, toolbar, tab_client);
    tabs.new_home_tab();

    let w = window.clone();
    shell_task(move |s| {
        s.window = Some(w);
        s.tabs = Some(tabs);
    });
    window.show();
    window.activate();
    unify_title_bar_soon(40);
    crate::selftest_hook!(start());
}

/// Unified title bar (traffic lights over the tab strip). Done once the NSWindow exists,
/// which can be a moment after `show()`: retried every 50 ms, then given up.
fn unify_title_bar_soon(tries_left: u32) {
    let done = SHELL.with(|s| {
        s.try_borrow_mut()
            .ok()
            .and_then(|mut s| s.tabs.as_mut().map(|t| t.unify_title_bar()))
    });
    if done != Some(true) {
        if tries_left == 0 {
            eprintln!("{APP_NAME}: could not set up the unified title bar");
        } else {
            later(50, move || unify_title_bar_soon(tries_left - 1));
        }
    }
}

/// Draggable regions of the toolbar page as last registered with the window (selftest).
pub fn drag_regions() -> Vec<crate::chrome_layout::Region> {
    DRAG_REGIONS.with(|r| r.borrow().clone())
}

/// The toolbar page's `-webkit-app-region` rectangles changed: hand them to the window, so
/// a press on the empty tab strip moves it (CEF Views does nothing with them otherwise).
/// The toolbar view sits at the window's origin, so its coordinates are window coordinates.
pub fn set_drag_regions(regions: Vec<DraggableRegion>) {
    shell_task(move |s| {
        let mapped = regions
            .iter()
            .map(|r| crate::chrome_layout::Region {
                x: r.bounds.x,
                y: r.bounds.y,
                width: r.bounds.width,
                height: r.bounds.height,
                draggable: r.draggable != 0,
            })
            .collect();
        DRAG_REGIONS.with(|r| *r.borrow_mut() = mapped);
        if let Some(w) = &s.window {
            w.set_draggable_regions(Some(&regions));
        }
    });
}

// ------------------------------------------------------------------ closing

/// Window close request (red button, `request_quit`): ask every browser to
/// close; the window closes once all of them agreed (CEF calls us again).
fn can_close() -> i32 {
    let views: Option<Vec<BrowserView>> = SHELL.with(|s| {
        let s = s.try_borrow().ok()?;
        let mut v: Vec<BrowserView> = s.tabs.as_ref().map(|t| t.all_views()).unwrap_or_default();
        v.extend(s.toolbar.clone());
        Some(v)
    });
    let Some(views) = views else {
        // Re-entered while the shell is borrowed: refuse now, retry from a clean stack.
        later(0, || {
            if let Some(Some(w)) = SHELL.with(|s| s.try_borrow().ok().map(|s| s.window.clone())) {
                w.close();
            }
        });
        return 0;
    };
    let mut all = 1;
    for v in views {
        if let Some(host) = v.browser().and_then(|b| b.host())
            && host.try_close_browser() == 0
        {
            all = 0;
        }
    }
    all
}

/// Cmd+W / menu "Close Tab": closes the active tab like the toolbar's x (the last tab is
/// replaced by a blank one). Never closes the window: the red button and Cmd+Q quit.
pub fn close_active_tab() {
    tabs_task(|t| t.close_active());
}

/// Cmd+Q / app menu Quit / selftest end: close the window, which closes the browsers;
/// the message loop quits when the last browser is gone ([`on_browser_closed`]).
pub fn request_quit() {
    let window = SHELL.with(|s| {
        let Ok(mut s) = s.try_borrow_mut() else {
            return Err(());
        };
        if std::mem::replace(&mut s.quitting, true) {
            return Ok(None);
        }
        Ok(Some(s.window.clone()))
    });
    let window = match window {
        Err(()) => return later(0, request_quit),
        Ok(None) => return,
        Ok(Some(w)) => w,
    };
    match window {
        Some(w) => w.close(),
        None => quit_message_loop(),
    }
    // Safety net if a browser never reports closing.
    later(5000, || {
        let open = SHELL.with(|s| s.try_borrow().map(|s| s.open_browsers).unwrap_or(-1));
        eprintln!(
            "{APP_NAME}: shutdown safety net fired after 5 s with {open} browser(s) still open; quitting anyway."
        );
        quit_message_loop();
    });
}

/// Shows and focuses the main window (second launch of the app).
pub fn activate_window() {
    shell_task(|s| {
        if let Some(w) = &s.window {
            w.show();
            w.activate();
        }
    });
}

pub fn on_browser_created() {
    shell_task(|s| s.open_browsers += 1);
}

pub fn on_browser_closed() {
    shell_task(|s| {
        s.open_browsers -= 1;
        if s.open_browsers <= 0 {
            quit_message_loop();
        }
    });
}
