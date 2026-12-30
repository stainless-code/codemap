//! How the index of another version makes room for a new one.

use std::time::Duration;

use rusqlite::backup::{Backup, StepResult};
use rusqlite::types::Value;
use rusqlite::{Connection, ffi, params_from_iter};

use crate::{BUSY, create_tables, drop_index, set_meta};

/// These hold what people and commands wrote. No run can make it again, so a
/// new index keeps it.
pub(crate) const SAVED: [&str; 3] = ["query_baselines", "coverage", "recipe_recency"];

#[derive(Debug, PartialEq, Eq)]
pub struct Erased {
    /// Whether the old text is gone from the disk. It stays as long as another
    /// program reads it.
    pub is_gone: bool,
    /// Tables with what people saved that this version can't take over.
    pub lost: Vec<&'static str>,
}

/// Puts an empty index in the place of one of another version. Only what people
/// saved is read from the old one. So it doesn't matter what else is in it, or
/// how it was made.
///
/// The file stays the same one, because others may have it open: they go on
/// reading the old index until they are done.
pub fn erase(db: &mut Connection) -> rusqlite::Result<Erased> {
    let (empty, lost) = empty_with_saved(db)?;
    db.busy_timeout(Duration::from_secs(2))?;
    if Backup::new(&empty, db)?.step(-1)? != StepResult::Done {
        return Err(rusqlite::Error::SqliteFailure(ffi::Error::new(ffi::SQLITE_BUSY), None));
    }
    let busy: i64 = db.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))?;
    db.busy_timeout(BUSY)?;
    Ok(Erased { is_gone: busy == 0, lost })
}

fn empty_with_saved(old: &Connection) -> rusqlite::Result<(Connection, Vec<&'static str>)> {
    let mut empty = Connection::open_in_memory()?;
    // SQLite can't change it in a file that has a log.
    let page_size: i64 = old.pragma_query_value(None, "page_size", |row| row.get(0))?;
    empty.pragma_update(None, "page_size", page_size)?;
    empty.pragma_update(None, "foreign_keys", false)?;
    create_tables(&empty)?;
    drop_index(&empty)?;
    empty.execute_batch(
        "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT) STRICT, WITHOUT ROWID",
    )?;
    // If this run stops now, the next one starts anew too.
    set_meta(&empty, "schema_version", "0")?;
    let mut lost = Vec::new();
    for table in SAVED {
        if old.table_exists(None, table)? && take_over(table, old, &mut empty).is_err() {
            lost.push(table);
        }
    }
    empty.execute_batch("VACUUM")?;
    Ok((empty, lost))
}

/// All rows, or none if one of them doesn't fit.
fn take_over(table: &str, old: &Connection, new: &mut Connection) -> rusqlite::Result<()> {
    let columns = |db: &Connection| -> rusqlite::Result<Vec<String>> {
        db.prepare("SELECT name FROM pragma_table_info(?)")?
            .query_map([table], |row| row.get(0))?
            .collect()
    };
    let known = columns(new)?;
    let columns: Vec<String> =
        columns(old)?.into_iter().filter(|column| known.contains(column)).collect();
    let names = columns.join(", ");
    let places = vec!["?"; columns.len()].join(", ");

    let transaction = new.transaction()?;
    {
        let mut insert =
            transaction.prepare(&format!("INSERT INTO {table} ({names}) VALUES ({places})"))?;
        let mut read = old.prepare(&format!("SELECT {names} FROM {table}"))?;
        let mut rows = read.query([])?;
        while let Some(row) = rows.next()? {
            let values: Vec<Value> =
                (0..columns.len()).map(|at| row.get(at)).collect::<Result<_, _>>()?;
            insert.execute(params_from_iter(values))?;
        }
    }
    transaction.commit()
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;
    use crate::{is_outdated, meta, open};

    fn names(db: &Connection) -> Vec<String> {
        db.prepare(
            "SELECT name FROM sqlite_schema WHERE type <> 'index' AND name NOT LIKE 'sqlite%'
             ORDER BY name",
        )
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap()
    }

    /// 0.15.0 had a table for words, which has five more tables of its own. The
    /// view and the trigger stand for anything else that this version can't run.
    #[test]
    fn an_index_of_any_making_gives_way_and_leaves_what_people_saved() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("index.db");
        let mut db = open(&path).unwrap();
        db.execute_batch(
            "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
             INSERT INTO meta VALUES ('schema_version', '45');
             CREATE VIRTUAL TABLE source_fts USING fts5(file_path, content);
             INSERT INTO source_fts VALUES ('a.ts', 'an-old-password');
             CREATE VIEW broken AS SELECT no_such_function(name) FROM no_such_table;
             CREATE TABLE symbols (name TEXT);
             CREATE TRIGGER late AFTER INSERT ON symbols BEGIN SELECT no_such_function(1); END;
             CREATE TABLE query_baselines (
               name TEXT PRIMARY KEY, sql TEXT, rows_json TEXT, row_count INTEGER,
               created_at INTEGER, a_column_of_then TEXT);
             INSERT INTO query_baselines VALUES ('mine', 'SELECT 1', '[]', 0, 1, 'x');
             CREATE TABLE recipe_recency (recipe_id TEXT);
             INSERT INTO recipe_recency VALUES ('fan-in');",
        )
        .unwrap();
        let reader = open(&path).unwrap();
        reader.execute_batch("BEGIN; SELECT count(*) FROM source_fts;").unwrap();
        let words = |db: &Connection| -> i64 {
            db.query_row("SELECT count(*) FROM source_fts", [], |row| row.get(0)).unwrap()
        };
        assert_eq!(words(&reader), 1);

        let erased = erase(&mut db).unwrap();

        // It has no time of the last run, which has to be there today.
        assert_eq!(erased, Erased { is_gone: false, lost: vec!["recipe_recency"] });
        assert_eq!(words(&reader), 1, "who reads the old index can finish");
        reader.execute_batch("ROLLBACK").unwrap();
        assert!(erase(&mut db).unwrap().is_gone);
        assert_eq!(names(&db), ["coverage", "meta", "query_baselines", "recipe_recency"]);
        assert!(is_outdated(&db).unwrap());
        assert_eq!(meta(&db, "schema_version").unwrap().as_deref(), Some("0"));
        let saved: (String, String) = db
            .query_row("SELECT name, sql FROM query_baselines", [], |row| {
                Ok((row.get(0)?, row.get(1)?))
            })
            .unwrap();
        assert_eq!(saved, ("mine".to_owned(), "SELECT 1".to_owned()));
        for entry in fs::read_dir(folder.path()).unwrap() {
            let bytes = fs::read(entry.unwrap().path()).unwrap();
            assert!(!bytes.windows(15).any(|part| part == b"an-old-password"));
        }
    }
}
