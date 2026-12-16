//! Popups (`window.open`, `target=_blank`, middle click...): never a native window.
//! `LifeSpanHandler::on_before_popup` (in `crate::client`) cancels the popup and calls
//! [`open_as_tab`], which opens the target in a new tab instead.

use crate::window::tabs_task;

/// Opens a popup's target URL as a new tab (deferred to a UI task). The URL goes through
/// `TabManager::new_tab`, i.e. `shiper_core::address::resolve_input`: only http(s),
/// about:blank and shiper: can load; anything else becomes a search.
///
/// Task 5: refuse targets matching the blocklist here (`shiper_core::popups::decide_open`).
pub fn open_as_tab(target_url: String) {
    tabs_task(move |t| {
        t.new_tab(&target_url);
    });
}
