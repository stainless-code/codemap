//! The index: its schema, how it is opened, and how a rebuild replaces it.

mod copy;
mod damage;
mod erase;
mod insert;
mod own;
pub mod rows;
pub mod saved;
mod store;
pub mod unfollowed;
pub mod unread_parts;

use std::ffi::OsString;
use std::fs::OpenOptions;
use std::path::{Path, PathBuf};
use std::time::Duration;
use std::{fs, io};

pub use copy::{copy, delete};
pub use damage::{has_met_damage, is_damage, is_damaged, replace_damaged};
pub use erase::{Erased, erase};
pub use insert::{Insert, Values};
pub use own::{Kind, NotAnIndex, find_foreign, find_link};
pub use rusqlite;
use rusqlite::{
    Connection, ErrorCode, OpenFlags, OptionalExtension, Transaction, TransactionBehavior,
};
pub use store::FileStore;

/// Written from `src/db.ts` by `src/rust-schema.test.ts`. Don't edit these files,
/// only `file_numbers.sql` and `views.sql`.
const TABLES: &str = include_str!("schema/tables.sql");
/// What `src/db.ts` doesn't have.
const FILE_NUMBERS: &str = include_str!("schema/file_numbers.sql");
const VIEWS: &str = include_str!("schema/views.sql");
const INDEXES: &str = include_str!("schema/indexes.sql");
const LINK_INDEXES: &str = include_str!("schema/link_indexes.sql");
/// Tables that exist for one query only, and only if it reads them.
pub const HITS: &str = include_str!("schema/query/hits.sql");
pub const FILE_MENTIONS: &str = include_str!("schema/query/file_mentions.sql");
pub const ENV_FILE_VARIABLES: &str = include_str!("schema/query/env_file_variables.sql");
pub const UNCERTAIN_USES: &str = include_str!("schema/query/uncertain_uses.sql");
pub const MODULE_OBJECT_USES: &str = include_str!("schema/query/module_object_uses.sql");
pub const SCHEMA_VERSION: &str = include_str!("schema/version.txt");

/// Each `package.json`, `deno.json` and `deno.jsonc` that nobody could read. Deno
/// takes no `.jsonc` beside a `.json`.
pub const UNREAD_MANIFESTS: &str = "
    SELECT path FROM files f
    WHERE ('/' || path GLOB '*/package.json' OR '/' || path GLOB '*/deno.json'
        OR '/' || path GLOB '*/deno.jsonc' AND NOT EXISTS (
          SELECT 1 FROM files beside WHERE beside.path = substr(f.path, 1, length(f.path) - 1)))
      AND path NOT IN (SELECT declared_in FROM package_entries)
    ORDER BY path";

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
    db.execute_batch("PRAGMA temp_store = FILE; PRAGMA threads = 4;")?;
    show_paths(db)
}

/// Runs `change` where nothing may be written, also for tables that only this
/// connection sees.
pub fn while_writable<T, E: From<rusqlite::Error>>(
    db: &Connection,
    change: impl FnOnce() -> Result<T, E>,
) -> Result<T, E> {
    let before: bool = db.pragma_query_value(None, "query_only", |row| row.get(0))?;
    db.pragma_update(None, "query_only", false)?;
    let changed = change();
    db.pragma_update(None, "query_only", before)?;
    changed
}

/// Whether this connection has one of the tables that exist for a query only.
pub fn has_query_table(db: &Connection, table: &str) -> rusqlite::Result<bool> {
    let found = db
        .query_row("SELECT 1 FROM temp.sqlite_schema WHERE name = ?", [table], |_| Ok(()))
        .optional()?;
    Ok(found.is_some())
}

const UNFINISHED: &str = ".codemap-new";

/// How long to wait for another program that writes.
const BUSY: Duration = Duration::from_millis(600);

/// How long a question waits. It can read while others write, but not while the
/// last of them closes the index and removes the log. On a busy Windows, more than
/// a second wasn't enough. <https://www.sqlite.org/wal.html#sometimes_queries_return_sqlite_busy_in_wal_mode>
const PATIENCE: Duration = Duration::from_secs(5);

/// Creates a file that is missing. One that isn't an index stays as it is: even
/// these settings would change it.
pub fn open(path: &Path) -> rusqlite::Result<Connection> {
    open_with(path, OpenFlags::default())
}

/// For an index that is there. If somebody has deleted it meanwhile, maybe with its
/// whole project, no empty one takes its place.
pub fn open_existing(path: &Path) -> rusqlite::Result<Connection> {
    open_with(path, OpenFlags::default() - OpenFlags::SQLITE_OPEN_CREATE)
}

fn open_with(path: &Path, flags: OpenFlags) -> rusqlite::Result<Connection> {
    own::refuse_foreign(path)?;
    let db = Connection::open_with_flags(path, flags)?;
    db.busy_timeout(BUSY)?;
    db.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")?;
    db.execute_batch(SETTINGS)?;
    show_paths(&db)?;
    Ok(db)
}

pub fn open_read_only(path: &Path) -> rusqlite::Result<Connection> {
    own::refuse_link(path)?;
    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(PATIENCE)?;
    if !can_share(&db)? && !has_wal(path) {
        // SQLite wants to write beside the file, which fails in a folder that
        // can't be written to. Without a `-wal`, the file alone is complete.
        db = Connection::open_with_flags(
            immutable(path),
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI,
        )?;
        db.busy_timeout(PATIENCE)?;
    }
    db.execute_batch(SETTINGS)?;
    show_paths(&db)?;
    Ok(db)
}

/// `false` if SQLite can't create the file that the readers share. A lock that
/// stays is an error, or whoever reads would wait for it a second time. Any other
/// error is for them.
fn can_share(db: &Connection) -> rusqlite::Result<bool> {
    let read = db.query_row("SELECT count(*) FROM sqlite_schema", [], |_| Ok(()));
    let Err(error) = read else { return Ok(true) };
    match error.sqlite_error_code() {
        Some(ErrorCode::DatabaseBusy) => Err(error),
        code => Ok(!matches!(code, Some(ErrorCode::CannotOpen | ErrorCode::ReadOnly))),
    }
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

/// Deletes the index, so that [`create_tables`] can start anew.
pub fn drop_index(db: &Connection) -> rusqlite::Result<()> {
    let saved = saved::TABLES.map(|table| format!("'{table}'")).join(", ");
    let drops: Vec<String> = db
        .prepare(&format!(
            "SELECT format('DROP %s main.\"%w\"', type, name) FROM sqlite_schema
             WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite~_%' ESCAPE '~'
               AND name NOT IN ({saved})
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

/// Whether there are tables, and nothing says that this version made them.
pub fn is_of_unknown_version(db: &Connection) -> rusqlite::Result<bool> {
    let has_meta = db.table_exists(None, "meta")?;
    let version = if has_meta { meta(db, "schema_version")? } else { None };
    Ok(version.as_deref() != Some(SCHEMA_VERSION) && db.table_exists(None, "files")?)
}

pub const DAMAGED: &str = "The index is damaged. Run `codemap --full` to make a new one.";

/// Why there is no answer from an index.
pub fn message(error: &rusqlite::Error) -> String {
    if damage::note(error) { DAMAGED.to_owned() } else { words_of(error) }
}

/// What SQLite says, without what `rusqlite` adds.
pub fn words_of(error: &rusqlite::Error) -> String {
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

/// Lets this connection read the calls and references with the paths of their
/// files. Whatever changes `temp_store` deletes these views again.
pub fn show_paths(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(VIEWS)
}

pub fn create_tables(db: &Connection) -> rusqlite::Result<()> {
    own::mark(db)?;
    db.execute_batch(TABLES)?;
    db.execute_batch(FILE_NUMBERS)?;
    show_paths(db)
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

pub fn remove_meta(db: &Connection, key: &str) -> rusqlite::Result<()> {
    db.prepare_cached("DELETE FROM meta WHERE key = ?")?.execute([key])?;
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
    let result = replace(db, write).and_then(|written| {
        count_values(db)?;
        Ok(written)
    });
    db.execute_batch(
        "PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA temp_store = MEMORY;
         PRAGMA ignore_check_constraints = OFF;",
    )?;
    show_paths(db)?;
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
    let written = result?;
    // Only a table that has grown or shrunk a lot is counted again.
    db.execute_batch("PRAGMA analysis_limit = 400; PRAGMA optimize;")?;
    Ok(written)
}

/// Lets SQLite count how often the values of each index repeat. Without that it
/// guesses, and some questions take eight times as long.
fn count_values(db: &Connection) -> rusqlite::Result<()> {
    // All tables, also those that nobody has asked yet.
    db.execute_batch("PRAGMA analysis_limit = 400; PRAGMA optimize = 0x10002;")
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
    let unfinished = unfinished(path);
    delete(&unfinished)?;
    let result = write_new(&unfinished, write);
    if result.is_err() {
        delete(&unfinished)?;
        return result;
    }
    put_in_place(&unfinished, path)?;
    result
}

/// Where the next index at `path` is written before it is complete. Nobody else
/// has a file with such a name, so what a killed run left there can go.
pub fn unfinished(path: &Path) -> PathBuf {
    beside(path, UNFINISHED)
}

/// Gives a complete index its name. Whoever calls this holds the lock.
pub fn put_in_place(unfinished: &Path, path: &Path) -> io::Result<()> {
    // SQLite would replay the log of a deleted index into the new one.
    delete(path)?;
    fs::rename(unfinished, path)
}

fn write_new<T, E: From<rusqlite::Error> + From<io::Error>>(
    path: &Path,
    write: impl FnOnce(&Transaction) -> Result<T, E>,
) -> Result<T, E> {
    let mut db = Connection::open(path)?;
    prepare_new(&db)?;
    sort_in_files(&db, path)?;
    let written = replace(&mut db, write)?;
    count_values(&db)?;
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
    count_values(&db)?;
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

/// Another file of the same index, such as its log.
pub fn beside(path: &Path, ending: &str) -> PathBuf {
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
    use std::thread;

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

    /// Each transaction gives all rows the next number, and soon moves the log
    /// into the database.
    #[test]
    fn a_copy_holds_one_state_while_another_program_writes() {
        const COPIES: usize = 20;
        let folder = tempfile::tempdir().unwrap();
        let [path, to] = ["index.db", "copy.db"].map(|name| folder.path().join(name));
        let db = open(&path).unwrap();
        db.execute_batch(
            "PRAGMA synchronous = OFF; PRAGMA wal_autocheckpoint = 20;
             PRAGMA application_id = 0x63646d70;
             CREATE TABLE t (n INTEGER, filler TEXT);
             WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM c WHERE i < 400)
             INSERT INTO t SELECT 0, printf('%400d', i) FROM c;",
        )
        .unwrap();
        let is_done = std::sync::atomic::AtomicBool::new(false);
        let mut states = std::collections::BTreeSet::new();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let writer = open(&path).unwrap();
                writer.execute_batch("PRAGMA wal_autocheckpoint = 20;").unwrap();
                while !is_done.load(std::sync::atomic::Ordering::Relaxed) {
                    writer.execute("UPDATE t SET n = n + 1", []).unwrap();
                }
            });
            for _ in 0..COPIES {
                let source = open_read_only(&path).unwrap();
                source.execute_batch("BEGIN; SELECT 1 FROM sqlite_schema;").unwrap();
                copy(&source, &to).unwrap();
                let copied = open(&to).unwrap();
                let read = |row: &rusqlite::Row| Ok((row.get(0)?, row.get(1)?, row.get(2)?));
                let (least, most, rows): (i64, i64, i64) =
                    copied.query_row("SELECT min(n), max(n), count(*) FROM t", [], read).unwrap();
                let check: String =
                    copied.query_row("PRAGMA integrity_check", [], |row| row.get(0)).unwrap();
                states.insert((least == most, rows, check));
            }
            is_done.store(true, std::sync::atomic::Ordering::Relaxed);
        });
        assert_eq!(states.into_iter().collect::<Vec<_>>(), [(true, 400, "ok".to_owned())]);
    }

    #[test]
    fn a_copy_knows_whether_somebody_wrote_meanwhile() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("index.db");
        let to = unfinished(&path);
        let writer = open(&path).unwrap();
        writer.execute_batch("CREATE TABLE t (n)").unwrap();
        let read = || {
            let source = open_read_only(&path).unwrap();
            source.execute_batch("BEGIN; SELECT 1 FROM sqlite_schema;").unwrap();
            source
        };
        assert!(copy(&read(), &to).unwrap());
        let before = read();
        writer.execute("INSERT INTO t VALUES (1)", []).unwrap();
        assert!(!copy(&before, &to).unwrap());
        assert!(copy(&read(), &to).unwrap());
    }

    #[test]
    fn sqlite_knows_how_often_values_repeat() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("index.db");
        let write = |db: &Transaction| -> Result<(), Box<dyn std::error::Error>> {
            drop_index(db)?;
            create_tables(db)?;
            create_indexes(db)?;
            let row = "INSERT INTO files VALUES (?, '', 0, 0, 'ts', 0, 0, 0, 0)";
            for name in ["a.ts", "b.ts"] {
                db.execute(row, [name])?;
            }
            Ok(())
        };
        let counted = || {
            let sql = "SELECT count(*) FROM sqlite_stat1 WHERE tbl = 'files'";
            open(&path).unwrap().query_row(sql, [], |row| row.get::<_, i64>(0)).unwrap()
        };
        create(&path, write).unwrap();
        assert!(counted() > 0, "after a first index");
        rebuild(&mut open(&path).unwrap(), write).unwrap();
        assert!(counted() > 0, "after another one");
    }

    /// As the last one does that closes an index, while it removes the log.
    #[test]
    fn a_question_waits_for_an_index_that_is_locked_for_a_moment() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("index.db");
        let other = Connection::open(&path).unwrap();
        other.execute_batch("CREATE TABLE t (a); BEGIN EXCLUSIVE;").unwrap();
        let count = thread::scope(|scope| {
            scope.spawn(move || {
                thread::sleep(BUSY * 4);
                other.execute_batch("COMMIT").unwrap();
            });
            open_read_only(&path)
                .and_then(|db| db.query_row("SELECT count(*) FROM t", [], |row| row.get(0)))
        });
        assert_eq!(count, Ok(0));
    }

    /// Without a log, the file alone is complete, but not while somebody writes.
    #[test]
    fn a_locked_index_is_not_read() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("index.db");
        let writer = Connection::open(&path).unwrap();
        writer.execute_batch("CREATE TABLE t (a); BEGIN EXCLUSIVE;").unwrap();
        let read = open_read_only(&path)
            .and_then(|db| db.query_row("SELECT count(*) FROM t", [], |row| row.get::<_, i64>(0)));
        assert_eq!(read.unwrap_err().sqlite_error_code(), Some(ErrorCode::DatabaseBusy));
    }

    #[cfg(unix)]
    #[test]
    fn an_index_in_a_folder_without_writing_is_read() {
        use std::os::unix::fs::PermissionsExt;

        let folder = tempfile::tempdir().unwrap();
        let state = folder.path().join("state");
        fs::create_dir(&state).unwrap();
        let path = state.join("index.db");
        create::<_, Box<dyn std::error::Error>>(&path, write_answer).unwrap();
        fs::set_permissions(&state, fs::Permissions::from_mode(0o500)).unwrap();
        let answer = open_read_only(&path).and_then(|db| meta(&db, "answer"));
        fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(answer.unwrap().as_deref(), Some("new"));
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
}
