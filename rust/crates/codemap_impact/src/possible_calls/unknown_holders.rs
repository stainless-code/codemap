//! Who else may hold a function, or the object with it, where codemap can't
//! follow it.

use std::sync::LazyLock;

use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::FxHashSet;
use serde::Serialize;

use super::importables::Importable;
use super::{StepUse, WalkStep};
use crate::module_objects::{ModuleObjectSearch, read_members};
use crate::place::Place;
use crate::sql::{NOT_IMPORT_OR_EXPORT, json, rows};

/// Without members of classes, and without `exports.save = …`, whose imports are
/// known. An object in a function has the function as its parent.
const PLACES_OF_FUNCTIONS: &str = r#"
  SELECT id.key, s.file_path, s.name_line
  FROM json_each(?) id CROSS JOIN symbols s ON s.id = id.value
  WHERE s.class_scope_id IS NULL
    AND s.file_path NOT IN (SELECT path FROM other_language_files)
    AND (COALESCE(s.parent_name, '') = '' OR s.kind = 'method' AND s.object_path IS NULL)
    AND NOT EXISTS (
    SELECT 1 FROM "references" e
    WHERE e.file_path = s.file_path AND e.line_start = s.name_line
      AND e.column_end + 1 = s.name_column_start AND e.name = 'exports')"#;

/// `register({ save() {} })`, `return { save() {} }` and `app.save = () => {}`:
/// functions of the target in an object that has no name to look for.
pub(super) fn find_in_unnamed_objects(
    db: &Connection,
    steps: &[WalkStep],
    in_named_objects: &FxHashSet<i64>,
) -> rusqlite::Result<Vec<StepUse>> {
    let mut asked = Vec::new();
    for (index, step) in steps.iter().enumerate() {
        if step.is_target && step.holder.is_some() {
            let ids = step.ids.iter().filter(|id| !in_named_objects.contains(id));
            asked.extend(ids.map(|id| (index, *id)));
        }
    }
    if asked.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<_> = asked.iter().map(|(_, id)| id).collect();
    rows(db, PLACES_OF_FUNCTIONS, [json(&ids)], |row| {
        Ok(StepUse { step: asked[row.get::<_, usize>(0)?].0, place: Place::read(row, 1)? })
    })
}

const TAKEN_FROM_UNKNOWN_FILES: &str = include_str!("taken_from_unknown_files.sql");

/// `const { save } = await import(path)`, where one of these files has a `save`.
pub(super) fn find_taken_from_unknown_files(
    db: &Connection,
    importables: &[Importable],
    module_objects: &ModuleObjectSearch,
) -> rusqlite::Result<Vec<StepUse>> {
    let mut taken: IndexMap<String, Vec<Place>> = IndexMap::new();
    let found: Vec<(String, Place)> =
        rows(db, TAKEN_FROM_UNKNOWN_FILES, [], |row| Ok((row.get(0)?, Place::read(row, 1)?)))?;
    for (name, place) in found {
        taken.entry(name).or_default().push(place);
    }
    let targets: Vec<_> = importables.iter().filter(|one| one.is_target).collect();
    if taken.is_empty() || targets.is_empty() {
        return Ok(Vec::new());
    }
    let ids: Vec<_> = targets.iter().map(|one| one.symbol_id).collect();
    let mut uses = Vec::new();
    for (symbol_id, module, name) in module_objects.names_in_modules(&ids)? {
        let Some(places) = taken.get(&name) else { continue };
        // So many files have a default export that only those nearby count.
        let package = if name == "default" { package_of(db, &module)? } else { String::new() };
        let places = places.iter().filter(|place| place.file_path.starts_with(&package));
        for step in targets.iter().filter(|one| one.symbol_id == symbol_id).map(|one| one.step) {
            uses.extend(places.clone().map(|place| StepUse { step, place: place.clone() }));
        }
    }
    Ok(uses)
}

/// The folder with the nearest manifest, with a `/` at its end.
fn package_of(db: &Connection, file: &str) -> rusqlite::Result<String> {
    let folders: Vec<_> = file.rmatch_indices('/').map(|(slash, _)| &file[..=slash]).collect();
    let nearest = "SELECT folder.value FROM json_each(?) folder
         CROSS JOIN files f
           ON f.path IN (folder.value || 'package.json', folder.value || 'deno.json',
             folder.value || 'deno.jsonc')
         ORDER BY folder.key LIMIT 1";
    let found: Vec<String> = rows(db, nearest, [json(&folders)], |row| row.get(0))?;
    Ok(found.into_iter().next().unwrap_or_default())
}

static OBJECTS_BY_REFERENCE: LazyLock<String> = LazyLock::new(|| {
    format!(include_str!("objects_by_reference.sql"), not_import_or_export = NOT_IMPORT_OR_EXPORT)
});

const PATHS_IN_OBJECTS: &str = "
  SELECT id.value, s.object_path FROM json_each(?) id CROSS JOIN symbols s ON s.id = id.value";

const HANDED_ON: &str = include_str!("handed_on.sql");

#[derive(Serialize)]
pub(super) struct UseOfObject {
    pub(super) symbol_id: i64,
    pub(super) id: i64,
}

/// A name in the code that stands for a part of an object.
struct Part {
    reference_id: i64,
    written: String,
    steps: Vec<usize>,
}

/// `register(api.files)`: a part of the object with the function in it.
pub(super) fn find_parts_passed_on(
    db: &Connection,
    steps: &[WalkStep],
    steps_of_object: &IndexMap<i64, Vec<usize>>,
    through_modules: &[UseOfObject],
) -> rusqlite::Result<Vec<StepUse>> {
    let ids: Vec<_> =
        steps_of_object.values().flatten().flat_map(|step| &steps[*step].ids).collect();
    let paths: Vec<(i64, Option<String>)> =
        rows(db, PATHS_IN_OBJECTS, [json(&ids)], |row| Ok((row.get(0)?, row.get(1)?)))?;
    // What stands between the object and the function: `files` in `api.files.save`.
    let mut inner: IndexMap<usize, Vec<String>> = IndexMap::new();
    for (id, path) in paths {
        let names: Vec<_> = path.iter().flat_map(|path| path.split('.')).collect();
        if let [_, between @ .., _] = &names[..]
            && !between.is_empty()
        {
            let holding = steps.iter().position(|step| step.ids.contains(&id));
            inner.extend(
                holding.map(|step| (step, between.iter().map(|it| (*it).to_owned()).collect())),
            );
        }
    }
    if inner.is_empty() {
        return Ok(Vec::new());
    }
    let objects: Vec<_> = steps_of_object.keys().collect();
    let of_object: Vec<(i64, i64, String)> =
        rows(db, &OBJECTS_BY_REFERENCE, [json(&objects), json(through_modules)], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })?;
    let mut parts: Vec<Part> = Vec::new();
    for (object, reference_id, written) in of_object {
        let steps = steps_of_object[&object].iter().copied();
        let steps = steps.filter(|step| inner.contains_key(step)).collect();
        parts.push(Part { reference_id, written, steps });
    }
    let mut ends: IndexSet<(i64, usize)> = IndexSet::new();
    for depth in 0.. {
        parts.retain(|part| !part.steps.is_empty());
        if parts.is_empty() {
            break;
        }
        let members =
            read_members(db, parts.iter().map(|part| (part.reference_id, &*part.written)))?;
        let mut next = Vec::new();
        for Part { reference_id, written, steps } in parts {
            let Some(member) = members.get(&reference_id) else {
                // Without any name behind it, it is the whole object.
                ends.extend(steps.iter().filter(|_| depth > 0).map(|step| (reference_id, *step)));
                continue;
            };
            let holds = |step: &usize| inner[step].get(depth) == Some(&member.name);
            next.push(Part {
                reference_id: member.id,
                written: format!("{written}.{}", member.name),
                steps: steps.into_iter().filter(holds).collect(),
            });
        }
        parts = next;
    }
    let ids: Vec<_> = ends.iter().map(|(id, _)| id).collect();
    rows(db, HANDED_ON, [json(&ids)], |row| {
        Ok(StepUse { step: ends[row.get::<_, usize>(0)?].1, place: Place::read(row, 1)? })
    })
}

static DEFAULTS_PASSED_ON: LazyLock<String> = LazyLock::new(|| {
    format!(include_str!("defaults_passed_on.sql"), not_import_or_export = NOT_IMPORT_OR_EXPORT)
});

/// `import api from "./api"; register(api)`, where the file has
/// `export default { save() {} }` or `module.exports = { save() {} }`.
pub(super) fn find_defaults_passed_on(
    db: &Connection,
    in_unnamed_objects: &[StepUse],
) -> rusqlite::Result<Vec<StepUse>> {
    if in_unnamed_objects.is_empty() {
        return Ok(Vec::new());
    }
    let places: Vec<_> = in_unnamed_objects.iter().map(|one| &one.place).collect();
    rows(db, &DEFAULTS_PASSED_ON, [json(&places)], |row| {
        let step = in_unnamed_objects[row.get::<_, usize>(0)?].step;
        Ok(StepUse { step, place: Place::read(row, 1)? })
    })
}
