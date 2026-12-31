//! A script never uses something of Python, or the other way round, even if both
//! know the same names.

use codemap_db::unfollowed::{self, OTHER_LANGUAGES};
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use crate::sql::{json, rows};

/// In which files something can be used.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Languages {
    /// The project has only scripts, or the question is about both.
    All,
    Scripts,
    Others,
}

impl Languages {
    /// Where the names of these files can be used.
    pub(crate) fn of<'a>(
        db: &Connection,
        files: impl Iterator<Item = &'a str>,
    ) -> rusqlite::Result<Self> {
        let has_others =
            db.prepare_cached("SELECT 1 FROM other_language_files LIMIT 1")?.exists([])?;
        if !has_others {
            return Ok(Self::All);
        }
        let mut found = None;
        for file in files {
            let language = match unfollowed::other_language(db, file)? {
                Some(_) => Self::Others,
                None => Self::Scripts,
            };
            if found.is_some_and(|found| found != language) {
                return Ok(Self::All);
            }
            found = Some(language);
        }
        Ok(found.unwrap_or(Self::All))
    }

    /// Leaves out the calls in files of another language.
    pub(crate) fn keep_calls<T>(
        self,
        db: &Connection,
        calls: &mut Vec<T>,
        id: impl Fn(&T) -> i64,
    ) -> rusqlite::Result<()> {
        if self == Self::All || calls.is_empty() {
            return Ok(());
        }
        let sql = format!(
            "SELECT c.id FROM json_each(?) id CROSS JOIN calls c ON c.id = id.value {}",
            self.condition("c.file_path")
        );
        let ids = json(&calls.iter().map(&id).collect::<Vec<_>>());
        let kept: FxHashSet<i64> = rows(db, &sql, [ids], |row| row.get(0))?.into_iter().collect();
        calls.retain(|call| kept.contains(&id(call)));
        Ok(())
    }

    /// Goes behind other conditions of a query.
    pub(crate) fn condition(self, path: &str) -> String {
        match self {
            Self::All => String::new(),
            Self::Scripts => format!("AND {path} NOT IN {OTHER_LANGUAGES}"),
            Self::Others => format!("AND {path} IN {OTHER_LANGUAGES}"),
        }
    }
}
