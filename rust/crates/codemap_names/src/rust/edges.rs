//! Which file of Rust needs which other ones, for `dependencies`.

use std::collections::BTreeSet;

use codemap_crates::Crates;
use rusqlite::Connection;

use crate::sql::Columns;

/// A `mod` line makes a file a part of the crate, but uses nothing of it.
const IMPORTED: &str = "
    SELECT source, resolved_path FROM imports
    WHERE file_path = ? AND kind <> 'mod' AND resolved_path IS NOT NULL";

const EDGES: &str = "SELECT to_path FROM dependencies WHERE from_path = ? AND kind <> 'package'";
const DROP: &str = "DELETE FROM dependencies WHERE from_path = ? AND to_path = ?";
const ADD: &str = "INSERT OR REPLACE INTO dependencies (from_path, to_path) VALUES (?, ?)";

const WITHOUT_IMPORT: &str = "
    SELECT from_path, to_path FROM dependencies JOIN files ON path = from_path
    WHERE kind = 'package' AND language = 'rust'";
const ADD_WITHOUT_IMPORT: &str =
    "INSERT OR IGNORE INTO dependencies (from_path, to_path, kind) VALUES (?, ?, 'package')";

/// `named` are the files of all names that a file uses, whoever hands them on to it:
/// a macro needs no `use`. True if something is another one now.
pub(super) fn write_named(
    db: &Connection,
    crates: &Crates,
    file: &str,
    mut named: BTreeSet<String>,
) -> rusqlite::Result<bool> {
    let mut imports = db.prepare_cached(IMPORTED)?;
    let mut imports = imports.query([file])?;
    while let Some(row) = imports.next()? {
        // `use a::*` can bring a trait whose methods nobody could follow. The file of the
        // module leads to it.
        let (source, path) = (row.text(0)?, row.text(1)?);
        if !named.contains(path) && !crates.is_module(file, source) {
            named.insert(path.to_owned());
        }
    }
    named.remove(file);
    let known: BTreeSet<String> = db
        .prepare_cached(EDGES)?
        .query_map([file], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for gone in known.difference(&named) {
        db.prepare_cached(DROP)?.execute([file, gone])?;
    }
    for new in named.difference(&known) {
        db.prepare_cached(ADD)?.execute([file, new])?;
    }
    Ok(known != named)
}

/// `asked` are the files that say what the objects of its calls are. An edit in one of
/// them can move a call here, although nothing here has its name.
pub(super) fn write_asked(
    db: &Connection,
    file: &str,
    mut asked: BTreeSet<String>,
) -> rusqlite::Result<()> {
    asked.remove(file);
    let mut add =
        db.prepare_cached("INSERT INTO call_sources (source_path, file_path) VALUES (?, ?)")?;
    for source in asked {
        add.execute([&source, file])?;
    }
    Ok(())
}

/// Whoever has a type also has what an `impl` in another file adds to it, and nothing
/// in the file of the type says so.
pub(super) fn write_of_blocks(db: &Connection, crates: &Crates) -> rusqlite::Result<()> {
    let wanted = crates.files_of_blocks();
    let mut rows = db.prepare(WITHOUT_IMPORT)?;
    let mut rows = rows.query([])?;
    let mut gone = Vec::new();
    while let Some(row) = rows.next()? {
        if !wanted.contains(&(row.text(0)?, row.text(1)?)) {
            gone.push([row.text(0)?.to_owned(), row.text(1)?.to_owned()]);
        }
    }
    for edge in gone {
        db.prepare_cached(DROP)?.execute(edge)?;
    }
    let mut add = db.prepare(ADD_WITHOUT_IMPORT)?;
    for edge in wanted {
        add.execute(edge)?;
    }
    Ok(())
}
