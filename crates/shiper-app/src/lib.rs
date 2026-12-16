//! Shiper Browser application shell on CEF (macOS).
//!
//! Pure modules (no CEF types, unit-tested): [`bridge`], [`assets`], [`tabstate`].
//! CEF modules: [`app`] (startup, browser-process App, bridge handler), [`window`]
//! (Views window + UI-thread state), [`tabs`] (`TabManager`), [`client`] (CEF handlers),
//! [`scheme`] (`shiper://`), [`renderer`] (helper process), [`handlers`] (page policies,
//! extended by Tasks 5-6), [`mac`] (NSApplication glue).

pub mod assets;
pub mod bridge;
pub mod tabstate;

pub mod app;
pub mod client;
pub mod handlers;
pub mod mac;
pub mod renderer;
pub mod scheme;
pub mod tabs;
pub mod window;

/// Debug-only end-to-end self test (`SHIPER_SELFTEST=<base url>`); compiled out of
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
