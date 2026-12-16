//! Permission policy: everything is denied unless listed here.
//!
//! `media`, `geolocation`, `notifications`, `midi`, `clipboard-read`... stay denied, as do
//! unknown or empty names. Matching is exact (case-sensitive).

/// Returns true only for `fullscreen`, `clipboard-sanitized-write` and pointer lock. Pointer lock
/// is accepted under both spellings a Chromium/CEF layer may hand over (`pointerLock` and
/// `pointer-lock`).
pub fn is_allowed(permission: &str) -> bool {
    matches!(
        permission,
        "fullscreen" | "clipboard-sanitized-write" | "pointerLock" | "pointer-lock"
    )
}
