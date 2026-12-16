use shiper_core::fsutil::write_atomic;
use std::fs;

#[test]
fn writes_and_overwrites_without_leftovers() {
    let dir = tempfile::tempdir().unwrap();
    let f = dir.path().join("a.txt");
    write_atomic(&f, b"one").unwrap();
    write_atomic(&f, b"two").unwrap();
    assert_eq!(fs::read(&f).unwrap(), b"two");
    let names: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(names.len(), 1);
}

#[test]
fn creates_missing_parent_directories() {
    let dir = tempfile::tempdir().unwrap();
    let f = dir.path().join("x").join("y").join("a.txt");
    write_atomic(&f, b"hi").unwrap();
    assert_eq!(fs::read(&f).unwrap(), b"hi");
}

#[test]
fn cleans_temp_file_when_rename_fails() {
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("target");
    fs::create_dir(&target).unwrap(); // renaming a file over a directory fails
    assert!(write_atomic(&target, b"data").is_err());
    let names: Vec<_> = fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    assert_eq!(names, vec![std::ffi::OsString::from("target")]);
}

#[test]
fn rejects_path_without_file_name() {
    assert!(write_atomic(std::path::Path::new("/"), b"x").is_err());
}
