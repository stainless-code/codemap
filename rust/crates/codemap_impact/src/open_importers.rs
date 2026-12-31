//! Imports that lead to no file and may mean a certain one, for an answer about who
//! imports it. Without them, "no file imports it" would look like an answer.

use std::fmt;

use codemap_modules::{Modules, NamedImport};
use indexmap::IndexSet;
use rusqlite::Connection;

use crate::aliases::aliases_that_may_lead_to;
use crate::place::Place;
use crate::words::count;

const LINE: &str = "
    SELECT min(line) FROM (
      SELECT line_number AS line FROM imports WHERE file_path = ?1 AND source = ?2
      UNION ALL
      SELECT line_start FROM exports WHERE file_path = ?1 AND re_export_source = ?2
      UNION ALL
      SELECT line_start FROM dynamic_imports WHERE file_path = ?1 AND source_text = ?2
    )";

pub struct OpenImporters {
    /// The one that they may mean.
    pub file: String,
    pub first: Place,
    specifier: String,
    imports: usize,
    pub files: usize,
}

impl OpenImporters {
    pub fn of(db: &Connection, modules: &Modules, file: &str) -> rusqlite::Result<Option<Self>> {
        let imports = aliases_that_may_lead_to(db, modules, &[file.to_owned()])?;
        let Some(NamedImport { file: importer, specifier, .. }) = imports.first() else {
            return Ok(None);
        };
        let line: Option<u32> =
            db.prepare_cached(LINE)?.query_row((importer, specifier), |row| row.get(0))?;
        let files: IndexSet<&str> = imports.iter().map(|import| &*import.file).collect();
        Ok(Some(Self {
            file: file.to_owned(),
            first: Place { file_path: importer.clone(), line_start: line.unwrap_or(1) },
            specifier: specifier.clone(),
            imports: imports.len(),
            files: files.len(),
        }))
    }
}

impl fmt::Display for OpenImporters {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        let Self { file, first: Place { file_path, line_start }, specifier, .. } = self;
        let first = format!("`{specifier}` in `{file_path}:{line_start}`");
        if self.imports == 1 {
            write!(formatter, "{first} leads")?;
        } else {
            let imports = count(self.imports, "import");
            write!(formatter, "{imports} in {}, first {first}, lead", count(self.files, "file"))?;
        }
        write!(formatter, " to no file, and may mean `{file}`. So importers may be missing.")
    }
}
