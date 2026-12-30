//! The index: its schema, how it is opened, and how a rebuild replaces it.

mod insert;
pub mod rows;
mod store;

use std::path::Path;
use std::time::Duration;

pub use insert::{Insert, Values};
pub use rusqlite;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior};
pub use store::FileStore;

/// Written from `src/db.ts` by `src/rust-schema.test.ts`. Don't edit these files.
const TABLES: &str = include_str!("schema/tables.sql");
const INDEXES: &str = include_str!("schema/indexes.sql");
const LINK_INDEXES: &str = include_str!("schema/link_indexes.sql");
pub const SCHEMA_VERSION: &str = include_str!("schema/version.txt");

const SETTINGS: &str = "
    PRAGMA foreign_keys = ON;
    PRAGMA case_sensitive_like = ON;
    PRAGMA temp_store = MEMORY;
    PRAGMA mmap_size = 268435456;
    PRAGMA cache_size = -16384;";

const BUSY: Duration = Duration::from_millis(100);

pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open(path)?;
    db.busy_timeout(BUSY)?;
    db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")?;
    db.execute_batch(SETTINGS)?;
    Ok(db)
}

pub fn open_read_only(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(BUSY)?;
    db.execute_batch(SETTINGS)?;
    Ok(db)
}

pub fn create_tables(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(TABLES)
}

/// After all rows of the files: sorting once is faster than keeping them up to date.
pub fn create_indexes(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(INDEXES)
}

/// After linking.
pub fn create_link_indexes(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(LINK_INDEXES)
}

pub fn set_meta(db: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    db.prepare_cached("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)")?
        .execute([key, value])?;
    Ok(())
}

pub fn meta(db: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    db.prepare_cached("SELECT value FROM meta WHERE key = ?")?
        .query_row([key], |row| row.get(0))
        .optional()
}

/// Everything in one transaction: others read the old index until the new one
/// is complete, and a rebuild that is stopped leaves the old one as it was.
pub fn rebuild<T, E: From<rusqlite::Error>>(
    db: &mut Connection,
    write: impl FnOnce(&Transaction) -> Result<T, E>,
) -> Result<T, E> {
    // SQLite ignores both inside a transaction.
    db.execute_batch("PRAGMA synchronous = OFF; PRAGMA foreign_keys = OFF;")?;
    let result = replace(db, write);
    db.execute_batch("PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")?;
    result
}

fn replace<T, E: From<rusqlite::Error>>(
    db: &mut Connection,
    write: impl FnOnce(&Transaction) -> Result<T, E>,
) -> Result<T, E> {
    let transaction = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let written = write(&transaction)?;
    transaction.commit()?;
    Ok(written)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_rebuild_leaves_the_index_as_it_was() {
        let mut db = Connection::open_in_memory().unwrap();
        create_tables(&db).unwrap();
        create_indexes(&db).unwrap();
        create_link_indexes(&db).unwrap();
        set_meta(&db, "schema_version", SCHEMA_VERSION).unwrap();

        let failed: rusqlite::Result<()> = rebuild(&mut db, |db| {
            set_meta(db, "schema_version", "0")?;
            Err(rusqlite::Error::InvalidQuery)
        });

        assert!(failed.is_err());
        assert_eq!(meta(&db, "schema_version").unwrap().as_deref(), Some(SCHEMA_VERSION));
    }
}
