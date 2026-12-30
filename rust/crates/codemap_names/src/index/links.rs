use std::rc::Rc;

use rusqlite::Connection;
use rustc_hash::FxHashMap;

use super::Loaded;
use super::resolve::Link;
use crate::sql::{Chosen, Columns};
use crate::texts::{File, Texts};

/// Where a file names something to export it, or to import only its type. A
/// plain import is looked up like any other value.
pub(crate) struct Links {
    links: FxHashMap<(File, u32, u32), Link>,
    loaded: Rc<Loaded>,
}

/// The parser stores `export type { name }` of an imported name as a re-export,
/// where the local place is that of the import.
fn links_of(files: &Chosen) -> String {
    let is_chosen = files.condition("file_path");
    format!(
        "
    SELECT file_path, line, column_start, 'import' FROM import_specifiers
    WHERE is_type_only = 1 AND {is_chosen}
    UNION ALL
    SELECT file_path,
           CASE is_re_export WHEN 1 THEN line_start ELSE local_line END,
           CASE is_re_export WHEN 1 THEN column_start ELSE local_column END,
           CASE is_type_only WHEN 1 THEN 'export type' ELSE 'export' END
    FROM exports
    WHERE (is_re_export = 0 AND local_line IS NOT NULL AND local_column IS NOT NULL
       OR is_re_export = 1 AND is_type_only = 1) AND {is_chosen}"
    )
}

impl Links {
    pub(super) fn new(loaded: &Rc<Loaded>) -> Self {
        Self { links: FxHashMap::default(), loaded: Rc::clone(loaded) }
    }

    pub(super) fn read(
        &mut self,
        db: &Connection,
        texts: &mut Texts,
        files: &Chosen,
    ) -> rusqlite::Result<()> {
        let mut statement = db.prepare_cached(&links_of(files))?;
        let mut rows = statement.query(files.params())?;
        while let Some(row) = rows.next()? {
            let link = match row.text(3)? {
                "import" => Link::TypeImport,
                "export type" => Link::TypeExport,
                _ => Link::Export,
            };
            self.links.insert((row.file(0, texts)?, row.get(1)?, row.get(2)?), link);
        }
        Ok(())
    }

    pub(crate) fn at(&self, file: File, line: u32, column: u32) -> Option<Link> {
        self.loaded.look(file);
        self.links.get(&(file, line, column)).copied()
    }
}
