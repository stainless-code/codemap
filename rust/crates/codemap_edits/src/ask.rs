use std::cell::RefCell;

use codemap_db::unfollowed;
use rusqlite::{Connection, Params, Row};

/// Asks the index in the middle of a walk, where an error can't be passed on.
/// The first one is kept, and [`Self::finish`] gives it back.
pub(crate) struct Ask<'a> {
    pub(crate) db: &'a Connection,
    failed: RefCell<Option<rusqlite::Error>>,
}

impl<'a> Ask<'a> {
    pub(crate) fn new(db: &'a Connection) -> Self {
        Self { db, failed: RefCell::new(None) }
    }

    pub(crate) fn list<T>(
        &self,
        sql: &str,
        values: impl Params,
        read: impl FnMut(&Row) -> rusqlite::Result<T>,
    ) -> Vec<T> {
        let ask = || -> rusqlite::Result<Vec<T>> {
            self.db.prepare_cached(sql)?.query_map(values, read)?.collect()
        };
        ask().unwrap_or_else(|error| {
            self.failed.borrow_mut().get_or_insert(error);
            Vec::new()
        })
    }

    pub(crate) fn texts(&self, sql: &str, values: impl Params) -> Vec<String> {
        self.list(sql, values, |row| row.get(0))
    }

    pub(crate) fn has(&self, sql: &str, values: impl Params) -> bool {
        let ask = || self.db.prepare_cached(sql)?.exists(values);
        ask().unwrap_or_else(|error| {
            self.failed.borrow_mut().get_or_insert(error);
            false
        })
    }

    pub(crate) fn has_file(&self, path: &str) -> bool {
        self.has("SELECT 1 FROM files WHERE path = ?", [path])
    }

    /// Whether the file imports or exports something. Without either, its names
    /// are there for the whole project.
    pub(crate) fn is_module(&self, path: &str) -> bool {
        self.has(
            "SELECT 1 FROM imports WHERE file_path = ?1
             UNION ALL SELECT 1 FROM exports WHERE file_path = ?1",
            [path],
        )
    }

    /// `Python`, if codemap doesn't edit this file.
    pub(crate) fn unfollowed_language(&self, path: &str) -> Option<&'static str> {
        self.language(unfollowed::other_language(self.db, path))
    }

    /// `Go`, if codemap can't say what else changes when this file moves.
    pub(crate) fn unmoved_language(&self, path: &str) -> Option<&'static str> {
        self.language(unfollowed::unmoved_language(self.db, path))
    }

    fn language(&self, found: rusqlite::Result<Option<&'static str>>) -> Option<&'static str> {
        found.unwrap_or_else(|error| {
            self.failed.borrow_mut().get_or_insert(error);
            None
        })
    }

    /// The same for a symbol that only such files define, with one of them.
    pub(crate) fn unfollowed_symbol(&self, name: &str) -> Option<(String, &'static str)> {
        let files =
            self.texts("SELECT file_path FROM symbols WHERE name = ? ORDER BY file_path", [name]);
        let languages = files.iter().map(|file| self.unfollowed_language(file));
        let language = languages.collect::<Option<Vec<_>>>()?.first().copied()?;
        Some((files.into_iter().next()?, language))
    }

    pub(crate) fn finish(self) -> rusqlite::Result<()> {
        self.failed.into_inner().map_or(Ok(()), Err)
    }
}
