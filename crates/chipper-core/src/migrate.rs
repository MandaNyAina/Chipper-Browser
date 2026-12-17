//! One-time move of the data directory from the product's former name.
//!
//! The browser used to keep its data in `.../Application Support/Shiper Browser/`; it now
//! uses `.../Chipper Browser/`. At startup, if only the old directory exists it is renamed
//! (same volume, atomic) so the blocklist, bookmarks and caches carry over. If both exist
//! nothing is touched (the caller logs it). Nothing is ever deleted.

use std::io;
use std::path::{Path, PathBuf};

/// Directory name used before the rename.
pub const LEGACY_DIR_NAME: &str = "Shiper Browser";

/// What to do, given which of the two directories exist. Pure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Plan {
    Nothing,
    Move,
    KeepBoth,
}

/// What [`migrate_legacy_dir`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Outcome {
    NothingToDo,
    Moved,
    BothExist,
}

pub fn plan(old_exists: bool, new_exists: bool) -> Plan {
    match (old_exists, new_exists) {
        (true, false) => Plan::Move,
        (true, true) => Plan::KeepBoth,
        (false, _) => Plan::Nothing,
    }
}

/// The former directory: the sibling of `new` named [`LEGACY_DIR_NAME`].
pub fn legacy_dir_for(new: &Path) -> Option<PathBuf> {
    Some(new.parent()?.join(LEGACY_DIR_NAME))
}

fn exists(p: &Path) -> bool {
    // symlink_metadata: a dangling symlink still counts as "there", never overwritten.
    p.symlink_metadata().is_ok()
}

/// Thin filesystem wrapper around [`plan`]: renames the legacy directory to `new` when
/// only the legacy one exists.
pub fn migrate_legacy_dir(new: &Path) -> io::Result<Outcome> {
    let Some(old) = legacy_dir_for(new) else {
        return Ok(Outcome::NothingToDo);
    };
    match plan(exists(&old), exists(new)) {
        Plan::Nothing => Ok(Outcome::NothingToDo),
        Plan::KeepBoth => Ok(Outcome::BothExist),
        Plan::Move => {
            std::fs::rename(&old, new)?;
            Ok(Outcome::Moved)
        }
    }
}

/// Which directory to use for this run, and why.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    /// The data directory to use. Never created here.
    pub dir: PathBuf,
    pub outcome: Resolution,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resolution {
    /// Nothing to migrate: `dir` is the new directory.
    New,
    /// The legacy directory was moved to `dir` (now or on this launch).
    Moved,
    /// Both exist and the new one holds data: `dir` is the new one, the old is untouched.
    BothExist,
    /// The move failed: `dir` is the LEGACY directory, used as is for this run. The new
    /// directory was not created, so the next launch tries again. The string is the error.
    UsingLegacy(String),
}

/// True if `dir` is a directory with no file at all in it (nested empty directories only):
/// a fresh directory a failed earlier migration left behind, nothing a user wrote.
fn is_untouched(dir: &Path) -> bool {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return false;
    };
    rd.flatten().all(|e| {
        e.file_type().is_ok_and(|t| t.is_dir() && !t.is_symlink()) && is_untouched(&e.path())
    })
}

/// Removes empty directories under `dir`, then `dir` itself (`remove_dir` refuses a
/// non-empty one, so no file can be deleted by this).
fn remove_empty_tree(dir: &Path) -> io::Result<()> {
    for e in std::fs::read_dir(dir)?.flatten() {
        if e.file_type().is_ok_and(|t| t.is_dir()) {
            remove_empty_tree(&e.path())?;
        }
    }
    std::fs::remove_dir(dir)
}

/// Like [`migrate_legacy_dir`], but never strands the user's data: when the rename fails
/// the legacy directory is used for this run (and the new one stays absent, so the next
/// launch retries); and when the new directory exists but is untouched (empty, e.g. created
/// by an earlier launch whose move failed) the legacy one is still moved over it. Nothing
/// that holds a file is ever deleted or overwritten.
pub fn resolve_data_dir(new: &Path) -> Resolved {
    let new_dir = || Resolved {
        dir: new.to_path_buf(),
        outcome: Resolution::New,
    };
    let Some(old) = legacy_dir_for(new) else {
        return new_dir();
    };
    let (old_there, new_there) = (exists(&old), exists(new));
    match plan(old_there, new_there) {
        Plan::Nothing => new_dir(),
        Plan::KeepBoth if !is_untouched(new) => Resolved {
            dir: new.to_path_buf(),
            outcome: Resolution::BothExist,
        },
        Plan::Move | Plan::KeepBoth => {
            let moved = if new_there {
                remove_empty_tree(new).and_then(|()| std::fs::rename(&old, new))
            } else {
                std::fs::rename(&old, new)
            };
            match moved {
                Ok(()) => Resolved {
                    dir: new.to_path_buf(),
                    outcome: Resolution::Moved,
                },
                Err(e) => Resolved {
                    dir: old,
                    outcome: Resolution::UsingLegacy(e.to_string()),
                },
            }
        }
    }
}
