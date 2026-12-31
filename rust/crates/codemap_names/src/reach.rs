//! Which files have to be linked again after some others have changed.

use codemap_db::rows::Rows;
use rusqlite::{Connection, params, params_from_iter};
use rustc_hash::{FxHashMap, FxHashSet};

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
        }
    }

    /// Before the rows of a new file are added, or those of an old one deleted.
    pub fn come_or_go(&mut self, path: &str) -> rusqlite::Result<()> {
        self.come_or_gone.insert(path.to_owned());
        self.left_behind.extend(importers(self.db, std::iter::once(path.to_owned()).collect())?);
        self.quoted.extend(quoted_modules(self.db, &Chosen::only(std::iter::once(path)))?);
        Ok(())
    }

    /// Before the rows of a file are replaced by these. Gives an id for each
    /// symbol that is still the same for others.
    pub fn replace(&mut self, path: &str, rows: &Rows) -> rusqlite::Result<Vec<Option<i64>>> {
        self.quoted.extend(quoted_modules(self.db, &Chosen::only(std::iter::once(path)))?);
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
        // Who asks a `.js` for a type gets it from the `.d.ts`.
        let changed = changes.iter().map(|change| &change.path).chain(&self.come_or_gone);
        seen_by_all.extend(changed.flat_map(|path| scripts_beside(path)));
        let mut seen_by_name: FxHashMap<&str, &Paths> = FxHashMap::default();
        let mut modules: Paths = Paths::default();
        let mut barrels = None;
        for change in &changes {
            let Names::These(names) = &change.names else {
                seen_by_all.insert(change.path.clone());
                continue;
            };
            seen_by_name.insert(&change.path, names);
            if change.are_types_changed
                || can_hide_names(db, &change.path, &change.moved)?
                || files_that_take(db, &mut barrels, &change.path, &change.retyped)?
                    .iter()
                    .any(|other| *other != change.path)
            {
                modules.insert(change.path.clone());
            }
            modules.extend(files_that_take(db, &mut barrels, &change.path, &change.new)?);
        }
        // All files that have changed, and those that take a changed name.
        let mut own: Paths = self.come_or_gone.iter().chain(relinked).cloned().collect();
        own.extend(changes.iter().map(|change| change.path.clone()));
        own.extend(importers_of_names(db, &seen_by_name, true)?);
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
        let mut callers: Paths = importers_of(db, &modules)?;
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

/// The names under which others can get something from a file.
#[derive(Default)]
struct NamesAt {
    names: Paths,
    /// Those that came through `export *`.
    starred: Paths,
}

/// Follows the names from the files that publish them through all barrels.
fn follow(
    db: &Connection,
    published: &FxHashMap<&str, &Paths>,
) -> rusqlite::Result<FxHashMap<String, NamesAt>> {
    let mut re_exports = db.prepare_cached(
        "SELECT e.file_path, e.name, e.re_export_imported_name
         FROM dependencies d
         CROSS JOIN exports e ON e.file_path = d.from_path
           AND e.is_re_export = 1 AND e.re_export_resolved_path = d.to_path
         WHERE d.to_path = ? AND d.kind = 'static'",
    )?;
    let mut reached: FxHashMap<String, NamesAt> = FxHashMap::default();
    let mut open: Vec<(String, Vec<String>)> = Vec::new();
    let mut add = |open: &mut Vec<_>, path: String, more: Vec<String>, is_star: bool| {
        let at = reached.entry(path.clone()).or_default();
        if is_star {
            at.starred.extend(more.iter().cloned());
        }
        let added: Vec<String> =
            more.into_iter().filter(|name| at.names.insert(name.clone())).collect();
        if !added.is_empty() {
            open.push((path, added));
        }
    };
    #[expect(clippy::iter_over_hash_type, reason = "the result is a set")]
    for (path, names) in published {
        add(&mut open, (*path).to_owned(), names.iter().cloned().collect(), false);
    }
    while let Some((path, added)) = open.pop() {
        let mut rows = re_exports.query([&path])?;
        while let Some(row) = rows.next()? {
            let (barrel, name): (String, String) = (row.get(0)?, row.get(1)?);
            let imported: Option<String> = row.get(2)?;
            if name == "*" {
                let others = added.iter().filter(|name| *name != "default").cloned().collect();
                add(&mut open, barrel, others, true);
            } else if imported.is_none_or(|imported| added.contains(&imported)) {
                add(&mut open, barrel, vec![name], false);
            }
        }
    }
    Ok(reached)
}

fn importers_of_names(
    db: &Connection,
    published: &FxHashMap<&str, &Paths>,
    with_namespaces: bool,
) -> rusqlite::Result<Paths> {
    let mut importers = db.prepare_cached(
        "SELECT DISTINCT i.file_path
         FROM imports i LEFT JOIN import_specifiers s ON s.import_id = i.id
         WHERE i.resolved_path = ?1 AND (
           ?3 AND s.imported_name = '*'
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
    for (path, at) in follow(db, published)? {
        if at.names.is_empty() {
            continue;
        }
        let mut rows = importers.query(params![path, json(&at.names), with_namespaces])?;
        while let Some(row) = rows.next()? {
            files.insert(row.get(0)?);
        }
    }
    Ok(files)
}

/// Files that take one of the names from this one, or may come to it as a member
/// of something else. Behind a barrel it can have another name.
fn files_that_take(
    db: &Connection,
    barrels: &mut Option<Barrels>,
    path: &str,
    names: &Paths,
) -> rusqlite::Result<Paths> {
    if names.is_empty() {
        return Ok(Paths::default());
    }
    let published = FxHashMap::from_iter([(path, names)]);
    let mut files = importers_of_names(db, &published, false)?;
    let everywhere: Paths = follow(db, &published)?.into_values().flat_map(|at| at.names).collect();
    files.extend(files_asking_for(db, barrels, path, &everywhere)?);
    Ok(files)
}

/// Files that use a member with one of the names, and that can reach the module
/// or a barrel of it without naming what they take.
fn files_asking_for(
    db: &Connection,
    barrels: &mut Option<Barrels>,
    path: &str,
    names: &Paths,
) -> rusqlite::Result<Paths> {
    let barrels = match barrels {
        Some(barrels) => barrels,
        None => barrels.insert(Barrels::load(db)?),
    };
    let modules = barrels.with(std::iter::once(path.to_owned()).collect());
    ask(
        db,
        r#"WITH modules(path) AS (SELECT value FROM json_each(?1)),
           wanted(name) AS (SELECT value FROM json_each(?2)),
           takes_all(file_path) AS (
             SELECT i.file_path FROM modules CROSS JOIN imports i ON i.resolved_path = path
             CROSS JOIN import_specifiers s ON s.import_id = i.id AND s.imported_name = '*'
             UNION
             SELECT d.file_path FROM modules CROSS JOIN dynamic_imports d ON d.resolved_path = path
           ),
           linked(file_path) AS (
             SELECT i.file_path FROM modules CROSS JOIN imports i ON i.resolved_path = path
             UNION
             SELECT c.file_path FROM modules CROSS JOIN call_sources c ON c.source_path = path
             UNION
             SELECT file_path FROM takes_all
           )
           SELECT file_path FROM linked WHERE EXISTS (
             SELECT 1 FROM wanted CROSS JOIN "references" r
               ON r.name = wanted.name AND r.file_path = linked.file_path
           )
           UNION
           SELECT file_path FROM takes_all WHERE EXISTS (
             SELECT 1 FROM wanted CROSS JOIN symbols s
               ON s.file_path = takes_all.file_path
               AND instr(s.value_type, '".' || wanted.name || '"')
           )"#,
        &[json(&modules), json(names)],
    )
}

/// Whether two files may publish one of the names through the same `export *`.
/// Then it leads nowhere, for everybody.
fn can_hide_names(db: &Connection, path: &str, names: &Paths) -> rusqlite::Result<bool> {
    if names.is_empty() {
        return Ok(false);
    }
    let reached = follow(db, &FxHashMap::from_iter([(path, names)]))?;
    let mut starred: Paths = reached.values().flat_map(|at| at.starred.iter().cloned()).collect();
    let has_star = db
        .prepare_cached("SELECT 1 FROM exports WHERE file_path = ? AND name = '*' LIMIT 1")?
        .exists([path])?;
    if has_star {
        starred.extend(names.iter().cloned());
    }
    if starred.is_empty() {
        return Ok(false);
    }
    let reached: Paths = reached.into_keys().collect();
    db.prepare_cached(
        "SELECT 1 FROM json_each(?) wanted
         CROSS JOIN exports other ON other.name = wanted.value
         WHERE other.file_path NOT IN (SELECT value FROM json_each(?))
         LIMIT 1",
    )?
    .exists(params![json(&starred), json(&reached)])
}
