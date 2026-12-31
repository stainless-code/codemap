//! Imports through an alias that nobody can follow, and that may mean a changed
//! file. SvelteKit and Nuxt write the tsconfig with `$lib` or `~` when somebody
//! installs them, so in a fresh checkout nearly all imports are like that.

use codemap_db::rusqlite::{self, Connection};
use codemap_impact::{Place, aliases_that_may_lead_to, files_behind_alias};
use codemap_modules::{Modules, NamedImport};
use indexmap::{IndexMap, IndexSet};

use super::facts::UnresolvedImport;
use crate::sql::rows;

/// By the file that they may mean.
#[derive(Debug, Default)]
pub(crate) struct OpenAliases(IndexMap<String, Vec<NamedImport>>);

/// `?3` is the name of an export, or NULL for any use of the file.
const PLACES: &str = "
    SELECT i.file_path, i.line_number FROM imports i
    WHERE i.file_path = ?1 AND i.source = ?2 AND (?3 IS NULL OR EXISTS (
      SELECT 1 FROM import_specifiers s
      WHERE s.import_id = i.id AND (s.imported_name IN (?3, '*') OR s.imported_name = 'default' AND ?4)
    ))
    UNION
    SELECT e.file_path, e.line_start FROM exports e
    WHERE e.file_path = ?1 AND e.re_export_source = ?2
      AND (?3 IS NULL OR e.name = '*' OR e.re_export_imported_name IN (?3, '*')
        OR e.re_export_imported_name = 'default' AND ?4)
    UNION
    SELECT d.file_path, d.line_start FROM dynamic_imports d
    WHERE d.file_path = ?1 AND d.source_text = ?2 AND d.source_kind = 'literal'
    ORDER BY 1, 2 LIMIT 1";

impl OpenAliases {
    pub(crate) fn read(
        db: &Connection,
        modules: &Modules,
        files: &IndexSet<String>,
    ) -> rusqlite::Result<Self> {
        let files: Vec<String> = files.iter().cloned().collect();
        let names: Vec<&str> = files.iter().map(String::as_str).collect();
        let mut by_file: IndexMap<String, Vec<NamedImport>> = IndexMap::new();
        for import in aliases_that_may_lead_to(db, modules, &files)? {
            for file in files_behind_alias(&import.specifier, &names) {
                by_file.entry(file.to_owned()).or_default().push(import.clone());
            }
        }
        Ok(Self(by_file))
    }

    pub(crate) fn may_lead_to(&self, file: &str) -> bool {
        self.0.contains_key(file)
    }

    /// Who may use an export of the file, or anything in it, with the alias.
    pub(crate) fn uses_of(
        &self,
        db: &Connection,
        file: &str,
        name: Option<&str>,
    ) -> rusqlite::Result<Vec<(Place, String)>> {
        let mut uses = Vec::new();
        let Some(imports) = self.0.get(file) else { return Ok(uses) };
        let is_default = db
            .prepare_cached(
                "SELECT 1 FROM exports WHERE file_path = ?1 AND is_default = 1
                 AND (name = ?2 OR name = 'default')",
            )?
            .exists((file, name))?;
        for NamedImport { file, specifier, .. } in imports {
            let places: Vec<Place> =
                rows(db, PLACES, (file, specifier, name, is_default), |row| {
                    Ok(Place { file_path: row.get(0)?, line_start: row.get(1)? })
                })?;
            uses.extend(places.into_iter().map(|place| (place, specifier.clone())));
        }
        Ok(uses)
    }

    pub(crate) fn imports(&self) -> Vec<UnresolvedImport> {
        let imports: IndexSet<(&str, &str)> =
            self.0.values().flatten().map(|one| (&*one.file, &*one.specifier)).collect();
        let import = |(file, source): (&str, &str)| UnresolvedImport {
            file_path: file.to_owned(),
            source: source.to_owned(),
        };
        imports.into_iter().map(import).collect()
    }
}
