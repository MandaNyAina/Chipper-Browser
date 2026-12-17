//! macOS application glue, adapted from cef-rs `examples/cefsimple/src/mac/mod.rs`:
//! an `NSApplication` subclass implementing `CefAppProtocol`, and a delegate that loads
//! `MainMenu`. `terminate:` (Cmd+Q, Dock > Quit, logout) goes through
//! [`crate::window::request_quit`] so Chromium shuts down in order.
//! The assertions below are startup invariants (main thread, our NSApp subclass).

use cef::ImplWindow;
use cef::application_mac::{CefAppProtocol, CrAppControlProtocol, CrAppProtocol};
use objc2::{
    ClassType, DefinedClass, MainThreadMarker, MainThreadOnly, define_class, extern_methods,
    msg_send,
    rc::Retained,
    runtime::{AnyObject, Bool, NSObject, NSObjectProtocol, ProtocolObject},
    sel,
};
use objc2_app_kit::{
    NSApp, NSApplication, NSApplicationDelegate, NSApplicationTerminateReply, NSEvent, NSEventType,
    NSUserInterfaceValidations, NSValidatedUserInterfaceItem, NSView, NSWindow, NSWindowStyleMask,
    NSWindowTitleVisibility,
};
use objc2_foundation::{
    NSBundle, NSLocale, NSObjectNSThreadPerformAdditions, NSPoint, NSRect, NSSize, NSString,
    ns_string,
};
use std::{cell::Cell, ptr};

define_class! {
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    pub struct SimpleAppDelegate;

    impl SimpleAppDelegate {
        /// Create the application on the UI thread.
        #[unsafe(method(createApplication:))]
        unsafe fn create_application(&self, _object: Option<&AnyObject>) {
            let app = NSApp(MainThreadMarker::new().expect("Not running on the main thread"));
            assert!(app.isKindOfClass(SimpleApplication::class()));
            assert!(
                app.delegate()
                    .unwrap()
                    .isKindOfClass(SimpleAppDelegate::class())
            );

            let main_bundle = NSBundle::mainBundle();
            let _: Bool = msg_send![&main_bundle,
                loadNibNamed: ns_string!("MainMenu"),
                owner: &*app,
                topLevelObjects: ptr::null_mut::<*const AnyObject>()
            ];
        }
    }

    unsafe impl NSObjectProtocol for SimpleAppDelegate {}

    unsafe impl NSApplicationDelegate for SimpleAppDelegate {
        #[unsafe(method(applicationShouldTerminate:))]
        unsafe fn application_should_terminate(&self, _sender: &NSApplication) -> NSApplicationTerminateReply {
            NSApplicationTerminateReply::TerminateNow
        }

        /// Called when the user clicks the app dock icon while the application is
        /// already running.
        #[unsafe(method(applicationShouldHandleReopen:hasVisibleWindows:))]
        unsafe fn application_should_handle_reopen(&self, _sender: &NSApplication, _has_visible_windows: Bool) -> Bool {

            Bool::NO
        }

        /// Requests that any state restoration archive be created with secure encoding
        /// (macOS 12+ only). See https://crrev.com/c737387656 for details. This also
        /// fixes an issue with macOS default behavior incorrectly restoring windows
        /// after hard reset (holding down the power button).
        #[unsafe(method(applicationSupportsSecureRestorableState:))]
        unsafe fn application_supports_secure_restorable_state(&self, _sender: &NSApplication) -> Bool {
            Bool::YES
        }
    }

    unsafe impl NSUserInterfaceValidations for SimpleAppDelegate {
        #[unsafe(method(validateUserInterfaceItem:))]
        unsafe fn validate_user_interface_item(&self, item: &ProtocolObject<dyn NSValidatedUserInterfaceItem>) -> Bool {
            const IDC_FIND: isize = 37000;

            let tag = item.tag();
            if tag == IDC_FIND {
                Bool::YES
            } else {
                Bool::NO
            }
        }
    }
}

impl SimpleAppDelegate {
    fn new(mtm: MainThreadMarker) -> Retained<Self> {
        let this = SimpleAppDelegate::alloc(mtm).set_ivars(());
        unsafe { msg_send![super(this), init] }
    }
}

/// Instance variables of `SimpleApplication`.
#[derive(Default)]
pub struct SimpleApplicationIvars {
    handling_send_event: Cell<Bool>,
}

define_class!(
    /// A `NSApplication` subclass that implements the required CEF protocols.
    ///
    /// This class provides the necessary `CefAppProtocol` conformance to
    /// ensure that events are handled correctly by the Chromium framework on macOS.
    #[unsafe(super(NSApplication))]
    #[ivars = SimpleApplicationIvars]
    pub struct SimpleApplication;

    impl SimpleApplication {
        #[unsafe(method(sendEvent:))]
        unsafe fn send_event(&self, event: &NSEvent) {
            // Real user input, for "one popup per click" (crate::input).
            let kind = event.r#type();
            if kind == NSEventType::LeftMouseDown
                || kind == NSEventType::RightMouseDown
                || kind == NSEventType::OtherMouseDown
                || (kind == NSEventType::KeyDown && !event.isARepeat())
            {
                crate::input::note();
            }
            let was_sending_event = self.is_handling_send_event();
            if !was_sending_event {
                self.set_handling_send_event(true);
            }

            let _: () = msg_send![super(self), sendEvent:event];

            if !was_sending_event {
                self.set_handling_send_event(false);
            }
        }

        /// |-terminate:| is the entry point for orderly "quit" operations in Cocoa. This
        /// includes the application menu's quit menu item and keyboard equivalent, the
        /// application's dock icon menu's quit menu item, "quit" (not "force quit") in
        /// the Activity Monitor, and quits triggered by user logout and system restart
        /// and shutdown.
        ///
        /// The default |-terminate:| implementation ends the process by calling exit(),
        /// and thus never leaves the main run loop. This is unsuitable for Chromium
        /// since Chromium depends on leaving the main run loop to perform an orderly
        /// shutdown. We support the normal |-terminate:| interface by overriding the
        /// default implementation. Our implementation, which is very specific to the
        /// needs of Chromium, works by asking the application delegate to terminate
        /// using its |-tryToTerminateApplication:| method.
        ///
        /// |-tryToTerminateApplication:| differs from the standard
        /// |-applicationShouldTerminate:| in that no special event loop is run in the
        /// case that immediate termination is not possible (e.g., if dialog boxes
        /// allowing the user to cancel have to be shown). Instead, this method tries to
        /// close all browsers by calling CloseBrowser(false) via
        /// ClientHandler::CloseAllBrowsers. Calling CloseBrowser will result in a call
        /// to ClientHandler::DoClose and execution of |-performClose:| on the NSWindow.
        /// DoClose sets a flag that is used to differentiate between new close events
        /// (e.g., user clicked the window close button) and in-progress close events
        /// (e.g., user approved the close window dialog). The NSWindowDelegate
        /// |-windowShouldClose:| method checks this flag and either calls
        /// CloseBrowser(false) in the case of a new close event or destructs the
        /// NSWindow in the case of an in-progress close event.
        /// ClientHandler::OnBeforeClose will be called after the CEF NSView hosted in
        /// the NSWindow is dealloc'ed.
        ///
        /// After the final browser window has closed ClientHandler::OnBeforeClose will
        /// begin actual tear-down of the application by calling CefQuitMessageLoop.
        /// This ends the NSApplication event loop and execution then returns to the
        /// main() function for cleanup before application termination.
        ///
        /// The standard |-applicationShouldTerminate:| is not supported, and code paths
        /// leading to it must be redirected.
        #[unsafe(method(terminate:))]
        unsafe fn terminate(&self, _sender: &AnyObject) {
            crate::window::request_quit();
        }

        /// File > "Close Tab" (Cmd+W): the active tab, never the window. The key itself
        /// is normally taken first by the browser views (`handlers::display`); this is the
        /// same action for the menu click and as a fallback, so the shortcut can never
        /// reach `performClose:` (which quits: there is a single window).
        #[unsafe(method(closeTab:))]
        unsafe fn close_tab(&self, _sender: Option<&AnyObject>) {
            crate::window::close_active_tab();
        }
    }

    unsafe impl CrAppControlProtocol for SimpleApplication {
        #[unsafe(method(setHandlingSendEvent:))]
        unsafe fn _set_handling_send_event(&self, handling_send_event: Bool) {
            self.ivars().handling_send_event.set(handling_send_event);
        }
    }

    unsafe impl CrAppProtocol for SimpleApplication {
        #[unsafe(method(isHandlingSendEvent))]
        unsafe fn _is_handling_send_event(&self) -> Bool {
            self.ivars().handling_send_event.get()
        }
    }

    unsafe impl CefAppProtocol for SimpleApplication {}
);

impl SimpleApplication {
    extern_methods! {
        #[unsafe(method(sharedApplication))]
        fn shared_application() -> Retained<Self>;

        #[unsafe(method(setHandlingSendEvent:))]
        fn set_handling_send_event(&self, handling_send_event: bool);

        #[unsafe(method(isHandlingSendEvent))]
        fn is_handling_send_event(&self) -> bool;
    }
}

pub fn setup_application() {
    // Initialize the SimpleApplication instance.
    // SAFETY: mtm ensures that here is the main thread.
    let _ = SimpleApplication::shared_application();

    // If there was an invocation to NSApp prior to here,
    // then the NSApp will not be a SimpleApplication.
    // The following assertion ensures that this doesn't happen.
    assert!(
        NSApp(MainThreadMarker::new().expect("Not running on the main thread"))
            .isKindOfClass(SimpleApplication::class())
    );
}

pub fn setup_app_delegate() -> Retained<SimpleAppDelegate> {
    let mtm = MainThreadMarker::new().expect("Not running on the main thread");

    // Create the application delegate.
    let simple_delegate = SimpleAppDelegate::new(mtm);
    let delegate_proto =
        ProtocolObject::<dyn NSApplicationDelegate>::from_retained(simple_delegate.clone());
    let app = NSApp(MainThreadMarker::new().expect("Not running on the main thread"));
    assert!(app.isKindOfClass(SimpleApplication::class()));
    app.setDelegate(Some(&delegate_proto));
    assert!(
        app.delegate()
            .unwrap()
            .isKindOfClass(SimpleAppDelegate::class())
    );

    unsafe {
        simple_delegate.performSelectorOnMainThread_withObject_waitUntilDone(
            sel!(createApplication:),
            None,
            false,
        );
    }

    simple_delegate
}

// ------------------------------------------------------------------ unified title bar

/// The NSWindow behind a CEF Views window (`Window::window_handle()` is its content
/// NSView on macOS; an NSWindow is accepted too). `None` while there is none yet.
pub fn ns_window(w: &cef::Window) -> Option<Retained<NSWindow>> {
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

/// `NSWindowCloseButton`, `NSWindowMiniaturizeButton`, `NSWindowZoomButton`.
const LIGHTS: [usize; 3] = [0, 1, 2];

fn light(win: &NSWindow, which: usize) -> Option<&AnyObject> {
    let b: *mut AnyObject = unsafe { msg_send![win, standardWindowButton: which] };
    // SAFETY: AppKit returns a live NSButton owned by the window, or nil.
    unsafe { b.as_ref() }
}

/// Chrome / Arc / Safari style window: no title bar strip, the content (our toolbar)
/// runs to the top edge and the traffic lights float over it. The title stays set (Mission
/// Control, accessibility, the Window menu) but is not drawn. Idempotent.
/// Returns the right edge (points, window coordinates) of the rightmost light, if known.
pub fn unify_title_bar(win: &NSWindow) -> Option<f64> {
    win.setStyleMask(win.styleMask() | NSWindowStyleMask::FullSizeContentView);
    win.setTitlebarAppearsTransparent(true);
    win.setTitleVisibility(NSWindowTitleVisibility::Hidden);
    place_lights(win);
    watch_lights(win);
    lights_right_edge(win)
}

/// Size (width, height) of a traffic light, the largest of the three; `None` before the
/// buttons exist.
pub fn light_size(win: &NSWindow) -> Option<(f64, f64)> {
    LIGHTS
        .iter()
        .filter_map(|&k| {
            let b = light(win, k)?;
            let bounds: NSRect = unsafe { msg_send![b, bounds] };
            Some((bounds.size.width, bounds.size.height))
        })
        .reduce(|a, b| (a.0.max(b.0), a.1.max(b.1)))
}

fn set_frame_if_changed(view: &AnyObject, want: NSRect) {
    let cur: NSRect = unsafe { msg_send![view, frame] };
    if cur != want {
        let _: () = unsafe { msg_send![view, setFrame: want] };
    }
}

/// Puts the three traffic lights on the middle line of the tab row
/// ([`crate::chrome_layout::lights_geometry`]). AppKit lays the buttons out in a title bar
/// container about 28 pt tall at the top of the window; the container is made exactly one
/// tab row tall (as Chrome and Electron do) and the buttons are moved inside it. AppKit
/// resets all of this on resize, fullscreen, appearance and key changes: [`watch_lights`]
/// calls this again then. A no-op in macOS fullscreen (the system owns the lights).
/// Returns whether anything was placed.
pub fn place_lights(win: &NSWindow) -> bool {
    use crate::chrome_layout::{TAB_ROW_HEIGHT, lights_geometry};
    if win.styleMask().contains(NSWindowStyleMask::FullScreen) {
        return false;
    }
    let (Some(close), Some(size)) = (light(win, 0), light_size(win)) else {
        return false;
    };
    let g = lights_geometry(size);
    let row = TAB_ROW_HEIGHT as f64;
    // SAFETY (all msg_send below): live AppKit views reached from the close button; nil
    // checked at every step.
    let tb: *mut AnyObject = unsafe { msg_send![close, superview] };
    let Some(tb) = (unsafe { tb.as_ref() }) else {
        return false;
    };
    let container: *mut AnyObject = unsafe { msg_send![tb, superview] };
    let Some(container) = (unsafe { container.as_ref() }) else {
        return false;
    };
    let frame_view: *mut AnyObject = unsafe { msg_send![container, superview] };
    if let Some(fv) = unsafe { frame_view.as_ref() } {
        let fb: NSRect = unsafe { msg_send![fv, bounds] };
        let cf: NSRect = unsafe { msg_send![container, frame] };
        set_frame_if_changed(
            container,
            NSRect::new(
                NSPoint::new(cf.origin.x, fb.size.height - row),
                NSSize::new(cf.size.width, row),
            ),
        );
    }
    let cb: NSRect = unsafe { msg_send![container, bounds] };
    set_frame_if_changed(
        tb,
        NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(cb.size.width, row)),
    );
    for (k, x) in LIGHTS.iter().zip(g.xs) {
        if let Some(b) = light(win, *k) {
            let f: NSRect = unsafe { msg_send![b, frame] };
            if f.origin.x != x || f.origin.y != g.y_in_row {
                let _: () = unsafe { msg_send![b, setFrameOrigin: NSPoint::new(x, g.y_in_row)] };
            }
        }
    }
    true
}

/// Vertical centre of the three lights measured down from the top of the window, and of
/// each button separately (selftest).
pub fn lights_centres_from_top(win: &NSWindow) -> Vec<f64> {
    let wh = win.frame().size.height;
    LIGHTS
        .iter()
        .filter_map(|&k| {
            let b = light(win, k)?;
            let bounds: NSRect = unsafe { msg_send![b, bounds] };
            let r: NSRect =
                unsafe { msg_send![b, convertRect: bounds, toView: std::ptr::null::<AnyObject>()] };
            Some(wh - (r.origin.y + r.size.height / 2.0))
        })
        .collect()
}

thread_local! {
    static LIGHTS_WATCH: std::cell::RefCell<Option<(Retained<LightsWatcher>, Retained<NSWindow>)>> =
        const { std::cell::RefCell::new(None) };
}

define_class! {
    /// Receiver of the NSWindow / system notifications after which AppKit may have put the
    /// traffic lights back at their default place.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    struct LightsWatcher;

    impl LightsWatcher {
        #[unsafe(method(relayout:))]
        unsafe fn relayout(&self, _note: Option<&AnyObject>) {
            reapply_lights();
            // AppKit's own layout pass can run after the notification: once more next turn.
            let _: () = unsafe {
                msg_send![self, performSelector: sel!(settle:), withObject: ptr::null::<AnyObject>(), afterDelay: 0.0f64]
            };
        }

        /// KVO on `effectiveAppearance` (theme change, ours or the system's).
        #[unsafe(method(observeValueForKeyPath:ofObject:change:context:))]
        unsafe fn observe(
            &self,
            _key: Option<&AnyObject>,
            _object: Option<&AnyObject>,
            _change: Option<&AnyObject>,
            _context: *mut std::ffi::c_void,
        ) {
            reapply_lights();
        }

        #[unsafe(method(settle:))]
        unsafe fn settle(&self, _o: Option<&AnyObject>) {
            reapply_lights();
        }
    }

    unsafe impl NSObjectProtocol for LightsWatcher {}
}

/// Re-places the lights now (the window being watched).
pub fn reapply_lights() {
    LIGHTS_WATCH.with(|w| {
        if let Some((_, win)) = w.borrow().as_ref() {
            place_lights(win);
        }
    });
}

/// Subscribes to everything after which AppKit may reset the lights: live resize and
/// resize, fullscreen enter / exit, becoming key, screen / backing change, deminiaturize,
/// and the system appearance change. Once per process.
fn watch_lights(win: &NSWindow) {
    if LIGHTS_WATCH.with(|w| w.borrow().is_some()) {
        return;
    }
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let this = LightsWatcher::alloc(mtm).set_ivars(());
    let watcher: Retained<LightsWatcher> = unsafe { msg_send![super(this), init] };
    let retained_win: Retained<NSWindow> = unsafe {
        Retained::retain(win as *const NSWindow as *mut NSWindow).expect("window is not null")
    };
    let nc: Option<Retained<AnyObject>> = objc2::runtime::AnyClass::get(c"NSNotificationCenter")
        .map(|c| unsafe { msg_send![c, defaultCenter] });
    if let Some(nc) = nc {
        for name in [
            "NSWindowDidResizeNotification",
            "NSWindowDidEndLiveResizeNotification",
            "NSWindowDidEnterFullScreenNotification",
            "NSWindowDidExitFullScreenNotification",
            "NSWindowDidBecomeKeyNotification",
            "NSWindowDidChangeScreenNotification",
            "NSWindowDidChangeBackingPropertiesNotification",
            "NSWindowDidDeminiaturizeNotification",
            "NSWindowDidChangeOcclusionStateNotification",
        ] {
            let n = NSString::from_str(name);
            let _: () = unsafe {
                msg_send![&*nc, addObserver: &*watcher, selector: sel!(relayout:), name: &*n, object: win]
            };
        }
    }
    // Appearance changes (light / dark): KVO on the window and on the app.
    let key = NSString::from_str("effectiveAppearance");
    let app = NSApp(mtm);
    for obj in [
        win as *const NSWindow as *const AnyObject,
        &*app as *const NSApplication as *const AnyObject,
    ] {
        let _: () = unsafe {
            msg_send![obj, addObserver: &*watcher, forKeyPath: &*key, options: 0usize, context: ptr::null_mut::<std::ffi::c_void>()]
        };
    }
    let dnc: Option<Retained<AnyObject>> =
        objc2::runtime::AnyClass::get(c"NSDistributedNotificationCenter")
            .map(|c| unsafe { msg_send![c, defaultCenter] });
    if let Some(dnc) = dnc {
        let n = NSString::from_str("AppleInterfaceThemeChangedNotification");
        let _: () = unsafe {
            msg_send![&*dnc, addObserver: &*watcher, selector: sel!(relayout:), name: &*n, object: ptr::null::<AnyObject>()]
        };
    }
    LIGHTS_WATCH.with(|w| *w.borrow_mut() = Some((watcher, retained_win)));
}

/// Right edge of the rightmost standard button, in window coordinates.
pub fn lights_right_edge(win: &NSWindow) -> Option<f64> {
    LIGHTS
        .iter()
        .filter_map(|&k| {
            let b = light(win, k)?;
            let bounds: NSRect = unsafe { msg_send![b, bounds] };
            let frame: NSRect =
                unsafe { msg_send![b, convertRect: bounds, toView: std::ptr::null::<AnyObject>()] };
            Some(frame.origin.x + frame.size.width)
        })
        .reduce(f64::max)
}

/// Hides or shows the three traffic lights (page fullscreen in the window).
pub fn set_lights_hidden(win: &NSWindow, hidden: bool) {
    for k in LIGHTS {
        if let Some(b) = light(win, k) {
            let _: () = unsafe { msg_send![b, setHidden: hidden] };
        }
    }
}

/// Whether the first light is hidden (selftest).
pub fn lights_hidden(win: &NSWindow) -> Option<bool> {
    light(win, 0).map(|b| unsafe { msg_send![b, isHidden] })
}

/// (style mask has FullSizeContentView, titlebarAppearsTransparent, title visibility
/// is Hidden) for the selftest.
pub fn title_bar_state(win: &NSWindow) -> (bool, bool, bool) {
    (
        win.styleMask()
            .contains(NSWindowStyleMask::FullSizeContentView),
        win.titlebarAppearsTransparent(),
        win.titleVisibility() == NSWindowTitleVisibility::Hidden,
    )
}

/// The user's preferred languages from System Settings (`NSLocale.preferredLanguages`,
/// best first), e.g. `["en-MG", "fr-MG"]`. Empty if macOS reports none.
pub fn preferred_languages() -> Vec<String> {
    NSLocale::preferredLanguages()
        .iter()
        .map(|s| s.to_string())
        .collect()
}
