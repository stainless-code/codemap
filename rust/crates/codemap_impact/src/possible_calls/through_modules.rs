use std::sync::LazyLock;

use indexmap::IndexMap;
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use super::unknown_holders::{UseOfObject, find_parts_passed_on};
use super::{StepCall, StepUse, UseWithoutCall, WalkStep};
use crate::module_objects::{ModuleObjectSearch, NamedUse};
use crate::place::Place;
use crate::sql::{NOT_IMPORT_OR_EXPORT, json, rows};

/// Uses of the steps through the object of their file.
#[derive(Default)]
pub(super) struct UsesThroughModules {
    pub(super) uses: Vec<UseWithoutCall>,
    pub(super) unclear: Vec<StepUse>,
    /// Calls that don't lead to the step by themselves.
    pub(super) open_calls: Vec<StepCall>,
    pub(super) references: Vec<i64>,
}

const CALLED_REFERENCES: &str = r#"
  SELECT r.id, c.id AS call_id, c.callee_symbol_id
  FROM json_each(?) wanted
  CROSS JOIN "references" r ON r.id = wanted.value
  CROSS JOIN calls c ON c.file_path = r.file_path AND c.line_start = r.line_start
    AND c.column_start = r.column_start"#;

const LINES_OF_CALLS: &str = "
  SELECT DISTINCT c.callee_symbol_id AS symbol_id, c.file_path, c.line_start
  FROM json_each(?) wanted CROSS JOIN calls c ON c.callee_symbol_id = wanted.value";

pub(super) fn find_uses<'a>(
    db: &Connection,
    module_objects: &ModuleObjectSearch,
    steps: &[WalkStep],
    is_asked: impl Fn(&WalkStep) -> bool,
    objects: &IndexMap<i64, Vec<usize>>,
    known_uses: impl Iterator<Item = (usize, &'a Place)>,
) -> rusqlite::Result<UsesThroughModules> {
    let mut step_of: IndexMap<i64, usize> = IndexMap::new();
    for (index, step) in steps.iter().enumerate() {
        if step.holder.is_none() && is_asked(step) {
            step_of.extend(step.ids.iter().map(|id| (*id, index)));
        }
    }
    let symbol_ids: Vec<_> = step_of.keys().copied().collect();
    let wanted: Vec<_> = symbol_ids.iter().chain(objects.keys()).copied().collect();
    let all = module_objects.find(&wanted)?;
    let mut unclear = Vec::new();
    for found in all.unclear {
        if let Some(step) = step_of.get(&found.symbol_id) {
            unclear.push(StepUse { step: *step, place: found.place });
        }
    }
    unclear.extend(find_objects_passed_on(db, steps, objects, &all.uses)?);
    let uses: Vec<_> = all
        .uses
        .into_iter()
        .filter_map(|found| Some((*step_of.get(&found.symbol_id)?, found)))
        .collect();
    if uses.is_empty() && unclear.is_empty() {
        return Ok(UsesThroughModules::default());
    }

    let references: Vec<_> = uses.iter().filter_map(|(_, found)| found.reference_id).collect();
    let calls = rows(db, CALLED_REFERENCES, [json(&references)], |row| {
        Ok((row.get(0)?, (row.get(1)?, row.get(2)?)))
    })?;
    let call_at: FxHashMap<i64, (i64, Option<i64>)> = calls.into_iter().collect();
    let lines_of_calls: Vec<(usize, Place)> =
        rows(db, LINES_OF_CALLS, [json(&symbol_ids)], |row| {
            let id: i64 = row.get(0)?;
            Ok((step_of[&id], Place::read(row, 1)?))
        })?;
    let lines_of_calls: FxHashSet<_> = lines_of_calls.into_iter().collect();

    let mut found = UsesThroughModules { references, ..UsesThroughModules::default() };
    for (step, NamedUse { symbol_id, place, column_start, name, reference_id, .. }) in
        uses.iter().filter(|(_, found)| !found.is_closing_tag).cloned()
    {
        let is_call = match reference_id {
            Some(id) => call_at.contains_key(&id),
            None => lines_of_calls.contains(&(step, place.clone())),
        };
        if !is_call {
            found.uses.push(UseWithoutCall { step, symbol_id, place, column_start, name });
        }
    }
    let seen = {
        let mut seen = lines_of_calls;
        seen.extend(known_uses.map(|(step, place)| (step, place.clone())));
        seen.extend(found.uses.iter().map(|found| (found.step, found.place.clone())));
        seen
    };
    unclear.retain(|open| !seen.contains(&(open.step, open.place.clone())));
    found.unclear = unclear;
    for (step, NamedUse { symbol_id, reference_id, .. }) in &uses {
        let call = reference_id.and_then(|id| call_at.get(&id));
        if let Some((call_id, callee)) = call
            && *callee != Some(*symbol_id)
        {
            found.open_calls.push(StepCall { step: *step, call_id: *call_id });
        }
    }
    Ok(found)
}

static OBJECTS_PASSED_ON: LazyLock<String> = LazyLock::new(|| {
    format!(include_str!("objects_passed_on.sql"), not_import_or_export = NOT_IMPORT_OR_EXPORT)
});

/// `register(api)`: whoever gets the object can call the function in it.
fn find_objects_passed_on(
    db: &Connection,
    steps: &[WalkStep],
    steps_of_object: &IndexMap<i64, Vec<usize>>,
    through_modules: &[NamedUse],
) -> rusqlite::Result<Vec<StepUse>> {
    if steps_of_object.is_empty() {
        return Ok(Vec::new());
    }
    let objects: Vec<_> = steps_of_object.keys().collect();
    let of_objects =
        through_modules.iter().filter(|found| steps_of_object.contains_key(&found.symbol_id));
    let uses: Vec<_> = of_objects
        .filter_map(|found| {
            Some(UseOfObject { symbol_id: found.symbol_id, id: found.reference_id? })
        })
        .collect();
    let places: Vec<(i64, Place)> =
        rows(db, &OBJECTS_PASSED_ON, [json(&objects), json(&uses)], |row| {
            Ok((row.get(0)?, Place::read(row, 1)?))
        })?;
    let mut found = Vec::new();
    for (object, place) in places {
        let steps = steps_of_object[&object].iter();
        found.extend(steps.map(|step| StepUse { step: *step, place: place.clone() }));
    }
    found.extend(find_parts_passed_on(db, steps, steps_of_object, &uses)?);
    Ok(found)
}
