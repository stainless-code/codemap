//! What an update does instead of filling all tables again.

use indexmap::IndexSet;
use rusqlite::{Connection, params};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::coverage::Coverage;
use crate::import_folders::{Finder, ImportFolders};
use crate::language::{Earlier, Language, LanguageModules};
use crate::loading_links::{Brought, brought_names};
use crate::paths::folder_of;
use crate::resolver::{ImportKind, Resolver};
use crate::specifier::{is_in_node_modules, is_package, package_name, without_query};
use crate::suffixes::for_other_platforms;
use crate::{Modules, ResolverInputs, SAID_BY_SOURCES, barrels, imports, packages, store_inputs};

/// What has happened around the files that weren't read again.
pub struct Moves<'a> {
    /// The files that were read. Their own imports are resolved already.
    pub read: &'a FxHashSet<String>,
    /// Those of them that the index didn't have.
    pub added: &'a FxHashSet<String>,
    pub removed: &'a FxHashSet<String>,
    /// The project is in another folder now.
    pub is_project_moved: bool,
    pub are_packages_installed: bool,
    pub import_folders: &'a ImportFolders,
    /// Set if the files aren't those of the project any more.
    pub other_commit: Option<&'a OtherCommit>,
}

/// How a commit differs from the project beyond the files of the index. It never
/// has what Git ignores.
#[derive(Clone, Debug, Default)]
pub struct OtherCommit {
    /// Files that only one of the two has, whether an index holds them or not.
    pub moved: FxHashSet<String>,
    pub has_other_lockfile: bool,
}

/// Files that weren't read, and whose imports were resolved again.
#[derive(Debug, Default)]
pub struct Relinked {
    /// Others can see the difference.
    pub changed: Vec<String>,
    /// All of them.
    pub resolved: Vec<String>,
}

impl Moves<'_> {
    pub fn have_files_moved(&self) -> bool {
        !(self.added.is_empty() && self.removed.is_empty())
    }

    /// Whether an import can lead somewhere else although no file of the index
    /// has come or gone.
    pub fn have_others_moved(&self) -> bool {
        self.is_project_moved || self.are_packages_installed || self.import_folders.have_changed()
    }
}

/// A language in which files have come or gone, or whose sources say something else
/// about modules.
struct MovedLanguage {
    language: &'static Language,
    before: Option<Box<dyn LanguageModules>>,
}

impl MovedLanguage {
    /// Whether an import that led to no file and leads to none now does so for
    /// another reason.
    fn has_other_reason(&self, resolver: &Resolver, file: &str, source: &str) -> bool {
        (self.language.has)(file)
            && self.before.as_ref().is_some_and(|before| {
                Some(before.find(file, source)) != resolver.target_in_language(file, source)
            })
    }
}

/// A place that names a module, in a file that wasn't read.
struct Import {
    table: Table,
    /// Not for a re-export: all with one source lead to the same file.
    id: i64,
    file: String,
    source: String,
    target: Option<String>,
    kind: ImportKind,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Table {
    Imports,
    DynamicImports,
    ReExports,
}

const IMPORTS: [(Table, &str); 3] = [
    (
        Table::Imports,
        "SELECT id, file_path, source, resolved_path, iif(is_type_only, 'type', kind) FROM imports
         WHERE kind <> 'given' AND file_path NOT IN (SELECT path FROM structure_only_files)",
    ),
    (
        Table::DynamicImports,
        "SELECT id, file_path, source_text, resolved_path, iif(source_kind = 'type', 'type', 'import')
         FROM dynamic_imports
         WHERE source_kind IN ('literal', 'type') AND source_text <> ''
           AND file_path NOT IN (SELECT path FROM structure_only_files)",
    ),
    (
        Table::ReExports,
        "SELECT DISTINCT 0, file_path, re_export_source, re_export_resolved_path, 'import'
         FROM exports WHERE is_re_export = 1 AND re_export_source <> ''",
    ),
];

impl Modules {
    /// Fills `resolved_path` and `dependencies` for files whose rows are new.
    pub fn resolve_imports_of(&self, db: &Connection, files: &[String]) -> rusqlite::Result<()> {
        imports::resolve_imports(db, &self.resolver, Some(files))
    }

    /// Resolves the imports of all other files that can lead elsewhere now.
    pub fn relink(&self, db: &Connection, moves: &Moves) -> rusqlite::Result<Relinked> {
        let is_untouched = moves.read.is_empty()
            && moves.removed.is_empty()
            && moves.other_commit.is_none()
            && !moves.have_files_moved()
            && !moves.have_others_moved();
        if is_untouched {
            return Ok(Relinked::default());
        }
        let languages = self.moved_languages(db, moves)?;
        let is_same_project = moves.other_commit.is_none() && languages.is_empty();
        if !moves.have_files_moved() && !moves.have_others_moved() && is_same_project {
            return Ok(Relinked::default());
        }
        let indexed: FxHashSet<String> = db
            .prepare("SELECT path FROM files")?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        let is_indexed =
            |path: &Option<String>| path.as_ref().is_some_and(|path| indexed.contains(path));
        let mut changed: IndexSet<String> = IndexSet::new();
        let mut resolved: IndexSet<String> = IndexSet::new();
        // Of a file for one platform, only the edges can be other ones.
        let leads_to_moved_platform = |import: &Import| {
            let Some(target) = import.target.as_deref() else { return false };
            let moved = |path: &&str| moves.added.contains(*path) || moves.removed.contains(*path);
            let source = without_query(&import.source);
            self.resolver.has_platforms(&import.file)
                && [&indexed, moves.removed]
                    .iter()
                    .any(|files| for_other_platforms(source, target, files).iter().any(moved))
        };
        for import in self.movable(db, moves, &languages, &is_indexed, &leads_to_moved_platform)? {
            let is_platform_moved = leads_to_moved_platform(&import);
            let Import { table, id, file, source, target: before, kind } = import;
            let now = self.resolver.resolve(&file, &source, kind);
            let now = now.filter(|path| table != Table::ReExports || indexed.contains(path));
            // It can lead to the same file as before, which only now is one of the
            // index, or is no longer.
            let is_other_edge = now
                .as_ref()
                .is_some_and(|now| moves.added.contains(now) || moves.removed.contains(now))
                || is_platform_moved;
            resolved.insert(file.clone());
            if now == before && !is_other_edge {
                let mut languages = languages.iter();
                if now.is_none()
                    && languages.any(|it| it.has_other_reason(&self.resolver, &file, &source))
                {
                    changed.insert(file);
                }
                continue;
            }
            match table {
                Table::Imports => db
                    .prepare_cached("UPDATE imports SET resolved_path = ? WHERE id = ?")?
                    .execute(params![now, id])?,
                Table::DynamicImports => db
                    .prepare_cached("UPDATE dynamic_imports SET resolved_path = ? WHERE id = ?")?
                    .execute(params![now, id])?,
                Table::ReExports => db
                    .prepare_cached(
                        "UPDATE exports SET re_export_resolved_path = ?
                         WHERE file_path = ? AND re_export_source = ? AND is_re_export = 1",
                    )?
                    .execute(params![now, file, source])?,
            };
            let is_external = |target: &Option<String>| match target {
                Some(target) => is_in_node_modules(target),
                None => self.is_library(&file, &source),
            };
            let was_removed = before.as_ref().is_some_and(|path| moves.removed.contains(path));
            if table == Table::ReExports
                || was_removed
                || is_indexed(&before)
                || is_indexed(&now)
                || is_external(&before) != is_external(&now)
            {
                changed.insert(file);
            }
        }
        for file in changed.iter().filter(|file| !self.resolver.has_edges_from_names(file)) {
            write_edges(db, file)?;
            if self.resolver.has_platforms(file) {
                imports::write_platform_edges(db, file, &indexed)?;
            }
        }
        let changed: Vec<String> = changed.into_iter().collect();
        let of_languages: Vec<String> =
            changed.iter().chain(moves.read).chain(moves.removed).cloned().collect();
        self.resolver.write_edges_of_languages(db, Some(&of_languages))?;
        Ok(Relinked { changed, resolved: resolved.into_iter().collect() })
    }

    /// Notes what the sources say about modules now.
    fn moved_languages(
        &self,
        db: &Connection,
        moves: &Moves,
    ) -> rusqlite::Result<Vec<MovedLanguage>> {
        if self.resolver.languages.is_empty() {
            return Ok(Vec::new());
        }
        let said = codemap_db::meta(db, SAID_BY_SOURCES)?;
        let said: FxHashMap<String, String> =
            said.and_then(|said| serde_json::from_str(&said).ok()).unwrap_or_default();
        let says = self.store_what_sources_say(db)?;
        let mut came: Vec<&str> = moves.added.iter().map(String::as_str).collect();
        let mut gone: Vec<&str> = moves.removed.iter().map(String::as_str).collect();
        for path in moves.other_commit.into_iter().flat_map(|commit| &commit.moved) {
            let is_there = codemap_disk::exists(&self.root.join(path));
            if is_there { &mut came } else { &mut gone }.push(path);
        }
        let mut moved = Vec::new();
        for modules in &self.resolver.languages {
            let language = modules.language();
            let said = said.get(language.name).map_or("", String::as_str);
            let says = says.get(language.name).map_or("", String::as_str);
            let has_moved = moves.other_commit.is_some()
                || said != says
                || came.iter().chain(&gone).any(|path| (language.has)(path));
            if has_moved {
                let before = modules.before(&Earlier { came: &came, gone: &gone, said });
                moved.push(MovedLanguage { language, before });
            }
        }
        Ok(moved)
    }

    /// The imports of unread files for which the answer may be another one.
    fn movable(
        &self,
        db: &Connection,
        moves: &Moves,
        languages: &[MovedLanguage],
        is_indexed: &impl Fn(&Option<String>) -> bool,
        leads_to_moved_platform: &impl Fn(&Import) -> bool,
    ) -> rusqlite::Result<Vec<Import>> {
        // A file that is gone can matter to an import that didn't lead to it, for
        // example if it left open which of two sources is meant.
        let moved = moves
            .added
            .iter()
            .chain(moves.removed)
            .chain(moves.other_commit.into_iter().flat_map(|commit| &commit.moved));
        let places: FxHashSet<&str> = moved.map(|path| folder_of(path)).collect();
        let looks_at_folders = !places.is_empty() || moves.import_folders.have_changed();
        // Any of them can be linked into a `node_modules`, also the one at the top.
        let own_packages: FxHashSet<String> = if places.is_empty() {
            FxHashSet::default()
        } else {
            db.prepare(
                "SELECT DISTINCT package_name FROM package_entries WHERE package_name <> ''",
            )?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?
        };
        let finder = Finder::new(&self.resolver);
        let can_move = |import: &Import| {
            let Import { file, source, target, .. } = import;
            if self.resolver.is_resolved_already(file) {
                return false;
            }
            let is_or_was_there = target
                .as_ref()
                .is_some_and(|path| moves.removed.contains(path) || moves.added.contains(path));
            if moves.is_project_moved || is_or_was_there || leads_to_moved_platform(import) {
                return true;
            }
            if moves.other_commit.is_some() && self.leads_beside_commit(import, is_indexed(target))
            {
                return true;
            }
            if target.is_none() && is_package(source) && own_packages.contains(package_name(source))
            {
                return true;
            }
            if moves.are_packages_installed
                && target.as_ref().is_none_or(|target| is_in_node_modules(target))
            {
                return true;
            }
            // Which file has a name there depends on many folders, and asking them all
            // again is quick.
            if languages.iter().any(|moved| (moved.language.has)(file)) {
                return true;
            }
            if !looks_at_folders {
                return false;
            }
            let mut folders = IndexSet::new();
            finder.add_folders_of(
                file,
                source,
                target.as_deref(),
                is_indexed(target),
                &mut folders,
            );
            folders.iter().any(|folder| {
                // The folder of a commit is in the project, whose own tsconfig is above.
                let leads_out = moves.other_commit.is_some() && folder.starts_with("../");
                places.contains(folder.as_str())
                    || !leads_out && moves.import_folders.is_changed(folder)
            })
        };
        let mut movable = Vec::new();
        for (table, sql) in IMPORTS {
            let mut statement = db.prepare(sql)?;
            let mut rows = statement.query([])?;
            while let Some(row) = rows.next()? {
                if moves.read.contains(row.get_ref(1)?.as_str()?) {
                    continue;
                }
                let import = Import {
                    table,
                    id: row.get(0)?,
                    file: row.get(1)?,
                    source: row.get(2)?,
                    target: row.get(3)?,
                    kind: ImportKind::of(row.get_ref(4)?.as_str()?),
                };
                if can_move(&import) {
                    movable.push(import);
                }
            }
        }
        // As in a full run, which goes through the files by their paths.
        movable.sort_by(|a, b| a.file.cmp(&b.file));
        Ok(movable)
    }

    /// Whether something that Git ignores had a say in where it leads: it leads
    /// there, or is one of two files that a package may mean.
    fn leads_beside_commit(&self, import: &Import, is_indexed: bool) -> bool {
        match &import.target {
            Some(target) => {
                !is_indexed
                    && !is_in_node_modules(target)
                    && !codemap_disk::is_file(&self.root.join(target))
            }
            None => {
                is_package(&import.source)
                    && self
                        .resolver
                        .packages()
                        .package_of_import(&import.file, &import.source)
                        .is_some()
            }
        }
    }

    /// Updates `files.is_barrel` for files that were read, and the tables about
    /// packages if anything in them can be another one.
    pub fn update_packages(
        &self,
        db: &Connection,
        files: &[String],
        moves: &Moves,
    ) -> rusqlite::Result<()> {
        barrels::mark_barrels(db, Some(files))?;
        if moves.have_files_moved()
            || moves.are_packages_installed
            || moves.other_commit.is_some_and(|commit| commit.has_other_lockfile)
            || files.iter().any(|path| packages::is_manifest(path))
        {
            db.execute_batch(
                "DELETE FROM package_entries; DELETE FROM declared_packages;
                 DELETE FROM package_mentions;",
            )?;
            packages::write_packages(db, &self.root)
        } else {
            packages::write_mentions_of(db, &self.root, files)
        }
    }

    /// Updates what [`Self::write_meta`] writes. `resolved` are the files whose
    /// imports were resolved, `removed` those that are gone.
    pub fn update_meta(
        &self,
        db: &Connection,
        inputs: &ResolverInputs,
        folders: &mut ImportFolders,
        [resolved, removed]: [&[String]; 2],
        listed_at: i64,
    ) -> rusqlite::Result<Coverage> {
        let have_imports_changed = !(resolved.is_empty() && removed.is_empty());
        if have_imports_changed {
            folders.follow(db, &self.resolver, resolved, removed, listed_at)?;
        }
        if have_imports_changed || folders.are_stale() {
            folders.store(db)?;
        }
        store_inputs(db, inputs)?;
        let stored = if have_imports_changed { None } else { Coverage::stored(db)? };
        if let Some(coverage) = stored {
            return Ok(coverage);
        }
        Coverage::count(db, &self.resolver, &self.libraries)
    }
}

/// Fills `dependencies` of a file anew, from the resolved imports.
pub(crate) fn write_edges(db: &Connection, file: &str) -> rusqlite::Result<()> {
    for sql in [
        "DELETE FROM dependencies WHERE from_path = ?",
        "INSERT INTO dependencies (from_path, to_path)
         SELECT DISTINCT i.file_path, i.resolved_path
         FROM imports i JOIN files ON files.path = i.resolved_path
         WHERE i.file_path = ? AND i.kind <> 'lazy'",
        "INSERT OR IGNORE INTO dependencies (from_path, to_path)
         SELECT DISTINCT file_path, re_export_resolved_path FROM exports
         WHERE file_path = ? AND is_re_export = 1 AND re_export_resolved_path <> file_path",
        "INSERT OR IGNORE INTO dependencies (from_path, to_path)
         SELECT DISTINCT d.file_path, d.resolved_path
         FROM dynamic_imports d JOIN files ON files.path = d.resolved_path
         WHERE d.file_path = ? AND d.source_kind = 'type' AND d.file_path <> d.resolved_path",
        "INSERT OR IGNORE INTO dependencies (from_path, to_path, kind)
         SELECT DISTINCT i.file_path, i.resolved_path, 'dynamic'
         FROM imports i JOIN files ON files.path = i.resolved_path
         WHERE i.file_path = ? AND i.kind = 'lazy'",
        "INSERT OR IGNORE INTO dependencies (from_path, to_path, kind)
         SELECT DISTINCT d.file_path, d.resolved_path, 'dynamic'
         FROM dynamic_imports d JOIN files ON files.path = d.resolved_path
         WHERE d.file_path = ? AND d.source_kind = 'literal'
           AND d.file_path <> d.resolved_path",
    ] {
        db.prepare_cached(sql)?.execute([file])?;
    }
    Ok(())
}

/// Where a file leads, to compare it before and after an edit.
#[derive(Debug, PartialEq, Eq)]
pub struct ModuleLinks {
    /// To other files, with the way in which it leads there.
    pub edges: Vec<(String, String, Option<String>)>,
    /// The names that it takes from each.
    pub brought: Vec<Brought>,
    /// What stands in its imports and re-exports, and where that leads. Only some
    /// kinds are counted, so each has its own.
    pub specifiers: Vec<(String, String, Option<String>)>,
}

impl ModuleLinks {
    pub fn read(db: &Connection, path: &str) -> rusqlite::Result<Self> {
        let edges = db
            .prepare_cached(
                "SELECT 'dependency', to_path, kind FROM dependencies WHERE from_path = ?1
                 UNION SELECT 'import', resolved_path, CAST(is_type_only AS TEXT)
                 FROM imports WHERE file_path = ?1 AND resolved_path IS NOT NULL
                 UNION SELECT 'export', re_export_resolved_path, CAST(is_type_only AS TEXT)
                 FROM exports WHERE file_path = ?1 AND re_export_resolved_path IS NOT NULL
                 UNION SELECT 'dynamic', resolved_path, NULL
                 FROM dynamic_imports WHERE file_path = ?1 AND resolved_path IS NOT NULL
                 ORDER BY 1, 2, 3",
            )?
            .query_map([path], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let specifiers = db
            .prepare_cached(
                "SELECT 'import', source, resolved_path FROM imports WHERE file_path = ?1
                 UNION ALL SELECT 'dynamic', source_text, resolved_path
                 FROM dynamic_imports WHERE file_path = ?1 AND source_text IS NOT NULL
                 UNION ALL SELECT 'export', re_export_source, re_export_resolved_path
                 FROM exports WHERE file_path = ?1 AND re_export_source IS NOT NULL
                 ORDER BY 1, 2, 3",
            )?
            .query_map([path], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        let mut brought = brought_names(db, std::iter::once(path), true)?;
        brought.sort_unstable();
        brought.dedup();
        Ok(Self { edges, brought, specifiers })
    }
}

/// Whether an import that brought only types may load a file now, or the other
/// way around, in a cycle. `importers` take other names than before. `names`
/// have moved, or have become a type or a value.
pub fn can_type_links_change(
    db: &Connection,
    importers: &[String],
    names: &[String],
) -> rusqlite::Result<bool> {
    if importers.is_empty() && names.is_empty() {
        return Ok(false);
    }
    let list = |texts: &[String]| serde_json::Value::from(texts).to_string();
    db.query_row(
        "WITH importer(file_path) AS (SELECT value FROM json_each(?)),
         changed(name) AS (SELECT value FROM json_each(?))
         SELECT EXISTS (
           SELECT 1 FROM importer JOIN module_cycles USING (file_path)
         ) OR EXISTS (
           SELECT 1 FROM changed
           CROSS JOIN import_specifiers s ON s.imported_name = changed.name
           JOIN module_cycles USING (file_path)
         ) OR (
           EXISTS (SELECT 1 FROM module_cycles) AND EXISTS (
             SELECT 1 FROM exports
             WHERE is_re_export = 1
               AND re_export_imported_name IN (SELECT name FROM changed)
           )
         )",
        [list(importers), list(names)],
        |row| row.get(0),
    )
}
