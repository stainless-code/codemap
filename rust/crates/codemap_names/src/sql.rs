use rusqlite::Row;

use crate::texts::{File, Name, Texts};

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
