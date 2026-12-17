use chipper_core::permissions::is_allowed;

#[test]
fn allows_the_three_safe_permissions() {
    assert!(is_allowed("fullscreen"));
    assert!(is_allowed("clipboard-sanitized-write"));
    assert!(is_allowed("pointerLock"));
    assert!(is_allowed("pointer-lock"));
}

#[test]
fn denies_sensitive_permissions() {
    for p in [
        "media",
        "geolocation",
        "notifications",
        "midi",
        "clipboard-read",
        "camera",
        "microphone",
    ] {
        assert!(!is_allowed(p), "{p}");
    }
}

#[test]
fn denies_unknown_and_empty() {
    assert!(!is_allowed(""));
    assert!(!is_allowed("something-new"));
    assert!(!is_allowed(" fullscreen"));
    assert!(!is_allowed("Fullscreen"));
    assert!(!is_allowed("fullscreen,media"));
}
