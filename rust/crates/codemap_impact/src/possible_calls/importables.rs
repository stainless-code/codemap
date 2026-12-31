//! What the functions of an answer can be imported as.

use std::collections::BTreeSet;
use std::sync::LazyLock;

use codemap_modules::followed_files;
use indexmap::{IndexMap, IndexSet};
use rusqlite::{Connection, params};
use rustc_hash::FxHashMap;
use serde::Serialize;

use super::{StepUse, WalkStep};
use crate::aliases::{UnfollowedImports, is_named_like_file};
use crate::conditions::conditional_imports_of;
use crate::place::Place;
use crate::sql::{OFFERS, has_rows, json, rows};

/// A symbol whose import gives access to a step: the function itself, its
/// class, or an object that holds it.
#[derive(Clone, Copy, Debug, Serialize)]
pub(crate) struct Importable {
    pub(crate) step: usize,
    pub(crate) symbol_id: i64,
    #[serde(skip)]
    pub(crate) is_target: bool,
}

#[derive(Serialize)]
struct Holder<'a> {
    step: usize,
    #[serde(rename = "holder")]
    name: &'a str,
    file_path: &'a str,
    is_target: bool,
}

/// The class, and with the target also `export const api = new Api()`.
const HOLDERS: &str = include_str!("holders.sql");

pub(super) fn find_importables(
    db: &Connection,
    steps: &[WalkStep],
    objects: &IndexMap<i64, Vec<usize>>,
) -> rusqlite::Result<Vec<Importable>> {
    let mut found = Vec::new();
    let mut holders = Vec::new();
    for (step, WalkStep { holder, file_path, is_target, ids, .. }) in steps.iter().enumerate() {
        match holder.as_deref() {
            None => found.extend(ids.iter().map(|id| (step, *id))),
            // A function in an object.
            Some("") => {}
            Some(holder) => {
                holders.push(Holder { step, name: holder, file_path, is_target: *is_target });
            }
        }
    }
    if !holders.is_empty() {
        found.extend(rows(db, HOLDERS, [json(&holders)], |row| Ok((row.get(0)?, row.get(1)?)))?);
    }
    for (symbol_id, inside) in objects {
        found.extend(inside.iter().map(|step| (*step, *symbol_id)));
    }
    let importable =
        |(step, symbol_id)| Importable { step, symbol_id, is_target: steps[step].is_target };
    Ok(found.into_iter().map(importable).collect())
}

const WANTED: &str = "wanted(step, symbol_id, name, file_path) AS MATERIALIZED (
    SELECT row.value ->> 'step', s.id, s.name, s.file_path
    FROM json_each(?) row CROSS JOIN symbols s ON s.id = row.value ->> 'symbol_id'
  )";

static IMPORTED_IN_COMPONENTS: LazyLock<String> =
    LazyLock::new(|| format!(include_str!("imported_in_components.sql"), wanted = WANTED));

/// Imports in the files of which only the imports are read, such as `.vue`.
pub(crate) fn find_imports_in_components(
    db: &Connection,
    importables: &[Importable],
) -> rusqlite::Result<Vec<StepUse>> {
    rows(db, &IMPORTED_IN_COMPONENTS, [json(importables)], |row| {
        Ok(StepUse { step: row.get(0)?, place: Place::read(row, 1)? })
    })
}

static IMPORTS_TO_NO_FILE: LazyLock<String> =
    LazyLock::new(|| format!(include_str!("imports_to_no_file.sql"), wanted = WANTED));

/// Imports of the target's name that lead nowhere, but may mean its file.
/// Those of a type can't lead to a call.
pub(crate) fn find_imports_to_no_file(
    db: &Connection,
    importables: &[Importable],
    with_types: bool,
) -> rusqlite::Result<Vec<StepUse>> {
    let targets: Vec<_> = importables.iter().filter(|one| one.is_target).collect();
    let mut unfollowed = UnfollowedImports::new(db);
    let mut found = Vec::new();
    let mut statement = db.prepare_cached(&IMPORTS_TO_NO_FILE)?;
    let mut rows = statement.query(params![json(&targets), with_types])?;
    while let Some(row) = rows.next()? {
        let name = row.get_ref(1)?.as_str()?;
        let source = row.get_ref(4)?.as_str()?;
        if unfollowed.has(source)?
            && (name != "default" || is_named_like_file(source, row.get_ref(5)?.as_str()?))
        {
            found.push(StepUse { step: row.get(0)?, place: Place::read(row, 2)? });
        }
    }
    Ok(found)
}

static OFFERED: LazyLock<String> =
    LazyLock::new(|| format!("{OFFERS} SELECT id, name, file_path FROM offers"));

/// Imports that lead to the target only under a condition of a `package.json`,
/// each with that condition.
pub(super) fn find_conditional_imports(
    db: &Connection,
    importables: &[Importable],
) -> rusqlite::Result<Vec<(String, StepUse)>> {
    let targets: FxHashMap<i64, usize> = importables
        .iter()
        .filter(|one| one.is_target)
        .map(|one| (one.symbol_id, one.step))
        .collect();
    let ids: Vec<i64> = targets.keys().copied().collect();
    let offered: Vec<(i64, String, String)> =
        rows(db, &OFFERED, [json(&ids)], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
    let files: IndexSet<String> = offered.iter().map(|(.., file)| file.clone()).collect();
    let files: Vec<String> = files.into_iter().collect();
    let mut found = Vec::new();
    for import in conditional_imports_of(db, &files)? {
        let is_taken = |name: &str, file: &str| {
            file == import.path && (import.name == "*" || import.name == name)
        };
        let taken = offered.iter().find(|(_, name, file)| is_taken(name, file));
        found.extend(taken.map(|(id, ..)| {
            (import.condition.clone(), StepUse { step: targets[id], place: import.place.clone() })
        }));
    }
    Ok(found)
}

/// <https://nuxt.com/docs/guide/concepts/auto-imports> and
/// <https://github.com/unplugin/unplugin-auto-import>
const IMPORTED_BY_PLUGIN: &str = "
  SELECT 1
  FROM json_each(?) folder
  CROSS JOIN declared_packages d
    ON d.declared_in = folder.value || 'package.json' AND d.package = 'unplugin-auto-import'";
const IMPORTED_BY_NUXT: &str = r#"
  SELECT 1
  FROM json_each(?) folder
  CROSS JOIN json_each('["ts","js","mts","mjs","cts","cjs"]') ending
  CROSS JOIN files f ON f.path = folder.value || 'nuxt.config.' || ending.value"#;

/// Whether a tool adds the imports, so that none has to be in the code.
pub(super) fn may_be_imported_by_itself(
    db: &Connection,
    importables: &[Importable],
) -> rusqlite::Result<bool> {
    let ids: Vec<_> =
        importables.iter().filter(|one| one.is_target).map(|one| one.symbol_id).collect();
    let files: Vec<String> = rows(
        db,
        "SELECT DISTINCT s.file_path FROM json_each(?) id
         CROSS JOIN symbols s ON s.id = id.value AND s.is_exported = 1",
        [json(&ids)],
        |row| row.get(0),
    )?;
    let folders: BTreeSet<_> = files.iter().flat_map(|file| folders_above(file)).collect();
    if has_rows(db, IMPORTED_BY_PLUGIN, [json(&folders)])? {
        return Ok(true);
    }
    if !has_rows(db, IMPORTED_BY_NUXT, [json(&folders)])? {
        return Ok(false);
    }
    let followed = followed_files(db)?;
    let others = files.iter().filter(|file| !followed.contains(*file));
    let folders: BTreeSet<_> = others.flat_map(|file| folders_above(file)).collect();
    has_rows(db, IMPORTED_BY_NUXT, [json(&folders)])
}

/// `a/b/`, `a/` and nothing for `a/b/c.ts`: what a path in them starts with.
fn folders_above(path: &str) -> impl Iterator<Item = &str> {
    let slashes = path.rmatch_indices('/').map(|(slash, _)| &path[..=slash]);
    slashes.chain(std::iter::once(""))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_folder_above_a_file_counts() {
        assert_eq!(folders_above("a/b/c.ts").collect::<Vec<_>>(), ["a/b/", "a/", ""]);
    }
}
