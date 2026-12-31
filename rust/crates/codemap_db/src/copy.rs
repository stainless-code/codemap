use std::io;
use std::path::{Path, PathBuf};

use rusqlite::Connection;

use crate::own::refuse_foreign;
use crate::{UNFINISHED, beside, remove};

/// Copies the index that `source` reads, and says whether the copy is exactly
/// what `source` sees. If another program has written to the index since then,
/// the copy may have that too.
///
/// A disk that can clone files does it without copying anything, which
/// `VACUUM INTO` and the backup of SQLite can't.
///
/// `source` has to be in a transaction, which ends here. Until then, SQLite
/// doesn't start the `-wal` file again, so that this file repairs what a
/// checkpoint changes meanwhile:
/// <https://sqlite.org/wal.html>.
pub fn copy(source: &Connection, to: &Path) -> io::Result<bool> {
    debug_assert!(!source.is_autocommit(), "the source is in a transaction");
    // In a transaction, this is still the number from its beginning.
    let version = data_version(source)?;
    let from = source.path().map(PathBuf::from).ok_or(io::ErrorKind::NotFound)?;
    delete(to)?;
    copy_file(&from, to)?;
    let log = beside(&from, "-wal");
    if log.exists() {
        copy_file(&log, &beside(to, "-wal"))?;
    }
    source.execute_batch("COMMIT").map_err(io::Error::other)?;
    Ok(data_version(source)? == version)
}

/// Another number as soon as another connection has written.
fn data_version(db: &Connection) -> io::Result<i64> {
    db.query_row("PRAGMA data_version", [], |row| row.get(0)).map_err(io::Error::other)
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

/// While Windows itself copies a file, nobody can open it for writing, and SQLite then
/// calls the index of the project read-only.
#[cfg(not(unix))]
fn copy_file(from: &Path, to: &Path) -> io::Result<()> {
    use std::fs::File;
    use std::io::{Read, Write};

    let (mut from, mut to) = (File::open(from)?, File::create(to)?);
    let mut part = vec![0; 1 << 20];
    loop {
        match from.read(&mut part)? {
            0 => return Ok(()),
            length => to.write_all(&part[..length])?,
        }
    }
}
