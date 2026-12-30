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
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    if !is_readable(&db) && !has_wal(path) {
        // SQLite wants to write beside the file, which fails in a folder that
        // can't be written to. Without a `-wal`, the file alone is complete.
        db = Connection::open_with_flags(
            immutable(path),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
        )?;
    }
    db.busy_timeout(BUSY)?;
    db.execute_batch(SETTINGS)?;
    Ok(db)
}

fn is_readable(db: &Connection) -> bool {
    db.query_row("SELECT count(*) FROM sqlite_schema", [], |_| Ok(())).is_ok()
}

fn has_wal(path: &Path) -> bool {
    let mut wal = path.as_os_str().to_owned();
    wal.push("-wal");
    Path::new(&wal).exists()
}

fn immutable(path: &Path) -> String {
    let path = path.to_string_lossy().replace('\\', "/");
    let path = path.replace('%', "%25").replace('?', "%3f").replace('#', "%23");
    let start = if path.starts_with('/') { "" } else { "/" };
    format!("file://{start}{path}?immutable=1")
}

/// These hold what people and commands wrote, so a rebuild keeps them.
const KEPT: &str = "'query_baselines', 'coverage', 'recipe_recency'";

/// Deletes the index, so that [`create_tables`] can start anew.
pub fn drop_index(db: &Connection) -> rusqlite::Result<()> {
    let drops: Vec<String> = db
        .prepare(&format!(
            "SELECT format('DROP %s \"%w\"', type, name) FROM sqlite_schema
             WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite~_%' ESCAPE '~'
               AND name NOT IN ({KEPT})
             ORDER BY type DESC"
        ))?
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    drops.iter().try_for_each(|drop| db.execute_batch(drop))
}

/// Whether another version of codemap wrote this index.
pub fn is_outdated(db: &Connection) -> rusqlite::Result<bool> {
    let has_meta = db.table_exists(None, "meta")?;
    let version = if has_meta { meta(db, "schema_version")? } else { None };
    Ok(version.is_some_and(|version| version != SCHEMA_VERSION))
}

/// Deletes the index of another version, also from the free pages of the file.
/// Gives `false` if another program is still reading it.
pub fn erase(db: &mut Connection) -> rusqlite::Result<bool> {
    db.busy_timeout(Duration::from_secs(2))?;
    rebuild(db, |db| {
        drop_index(db)?;
        db.execute_batch(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) STRICT, WITHOUT ROWID",
        )?;
        // If this run stops now, the next one starts anew too.
        set_meta(db, "schema_version", "0")
    })?;
    db.execute_batch("VACUUM")?;
    let busy: i64 = db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))?;
    db.busy_timeout(BUSY)?;
    Ok(busy == 0)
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

    #[test]
    fn a_new_index_keeps_what_people_saved() {
        let folder = tempfile::tempdir().unwrap();
        let mut db = open(&folder.path().join("index.db")).unwrap();
        create_tables(&db).unwrap();
        create_indexes(&db).unwrap();
        db.execute_batch(
            "CREATE TABLE evented_calls (a);
             INSERT INTO recipe_recency (recipe_id, last_run_at) VALUES ('fan-in', 1);",
        )
        .unwrap();
        set_meta(&db, "schema_version", "12").unwrap();
        assert!(is_outdated(&db).unwrap());

        assert!(erase(&mut db).unwrap());

        let left: String = db
            .query_row(
                "SELECT group_concat(name, ' ') FROM (SELECT name FROM sqlite_schema
                 WHERE type = 'table' AND name NOT LIKE 'sqlite%' ORDER BY name)",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(left, "coverage meta query_baselines recipe_recency");
        let kept: i64 =
            db.query_row("SELECT count(*) FROM recipe_recency", [], |row| row.get(0)).unwrap();
        assert_eq!(kept, 1);
    }
}
