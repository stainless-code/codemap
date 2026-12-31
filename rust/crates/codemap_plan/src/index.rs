//! Opens the index if it can answer. Nothing is brought up to date for a plan.

use codemap_db::rusqlite::{self, Connection};
use codemap_index::{IndexCoverage, has_current_files, read_imports};
use codemap_project::Config;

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
        if !has_column(&db, table, None)? {
            return Ok(Err(Unusable::Incomplete));
        }
    }
    let is_stale = IndexCoverage::read(&db)?.is_partial()
        || config.auto_index && !has_current_files(&db, config);
    Ok(if is_stale { Err(Unusable::Stale) } else { Ok(db) })
}

/// Of a table or a view, which `rusqlite` doesn't look at. Without a name, any.
pub(crate) fn has_column(
    db: &Connection,
    table: &str,
    column: Option<&str>,
) -> rusqlite::Result<bool> {
    let sql = "SELECT EXISTS (SELECT 1 FROM pragma_table_info(?1) WHERE name = ifnull(?2, name))";
    db.query_row(sql, (table, column), |row| row.get(0))
}

/// The files, their imports and `dependencies`, from the disk.
pub(crate) fn from_disk(config: &Config, files: &[String]) -> Result<Connection, Problem> {
    Ok(read_imports(config, files.to_vec())?)
}
