use chipper_core::migrate::{
    legacy_dir_for, migrate_legacy_dir, plan, resolve_data_dir, Outcome, Plan, Resolution,
};
use std::fs;
use std::path::Path;

#[test]
fn legacy_dir_is_the_sibling_named_shiper_browser() {
    let new = Path::new("/h/Library/Application Support/Chipper Browser");
    assert_eq!(
        legacy_dir_for(new).unwrap(),
        Path::new("/h/Library/Application Support/Shiper Browser")
    );
    assert!(legacy_dir_for(Path::new("/")).is_none());
}

#[test]
fn plan_is_a_pure_function_of_the_two_states() {
    assert_eq!(plan(true, false), Plan::Move);
    assert_eq!(plan(true, true), Plan::KeepBoth);
    assert_eq!(plan(false, false), Plan::Nothing);
    assert_eq!(plan(false, true), Plan::Nothing);
}

#[test]
fn moves_the_old_directory_with_its_content() {
    let root = tempfile::tempdir().unwrap();
    let old = root.path().join("Shiper Browser");
    let new = root.path().join("Chipper Browser");
    fs::create_dir_all(old.join("Profile")).unwrap();
    fs::write(old.join("blocklist.txt"), "example.com\n").unwrap();
    fs::write(old.join("bookmarks.json"), "[]").unwrap();
    fs::write(old.join("Profile/cache"), "x").unwrap();

    assert_eq!(migrate_legacy_dir(&new).unwrap(), Outcome::Moved);
    assert!(!old.exists());
    assert_eq!(
        fs::read_to_string(new.join("blocklist.txt")).unwrap(),
        "example.com\n"
    );
    assert_eq!(
        fs::read_to_string(new.join("bookmarks.json")).unwrap(),
        "[]"
    );
    assert!(new.join("Profile/cache").is_file());
}

#[test]
fn never_touches_anything_when_both_exist() {
    let root = tempfile::tempdir().unwrap();
    let old = root.path().join("Shiper Browser");
    let new = root.path().join("Chipper Browser");
    fs::create_dir_all(&old).unwrap();
    fs::create_dir_all(&new).unwrap();
    fs::write(old.join("a"), "old").unwrap();
    fs::write(new.join("a"), "new").unwrap();

    assert_eq!(migrate_legacy_dir(&new).unwrap(), Outcome::BothExist);
    assert_eq!(fs::read_to_string(old.join("a")).unwrap(), "old");
    assert_eq!(fs::read_to_string(new.join("a")).unwrap(), "new");
}

#[test]
fn nothing_to_do_without_an_old_directory() {
    let root = tempfile::tempdir().unwrap();
    let new = root.path().join("Chipper Browser");
    assert_eq!(migrate_legacy_dir(&new).unwrap(), Outcome::NothingToDo);
    assert!(!new.exists());
    // An existing new directory alone is also a no-op.
    fs::create_dir_all(&new).unwrap();
    assert_eq!(migrate_legacy_dir(&new).unwrap(), Outcome::NothingToDo);
}

#[test]
fn second_run_is_a_no_op() {
    let root = tempfile::tempdir().unwrap();
    let old = root.path().join("Shiper Browser");
    let new = root.path().join("Chipper Browser");
    fs::create_dir_all(&old).unwrap();
    assert_eq!(migrate_legacy_dir(&new).unwrap(), Outcome::Moved);
    assert_eq!(migrate_legacy_dir(&new).unwrap(), Outcome::NothingToDo);
}

#[test]
fn keeps_owner_only_permissions_of_the_moved_directory() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let old = root.path().join("Shiper Browser");
    let new = root.path().join("Chipper Browser");
    fs::create_dir_all(&old).unwrap();
    fs::set_permissions(&old, fs::Permissions::from_mode(0o700)).unwrap();
    migrate_legacy_dir(&new).unwrap();
    let mode = fs::metadata(&new).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o700);
}

#[test]
fn a_failed_move_uses_the_legacy_directory_and_creates_nothing() {
    use std::os::unix::fs::PermissionsExt;
    let root = tempfile::tempdir().unwrap();
    let old = root.path().join("Shiper Browser");
    let new = root.path().join("Chipper Browser");
    fs::create_dir_all(&old).unwrap();
    fs::write(old.join("blocklist.txt"), "ads.example\n").unwrap();
    // A read-only parent: the rename fails.
    fs::set_permissions(root.path(), fs::Permissions::from_mode(0o555)).unwrap();
    let r = resolve_data_dir(&new);
    assert_eq!(r.dir, old, "the legacy directory is used");
    assert!(matches!(r.outcome, Resolution::UsingLegacy(_)));
    assert!(
        !new.exists(),
        "no empty new directory is left to hide the old one"
    );
    // The next launch, when the move works again, migrates.
    fs::set_permissions(root.path(), fs::Permissions::from_mode(0o755)).unwrap();
    let r = resolve_data_dir(&new);
    assert_eq!((r.dir.clone(), r.outcome), (new.clone(), Resolution::Moved));
    assert_eq!(
        fs::read_to_string(new.join("blocklist.txt")).unwrap(),
        "ads.example\n"
    );
    assert!(!old.exists());
}

#[test]
fn an_untouched_new_directory_does_not_hide_the_legacy_one() {
    // What the old code left behind: an empty new directory (and its empty Profile).
    let root = tempfile::tempdir().unwrap();
    let old = root.path().join("Shiper Browser");
    let new = root.path().join("Chipper Browser");
    fs::create_dir_all(&old).unwrap();
    fs::write(old.join("blocklist.txt"), "x\n").unwrap();
    fs::create_dir_all(new.join("Profile")).unwrap();
    let r = resolve_data_dir(&new);
    assert_eq!(r.outcome, Resolution::Moved);
    assert_eq!(r.dir, new);
    assert_eq!(
        fs::read_to_string(new.join("blocklist.txt")).unwrap(),
        "x\n"
    );
    assert!(!old.exists());
}

#[test]
fn a_new_directory_with_any_file_is_never_replaced() {
    let root = tempfile::tempdir().unwrap();
    let old = root.path().join("Shiper Browser");
    let new = root.path().join("Chipper Browser");
    fs::create_dir_all(&old).unwrap();
    fs::write(old.join("a"), "old").unwrap();
    fs::create_dir_all(new.join("Profile")).unwrap();
    fs::write(new.join("Profile/Cookies"), "new").unwrap();
    let r = resolve_data_dir(&new);
    assert_eq!((r.dir, r.outcome), (new.clone(), Resolution::BothExist));
    assert_eq!(fs::read_to_string(old.join("a")).unwrap(), "old");
    assert_eq!(
        fs::read_to_string(new.join("Profile/Cookies")).unwrap(),
        "new"
    );
}

#[test]
fn resolve_with_nothing_to_migrate_uses_the_new_directory() {
    let root = tempfile::tempdir().unwrap();
    let new = root.path().join("Chipper Browser");
    let r = resolve_data_dir(&new);
    assert_eq!((r.dir, r.outcome), (new.clone(), Resolution::New));
    assert!(!new.exists(), "resolving never creates it");
}
