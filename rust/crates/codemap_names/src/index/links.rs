use rusqlite::Connection;
use rustc_hash::FxHashMap;

use super::resolve::Link;
use crate::sql::Columns;
use crate::texts::{File, Texts};

/// Where a file names something to export it, or to import only its type. A
/// plain import is looked up like any other value.
pub(crate) struct Links(FxHashMap<(File, u32, u32), Link>);

/// The parser stores `export type { name }` of an imported name as a re-export,
/// where the local place is that of the import.
const LINKS: &str = "
    SELECT file_path, line, column_start, 'import' FROM import_specifiers WHERE is_type_only = 1
    UNION ALL
    SELECT file_path,
           CASE is_re_export WHEN 1 THEN line_start ELSE local_line END,
           CASE is_re_export WHEN 1 THEN column_start ELSE local_column END,
           CASE is_type_only WHEN 1 THEN 'export type' ELSE 'export' END
    FROM exports
    WHERE is_re_export = 0 AND local_line IS NOT NULL AND local_column IS NOT NULL
       OR is_re_export = 1 AND is_type_only = 1";

impl Links {
    pub(super) fn load(db: &Connection, texts: &mut Texts) -> rusqlite::Result<Self> {
        let mut statement = db.prepare(LINKS)?;
        let mut rows = statement.query([])?;
        let mut links = FxHashMap::default();
        while let Some(row) = rows.next()? {
            let link = match row.text(3)? {
                "import" => Link::TypeImport,
                "export type" => Link::TypeExport,
                _ => Link::Export,
            };
            links.insert((row.file(0, texts)?, row.get(1)?, row.get(2)?), link);
        }
        Ok(Self(links))
    }

    pub(crate) fn at(&self, file: File, line: u32, column: u32) -> Option<Link> {
        self.0.get(&(file, line, column)).copied()
    }
}
