//! The index: its schema, how it is opened, and how a rebuild replaces it.

mod copy;
mod insert;
pub mod rows;
mod store;

use std::ffi::OsString;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::time::Duration;
use std::{fs, io};

pub use copy::{copy, delete, forget_recorded};
pub use insert::{Insert, Values};
pub use rusqlite;
use rusqlite::{
    Connection, ErrorCode, OpenFlags, OptionalExtension, Transaction, TransactionBehavior,
};
pub use store::FileStore;

/// Written from `src/db.ts` by `src/rust-schema.test.ts`. Don't edit these files.
const TABLES: &str = include_str!("schema/tables.sql");
const INDEXES: &str = include_str!("schema/indexes.sql");
const LINK_INDEXES: &str = include_str!("schema/link_indexes.sql");
/// Tables that exist for one query only, and only if it reads them.
pub const HITS: &str = include_str!("schema/query/hits.sql");
pub const FILE_MENTIONS: &str = include_str!("schema/query/file_mentions.sql");
pub const MODULE_OBJECT_USES: &str = include_str!("schema/query/module_object_uses.sql");
pub const SCHEMA_VERSION: &str = include_str!("schema/version.txt");

const SETTINGS: &str = "
    PRAGMA foreign_keys = ON;
    PRAGMA case_sensitive_like = ON;
    PRAGMA temp_store = MEMORY;
    PRAGMA mmap_size = 268435456;
    PRAGMA cache_size = -16384;";

/// The types of the rows allow no other values than these conditions. SQLite
/// would test them again for each row, a fifth of the time of a full run. Tests
/// leave them on.
const CONDITIONS_OFF: &str =
    if cfg!(debug_assertions) { "" } else { "PRAGMA ignore_check_constraints = ON;" };

/// For sorting the lookup indexes. In memory, SQLite sorts all rows as one list
/// on one core. With files, it sorts pieces that fit into the cache of the
/// processor, on several: a third of the time and of the memory in vscode.
fn sort_in_files(db: &Connection, database: &Path) -> rusqlite::Result<()> {
    // Beside the index, where there is room for it. A small `/tmp` may fill up.
    if let Some(folder) = database.parent().and_then(Path::to_str) {
        db.pragma_update(None, "temp_store_directory", folder)?;
    }
    db.execute_batch("PRAGMA temp_store = FILE; PRAGMA threads = 4;")
}

/// How long to wait for another program that writes.
const BUSY: Duration = Duration::from_millis(600);

pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open(path)?;
    db.busy_timeout(BUSY)?;
    db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")?;
    db.execute_batch(SETTINGS)?;
    Ok(db)
}

pub fn open_read_only(path: &Path) -> rusqlite::Result<Connection> {
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(BUSY)?;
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

/// What SQLite says, without what `rusqlite` adds.
pub fn message(error: &rusqlite::Error) -> String {
    match error {
        error if error.sqlite_error_code() == Some(ErrorCode::DatabaseBusy) => "SQLite database is locked (SQLITE_BUSY). Retry when the other process releases its lock.".to_owned(),
        rusqlite::Error::SqlInputError { msg, .. }
        | rusqlite::Error::SqliteFailure(_, Some(msg)) => msg.clone(),
        rusqlite::Error::SqliteFailure(error, None) => {
            rusqlite::ffi::code_to_str(error.extended_code.get()).to_owned()
        }
        rusqlite::Error::ToSqlConversionFailure(reason) => reason.to_string(),
        error => error.to_string(),
    }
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
    db.execute_batch(CONDITIONS_OFF)?;
    if let Some(path) = db.path().map(PathBuf::from).filter(|path| !path.as_os_str().is_empty()) {
        sort_in_files(db, &path)?;
    }
    let result = replace(db, write);
    db.execute_batch(
        "PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;
         PRAGMA ignore_check_constraints = OFF;",
    )?;
    result
}

/// Everything that an update writes, in one transaction. `files` is about how
/// many change: more of them need more memory at once.
pub fn update<T, E: From<rusqlite::Error>>(
    db: &mut Connection,
    files: usize,
    write: impl FnOnce(&Transaction) -> Result<T, E>,
) -> Result<T, E> {
    let megabytes = (files / 4).clamp(16, 256);
    db.execute_batch(&format!("PRAGMA cache_size = -{}", megabytes * 1024))?;
    db.execute_batch(CONDITIONS_OFF)?;
    let result = replace(db, write);
    db.execute_batch("PRAGMA ignore_check_constraints = OFF")?;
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
        remove(&beside(&unfinished, "-wal"))?;
        remove(&beside(&unfinished, "-shm"))?;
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
    prepare_new(&db)?;
    sort_in_files(&db, path)?;
    let written = replace(&mut db, write)?;
    // Later, this would need the file for itself for a moment.
    db.execute_batch("PRAGMA journal_mode = WAL;")?;
    db.close().map_err(|(_, error)| error)?;
    // Windows only syncs a file that is open for writing.
    OpenOptions::new().write(true).open(path)?.sync_all()?;
    Ok(written)
}

/// An index that no file has, for one answer. It can only be read.
pub fn create_in_memory<T, E: From<rusqlite::Error>>(
    write: impl FnOnce(&Transaction) -> Result<T, E>,
) -> Result<(Connection, T), E> {
    let mut db = Connection::open_in_memory()?;
    prepare_new(&db)?;
    let written = replace(&mut db, write)?;
    db.execute_batch("PRAGMA query_only = 1;")?;
    Ok((db, written))
}

fn prepare_new(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(SETTINGS)?;
    // Without any journal, a statement that fails would leave half of its rows.
    // In memory it costs nothing, because a new file has no old pages to keep.
    db.execute_batch(
        "PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF; PRAGMA foreign_keys = OFF;",
    )?;
    db.execute_batch(CONDITIONS_OFF)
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

        let mode: String = Connection::open(&path)
            .unwrap()
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(mode, "wal");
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
    fn a_failed_statement_of_a_first_index_adds_no_rows() {
        let folder = folder("statement");
        let path = folder.join("index.db");

        create(&path, |db| -> Outcome {
            write_answer(db)?;
            let taken = "INSERT INTO meta (key, value) VALUES ('a', ''), ('b', ''), ('answer', '')";
            db.execute(taken, []).unwrap_err();
            Ok(())
        })
        .unwrap();

        let db = open(&path).unwrap();
        let rows: i64 = db.query_row("SELECT count(*) FROM meta", [], |row| row.get(0)).unwrap();
        drop(db);
        fs::remove_dir_all(folder).unwrap();
        assert_eq!(rows, 1);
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
