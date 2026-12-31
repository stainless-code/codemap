//! Which files have to be linked again after some others have changed.

mod java;

use codemap_db::rows::Rows;
use rusqlite::{Connection, params_from_iter};
use rustc_hash::{FxHashMap, FxHashSet};

use self::java::ChangedTypes;
use crate::index::{is_quoted_module, scripts_beside};
use crate::sql::Chosen;
use crate::surface::{FileChange, Names, Replacement};

type Paths = FxHashSet<String>;

/// Notes what an update does to the files, and finds out what else depends on
/// it.
pub struct Changes<'db> {
    db: &'db Connection,
    /// Files that are new or gone.
    come_or_gone: Paths,
    /// Those that imported something from a file that is gone.
    left_behind: Paths,
    replaced: Vec<Replacement>,
    /// What `declare module "x"` in one of the files declared or adds to.
    quoted: Paths,
    /// What files in Go declared before, by the folder of their package.
    packages: FxHashMap<String, Paths>,
    java: ChangedTypes,
}

/// The files whose names have to be linked again.
#[derive(Debug)]
pub struct Reach {
    pub(crate) bindings: Vec<String>,
    pub(crate) heritage: Vec<String>,
    /// Modules that calls may go through.
    pub(crate) modules: Vec<String>,
    /// Files whose calls may lead elsewhere, besides the ones above.
    pub(crate) callers: Vec<String>,
    /// Whether an export has moved, is new, or is gone.
    pub have_exports_moved: bool,
    /// The names of exports that moved, or that became a type or a value.
    pub moved_or_retyped: Vec<String>,
}

impl<'db> Changes<'db> {
    pub fn new(db: &'db Connection) -> Self {
        Self {
            db,
            come_or_gone: Paths::default(),
            left_behind: Paths::default(),
            replaced: Vec::new(),
            quoted: Paths::default(),
            packages: FxHashMap::default(),
            java: ChangedTypes::default(),
        }
    }

    /// Before the rows of a new file are added, or those of an old one deleted.
    pub fn come_or_go(&mut self, path: &str) -> rusqlite::Result<()> {
        self.come_or_gone.insert(path.to_owned());
        add_names_of_package(self.db, path, &mut self.packages)?;
        self.java.note(self.db, path)?;
        self.left_behind.extend(importers(self.db, std::iter::once(path.to_owned()).collect())?);
        self.quoted.extend(quoted_modules(self.db, &Chosen::only(std::iter::once(path)))?);
        Ok(())
    }

    /// Before the rows of a file are replaced by these. Gives an id for each
    /// symbol that is still the same for others.
    pub fn replace(&mut self, path: &str, rows: &Rows) -> rusqlite::Result<Vec<Option<i64>>> {
        self.quoted.extend(quoted_modules(self.db, &Chosen::only(std::iter::once(path)))?);
        self.java.note(self.db, path)?;
        let mut replacement = Replacement::plan(self.db, path, rows)?;
        let kept = std::mem::take(&mut replacement.kept);
        self.replaced.push(replacement);
        Ok(kept)
    }

    /// After all rows are stored and all imports resolved. `relinked` are other
    /// files whose imports lead elsewhere now.
    pub fn reach(self, relinked: &[String]) -> rusqlite::Result<Reach> {
        let db = self.db;
        let changes: Vec<FileChange> =
            self.replaced.iter().map(|one| one.compare(db)).collect::<Result<_, _>>()?;
        let mut seen_by_all: Paths = self.come_or_gone.iter().chain(relinked).cloned().collect();
        // Who asks a `.js` for a type gets it from the `.d.ts`, and what a `.py`
        // doesn't have comes from the `.pyi`.
        let changed = changes.iter().map(|change| &change.path).chain(&self.come_or_gone);
        seen_by_all.extend(changed.flat_map(|path| scripts_beside(path)));
        let mut seen_by_name: FxHashMap<&str, &Paths> = FxHashMap::default();
        let mut modules: Paths = Paths::default();
        let mut callers: Paths = Paths::default();
        let mut packages = self.packages;
        #[expect(clippy::iter_over_hash_type, reason = "the result is a set")]
        for path in &self.come_or_gone {
            add_names_of_package(db, path, &mut packages)?;
        }
        for change in &changes {
            if let Some(names) = &change.of_package {
                let known = packages.entry(folder_of(&change.path).to_owned()).or_default();
                known.extend(names.iter().cloned());
                if change.are_types_changed {
                    modules.insert(change.path.clone());
                }
                continue;
            }
            let Names::These(names) = &change.names else {
                seen_by_all.insert(change.path.clone());
                continue;
            };
            seen_by_name.insert(&change.path, names);
            let moved = change.new.union(&change.moved).cloned().collect();
            callers.extend(files_that_ask_for(db, &change.path, &moved)?);
            // Whoever came through one of these has found this file.
            let has_other = |files: Paths| files.iter().any(|other| *other != change.path);
            if change.are_types_changed
                || has_other(files_that_ask_for(db, &change.path, &change.retyped)?)
            {
                modules.insert(change.path.clone());
            }
        }
        // All files that have changed, and those that take a changed name.
        let mut own: Paths = self.come_or_gone.iter().chain(relinked).cloned().collect();
        own.extend(changes.iter().map(|change| change.path.clone()));
        own.extend(importers_of_names(db, &follow(db, &seen_by_name)?)?);
        // A call can go through any type or variable that is written with one of the names.
        let users = users_in_go(db, &packages)?;
        modules.extend(users.iter().cloned());
        own.extend(users);
        let java = self.java.find(db)?;
        modules.extend(java.users.iter().cloned().chain(java.changed));
        own.extend(java.users);
        let mut quoted = self.quoted;
        // It decides whose declarations a file sees.
        let has_package_moved = self.come_or_gone.iter().any(|path| path.ends_with("package.json"));
        let declaring = if has_package_moved {
            Chosen::ALL
        } else {
            Chosen::only(own.iter().map(String::as_str))
        };
        quoted.extend(quoted_modules(db, &declaring)?);
        let importers_of_quoted = "SELECT DISTINCT file_path FROM imports
             WHERE source IN (SELECT value FROM json_each(?))";
        own.extend(ask(db, importers_of_quoted, &[json(&quoted)])?);

        let mut heritage = own.clone();
        heritage.extend(heirs(db, &seen_by_all)?);
        callers.extend(importers_of(db, &modules)?);
        callers.extend(modules.iter().cloned());
        modules.extend(seen_by_all.iter().cloned());
        let mut bindings = own;
        bindings.extend(self.left_behind);
        bindings.extend(importers(db, seen_by_all)?);
        callers.extend(below_test_settings(db, bindings.iter().chain(&callers))?);
        let changed: Paths = changes.iter().map(|change| change.path.clone()).collect();
        callers.extend(users_of_fixtures(db, &changed)?);
        Ok(Reach {
            bindings: sorted(bindings),
            heritage: sorted(heritage),
            modules: sorted(modules),
            callers: sorted(callers),
            have_exports_moved: changes.iter().any(|change| !change.moved.is_empty()),
            moved_or_retyped: sorted(
                changes.into_iter().flat_map(|change| change.moved_or_retyped).collect(),
            ),
        })
    }
}

impl Reach {
    /// The files whose calls may lead elsewhere. The bases have to be linked
    /// before.
    pub(crate) fn calls(&self, db: &Connection) -> rusqlite::Result<Vec<String>> {
        let mut files: Paths = [&self.heritage, &self.bindings, &self.callers]
            .into_iter()
            .flatten()
            .cloned()
            .collect();
        if !self.modules.is_empty() {
            let modules = Barrels::load(db)?.with(self.modules.iter().cloned().collect());
            files.extend(ask(
                db,
                "SELECT DISTINCT c.file_path FROM json_each(?) source
                 CROSS JOIN call_sources c ON c.source_path = source.value",
                &[json(&modules)],
            )?);
        }
        Ok(sorted(files))
    }
}

/// Tests that ask for a fixture and have looked for it in one of these files. A
/// decorator says what a fixture is, so its name can stay the same.
fn users_of_fixtures(db: &Connection, changed: &Paths) -> rusqlite::Result<Paths> {
    let sql = "
        WITH source(path) AS MATERIALIZED (
          SELECT f.path FROM json_each(?) CROSS JOIN files f ON f.path = value
          WHERE f.language = 'python' AND (EXISTS (
            SELECT 1 FROM decorators d
            WHERE d.file_path = f.path AND (d.name = 'fixture' OR d.name GLOB '*.fixture')
          ) OR EXISTS (
            SELECT 1 FROM symbols s
            CROSS JOIN calls c ON c.callee_symbol_id = s.id AND c.provenance = 'fixture'
            WHERE s.file_path = f.path
          ))
        )
        SELECT user.file_path FROM (
          SELECT c.file_path FROM source
          CROSS JOIN call_sources c ON c.source_path = source.path
          UNION
          SELECT i.file_path FROM source CROSS JOIN imports i ON i.resolved_path = source.path
        ) user
        WHERE EXISTS (
          SELECT 1 FROM calls k WHERE k.file_path = user.file_path AND k.provenance = 'fixture'
        )";
    ask(db, sql, &[json(changed)])
}

/// Tests that ask pytest for a fixture, below a `conftest.py` that may give other
/// ones now. No test imports it.
fn below_test_settings<'a>(
    db: &Connection,
    changed: impl Iterator<Item = &'a String>,
) -> rusqlite::Result<Paths> {
    let mut tests = Paths::default();
    for folder in changed.filter_map(|path| path.strip_suffix("conftest.py")) {
        if folder.is_empty() || folder.ends_with('/') {
            let sql = "SELECT DISTINCT file_path FROM calls
                       WHERE provenance = 'fixture' AND substr(file_path, 1, length(?1)) = ?1";
            tests.extend(ask(db, sql, &[folder.to_owned()])?);
        }
    }
    Ok(tests)
}

/// The folder around a file, `""` for the root.
fn folder_of(path: &str) -> &str {
    path.rsplit_once('/').map_or("", |(folder, _)| folder)
}

/// What a file in Go declares at its top, if the index has it. A method belongs to its type.
fn add_names_of_package(
    db: &Connection,
    path: &str,
    packages: &mut FxHashMap<String, Paths>,
) -> rusqlite::Result<()> {
    if !codemap_text::has_go_ending(path) {
        return Ok(());
    }
    let sql = "SELECT DISTINCT coalesce(parent_name, name) FROM symbols
               WHERE file_path = ? AND scope_local_id = 0";
    let names = ask(db, sql, &[path.to_owned()])?;
    packages.entry(folder_of(path).to_owned()).or_default().extend(names);
    Ok(())
}

/// Files in Go that write one of the names, in the folder itself or behind an import.
fn users_in_go(db: &Connection, packages: &FxHashMap<String, Paths>) -> rusqlite::Result<Paths> {
    let sql = "
        WITH package(path) AS MATERIALIZED (
          SELECT path FROM files
          WHERE language = 'go' AND path GLOB ?1 || '*.go' AND path NOT GLOB ?1 || '*/*'
        ), name(name) AS (SELECT value FROM json_each(?2))
        SELECT path FROM package WHERE EXISTS (
          SELECT 1 FROM name CROSS JOIN \"references\" r
          ON r.name = name.name AND r.file_path = package.path
        )
        UNION
        SELECT i.file_path FROM package
        CROSS JOIN imports i ON i.resolved_path = package.path
        CROSS JOIN import_specifiers s ON s.import_id = i.id
        WHERE s.imported_name = '*' OR s.imported_name IN (SELECT name FROM name)";
    let mut users = Paths::default();
    for (folder, names) in packages.iter().filter(|(_, names)| !names.is_empty()) {
        let start = if folder.is_empty() { String::new() } else { format!("{folder}/") };
        users.extend(ask(db, sql, &[codemap_text::escaped_glob(&start), json(names)])?);
    }
    Ok(users)
}

/// The names of `declare module "x"` in these files.
fn quoted_modules(db: &Connection, files: &Chosen) -> rusqlite::Result<Paths> {
    let mut statement = db.prepare_cached(&format!(
        "SELECT name, signature FROM symbols
         WHERE kind = 'namespace' AND scope_local_id = 0 AND {}",
        files.condition("file_path")
    ))?;
    let mut rows = statement.query(files.params())?;
    let mut names = Paths::default();
    while let Some(row) = rows.next()? {
        if is_quoted_module(row.get_ref(1)?.as_str()?) {
            names.insert(row.get(0)?);
        }
    }
    Ok(names)
}

fn sorted(paths: Paths) -> Vec<String> {
    let mut paths: Vec<String> = paths.into_iter().collect();
    paths.sort_unstable();
    paths
}

fn json(paths: &Paths) -> String {
    paths.iter().map(String::as_str).collect::<serde_json::Value>().to_string()
}

fn ask(db: &Connection, sql: &str, values: &[String]) -> rusqlite::Result<Paths> {
    db.prepare_cached(sql)?.query_map(params_from_iter(values), |row| row.get(0))?.collect()
}

/// Files that pass on what others export.
struct Barrels(FxHashMap<String, Vec<String>>);

impl Barrels {
    fn load(db: &Connection) -> rusqlite::Result<Self> {
        let mut barrels: FxHashMap<String, Vec<String>> = FxHashMap::default();
        let mut statement = db.prepare_cached(
            "SELECT DISTINCT re_export_resolved_path, file_path FROM exports
             WHERE is_re_export = 1 AND re_export_resolved_path IS NOT NULL",
        )?;
        let mut rows = statement.query([])?;
        while let Some(row) = rows.next()? {
            barrels.entry(row.get(0)?).or_default().push(row.get(1)?);
        }
        Ok(Self(barrels))
    }

    /// The files, with all barrels that lead to them.
    fn with(&self, mut files: Paths) -> Paths {
        let mut open: Vec<String> = files.iter().cloned().collect();
        while let Some(file) = open.pop() {
            for barrel in self.0.get(&file).into_iter().flatten() {
                if files.insert(barrel.clone()) {
                    open.push(barrel.clone());
                }
            }
        }
        files
    }
}

/// The files, the barrels that lead to them, and all that import from any of
/// those.
fn importers(db: &Connection, mut files: Paths) -> rusqlite::Result<Paths> {
    let mut barrels = db.prepare_cached(
        "SELECT d.from_path FROM dependencies d
         WHERE d.to_path = ? AND d.kind = 'static' AND EXISTS (
           SELECT 1 FROM exports e WHERE e.file_path = d.from_path
             AND e.is_re_export = 1 AND e.re_export_resolved_path = d.to_path
         )",
    )?;
    let mut open: Vec<String> = files.iter().cloned().collect();
    while let Some(file) = open.pop() {
        let mut rows = barrels.query([&file])?;
        while let Some(row) = rows.next()? {
            let barrel: String = row.get(0)?;
            if files.insert(barrel.clone()) {
                open.push(barrel);
            }
        }
    }
    files.extend(importers_of(db, &files)?);
    Ok(files)
}

fn importers_of(db: &Connection, modules: &Paths) -> rusqlite::Result<Paths> {
    // Inside of `declare module "./x"`, the names of that module need no import.
    let sql = "SELECT i.file_path FROM json_each(?1) module
               CROSS JOIN imports i ON i.resolved_path = module.value
               UNION
               SELECT d.file_path FROM json_each(?1) module
               CROSS JOIN dynamic_imports d ON d.resolved_path = module.value
               WHERE d.source_kind = 'type' AND d.scope_local_id <> 0";
    ask(db, sql, &[json(modules)])
}

/// Files with a class or an interface whose base may be another one now.
fn heirs(db: &Connection, changed: &Paths) -> rusqlite::Result<Paths> {
    if changed.is_empty() {
        return Ok(Paths::default());
    }
    let mut files = Barrels::load(db)?.with(changed.clone());
    let sql = "SELECT DISTINCT child_file_path FROM type_heritage
               WHERE base_file_path IN (SELECT value FROM json_each(?))";
    let heirs = ask(db, sql, &[json(&files)])?;
    files.extend(importers_of(db, &files)?);
    files.extend(heirs);
    Ok(files)
}

/// Follows the names from the files that publish them through all barrels. Gives
/// the names under which others can get them there.
fn follow(
    db: &Connection,
    published: &FxHashMap<&str, &Paths>,
) -> rusqlite::Result<FxHashMap<String, Paths>> {
    let mut re_exports = db.prepare_cached(
        "SELECT e.file_path, e.name, e.re_export_imported_name
         FROM dependencies d
         CROSS JOIN exports e ON e.file_path = d.from_path
           AND e.is_re_export = 1 AND e.re_export_resolved_path = d.to_path
         WHERE d.to_path = ?1 AND d.kind = 'static'
         UNION ALL
         -- A file can hand on itself as `export * as name`.
         SELECT file_path, name, re_export_imported_name FROM exports
         WHERE file_path = ?1 AND is_re_export = 1 AND re_export_resolved_path = ?1",
    )?;
    let mut reached: FxHashMap<String, Paths> = FxHashMap::default();
    let mut open: Vec<(String, Vec<String>)> = Vec::new();
    let mut add = |open: &mut Vec<_>, path: String, more: Vec<String>| {
        let known = reached.entry(path.clone()).or_default();
        let added: Vec<String> =
            more.into_iter().filter(|name| known.insert(name.clone())).collect();
        if !added.is_empty() {
            open.push((path, added));
        }
    };
    #[expect(clippy::iter_over_hash_type, reason = "the result is a set")]
    for (path, names) in published {
        add(&mut open, (*path).to_owned(), names.iter().cloned().collect());
    }
    while let Some((path, added)) = open.pop() {
        let mut rows = re_exports.query([&path])?;
        while let Some(row) = rows.next()? {
            let (barrel, name): (String, String) = (row.get(0)?, row.get(1)?);
            let imported: Option<String> = row.get(2)?;
            if name == "*" {
                let others = added.iter().filter(|name| *name != "default").cloned().collect();
                add(&mut open, barrel, others);
            } else if imported.is_none_or(|imported| added.contains(&imported)) {
                add(&mut open, barrel, vec![name]);
            }
        }
    }
    Ok(reached)
}

/// Files that import one of the names, or the whole module.
fn importers_of_names(
    db: &Connection,
    reached: &FxHashMap<String, Paths>,
) -> rusqlite::Result<Paths> {
    let mut importers = db.prepare_cached(
        "SELECT DISTINCT i.file_path
         FROM imports i LEFT JOIN import_specifiers s ON s.import_id = i.id
         WHERE i.resolved_path = ?1 AND (
           s.imported_name = '*'
           OR s.imported_name IN (SELECT value FROM json_each(?2))
           OR s.id IS NULL AND i.specifiers <> '[]'
         )
         UNION
         SELECT file_path FROM dynamic_imports
         WHERE resolved_path = ?1 AND source_kind = 'type' AND scope_local_id <> 0
           AND type_taken IN (SELECT value FROM json_each(?2))",
    )?;
    let mut files = Paths::default();
    #[expect(clippy::iter_over_hash_type, reason = "the result is a set")]
    for (path, names) in reached {
        if names.is_empty() {
            continue;
        }
        let mut rows = importers.query([path, &json(names)])?;
        while let Some(row) = rows.next()? {
            files.insert(row.get(0)?);
        }
    }
    Ok(files)
}

/// Files with calls that asked this file for one of the names, or a barrel that
/// passes it on, whether there was an answer or not.
///
/// `call_sources` knows them, but for those that import the module themselves, and
/// the module itself. Of these, only the ones count that take the name or the
/// whole module, or that come to it through a file that does.
fn files_that_ask_for(db: &Connection, path: &str, names: &Paths) -> rusqlite::Result<Paths> {
    if names.is_empty() {
        return Ok(Paths::default());
    }
    let reached = follow(db, &FxHashMap::from_iter([(path, names)]))?;
    let takes_name = importers_of_names(db, &reached)?;
    let modules = reached.into_iter().filter(|(_, names)| !names.is_empty());
    let modules = modules.map(|(module, _)| module).collect();
    ask(
        db,
        "WITH modules(path) AS (SELECT value FROM json_each(?)),
           takers(file_path) AS (
             SELECT value FROM json_each(?)
             UNION
             SELECT d.file_path FROM modules CROSS JOIN dynamic_imports d ON d.resolved_path = path
           ),
           behind(file_path) AS (
             SELECT i.file_path FROM takers t CROSS JOIN imports i ON i.resolved_path = t.file_path
             UNION
             SELECT c.file_path FROM takers t CROSS JOIN call_sources c ON c.source_path = t.file_path
           )
           SELECT c.file_path FROM modules CROSS JOIN call_sources c ON c.source_path = path
           UNION
           SELECT file_path FROM takers
           UNION
           SELECT i.file_path FROM modules CROSS JOIN imports i ON i.resolved_path = path
           WHERE i.file_path IN (SELECT file_path FROM behind)
           UNION
           SELECT path FROM modules WHERE path IN (SELECT file_path FROM behind)",
        &[json(&modules), json(&takes_name)],
    )
}
