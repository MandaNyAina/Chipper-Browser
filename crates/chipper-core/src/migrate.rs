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
