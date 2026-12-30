use std::io;
use std::path::Path;

use rusqlite::Connection;

use crate::own::refuse_foreign;
use crate::{UNFINISHED, beside, remove};

/// Copies the index that `source` reads. A disk that can clone files does it
/// without copying anything, which `VACUUM INTO` and the backup of SQLite can't.
///
/// `source` has to be in a transaction. SQLite then doesn't start the `-wal`
/// file again, so that this file repairs what a checkpoint changes meanwhile:
/// <https://sqlite.org/wal.html>.
pub fn copy(source: &Connection, to: &Path) -> io::Result<()> {
    debug_assert!(!source.is_autocommit(), "the source is in a transaction");
    let from = source.path().map(Path::new).ok_or(io::ErrorKind::NotFound)?;
    delete(to)?;
    copy_file(from, to)?;
    let log = beside(from, "-wal");
    if log.exists() { copy_file(&log, &beside(to, "-wal")) } else { Ok(()) }
}

/// Nobody may have the index open. A file that isn't one stays.
pub fn delete(path: &Path) -> io::Result<()> {
    if !path.to_string_lossy().ends_with(UNFINISHED) {
        refuse_foreign(path).map_err(io::Error::other)?;
    }
    ["", "-wal", "-shm"].into_iter().try_for_each(|end| remove(&beside(path, end)))
}

/// By another program: a program that closes a file loses all locks that it has
/// on it, also those of SQLite.
/// <https://sqlite.org/howtocorrupt.html#_posix_advisory_locks_canceled_by_a_separate_thread_doing_close_>
#[cfg(unix)]
fn copy_file(from: &Path, to: &Path) -> io::Result<()> {
    let mut command = std::process::Command::new("cp");
    if cfg!(target_os = "macos") {
        // Others clone by themselves.
        command.arg("-c");
    }
    let output = command.arg("--").args([from, to]).output()?;
    if output.status.success() {
        return Ok(());
    }
    Err(io::Error::other(String::from_utf8_lossy(&output.stderr).trim_ascii().to_owned()))
}

#[cfg(not(unix))]
fn copy_file(from: &Path, to: &Path) -> io::Result<()> {
    std::fs::copy(from, to).map(drop)
}
