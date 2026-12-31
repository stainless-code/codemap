use rusqlite::{Params, Row, params_from_iter};

use crate::texts::{File, Name, Texts};

/// The files whose rows are read: all, or only some.
pub(crate) struct Chosen(Option<String>);

impl Chosen {
    pub(crate) const ALL: Self = Self(None);

    pub(crate) fn only<'a>(paths: impl Iterator<Item = &'a str>) -> Self {
        Self(Some(paths.collect::<serde_json::Value>().to_string()))
    }

    /// Goes into a `WHERE`.
    pub(crate) fn condition(&self, column: &str) -> String {
        match self.0 {
            None => "1".to_owned(),
            Some(_) => format!("{column} IN (SELECT value FROM json_each(?1))"),
        }
    }

    pub(crate) fn params(&self) -> impl Params {
        params_from_iter(self.0.iter())
    }
}

/// Files of a language whose calls and bases aren't followed with those of the others:
/// nobody does, or `rust.rs`.
pub(crate) const FOLLOWED_ELSEWHERE: &str =
    "(SELECT path FROM other_language_files WHERE language NOT IN ('python', 'go', 'java'))";

/// Reads columns without copying texts that are already known.
pub(crate) trait Columns {
    fn text(&self, column: usize) -> rusqlite::Result<&str>;
    fn optional_text(&self, column: usize) -> rusqlite::Result<Option<&str>>;
    fn name(&self, column: usize, texts: &mut Texts) -> rusqlite::Result<Name>;
    fn file(&self, column: usize, texts: &mut Texts) -> rusqlite::Result<File>;
    fn optional_file(&self, column: usize, texts: &mut Texts) -> rusqlite::Result<Option<File>>;
}

impl Columns for Row<'_> {
    fn text(&self, column: usize) -> rusqlite::Result<&str> {
        Ok(self.get_ref(column)?.as_str()?)
    }

    fn optional_text(&self, column: usize) -> rusqlite::Result<Option<&str>> {
        Ok(self.get_ref(column)?.as_str_or_null()?)
    }

    fn name(&self, column: usize, texts: &mut Texts) -> rusqlite::Result<Name> {
        Ok(texts.name(self.text(column)?))
    }

    fn file(&self, column: usize, texts: &mut Texts) -> rusqlite::Result<File> {
        Ok(texts.file(self.text(column)?))
    }

    fn optional_file(&self, column: usize, texts: &mut Texts) -> rusqlite::Result<Option<File>> {
        Ok(self.optional_text(column)?.map(|path| texts.file(path)))
    }
}
