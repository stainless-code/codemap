//! Who imports a file that the index has no edge to: one that was deleted, or
//! one that isn't indexed.

use std::path::Path;

use codemap_db::unfollowed::OTHER_LANGUAGES;
use codemap_modules::{Loads, Modules};
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use super::by_path::PATCHED;
use super::walk::GoneImporters;
use crate::sql::{json, rows};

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

/// `./a` that leads to `a.json`, which is tried last. So it led to a deleted
/// `a.ts`.
const IMPLIED: &str = "resolved_path LIKE '%.json' AND source NOT LIKE '%.json'";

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
            "SELECT file_path, source FROM ({query})
             WHERE (resolved_path IS NULL OR ({BARE}) OR ({IMPLIED}))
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
    for (importer, name) in rows(db, PATCHED, [], |row| Ok((row.get(0)?, row.get(1)?)))? {
        let (importer, name): (String, String) = (importer, name);
        for path in &gone {
            if modules.python_name_was_in(&importer, &name, path) {
                add(path, importer.clone());
            }
        }
    }
    Ok(GoneFiles { importers, unmappable: paths.into_unmappable() })
}

/// Imports that lead to files which aren't in the index.
const UNINDEXED: &str = "
    WITH edges(importer, target) AS (
        SELECT file_path, resolved_path FROM imports
        UNION ALL SELECT file_path, resolved_path FROM dynamic_imports
    )
    SELECT importer, target FROM edges
    WHERE target IS NOT NULL AND NOT EXISTS (SELECT 1 FROM files WHERE path = target)";

const OPEN_RE_EXPORTS: &str = "
    SELECT DISTINCT file_path, re_export_source FROM exports
    WHERE re_export_source IS NOT NULL AND re_export_resolved_path IS NULL
      AND file_path NOT IN (SELECT path FROM other_language_files)";

impl GoneFiles {
    pub(super) fn add_importers(&mut self, more: GoneImporters) {
        for (path, files) in more {
            self.importers.entry(path).or_default().extend(files);
        }
    }

    /// Adds who imports the files of `changed` that are there and aren't
    /// indexed, such as a picture, or one that `include` leaves out. A folder
    /// stands for all that is in it: Git only names the folder of a submodule.
    pub(super) fn add_unindexed(
        &mut self,
        db: &Connection,
        modules: &Modules,
        changed: &[String],
    ) -> rusqlite::Result<()> {
        let sql = "SELECT value FROM json_each(?) WHERE value NOT IN (SELECT path FROM files)";
        let found: Vec<String> = rows(db, sql, [json(changed)], |row| row.get(0))?;
        if found.is_empty() {
            return Ok(());
        }
        let mut add = |path: &str, importer: &str| {
            let importers = self.importers.entry(path.to_owned()).or_default();
            importers.insert(importer.to_owned());
        };
        // The index doesn't say where these lead.
        let paths = modules.gone_paths(&found);
        let re_exports: Vec<(String, String)> =
            rows(db, OPEN_RE_EXPORTS, [], |row| Ok((row.get(0)?, row.get(1)?)))?;
        for (importer, specifier) in re_exports {
            if let Some(path) = paths.meant_by(&importer, &specifier, Loads::OnlyImport) {
                add(path, &importer);
            }
        }
        let unindexed: FxHashSet<String> = found.into_iter().collect();
        let edges: Vec<(String, String)> =
            rows(db, UNINDEXED, [], |row| Ok((row.get(0)?, row.get(1)?)))?;
        for (importer, target) in edges {
            let folders = target.rmatch_indices('/').map(|(slash, _)| &target[..slash]);
            for path in std::iter::once(&*target).chain(folders) {
                if unindexed.contains(path) {
                    add(path, &importer);
                }
            }
        }
        Ok(())
    }
}
