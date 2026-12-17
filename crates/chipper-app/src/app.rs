//! Browser-process `App`, startup sequence and the bridge query handler.

use crate::blocklist_service::service as blocklist;
use crate::bridge::{self, Op};
use crate::client::bridge_sender;
use crate::window::{self, APP_NAME, shell_task};
use crate::{adblock_runtime, mac, proxy, scheme};
use cef::wrapper::message_router::{
    BrowserSideCallback, BrowserSideHandler, BrowserSideRouter, MessageRouterBrowserSide,
    MessageRouterConfig,
};
use cef::*;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

wrap_app! {
    pub struct ChipperApp;

    impl App {
        fn on_before_command_line_processing(&self, _process_type: Option<&CefString>, command_line: Option<&mut CommandLine>) {
            if let Some(cl) = command_line {
                // Unsigned app: avoid the "Chromium Safe Storage" keychain prompt. Cookies are
                // therefore not encrypted with a keychain key (documented decision).
                cl.append_switch(Some(&CefString::from("use-mock-keychain")));
                network_switches(cl);
                #[cfg(debug_assertions)]
                selftest_switches(cl);
            }
        }

        fn on_register_custom_schemes(&self, registrar: Option<&mut SchemeRegistrar>) {
            scheme::register_custom_schemes(registrar);
        }

        fn browser_process_handler(&self) -> Option<BrowserProcessHandler> {
            Some(ChipperBrowserProcess::new())
        }
    }
}

wrap_browser_process_handler! {
    struct ChipperBrowserProcess;

    impl BrowserProcessHandler {
        fn on_context_initialized(&self) {
            if !scheme::register_handler_factory() {
                eprintln!("{APP_NAME}: could not register the chipper:// scheme handler");
            }
            // ws/wss blocking: the PAC must be in place before the first page loads, on
            // the global context and on the tabs' context (created here, before any
            // tab), then follow every change of the user's list.
            if proxy::tab_context().is_none() {
                eprintln!("{APP_NAME}: tabs will use the global request context");
            }
            proxy::apply_privacy_prefs_global();
            proxy::apply(&blocklist().snapshot());
            blocklist().on_change(on_blocklist_changed);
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

/// The `accept_language_list` for this run: the macOS preferred languages, normalised, with an
/// en-US fallback. Debug builds honour `CHIPPER_LANGUAGES` (comma-separated tags) so a bench
/// can pin it.
fn content_languages() -> String {
    #[cfg(debug_assertions)]
    if let Ok(v) = std::env::var("CHIPPER_LANGUAGES") {
        let tags: Vec<String> = v.split(',').map(str::to_string).collect();
        return chipper_core::languages::accept_language_list(&tags);
    }
    chipper_core::languages::accept_language_list(&crate::mac::preferred_languages())
}

/// Listener of `BlocklistService::on_change` (UI thread: edits come from the bridge):
/// re-applies the PAC and closes tabs that now show a listed URL.
fn on_blocklist_changed(patterns: &[String]) {
    if currently_on(ThreadId::UI) != 1 {
        eprintln!("{APP_NAME}: blocklist changed off the UI thread; PAC not updated");
        return;
    }
    proxy::apply(patterns);
    let patterns = patterns.to_vec();
    crate::window::tabs_task(move |t| t.close_listed_tabs(&patterns));
}

/// Switches that keep Chromium's own traffic off the network ("only the ad-list refresh
/// leaves the network") and close paths that bypass the request handlers. Every name
/// was checked against the strings of the CEF 158 framework binary.
/// - `disable-background-networking`, `disable-component-update`, `disable-sync`,
///   `disable-domain-reliability`: no background fetches, component or sync traffic;
/// - `no-pings`: `<a ping>` / hyperlink auditing off;
/// - `disable-features=...` (appended to the value CEF itself sets, which Chromium reads
///   last-wins; checked in a net log): `NetworkErrorLogging,Reporting` (NEL and
///   Reporting-API uploads are sent by the network service and skip our handlers),
///   `NetworkTimeServiceQuerying` (`clients2.google.com/time` at startup) and
///   `AimServerEligibilityEnabled,AimEnabled` (the omnibox "AI mode" eligibility fetch
///   `www.google.com/async/folae`, sent at startup before the PAC is installed, with a
///   "Cobrowsing" user-agent suffix). The last two were found with `--log-net-log` on an
///   idle fresh profile; with them off the same run makes no request at all;
/// - `webrtc-ip-handling-policy=disable_non_proxied_udp` (Chrome's
///   `force-webrtc-ip-handling-policy` does not exist in CEF 158 and the
///   `webrtc.ip_handling_policy` preference is not registered by Alloy): no STUN/TURN
///   over direct UDP, which would bypass the PAC and every handler. Breaks WebRTC calls
///   that need direct UDP (most peer-to-peer audio/video without a TCP/TLS relay).
fn network_switches(cl: &mut CommandLine) {
    for s in [
        "disable-background-networking",
        "disable-component-update",
        "disable-sync",
        "disable-domain-reliability",
        "no-pings",
    ] {
        cl.append_switch(Some(&CefString::from(s)));
    }
    let name = CefString::from("disable-features");
    let existing = CefString::from(&cl.switch_value(Some(&name))).to_string();
    let features = join_features(&existing, DISABLED_FEATURES);
    cl.append_switch_with_value(Some(&name), Some(&CefString::from(features.as_str())));
    cl.append_switch_with_value(
        Some(&CefString::from("webrtc-ip-handling-policy")),
        Some(&CefString::from("disable_non_proxied_udp")),
    );
}

/// Chromium features turned off (see [`network_switches`]).
pub const DISABLED_FEATURES: &[&str] = &[
    "NetworkErrorLogging",
    "Reporting",
    "NetworkTimeServiceQuerying",
    "AimServerEligibilityEnabled",
    "AimEnabled",
];

/// `existing` (comma-separated feature list) plus `add`, without duplicates.
pub fn join_features(existing: &str, add: &[&str]) -> String {
    let mut out: Vec<&str> = existing
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    for a in add {
        if !out.contains(a) {
            out.push(a);
        }
    }
    out.join(",")
}

/// Debug builds, selftest only: `CHIPPER_SELFTEST_HOST_RULES` becomes Chromium's
/// `--host-resolver-rules` (maps test host names such as `ads.test.example` to the
/// local bench server). Never compiled into release builds.
#[cfg(debug_assertions)]
fn selftest_switches(cl: &mut CommandLine) {
    if std::env::var_os("CHIPPER_SELFTEST").is_none() {
        return;
    }
    if let Ok(rules) = std::env::var("CHIPPER_SELFTEST_HOST_RULES") {
        cl.append_switch_with_value(
            Some(&CefString::from("host-resolver-rules")),
            Some(&CefString::from(rules.as_str())),
        );
    }
}

/// Answers `window.cefQuery` calls from the toolbar UI.
struct BridgeHandler;

type Callback = Arc<Mutex<dyn BrowserSideCallback>>;

fn reply(callback: &Callback, result: Result<String, String>) {
    if let Ok(cb) = callback.lock() {
        match result {
            Ok(body) => cb.success_str(&body),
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
        // route a page's query into this handler. The sender decides the allowed ops.
        let Some(sender) = bridge_sender(browser.as_ref(), frame.as_ref()) else {
            let why = if crate::client::replaced_blocklist_page(browser.as_ref(), frame.as_ref()) {
                crate::blocklist_ops::REPLACED
            } else {
                "forbidden"
            };
            reply(&callback, Err(why.into()));
            return true;
        };
        match bridge::parse(request) {
            Err(e) => reply(&callback, Err(e.to_string())),
            Ok(op) if !bridge::op_allowed(sender, &op) => {
                crate::selftest_hook!(on_op_refused(sender, &op));
                reply(&callback, Err("forbidden".into()));
            }
            Ok(op) => {
                let from = browser.as_ref().map(|b| b.identifier()).unwrap_or(-1);
                shell_task(move |s| match s.tabs.as_mut() {
                    Some(t) => reply(&callback, dispatch(t, op, from)),
                    None => reply(&callback, Err("shutting down".into())),
                })
            }
        }
        true
    }
}

/// Runs an op already allowed for its sender (UI thread). `from`: the sender's browser id
/// (the home page's op acts on its own tab). `Ok` = the reply body.
fn dispatch(t: &mut crate::tabs::TabManager, op: Op, from: i32) -> Result<String, String> {
    if currently_on(ThreadId::UI) != 1 {
        // Edits notify the PAC listener, which must run on the UI thread.
        return Err("not on the UI thread".into());
    }
    let known = |t: &crate::tabs::TabManager, id| {
        if t.contains(id) {
            Ok(())
        } else {
            Err(format!("no tab {id}"))
        }
    };
    match op {
        Op::TabNew { url } => {
            match url {
                // The toolbar's "+" (and Cmd+T): the home page.
                None => t.new_home_tab(),
                Some(url) => t.new_tab(&url),
            };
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
        Op::TabStop { id } => {
            known(t, id)?;
            t.stop(id);
        }
        // The toolbar's fullscreen button: same path as F11.
        Op::OsFullscreenToggle => t.toggle_os_fullscreen(),
        Op::BookmarkToggle => t.toggle_bookmark()?,
        Op::BookmarkList => return Ok(bridge::bookmarks_json(&t.bookmarks())),
        Op::BookmarkRemove { url } => t.remove_bookmark(&url)?,
        Op::BookmarkMenu { x, y } => t.show_bookmarks_menu(x, y),
        Op::BlocklistOpen => t.open_blocklist(),
        Op::HomeGo { mode, text } => t.home_go(from, mode, &text)?,
        // The blocklist page's ops: the whole list back, or a message for the page.
        op @ (Op::BlocklistList
        | Op::BlocklistAdd { .. }
        | Op::BlocklistRemove { .. }
        | Op::BlocklistSetEnabled { .. }) => return crate::blocklist_ops::run(blocklist(), &op),
    }
    Ok("ok".into())
}

// ------------------------------------------------------------------ startup

/// `~/Library/Application Support/Chipper Browser/` (debug builds: `CHIPPER_PROFILE_DIR`
/// overrides it, so tests never touch the real profile).
fn data_dir() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    if let Some(p) = std::env::var_os("CHIPPER_PROFILE_DIR") {
        return Some(PathBuf::from(p));
    }
    let home = std::env::var_os("HOME")?;
    let dir = PathBuf::from(home)
        .join("Library/Application Support")
        .join(APP_NAME);
    Some(resolve_former_name(dir))
}

/// One-time move of `.../Shiper Browser/` (the product's former name) to `dir`, so the
/// blocklist, bookmarks and caches carry over. Returns the directory to use: `dir`, or, if
/// the move failed, the former directory itself (never an empty new one that would hide the
/// user's blocklist; the next launch retries). Never deletes; if both hold data, both stay.
fn resolve_former_name(dir: PathBuf) -> PathBuf {
    use chipper_core::migrate::{Resolution, resolve_data_dir};
    let r = resolve_data_dir(&dir);
    match &r.outcome {
        Resolution::New => {}
        Resolution::Moved => eprintln!(
            "{APP_NAME}: moved the data of the former \"Shiper Browser\" to {}",
            r.dir.display()
        ),
        Resolution::BothExist => eprintln!(
            "{APP_NAME}: both \"Shiper Browser\" and \"{APP_NAME}\" data directories exist; \
             using the latter, the former is left untouched"
        ),
        Resolution::UsingLegacy(e) => {
            eprintln!(
                "{APP_NAME}: could not move the former data directory ({e}); using {} as is, \
                 will retry at the next launch",
                r.dir.display()
            );
            let _ = crate::tabs::DATA_DIR_WARNING.set(format!(
                "Your data could not be moved to the new folder ({e}); using the old \
                 \"Shiper Browser\" folder for now."
            ));
        }
    }
    r.dir
}

/// Entry point of the `chipper` binary. Returns the process exit code.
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
    let mut app = ChipperApp::new();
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
    // Owner-only (0700), also for directories left by earlier runs (they were 0755).
    // The profile holds cookies and storage; CEF would create it with the default mode.
    for d in [dir.clone(), dir.join("Profile")] {
        if let Err(e) = chipper_core::fsutil::create_private_dir(&d) {
            eprintln!("{APP_NAME}: cannot create {}: {e}", d.display());
            return 1;
        }
    }
    // The user's list is active before the first request (ad engine or not).
    let list_path = dir.join("blocklist.txt");
    // Fails closed: invalid UTF-8 is decoded lossily (still blocks); an I/O error is
    // retried once. Either way edits stay locked and the UI shows a warning.
    if let Err(e) = blocklist().load_from(list_path.clone()) {
        eprintln!(
            "{APP_NAME}: cannot read {} ({e}); the blocklist is empty and locked for this session",
            list_path.display()
        );
    } else if blocklist().warning().is_some() {
        eprintln!(
            "{APP_NAME}: {} is not valid UTF-8; applied as read, edits locked",
            list_path.display()
        );
    }
    let root = dir.to_string_lossy().to_string();
    let cache = dir.join("Profile").to_string_lossy().to_string();
    let settings = Settings {
        no_sandbox: 0,
        root_cache_path: CefString::from(root.as_str()),
        cache_path: CefString::from(cache.as_str()),
        log_severity: LogSeverity::ERROR,
        // `Accept-Language` and `navigator.languages`: the macOS preferred languages, or
        // en-US when there are none (chipper_core::languages).
        accept_language_list: CefString::from(content_languages().as_str()),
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
    // Bookmarks (`bookmarks.json`, read once, written atomically on every change).
    crate::bookmark_store::init(dir.join("bookmarks.json"));
    // Ad engine: cache, else seed, then background refresh (never blocks startup).
    adblock_runtime::start(&dir);
    let _delegate = mac::setup_app_delegate();
    run_message_loop();
    shutdown();
    0
}

#[cfg(test)]
mod tests {
    use super::join_features;

    #[test]
    fn disable_features_are_merged() {
        assert_eq!(
            join_features("", &["NetworkErrorLogging", "Reporting"]),
            "NetworkErrorLogging,Reporting"
        );
        assert_eq!(
            join_features("Foo, Reporting", &["NetworkErrorLogging", "Reporting"]),
            "Foo,Reporting,NetworkErrorLogging"
        );
    }
}
