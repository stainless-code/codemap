use rusqlite::Connection;
use rustc_hash::FxHashSet;

use crate::sql::{json, rows};

/// Those of `files` that hold tests.
pub(crate) fn find_test_files<'a>(
    db: &Connection,
    files: impl Iterator<Item = &'a str>,
) -> rusqlite::Result<FxHashSet<String>> {
    let files: Vec<_> = files.collect::<FxHashSet<_>>().into_iter().collect();
    let sql = "SELECT path FROM test_files WHERE path IN (SELECT value FROM json_each(?))";
    Ok(rows(db, sql, [json(&files)], |row| row.get(0))?.into_iter().collect())
}
