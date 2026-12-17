//! Real user input, as a counter. "One popup per click" needs to know when the user
//! really clicked or pressed a key; a page cannot fake that. Every real mouse-down or
//! key-down (not an auto-repeat) that reaches the application, seen in
//! `SimpleApplication::sendEvent:` (`crate::mac`), bumps [`generation`]; a script cannot
//! post `NSEvent`s, so a timer or a loop in a page never changes it.
//!
//! The popup policy gives each generation at most one popup per source tab.

use std::sync::atomic::{AtomicU64, Ordering};

static GENERATION: AtomicU64 = AtomicU64::new(0);

/// Records one real user input event.
pub fn note() {
    GENERATION.fetch_add(1, Ordering::Relaxed);
}

/// The number of real input events so far.
pub fn generation() -> u64 {
    GENERATION.load(Ordering::Relaxed)
}
