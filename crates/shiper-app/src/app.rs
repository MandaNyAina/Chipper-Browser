//! Browser-process `App`, startup sequence and the bridge query handler.

use crate::bridge::{self, Op};
use crate::client::bridge_allowed;
use crate::window::{self, APP_NAME, shell_task};
use crate::{mac, scheme};
use cef::wrapper::message_router::{
    BrowserSideCallback, BrowserSideHandler, BrowserSideRouter, MessageRouterBrowserSide,
    MessageRouterConfig,
};
use cef::*;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

wrap_app! {
    pub struct ShiperApp;

    impl App {
        fn on_before_command_line_processing(&self, _process_type: Option<&CefString>, command_line: Option<&mut CommandLine>) {
            if let Some(cl) = command_line {
                // Unsigned app: avoid the "Chromium Safe Storage" keychain prompt. Cookies are
                // therefore not encrypted with a keychain key (documented decision).
                cl.append_switch(Some(&CefString::from("use-mock-keychain")));
            }
        }

        fn on_register_custom_schemes(&self, registrar: Option<&mut SchemeRegistrar>) {
            scheme::register_custom_schemes(registrar);
        }

        fn browser_process_handler(&self) -> Option<BrowserProcessHandler> {
            Some(ShiperBrowserProcess::new())
        }
    }
}

wrap_browser_process_handler! {
    struct ShiperBrowserProcess;

    impl BrowserProcessHandler {
        fn on_context_initialized(&self) {
            if !scheme::register_handler_factory() {
                eprintln!("{APP_NAME}: could not register the shiper:// scheme handler");
            }
            let router = BrowserSideRouter::new(MessageRouterConfig::default());
            router.add_handler(Arc::new(BridgeHandler), false);
            window::create(router);
        }

        fn on_already_running_app_relaunch(&self, _command_line: Option<&mut CommandLine>, _current_directory: Option<&CefString>) -> i32 {
            // A second launch was forwarded to us: bring our window to the front instead of
            // CEF's default (a new Chrome-style window).
            window::activate_window();
            1
        }
    }
}

/// Answers `window.cefQuery` calls from the toolbar UI.
struct BridgeHandler;

type Callback = Arc<Mutex<dyn BrowserSideCallback>>;

fn reply(callback: &Callback, result: Result<(), String>) {
    if let Ok(cb) = callback.lock() {
        match result {
            Ok(()) => cb.success_str("ok"),
            Err(msg) => cb.failure(1, &msg),
        }
    }
}

impl BrowserSideHandler for BridgeHandler {
    fn on_query_str(
        &self,
        browser: Option<Browser>,
        frame: Option<Frame>,
        _query_id: i64,
        request: &str,
        _persistent: bool,
        callback: Callback,
    ) -> bool {
        // Checked again here (the client already filters) so that no future code path can
        // route a page's query into this handler.
        if !bridge_allowed(browser.as_ref(), frame.as_ref()) {
            reply(&callback, Err("forbidden".into()));
            return true;
        }
        match bridge::parse(request) {
            Err(e) => reply(&callback, Err(e.to_string())),
            Ok(op) => shell_task(move |s| match s.tabs.as_mut() {
                Some(t) => reply(&callback, dispatch(t, op)),
                None => reply(&callback, Err("shutting down".into())),
            }),
        }
        true
    }
}

fn dispatch(t: &mut crate::tabs::TabManager, op: Op) -> Result<(), String> {
    let known = |t: &crate::tabs::TabManager, id| {
        if t.contains(id) {
            Ok(())
        } else {
            Err(format!("no tab {id}"))
        }
    };
    match op {
        Op::TabNew { url } => {
            t.new_tab(url.as_deref().unwrap_or("about:blank"));
        }
        Op::TabClose { id } => {
            known(t, id)?;
            t.close(id);
        }
        Op::TabActivate { id } => {
            known(t, id)?;
            t.activate(id);
        }
        Op::TabNavigate { id, input } => {
            known(t, id)?;
            t.navigate(id, &input);
        }
        Op::TabBack { id } => {
            known(t, id)?;
            t.go_back(id);
        }
        Op::TabForward { id } => {
            known(t, id)?;
            t.go_forward(id);
        }
        Op::TabReload { id } => {
            known(t, id)?;
            t.reload(id);
        }
        // Tasks 6-7 implement these.
        Op::BookmarkToggle | Op::BookmarkList | Op::OsFullscreenToggle | Op::BlocklistOpen => {
            return Err("not available yet".into());
        }
    }
    Ok(())
}

// ------------------------------------------------------------------ startup

/// `~/Library/Application Support/Shiper Browser/` (debug builds: `SHIPER_PROFILE_DIR`
/// overrides it, so tests never touch the real profile).
fn data_dir() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(p) = std::env::var_os("SHIPER_PROFILE_DIR") {
        return Some(PathBuf::from(p));
    }
    let home = std::env::var_os("HOME")?;
    Some(
        PathBuf::from(home)
            .join("Library/Application Support")
            .join(APP_NAME),
    )
}

/// Entry point of the `shiper` binary. Returns the process exit code.
pub fn run_main() -> i32 {
    let Ok(exe) = std::env::current_exe() else {
        eprintln!("{APP_NAME}: cannot locate the executable");
        return 1;
    };
    let loader = library_loader::LibraryLoader::new(&exe, false);
    if !loader.load() {
        eprintln!("{APP_NAME}: cannot load the Chromium Embedded Framework");
        return 1;
    }
    let _ = api_hash(sys::CEF_API_VERSION_LAST, 0);
    mac::setup_application();

    let args = cef::args::Args::new();
    let mut app = ShiperApp::new();
    // The main executable is only ever the browser process (helpers are separate).
    let code = execute_process(
        Some(args.as_main_args()),
        Some(&mut app),
        std::ptr::null_mut(),
    );
    if code >= 0 {
        return code;
    }

    let Some(dir) = data_dir() else {
        eprintln!("{APP_NAME}: HOME is not set");
        return 1;
    };
    if let Err(e) = std::fs::create_dir_all(&dir) {
        eprintln!("{APP_NAME}: cannot create {}: {e}", dir.display());
        return 1;
    }
    let root = dir.to_string_lossy().to_string();
    let cache = dir.join("Profile").to_string_lossy().to_string();
    let settings = Settings {
        no_sandbox: 0,
        root_cache_path: CefString::from(root.as_str()),
        cache_path: CefString::from(cache.as_str()),
        log_severity: LogSeverity::ERROR,
        ..Default::default()
    };
    crate::selftest_hook!(init());
    if initialize(
        Some(args.as_main_args()),
        Some(&settings),
        Some(&mut app),
        std::ptr::null_mut(),
    ) != 1
    {
        // Typically another instance owns this profile ("Opening in existing browser
        // session."): CEF handed the request over to it. Nothing to clean up.
        eprintln!("{APP_NAME}: not starting a second instance (another one is using {root}).");
        return 0;
    }
    let _delegate = mac::setup_app_delegate();
    run_message_loop();
    shutdown();
    0
}
