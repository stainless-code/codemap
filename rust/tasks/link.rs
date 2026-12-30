//! Makes a link, for the tests of several crates.

use std::io;
use std::path::Path;

/// `target` counts from the folder of the link, and has `/` on every platform.
#[cfg(unix)]
pub(crate) fn link(target: impl AsRef<Path>, place: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, place)
}

/// Windows has one kind for folders and one for files, and a link with `/` in
/// it leads nowhere.
#[cfg(windows)]
pub(crate) fn link(target: impl AsRef<Path>, place: &Path) -> io::Result<()> {
    use std::os::windows::fs::{symlink_dir, symlink_file};
    let target: std::path::PathBuf = target.as_ref().components().collect();
    let is_folder = place.parent().is_some_and(|folder| folder.join(&target).is_dir());
    if is_folder { symlink_dir(target, place) } else { symlink_file(target, place) }
}
