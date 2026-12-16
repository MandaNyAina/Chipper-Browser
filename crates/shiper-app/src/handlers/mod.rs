//! Page-browser policy handlers. Task 4 only has the popup handler; Tasks 5-6 add theirs
//! here and wire them in `crate::client` (`ShellClient`, `Kind::Tab` branch):
//!
//! - Task 5 (network blocking: blocklist + adblock, PAC for ws/wss): implement a
//!   `RequestHandler` + `ResourceRequestHandler` in `handlers/request.rs` and return it
//!   from [`tab_request_handler`] (called by `ShellClient::request_handler` for tabs).
//!   Install the PAC preference from `app::on_context_initialized`. Popups to listed URLs:
//!   filter in [`popup::open_as_tab`] with `shiper_core::popups::decide_open`.
//! - Task 6 (permissions, fullscreen): add `permission_handler`, `keyboard_handler`
//!   (Escape) and `DisplayHandler::on_fullscreen_mode_change` for `Kind::Tab` in
//!   `crate::client`, delegating to new modules here.

pub mod popup;

use cef::RequestHandler;

/// Request handler for tab browsers. `None` until Task 5.
pub fn tab_request_handler() -> Option<RequestHandler> {
    None
}
