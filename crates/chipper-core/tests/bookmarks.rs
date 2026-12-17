use chipper_core::bookmarks::{Bookmark, Bookmarks};
use std::fs;
use std::path::PathBuf;

fn setup() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("bookmarks.json");
    (dir, file)
}
fn bm(t: &str, u: &str) -> Bookmark {
    Bookmark {
        title: t.into(),
        url: u.into(),
    }
}

#[test]
fn missing_file_is_empty() {
    let (_d, f) = setup();
    let b = Bookmarks::open(f.clone());
    assert!(b.list().is_empty());
    assert!(!b.contains("https://a.com"));
    assert!(!f.exists());
}

#[test]
fn toggle_adds_then_removes() {
    let (_d, f) = setup();
    let mut b = Bookmarks::open(f);
    assert!(b.toggle("A", "https://a.com/").unwrap());
    assert_eq!(b.list(), vec![bm("A", "https://a.com/")]);
    assert!(b.contains("https://a.com/"));
    assert!(!b.toggle("A", "https://a.com/").unwrap());
    assert!(b.list().is_empty());
    assert!(!b.contains("https://a.com/"));
}

#[test]
fn persists_across_instances_as_title_url_json() {
    let (_d, f) = setup();
    Bookmarks::open(f.clone())
        .toggle("A", "https://a.com/x")
        .unwrap();
    assert_eq!(
        Bookmarks::open(f.clone()).list(),
        vec![bm("A", "https://a.com/x")]
    );
    let v: serde_json::Value = serde_json::from_str(&fs::read_to_string(&f).unwrap()).unwrap();
    assert_eq!(
        v,
        serde_json::json!([{"title": "A", "url": "https://a.com/x"}])
    );
}

#[test]
fn only_http_and_https_are_stored() {
    let (_d, f) = setup();
    let mut b = Bookmarks::open(f.clone());
    for u in [
        "javascript:alert(1)",
        "file:///etc/passwd",
        "about:blank",
        "ftp://a.com",
        "data:text/html,x",
        "not a url",
        "",
    ] {
        assert!(!b.toggle("x", u).unwrap(), "{u}");
        assert!(!b.contains(u));
    }
    assert!(b.list().is_empty());
    assert!(!f.exists());
    assert!(b.toggle("h", "http://a.com").unwrap());
}

#[test]
fn duplicates_are_stored_once_trailing_slash_and_fragment_ignored() {
    let (_d, f) = setup();
    let mut b = Bookmarks::open(f);
    assert!(b.toggle("A", "https://a.com/x").unwrap());
    assert!(b.contains("https://a.com/x/"));
    assert!(b.contains("https://a.com/x#frag"));
    // Toggling a variant of the same page removes it instead of duplicating.
    assert!(!b.toggle("A2", "https://a.com/x/#top").unwrap());
    assert!(b.list().is_empty());
}

#[test]
fn different_query_is_a_different_bookmark() {
    let (_d, f) = setup();
    let mut b = Bookmarks::open(f);
    b.toggle("A", "https://a.com/?p=1").unwrap();
    assert!(b.toggle("B", "https://a.com/?p=2").unwrap());
    assert_eq!(b.list().len(), 2);
}

#[test]
fn empty_title_falls_back_to_host() {
    let (_d, f) = setup();
    let mut b = Bookmarks::open(f);
    b.toggle("   ", "https://www.a.com/page").unwrap();
    assert_eq!(b.list()[0].title, "www.a.com");
    b.toggle("  Named  ", "https://b.com").unwrap();
    assert_eq!(b.list()[1].title, "Named");
}

#[test]
fn url_is_trimmed() {
    let (_d, f) = setup();
    let mut b = Bookmarks::open(f);
    assert!(b.toggle("A", "  https://a.com/  ").unwrap());
    assert!(b.contains("https://a.com"));
}

#[test]
fn corrupt_file_is_renamed_to_bak_then_list_is_empty() {
    let (d, f) = setup();
    fs::write(&f, "{ not json").unwrap();
    let mut b = Bookmarks::open(f.clone());
    assert!(b.list().is_empty());
    // Reading alone must not touch the file.
    assert_eq!(fs::read_to_string(&f).unwrap(), "{ not json");
    assert!(b.toggle("A", "https://a.com").unwrap());
    assert_eq!(
        fs::read_to_string(d.path().join("bookmarks.json.bak")).unwrap(),
        "{ not json"
    );
    assert_eq!(b.list(), vec![bm("A", "https://a.com")]);
}

#[test]
fn existing_bak_is_never_overwritten() {
    let (d, f) = setup();
    fs::write(d.path().join("bookmarks.json.bak"), "precious").unwrap();
    fs::write(&f, "garbage 1").unwrap();
    let mut b = Bookmarks::open(f.clone());
    b.toggle("A", "https://a.com").unwrap();
    assert_eq!(
        fs::read_to_string(d.path().join("bookmarks.json.bak")).unwrap(),
        "precious"
    );
    assert_eq!(
        fs::read_to_string(d.path().join("bookmarks.json.bak.1")).unwrap(),
        "garbage 1"
    );
    // Corrupt it again: .bak.2 is next.
    fs::write(&f, "garbage 2").unwrap();
    b.toggle("B", "https://b.com").unwrap();
    assert_eq!(
        fs::read_to_string(d.path().join("bookmarks.json.bak.1")).unwrap(),
        "garbage 1"
    );
    assert_eq!(
        fs::read_to_string(d.path().join("bookmarks.json.bak.2")).unwrap(),
        "garbage 2"
    );
}

#[test]
fn wrong_shape_is_corrupt_non_array() {
    let (d, f) = setup();
    fs::write(&f, r#"{"title":"A","url":"https://a.com"}"#).unwrap();
    let mut b = Bookmarks::open(f);
    assert!(b.list().is_empty());
    b.toggle("B", "https://b.com").unwrap();
    assert!(d.path().join("bookmarks.json.bak").exists());
}

#[test]
fn bad_entries_are_dropped_good_ones_kept_and_file_backed_up() {
    let (d, f) = setup();
    fs::write(
        &f,
        r#"[{"title":"A","url":"https://a.com"},{"title":1},"x",null]"#,
    )
    .unwrap();
    let mut b = Bookmarks::open(f);
    assert_eq!(b.list(), vec![bm("A", "https://a.com")]);
    b.toggle("B", "https://b.com").unwrap();
    assert_eq!(
        b.list(),
        vec![bm("A", "https://a.com"), bm("B", "https://b.com")]
    );
    assert!(d.path().join("bookmarks.json.bak").exists());
}

#[test]
fn empty_file_is_corrupt_not_missing() {
    let (d, f) = setup();
    fs::write(&f, "").unwrap();
    let mut b = Bookmarks::open(f);
    b.toggle("A", "https://a.com").unwrap();
    assert!(d.path().join("bookmarks.json.bak").exists());
}

#[test]
fn healthy_file_is_not_backed_up() {
    let (d, f) = setup();
    let mut b = Bookmarks::open(f);
    b.toggle("A", "https://a.com").unwrap();
    b.toggle("B", "https://b.com").unwrap();
    assert!(!d.path().join("bookmarks.json.bak").exists());
}

#[test]
fn no_temp_files_left_behind() {
    let (d, f) = setup();
    let mut b = Bookmarks::open(f);
    b.toggle("A", "https://a.com").unwrap();
    let names: Vec<_> = fs::read_dir(d.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(names, vec!["bookmarks.json".to_string()]);
}

#[test]
fn creates_missing_parent_directory() {
    let d = tempfile::tempdir().unwrap();
    let f = d.path().join("sub/dir/bookmarks.json");
    let mut b = Bookmarks::open(f.clone());
    assert!(b.toggle("A", "https://a.com").unwrap());
    assert!(f.exists());
}

#[test]
fn unreadable_path_refuses_to_write() {
    let d = tempfile::tempdir().unwrap();
    // A directory where the file should be: reading fails with a non-NotFound error.
    let f = d.path().join("bookmarks.json");
    fs::create_dir(&f).unwrap();
    let mut b = Bookmarks::open(f.clone());
    assert!(b.list().is_empty());
    assert!(b.toggle("A", "https://a.com").is_err());
    assert!(f.is_dir());
}

#[test]
fn non_http_entry_in_file_is_invalid_dropped_and_backed_up() {
    let (d, f) = setup();
    fs::write(
        &f,
        r#"[{"title":"A","url":"https://a.com"},{"title":"x","url":"javascript:alert(1)"}]"#,
    )
    .unwrap();
    let mut b = Bookmarks::open(f.clone());
    assert_eq!(b.list(), vec![bm("A", "https://a.com")]);
    assert!(!b.contains("javascript:alert(1)"));
    b.toggle("B", "https://b.com").unwrap();
    assert!(d.path().join("bookmarks.json.bak").exists());
    assert_eq!(
        b.list(),
        vec![bm("A", "https://a.com"), bm("B", "https://b.com")]
    );
    assert!(!fs::read_to_string(&f).unwrap().contains("javascript"));
}

#[test]
fn remove_deletes_the_page_and_reports_it() {
    let (_d, f) = setup();
    let mut b = Bookmarks::open(f.clone());
    b.toggle("A", "https://a.com/x").unwrap();
    b.toggle("B", "https://b.com/").unwrap();
    // Same page: trailing slash and fragment ignored.
    assert!(b.remove("https://a.com/x/#top").unwrap());
    assert_eq!(b.list(), vec![bm("B", "https://b.com/")]);
    assert!(!b.remove("https://a.com/x").unwrap(), "already gone");
    assert!(!b.remove("not a url").unwrap());
    let v: serde_json::Value = serde_json::from_str(&fs::read_to_string(&f).unwrap()).unwrap();
    assert_eq!(
        v,
        serde_json::json!([{"title": "B", "url": "https://b.com/"}])
    );
}

#[test]
fn remove_on_missing_file_creates_nothing() {
    let (_d, f) = setup();
    assert!(!Bookmarks::open(f.clone()).remove("https://a.com/").unwrap());
    assert!(!f.exists());
}

#[test]
fn same_page_ignores_fragment_and_trailing_slash() {
    use chipper_core::bookmarks::same_page;
    assert!(same_page("https://a.com/x/", "https://a.com/x#f"));
    assert!(same_page("https://A.com", "https://a.com/"));
    assert!(!same_page("https://a.com/x", "https://a.com/y"));
    assert!(!same_page("https://a.com/?q=1", "https://a.com/?q=2"));
}
