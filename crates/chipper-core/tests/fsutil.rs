use chipper_core::fsutil::write_atomic;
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

#[cfg(unix)]
mod private {
    use chipper_core::fsutil::{create_private_dir, write_atomic};
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    fn mode(p: &std::path::Path) -> u32 {
        fs::metadata(p).unwrap().permissions().mode() & 0o777
    }

    #[test]
    fn atomic_files_are_owner_only() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("a.txt");
        write_atomic(&f, b"x").unwrap();
        assert_eq!(mode(&f), 0o600);
        // An overwrite keeps it private too.
        write_atomic(&f, b"y").unwrap();
        assert_eq!(mode(&f), 0o600);
    }

    #[test]
    fn parent_dirs_created_by_write_atomic_are_owner_only() {
        let dir = tempfile::tempdir().unwrap();
        let f = dir.path().join("adblock").join("lists.txt");
        write_atomic(&f, b"x").unwrap();
        assert_eq!(mode(f.parent().unwrap()), 0o700);
    }

    #[test]
    fn create_private_dir_makes_every_new_level_0700() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path().join("a").join("b");
        create_private_dir(&d).unwrap();
        assert_eq!(mode(&d), 0o700);
        assert_eq!(mode(d.parent().unwrap()), 0o700);
    }

    #[test]
    fn create_private_dir_tightens_an_existing_dir() {
        let dir = tempfile::tempdir().unwrap();
        let d = dir.path().join("old");
        fs::create_dir(&d).unwrap();
        fs::set_permissions(&d, fs::Permissions::from_mode(0o755)).unwrap();
        create_private_dir(&d).unwrap();
        assert_eq!(mode(&d), 0o700);
    }
}
