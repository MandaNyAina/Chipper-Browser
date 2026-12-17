use chipper_core::languages::{accept_language_list, normalize_tag, FALLBACK};

fn l(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

#[test]
fn macos_list_becomes_a_chromium_style_list() {
    assert_eq!(
        accept_language_list(&l(&["en-MG", "fr-MG"])),
        "en-MG,en,fr-MG,fr"
    );
    assert_eq!(
        accept_language_list(&l(&["fr-FR", "en-US"])),
        "fr-FR,fr,en-US,en"
    );
    assert_eq!(accept_language_list(&l(&["fr"])), "fr");
}

#[test]
fn scripts_are_dropped_and_case_is_normalised() {
    assert_eq!(normalize_tag("zh-Hans-CN").as_deref(), Some("zh-CN"));
    assert_eq!(normalize_tag("zh-Hant").as_deref(), Some("zh"));
    assert_eq!(normalize_tag("en-us").as_deref(), Some("en-US"));
    assert_eq!(normalize_tag("es_419").as_deref(), Some("es-419"));
    assert_eq!(
        normalize_tag("en-US-u-ca-gregory").as_deref(),
        Some("en-US")
    );
}

#[test]
fn junk_is_refused() {
    for bad in [
        "",
        "e",
        "english",
        "12",
        "en-x-private",
        "a/b",
        "en,fr",
        "en;q=1",
    ] {
        assert_eq!(normalize_tag(bad), None, "{bad}");
    }
}

#[test]
fn nothing_usable_falls_back_to_en_us() {
    assert_eq!(accept_language_list(&[]), FALLBACK);
    assert_eq!(accept_language_list(&l(&["", "??", "x"])), FALLBACK);
    assert_eq!(FALLBACK, "en-US,en");
}

#[test]
fn duplicates_collapse_and_the_list_is_capped() {
    assert_eq!(
        accept_language_list(&l(&["en-US", "en-GB", "en-US"])),
        "en-US,en,en-GB"
    );
    let many = l(&["fr", "de", "es", "it", "pt", "nl", "ja", "ko"]);
    assert_eq!(accept_language_list(&many).split(',').count(), 6);
}
