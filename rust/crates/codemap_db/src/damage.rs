//! An index that SQLite can't read any more: cut off by a full disk, or half
//! written when a computer stopped.

use std::fs;
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use rusqlite::{Connection, ErrorCode, OpenFlags, ffi};

use crate::erase::empty_with;
use crate::{beside, saved, unfinished};

static HAS_BEEN_MET: AtomicBool = AtomicBool::new(false);

/// Whether the file is to blame, not the statement.
pub fn is_damage(error: &rusqlite::Error) -> bool {
    let code = error.sqlite_error_code();
    matches!(code, Some(ErrorCode::NotADatabase | ErrorCode::DatabaseCorrupt))
        || error
            .sqlite_error()
            .is_some_and(|error| error.extended_code.get() == ffi::SQLITE_IOERR_SHORT_READ)
}

/// An answer can meet a damaged page long after the index was opened. Whoever
/// puts the error into words notes it here, for [`has_met_damage`].
pub(crate) fn note(error: &rusqlite::Error) -> bool {
    let is_damage = is_damage(error);
    HAS_BEEN_MET.fetch_or(is_damage, Ordering::Relaxed);
    is_damage
}

/// Whether anybody has met damage since the last call, in whichever index.
pub fn has_met_damage() -> bool {
    HAS_BEEN_MET.swap(false, Ordering::Relaxed)
}

/// Reads all of it, which takes a while.
pub fn is_damaged(path: &Path) -> bool {
    let check = || -> rusqlite::Result<bool> {
        let said: String = open(path)?.query_row("PRAGMA quick_check(1)", [], |row| row.get(0))?;
        Ok(said != "ok")
    };
    check().unwrap_or_else(|error| is_damage(&error))
}

/// Puts an index without files in the place of a damaged one, with what people
/// saved there. The next run fills it, as the one of an older version.
///
/// Gives the tables that can't be read. Whoever calls this holds the lock.
pub fn replace_damaged(path: &Path) -> rusqlite::Result<Vec<&'static str>> {
    let old = open(path)?;
    let mut new = empty_with(4096)?;
    let lost = saved::take_over(&old, &mut new);
    drop(old);
    let to = unfinished(path);
    let in_place = || -> io::Result<()> {
        remove_all(&to)?;
        let text = to.to_string_lossy();
        new.execute("VACUUM INTO ?", [&*text]).map_err(io::Error::other)?;
        remove_all(path)?;
        fs::rename(&to, path)
    };
    in_place().map_err(|error| rusqlite::Error::ToSqlConversionFailure(error.into()))?;
    Ok(lost)
}

/// Nobody has checked yet what it is.
fn open(path: &Path) -> rusqlite::Result<Connection> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)
}

fn remove_all(path: &Path) -> io::Result<()> {
    ["", "-wal", "-shm"].iter().try_for_each(|end| crate::remove(&beside(path, end)))
}
