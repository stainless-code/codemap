//! The index: its schema, how it is opened, and how a rebuild replaces it.

use std::ffi::OsString;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::time::Duration;
use std::{fs, io};

pub use rusqlite;
use rusqlite::{Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior};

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

/// The first index of a project.
///
/// As nobody can read it yet, it needs no log, which saves writing every page
/// twice. It gets its name once it is complete. Whoever calls this holds the
/// lock, and there is no index at `path`.
pub fn create<T, E: From<rusqlite::Error> + From<io::Error>>(
    path: &Path,
    write: impl FnOnce(&Transaction) -> Result<T, E>,
) -> Result<T, E> {
    let unfinished = beside(path, ".new");
    remove(&unfinished)?;
    let result = write_new(&unfinished, write);
    if result.is_err() {
        remove(&unfinished)?;
        return result;
    }
    // SQLite would replay the log of a deleted index into the new one.
    remove(&beside(path, "-wal"))?;
    remove(&beside(path, "-shm"))?;
    fs::rename(&unfinished, path)?;
    result
}

fn write_new<T, E: From<rusqlite::Error> + From<io::Error>>(
    path: &Path,
    write: impl FnOnce(&Transaction) -> Result<T, E>,
) -> Result<T, E> {
    let mut db = Connection::open(path)?;
    db.execute_batch(SETTINGS)?;
    db.execute_batch(
        "PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA foreign_keys = OFF;",
    )?;
    let written = replace(&mut db, write)?;
    db.close().map_err(|(_, error)| error)?;
    // Windows only syncs a file that is open for writing.
    OpenOptions::new().write(true).open(path)?.sync_all()?;
    Ok(written)
}

fn beside(path: &Path, ending: &str) -> PathBuf {
    let mut name = OsString::from(path);
    name.push(ending);
    name.into()
}

fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use std::env;
    use std::process;

    use super::*;

    type Outcome = Result<(), Box<dyn std::error::Error>>;

    fn folder(name: &str) -> PathBuf {
        let folder = env::temp_dir().join(format!("codemap-db-{}-{name}", process::id()));
        fs::create_dir_all(&folder).unwrap();
        folder
    }

    fn names_in(folder: &Path) -> Vec<OsString> {
        fs::read_dir(folder).unwrap().map(|entry| entry.unwrap().file_name()).collect()
    }

    fn write_answer(db: &Transaction) -> Outcome {
        create_tables(db)?;
        Ok(set_meta(db, "answer", "new")?)
    }

    #[test]
    fn a_first_index_ignores_the_log_of_a_deleted_one() {
        let folder = folder("log");
        let path = folder.join("index.db");
        let old = open(&path).unwrap();
        create_tables(&old).unwrap();
        set_meta(&old, "answer", "old").unwrap();
        let log = fs::read(beside(&path, "-wal")).unwrap();
        assert_ne!(log, [0; 0]);
        drop(old);
        fs::remove_file(&path).unwrap();
        fs::write(beside(&path, "-wal"), log).unwrap();

        create(&path, write_answer).unwrap();

        let answer = meta(&open(&path).unwrap(), "answer").unwrap();
        fs::remove_dir_all(folder).unwrap();
        assert_eq!(answer.as_deref(), Some("new"));
    }

    #[test]
    fn a_failed_first_index_leaves_nothing_behind() {
        let folder = folder("failed");

        let failed: Outcome = create(&folder.join("index.db"), |db| {
            write_answer(db)?;
            Err("stopped".into())
        });

        let left = names_in(&folder);
        fs::remove_dir_all(folder).unwrap();
        assert!(failed.is_err());
        assert!(left.is_empty(), "{left:?}");
    }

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
