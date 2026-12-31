//! Parts of a file that its parser couldn't read, while it kept the rest: a
//! definition at such a part may have other lines and numbers than it says.

use rusqlite::{Connection, OptionalExtension};

/// The first line of a part that is in these lines, or right next to them.
pub fn at(db: &Connection, path: &str, first: u32, last: u32) -> rusqlite::Result<Option<u32>> {
    db.prepare_cached(
        "SELECT line FROM parse_errors
         WHERE file_path = ?1 AND line <= ?3 + 1 AND line_end >= ?2 - 1 ORDER BY line LIMIT 1",
    )?
    .query_row((path, first, last), |row| row.get(0))
    .optional()
}

/// First and last line of each part in a file, in their order.
pub fn of_file(db: &Connection, path: &str) -> rusqlite::Result<Vec<(u32, u32)>> {
    db.prepare_cached(
        "SELECT line, line_end FROM parse_errors
         WHERE file_path = ? AND line_end IS NOT NULL ORDER BY line",
    )?
    .query_map([path], |row| Ok((row.get(0)?, row.get(1)?)))?
    .collect()
}
