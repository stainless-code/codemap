//! Opens the index if it can answer. Nothing is brought up to date for a plan.

use codemap_db::rusqlite::{self, Connection};
use codemap_index::{IndexCoverage, has_current_files, read_imports};
use codemap_project::{Config, find_files};

use crate::Problem;

/// Why the index can't answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unusable {
    Missing,
    Unreadable,
    /// It doesn't have a table that is needed.
    Incomplete,
    /// `calls` is without `provenance`.
    Legacy,
    /// The files have changed since, or it holds only a part of them.
    Stale,
}

/// In a transaction that has already begun to read.
pub(crate) fn open(config: &Config, tables: &[&str]) -> Result<Connection, Unusable> {
    if !config.database.exists() {
        return Err(Unusable::Missing);
    }
    look(config, tables).unwrap_or(Err(Unusable::Unreadable))
}

fn look(config: &Config, tables: &[&str]) -> rusqlite::Result<Result<Connection, Unusable>> {
    let db = codemap_db::open_read_only(&config.database)?;
    db.execute_batch("BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1;")?;
    for table in tables {
        if !db.table_exists(None, *table)? {
            return Ok(Err(Unusable::Incomplete));
        }
    }
    let is_stale = IndexCoverage::read(&db)?.is_partial()
        || config.auto_index && !has_current_files(&db, config);
    Ok(if is_stale { Err(Unusable::Stale) } else { Ok(db) })
}

/// The files, their imports and `dependencies`, from the disk.
pub(crate) fn from_disk(config: &Config) -> Result<Connection, Problem> {
    let files = find_files(config)?.paths;
    Ok(read_imports(config.root.clone(), files, &codemap_index::modules(config))?)
}
