//! Helper-process `App` (renderer side of the UI bridge).
//!
//! `window.cefQuery` is injected ONLY into the main frame of a `chipper://ui/` page, of
//! the `chipper://blocklist` page or of the `chipper://home` page. This is defence in
//! depth: the renderer cannot know which browser is authorized; the browser process
//! independently refuses any query that does not come from the toolbar's main frame or
//! from a registered tab's main frame on that exact page (`client::bridge_sender`).

use crate::assets::UI_URL_PREFIX;
use crate::internal_pages::{is_blocklist_url, is_home_url};
use crate::scheme;
use cef::wrapper::message_router::{
    MessageRouterConfig, MessageRouterRendererSide, MessageRouterRendererSideHandlerCallbacks,
    RendererSideRouter,
};
use cef::*;
use std::sync::Arc;

/// Hides device names and ids from `enumerateDevices()` (see the file's header).
const MEDIA_DEVICES_SHIM: &str = include_str!("media_devices_shim.js");

pub fn new_helper_app() -> App {
    HelperApp::new(RendererSideRouter::new(MessageRouterConfig::default()))
}

wrap_app! {
    struct HelperApp { router: Arc<RendererSideRouter> }

    impl App {
        fn on_register_custom_schemes(&self, registrar: Option<&mut SchemeRegistrar>) {
            scheme::register_custom_schemes(registrar);
        }

        fn render_process_handler(&self) -> Option<RenderProcessHandler> {
            Some(ChipperRenderer::new(self.router.clone()))
        }
    }
}

fn is_ui_main_frame(frame: &Frame) -> bool {
    let url = CefString::from(&frame.url()).to_string();
    frame.is_main() == 1
        && (url.starts_with(UI_URL_PREFIX) || is_blocklist_url(&url) || is_home_url(&url))
}

wrap_render_process_handler! {
    struct ChipperRenderer { router: Arc<RendererSideRouter> }

    impl RenderProcessHandler {
        fn on_context_created(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, context: Option<&mut V8Context>) {
            let Some(frame) = frame else { return };
            // Every frame of every page, before its own scripts.
            if let Some(ctx) = context.as_deref() {
                let code = CefString::from(MEDIA_DEVICES_SHIM);
                let url = CefString::from("chipper://shim/media-devices.js");
                let mut ret = None;
                let mut exc = None;
                let ok = ctx.eval(Some(&code), Some(&url), 1, Some(&mut ret), Some(&mut exc));
                if ok != 1 {
                    let msg = exc.map(|e| CefString::from(&e.message()).to_string());
                    eprintln!("Chipper Browser: media-devices shim failed: {msg:?}");
                }
            }
            if !is_ui_main_frame(frame) {
                return; // web pages and sub-frames: no cefQuery at all
            }
            self.router.on_context_created(browser.map(|b| b.clone()), Some(frame.clone()), context.map(|c| c.clone()));
        }

        fn on_context_released(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, context: Option<&mut V8Context>) {
            self.router.on_context_released(browser.map(|b| b.clone()), frame.map(|f| f.clone()), context.map(|c| c.clone()));
        }

        fn on_process_message_received(
            &self,
            browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            source_process: ProcessId,
            message: Option<&mut ProcessMessage>,
        ) -> i32 {
            self.router.on_process_message_received(
                browser.map(|b| b.clone()),
                frame.map(|f| f.clone()),
                Some(source_process),
                message.map(|m| m.clone()),
            ) as i32
        }
    }
}

/// Entry point of the `chipper_helper` binary (GPU, renderer, utility... processes).
pub fn run_helper() -> i32 {
    let args = cef::args::Args::new();
    let _sandbox = {
        let mut sandbox = cef::sandbox::Sandbox::new();
        sandbox.initialize(args.as_main_args());
        sandbox
    };
    let Ok(exe) = std::env::current_exe() else {
        return 1;
    };
    let loader = library_loader::LibraryLoader::new(&exe, true);
    if !loader.load() {
        return 1;
    }
    let _ = api_hash(sys::CEF_API_VERSION_LAST, 0);
    let mut app = new_helper_app();
    execute_process(
        Some(args.as_main_args()),
        Some(&mut app),
        std::ptr::null_mut(),
    )
}
