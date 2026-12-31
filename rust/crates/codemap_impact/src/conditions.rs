//! A `package.json` can give one name several files: `browser` and `default`, or
//! `import` and `require`. The index follows one of them, and what an import
//! takes is used in the others as well.

use codemap_modules::paths::{folder_of, join};
use codemap_project::paths::is_below;
use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use crate::affected::KnownFiles;
use crate::lost_imports::AskedFor;
use crate::place::Place;
use crate::sql::{json, rows};

/// A name for several files.
pub(crate) struct Choice {
    /// Only files below it can use a name with `#`.
    pub(crate) folder: String,
    pub(crate) name: String,
    /// With the condition of each.
    pub(crate) targets: IndexMap<String, String>,
}

/// An import that leads to `path` under one condition, and to another file in the
/// index.
#[derive(Clone, Debug)]
pub(crate) struct ConditionalImport {
    pub(crate) path: String,
    /// What it takes, or `*` for all.
    pub(crate) name: String,
    pub(crate) condition: String,
    pub(crate) place: Place,
}

/// `?1` holds the names, each with the last text that can be it.
const IMPORTS: &str = "
    WITH wanted(start, stop) AS (SELECT value ->> 0, value ->> 1 FROM json_each(?1))
    SELECT i.source, i.file_path, i.line_number, i.resolved_path, ifnull(s.imported_name, '*')
    FROM wanted w
    CROSS JOIN imports i ON i.source BETWEEN w.start AND w.stop
    LEFT JOIN import_specifiers s ON s.import_id = i.id
    UNION
    SELECT e.re_export_source, e.file_path, e.line_start, e.re_export_resolved_path,
      ifnull(e.re_export_imported_name, '*')
    FROM exports e CROSS JOIN wanted w ON e.re_export_source BETWEEN w.start AND w.stop
    WHERE e.is_re_export = 1
    UNION
    SELECT d.source_text, d.file_path, d.line_start, d.resolved_path, '*'
    FROM dynamic_imports d CROSS JOIN wanted w ON d.source_text BETWEEN w.start AND w.stop
    WHERE d.source_kind IN ('literal', 'type')
    ORDER BY 2, 3, 5";

/// Everything that is used under another condition, sorted, with the first place
/// for each name.
pub fn uses_under_conditions(db: &Connection) -> rusqlite::Result<Vec<AskedFor>> {
    let paths: Vec<String> = rows(db, "SELECT path FROM files", [], |row| row.get(0))?;
    let imports = imports_of(db, &choices(db, |_| true)?, &KnownFiles::new(&paths))?;
    let mut found = IndexMap::new();
    let mut looked_at = FxHashSet::default();
    for ConditionalImport { path, name, place, .. } in imports {
        // Many files import the same.
        if !looked_at.insert((path.clone(), name.clone())) {
            continue;
        }
        let seen_at = place.to_string();
        for one in exports_behind(db, &path, &name)? {
            found.entry(one).or_insert_with(|| seen_at.clone());
        }
        found.entry((path, "*".to_owned())).or_insert(seen_at);
    }
    found.sort_unstable_keys();
    let asked_for = |((path, name), seen_at)| AskedFor { path, name, seen_at };
    Ok(found.into_iter().map(asked_for).collect())
}

/// The imports that lead to one of these files under a condition.
pub(crate) fn conditional_imports_of(
    db: &Connection,
    files: &[String],
) -> rusqlite::Result<Vec<ConditionalImport>> {
    // A `package.json` names no file outside of its folder.
    let mut folders: IndexSet<&str> = IndexSet::new();
    for file in files {
        let mut folder = folder_of(file);
        while folders.insert(folder) && folder != "." {
            folder = folder_of(folder);
        }
    }
    let is_above = |manifest: &str| folders.contains(folder_of(manifest));
    imports_of(db, &choices(db, is_above)?, &KnownFiles::new(files))
}

fn imports_of(
    db: &Connection,
    choices: &[Choice],
    known: &KnownFiles,
) -> rusqlite::Result<Vec<ConditionalImport>> {
    let can_mean_file = |choice: &&Choice| {
        choice.name.contains('*') || choice.targets.keys().any(|path| known.spelled(path).is_some())
    };
    let choices: Vec<&Choice> = choices.iter().filter(can_mean_file).collect();
    let mut found = Vec::new();
    if choices.is_empty() {
        return Ok(found);
    }
    let names: Vec<_> = choices.iter().map(|choice| choice.range()).collect();
    let mut imports = db.prepare_cached(IMPORTS)?;
    let mut imports = imports.query([json(&names)])?;
    while let Some(row) = imports.next()? {
        let source = row.get_ref(0)?.as_str()?;
        let place = Place::read(row, 1)?;
        let target = row.get_ref(3)?.as_str_or_null()?;
        for choice in &choices {
            let is_open = choice.is_open_to(source, &place.file_path);
            let Some(star) = choice.star_of(source).filter(|_| is_open) else { continue };
            for (path, condition) in &choice.targets {
                let path = known.spelled(&path.replace('*', star));
                let Some(path) =
                    path.filter(|path| Some(&**path) != target && *path != place.file_path)
                else {
                    continue;
                };
                found.push(ConditionalImport {
                    path,
                    name: row.get(4)?,
                    condition: condition.clone(),
                    place: place.clone(),
                });
            }
        }
    }
    Ok(found)
}

/// What stands behind a name of a file, or behind all of them: the exports, and
/// those of other files that they pass on.
fn exports_behind(
    db: &Connection,
    path: &str,
    name: &str,
) -> rusqlite::Result<Vec<(String, String)>> {
    const EXPORTS: &str = "
        SELECT file_path, name FROM exports
        WHERE file_path = ?1 AND name <> '*' AND ?2 IN (name, '*')
        UNION
        SELECT to_file, to_name FROM re_export_chains
        WHERE from_file = ?1 AND ?2 IN (from_name, '*')";
    rows(db, EXPORTS, [path, name], |row| Ok((row.get(0)?, row.get(1)?)))
}

impl Choice {
    /// The first and the last text that can be this name.
    pub(crate) fn range(&self) -> (&str, String) {
        match self.name.split_once('*') {
            Some((start, _)) => (start, format!("{start}\u{10ffff}")),
            None => (&self.name, self.name.clone()),
        }
    }

    /// What the `*` of the name stands for, if the import means this name.
    pub(crate) fn star_of<'a>(&self, source: &'a str) -> Option<&'a str> {
        match self.name.split_once('*') {
            None => (self.name == source).then_some(""),
            Some((start, end)) => source.strip_prefix(start)?.strip_suffix(end),
        }
    }

    /// Whether `importer` can mean this name by the text of its import.
    pub(crate) fn is_open_to(&self, source: &str, importer: &str) -> bool {
        !source.starts_with('#') || is_below(&self.folder, importer)
    }
}

/// The names that stand for more than one file, in each `package.json` that
/// `is_wanted`.
pub(crate) fn choices(
    db: &Connection,
    is_wanted: impl Fn(&str) -> bool,
) -> rusqlite::Result<Vec<Choice>> {
    let mut found = db.prepare_cached(
        "SELECT file_path, name, target, condition FROM file_loads
         WHERE kind = 'condition' ORDER BY id",
    )?;
    let mut found = found.query([])?;
    let mut named: IndexMap<(String, String), IndexMap<String, String>> = IndexMap::new();
    while let Some(row) = found.next()? {
        let manifest = row.get_ref(0)?.as_str()?;
        if is_wanted(manifest) {
            let target = join(folder_of(manifest), row.get_ref(2)?.as_str()?);
            let name = (manifest.to_owned(), row.get(1)?);
            named.entry(name).or_default().insert(target, row.get(3)?);
        }
    }
    let choice = |((manifest, name), targets): ((String, String), _)| {
        let folder = folder_of(&manifest);
        let folder = if folder == "." { "" } else { folder };
        Choice { folder: folder.to_owned(), name, targets }
    };
    Ok(named.into_iter().map(choice).collect())
}
