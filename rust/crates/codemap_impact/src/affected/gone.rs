//! Who imports a file that was deleted. The index has no edge to it.

use std::path::Path;

use codemap_db::unfollowed::OTHER_LANGUAGES;
use codemap_modules::{Loads, Modules};
use indexmap::IndexSet;
use rusqlite::Connection;

use super::walk::GoneImporters;
use crate::sql::rows;

/// Who imports files that aren't there any more.
#[derive(Debug, Default)]
pub struct GoneFiles {
    pub importers: GoneImporters,
    /// Imports that could mean one of them, but nobody knows.
    pub unmappable: Vec<String>,
}

/// Imports with another path than `./a`. They may lead to another file since
/// the change.
const BARE: &str =
    "source NOT LIKE './%' AND source NOT LIKE '../%' AND source != '.' AND source != '..'";

/// The modules that files in Python name and that aren't there. `from a import b`
/// may have meant the module `a.b`.
const PYTHON: &str = "
    SELECT i.file_path, i.source FROM files f CROSS JOIN imports i ON i.file_path = f.path
    WHERE f.language = 'python' AND i.resolved_path IS NULL
    UNION
    SELECT s.file_path, rtrim(s.source, '.') || iif(s.source GLOB '*.', s.source, '.')
             || s.imported_name
    FROM files f CROSS JOIN import_specifiers s ON s.file_path = f.path AND s.kind = 'named'
    WHERE f.language = 'python'
    ORDER BY 1, 2";

/// Of `changed`, only those that are gone count.
pub fn find_gone_files(
    db: &Connection,
    root: &Path,
    modules: &Modules,
    changed: &[String],
) -> rusqlite::Result<GoneFiles> {
    let is_gone = |path: &&String| {
        let is_outside = path.starts_with("../") || Path::new(path).has_root();
        !is_outside && !root.join(path).exists()
    };
    let gone: Vec<String> = changed.iter().filter(is_gone).cloned().collect();
    if gone.is_empty() {
        return Ok(GoneFiles::default());
    }
    let mut importers = GoneImporters::new();
    let mut add = |gone: &str, importer: String| {
        importers.entry(gone.to_owned()).or_default().insert(importer);
    };
    let resolved = "SELECT file_path, resolved_path FROM imports WHERE resolved_path = ?1
                    OR substr(resolved_path, 1, length(?1) + 1) = ?1 || '/'";
    for path in &gone {
        let found: Vec<String> = rows(db, resolved, [path], |row| row.get(0))?;
        for importer in found {
            add(path, importer);
        }
    }

    let paths = modules.gone_paths(&gone);
    let queries = [
        ("SELECT file_path, source, resolved_path FROM imports", Loads::Both),
        (
            "SELECT file_path, re_export_source AS source, re_export_resolved_path AS resolved_path
             FROM exports WHERE re_export_source IS NOT NULL",
            Loads::OnlyImport,
        ),
        (
            "SELECT file_path, source_text AS source, resolved_path FROM dynamic_imports
             WHERE source_kind = 'literal' AND source_text IS NOT NULL",
            Loads::OnlyImport,
        ),
    ];
    for (query, loads) in queries {
        let sql = format!(
            "SELECT file_path, source FROM ({query}) WHERE (resolved_path IS NULL OR ({BARE}))
               AND file_path NOT IN {OTHER_LANGUAGES}"
        );
        let imports: Vec<(String, String)> =
            rows(db, &sql, [], |row| Ok((row.get(0)?, row.get(1)?)))?;
        for (importer, specifier) in imports {
            if let Some(path) = paths.meant_by(&importer, &specifier, loads) {
                add(path, importer);
            }
        }
    }
    for (importer, module) in rows(db, PYTHON, [], |row| Ok((row.get(0)?, row.get(1)?)))? {
        let (importer, module): (String, String) = (importer, module);
        for path in &gone {
            if modules.python_module_was_in(&importer, &module, path) {
                add(path, importer.clone());
            }
        }
    }
    Ok(GoneFiles { importers, unmappable: paths.into_unmappable() })
}

impl GoneFiles {
    pub(super) fn all_importers(&self) -> Vec<String> {
        let all: IndexSet<_> = self.importers.values().flatten().collect();
        all.into_iter().cloned().collect()
    }
}
