//! Chipper Browser application shell on CEF (macOS).
//!
//! Pure modules (no CEF types, unit-tested): [`bridge`], [`assets`], [`tabstate`].
//! Shared state used by the handlers on any thread: [`blocklist_service`] (the user's
//! list) and [`adblock_runtime`] (ad engine: cache, seed, background refresh).
//! [`proxy`]: the PAC that blocks listed hosts for ws/wss.
//! CEF modules: [`app`] (startup, browser-process App, bridge handler), [`window`]
//! (Views window + UI-thread state), [`tabs`] (`TabManager`), [`client`] (CEF handlers),
//! [`scheme`] (`chipper://`), [`renderer`] (helper process), [`handlers`] (page policies,
//! extended by Tasks 5-6), [`mac`] (NSApplication glue).

pub mod assets;
pub mod bookmark_store;
pub mod bridge;
pub mod chrome_layout;
pub mod fs_overlay;
pub mod fullscreen_plan;
pub mod internal_pages;
pub mod tabstate;

pub mod adblock_runtime;
pub mod blocklist_ops;
pub mod blocklist_service;

pub mod app;
pub mod bookmarks_menu;
pub mod client;
pub mod handlers;
pub mod input;
pub mod mac;
pub mod proxy;
pub mod renderer;
pub mod scheme;
pub mod tabs;
pub mod window;

/// Debug-only end-to-end self test (`CHIPPER_SELFTEST=<base url>`); compiled out of
/// release builds.
#[cfg(debug_assertions)]
pub mod selftest;

/// Calls `crate::selftest::<call>` in debug builds; expands to nothing in release.
#[macro_export]
macro_rules! selftest_hook {
    ($($call:tt)*) => {{
        #[cfg(debug_assertions)]
        {
            $crate::selftest::$($call)*;
        }
    }};
}
