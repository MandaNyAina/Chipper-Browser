//! Page-browser policy handlers, wired in `crate::client` (`ShellClient`):
//!
//! - [`request`] (Task 5): tab `RequestHandler` + `ResourceRequestHandler` (user's list,
//!   then the ad engine; `chipper://` refused in tabs). ws/wss: `crate::proxy` (PAC).
//! - [`popup`] / [`popup_policy`]: popups never open a native window; allowed ones
//!   become tabs (live blocklist, gesture, rate limit).
//! - [`permission`] (Task 5): deny-by-default `PermissionHandler`, for the toolbar and
//!   the tabs.
//! - [`display`] (Task 6): HTML fullscreen (`on_fullscreen_mode_change`, tabs), the
//!   keyboard handler (Escape for tabs; F11 and Ctrl+Cmd+F for the toolbar and tabs) and
//!   renderer crashes (`on_render_process_terminated`, tabs).

pub mod display;
pub mod permission;
pub mod popup;
pub mod popup_policy;
pub mod request;
pub mod tab_under;

use cef::RequestHandler;

/// Request handler for tab browsers (`router`: the UI bridge, used by the blocklist page).
pub fn tab_request_handler(router: crate::client::Router) -> Option<RequestHandler> {
    Some(request::tab_request_handler(router))
}
