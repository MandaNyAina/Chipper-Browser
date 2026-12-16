//! Page-browser policy handlers, wired in `crate::client` (`ShellClient`):
//!
//! - [`request`] (Task 5): tab `RequestHandler` + `ResourceRequestHandler` (user's list,
//!   then the ad engine; `shiper://` refused in tabs). ws/wss: `crate::proxy` (PAC).
//! - [`popup`] / [`popup_policy`]: popups never open a native window; allowed ones
//!   become tabs (live blocklist, gesture, rate limit).
//! - [`permission`] (Task 5): deny-by-default `PermissionHandler`, for the toolbar and
//!   the tabs.
//! - Task 6 (fullscreen): add `keyboard_handler` (Escape) and
//!   `DisplayHandler::on_fullscreen_mode_change` for `Kind::Tab` in `crate::client`,
//!   delegating to a new module here.

pub mod permission;
pub mod popup;
pub mod popup_policy;
pub mod request;

use cef::RequestHandler;

/// Request handler for tab browsers.
pub fn tab_request_handler() -> Option<RequestHandler> {
    Some(request::tab_request_handler())
}
