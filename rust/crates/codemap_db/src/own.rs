//! Which files are indexes of codemap. No other file is written to or deleted.

use std::error::Error;
use std::path::{Path, PathBuf};
use std::{fmt, fs};

use rusqlite::{Connection, ErrorCode};

use crate::damage::is_damage;
use crate::{beside, create_tables, open_read_only};

/// Marks a file as an index, whatever tables it has: `cdmp`. Versions up to
/// 0.18.1 don't set it.
const APPLICATION_ID: i32 = 0x6364_6d70;

/// Tables that an earlier version had and this one doesn't. Whoever removes a
/// table from the schema adds it here.
const EARLIER: [&str; 10] = [
    "evented_calls",
    "file_churn_ingest",
    "jsdoc_tags",
    "source_fts",
    "source_fts_config",
    "source_fts_content",
    "source_fts_data",
    "source_fts_docsize",
    "source_fts_idx",
    "unresolved_calls",
];

/// Another database may have a table `files` too, but not with these columns.
/// The second one is there even if a run was killed after it had dropped the
/// others.
const TYPICAL: [(&str, [&str; 3]); 2] = [
    ("files", ["path", "content_hash", "line_count"]),
    ("query_baselines", ["name", "rows_json", "row_count"]),
];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Link,
    /// SQLite can't read it. It may have been an index.
    Unreadable,
    OfSomebodyElse,
}

/// A file at the place of the index that isn't one.
#[derive(Debug)]
pub struct NotAnIndex {
    path: PathBuf,
    /// Goes on after the path.
    reason: String,
    pub kind: Kind,
}

impl Error for NotAnIndex {}

impl fmt::Display for NotAnIndex {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        let Self { path, reason, .. } = self;
        write!(formatter, "{} {reason}. So codemap doesn't change it.", path.display())
    }
}

pub(crate) fn mark(db: &Connection) -> rusqlite::Result<()> {
    db.pragma_update(None, "application_id", APPLICATION_ID)
}

/// SQLite would write through a link, and also through one that has the name of a
/// file that it puts beside the index.
pub fn find_link(path: &Path) -> Option<NotAnIndex> {
    let is_link = |path: &PathBuf| fs::symlink_metadata(path).is_ok_and(|found| found.is_symlink());
    let path =
        ["", "-wal", "-shm", "-journal"].map(|end| beside(path, end)).into_iter().find(is_link)?;
    Some(NotAnIndex { path, reason: "is a link".to_owned(), kind: Kind::Link })
}

/// Before anything is written to `path`. A file that is missing or empty is fine.
pub fn find_foreign(path: &Path) -> rusqlite::Result<Option<NotAnIndex>> {
    if let Some(link) = find_link(path) {
        return Ok(Some(link));
    }
    if fs::metadata(path).map_or(true, |found| found.is_file() && found.len() == 0) {
        return Ok(None);
    }
    let (kind, reason) = match open_read_only(path).and_then(|db| why_foreign(&db)) {
        Err(error) if is_damage(&error) => {
            let is_other = error.sqlite_error_code() == Some(ErrorCode::NotADatabase);
            let reason = if is_other { "it is no SQLite database" } else { "it is damaged" };
            (Kind::Unreadable, reason.to_owned())
        }
        reason => match reason? {
            Some(reason) => (Kind::OfSomebodyElse, reason),
            None => return Ok(None),
        },
    };
    let reason = format!("is not an index of codemap: {reason}");
    Ok(Some(NotAnIndex { path: path.to_owned(), reason, kind }))
}

pub(crate) fn refuse_foreign(path: &Path) -> rusqlite::Result<()> {
    find_foreign(path)?.map_or(Ok(()), refuse)
}

pub(crate) fn refuse_link(path: &Path) -> rusqlite::Result<()> {
    find_link(path).map_or(Ok(()), refuse)
}

fn refuse(foreign: NotAnIndex) -> rusqlite::Result<()> {
    Err(rusqlite::Error::ToSqlConversionFailure(foreign.into()))
}

fn why_foreign(db: &Connection) -> rusqlite::Result<Option<String>> {
    let header = |name: &str| db.pragma_query_value(None, name, |row| row.get::<_, i32>(0));
    let id = header("application_id")?;
    if id == APPLICATION_ID {
        return Ok(None);
    }
    if id != 0 || header("user_version")? != 0 {
        return Ok(Some("another program has marked it as its own".to_owned()));
    }
    let tables = tables_of(db)?;
    if tables.is_empty() {
        // A first run of an earlier version that was killed.
        return Ok(None);
    }
    let now = Connection::open_in_memory()?;
    create_tables(&now)?;
    let now = tables_of(&now)?;
    if let Some(table) =
        tables.iter().find(|table| !now.contains(table) && !EARLIER.contains(&&***table))
    {
        return Ok(Some(format!("it has a table `{table}`")));
    }
    for (table, columns) in TYPICAL {
        let mut has_all = tables.iter().any(|name| name == table);
        for column in columns {
            has_all = has_all && db.column_exists(None, table, column)?;
        }
        if has_all {
            return Ok(None);
        }
    }
    Ok(Some(format!("its table `{}` has other columns", tables[0])))
}

fn tables_of(db: &Connection) -> rusqlite::Result<Vec<String>> {
    db.prepare(
        "SELECT name FROM sqlite_schema
         WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY name",
    )?
    .query_map([], |row| row.get(0))?
    .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{delete, open};

    const SAVED: &str = "
        CREATE TABLE query_baselines (
          name TEXT PRIMARY KEY, recipe_id TEXT, sql TEXT NOT NULL, rows_json TEXT NOT NULL,
          row_count INTEGER NOT NULL, git_ref TEXT, created_at INTEGER NOT NULL);
        CREATE TABLE coverage (file_path TEXT, name TEXT, line_start INTEGER);
        CREATE TABLE recipe_recency (recipe_id TEXT PRIMARY KEY, last_run_at INTEGER);";
    const FILES: &str = "CREATE TABLE files (
        path TEXT PRIMARY KEY, content_hash TEXT NOT NULL, size INTEGER, line_count INTEGER);";

    fn made_by(sql: &str) -> (tempfile::TempDir, PathBuf) {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("index.db");
        Connection::open(&path).unwrap().execute_batch(sql).unwrap();
        (folder, path)
    }

    fn reason(path: &Path) -> Option<String> {
        find_foreign(path).unwrap().map(|foreign| foreign.reason)
    }

    /// What versions since 0.2.1 leave, also when they are killed. From
    /// `kill -9` at 480 moments of 0.13.1, 0.15.0 and 0.18.1.
    #[test]
    fn an_index_of_any_version_is_known() {
        let with_words = format!(
            "{FILES}{SAVED}CREATE TABLE meta (key TEXT, value TEXT);
             CREATE TABLE calls (file_path TEXT);
             CREATE VIRTUAL TABLE source_fts USING fts5(file_path, content);
             CREATE VIEW test_files AS SELECT path FROM files;"
        );
        let erased = format!("{SAVED}CREATE TABLE meta (key TEXT, value TEXT);");
        for sql in [FILES, SAVED, &erased, &with_words, "PRAGMA journal_mode = WAL"] {
            let (_folder, path) = made_by(sql);
            assert_eq!(reason(&path), None, "{sql}");
        }
    }

    #[test]
    fn an_index_of_this_version_may_have_any_table() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("index.db");
        assert_eq!(reason(&path), None);
        let db = open(&path).unwrap();
        create_tables(&db).unwrap();
        db.execute_batch("CREATE TABLE of_a_later_version (x)").unwrap();
        drop(db);
        assert_eq!(reason(&path), None);
    }

    #[test]
    fn a_database_of_somebody_else_is_neither_opened_nor_deleted() {
        for (sql, why) in [
            ("CREATE TABLE precious (x)", "it has a table `precious`"),
            (&format!("{FILES}CREATE TABLE precious (x)"), "it has a table `precious`"),
            (&format!("{FILES}CREATE VIEW mine AS SELECT 1"), "it has a table `mine`"),
            ("CREATE TABLE files (path, name)", "its table `files` has other columns"),
            ("CREATE TABLE meta (key, value)", "its table `meta` has other columns"),
            ("PRAGMA user_version = 3", "another program has marked it as its own"),
            (
                &format!("{FILES}PRAGMA application_id = 7"),
                "another program has marked it as its own",
            ),
        ] {
            let (_folder, path) = made_by(sql);
            let before = fs::read(&path).unwrap();
            assert!(reason(&path).unwrap().ends_with(why), "{sql}");
            let refused = open(&path).unwrap_err().to_string();
            assert!(refused.contains(why), "{refused}");
            assert!(delete(&path).unwrap_err().to_string().contains(why), "{sql}");
            assert_eq!(fs::read(&path).unwrap(), before, "{sql}");
        }
    }
}
