//! `const api = { save() {} }` and `api.save()`: calls that certainly run the
//! function, because nobody can put another one in its place.

use std::iter;

use indexmap::IndexMap;
use rusqlite::Connection;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::module_objects::{ModuleObjectSearch, read_members};
use crate::possible_calls::{Importable, find_imports_in_components, find_imports_to_no_file};
use crate::sql::{json, rows};

/// The function in an object that a call runs.
#[derive(Clone, Copy, Debug)]
pub(crate) struct ObjectFunctionCall {
    pub(crate) call_id: i64,
    pub(crate) function_id: i64,
}

struct ObjectFunction {
    id: i64,
    object_id: i64,
    is_exported: bool,
    /// `["users", "save"]` for `api.users.save`.
    path: Vec<String>,
}

/// A place in the code with the object, or with an object in it.
struct ObjectUse<'a> {
    reference_id: i64,
    written: String,
    taken_members: Option<String>,
    functions: Vec<&'a ObjectFunction>,
}

const FUNCTIONS: &str = include_str!("functions.sql");
const USES: &str = include_str!("uses.sql");

pub(crate) fn find_certain_calls(
    db: &Connection,
    function_ids: &[i64],
    module_objects: &ModuleObjectSearch,
) -> rusqlite::Result<Vec<ObjectFunctionCall>> {
    let functions = read_functions(db, function_ids)?;
    if functions.is_empty() {
        return Ok(Vec::new());
    }
    let exported: Vec<_> =
        functions.iter().filter(|one| one.is_exported).map(|one| one.object_id).collect();
    let through_modules = module_objects.find(&exported)?;
    // Whoever gets the object could change it.
    let mut handed_on: FxHashSet<i64> =
        through_modules.unclear.iter().map(|found| found.symbol_id).collect();
    let without_reference =
        through_modules.uses.iter().filter(|found| found.reference_id.is_none());
    handed_on.extend(without_reference.map(|found| found.symbol_id));

    let mut functions_of: IndexMap<i64, Vec<&ObjectFunction>> = IndexMap::new();
    for function in &functions {
        if !handed_on.contains(&function.object_id) {
            functions_of.entry(function.object_id).or_default().push(function);
        }
    }
    let objects: Vec<_> = functions_of.keys().collect();
    let mut uses = Vec::new();
    let mut add = |object_id, reference_id, written, taken_members| {
        if let Some(functions) = functions_of.get(&object_id) {
            let functions = functions.clone();
            uses.push(ObjectUse { reference_id, written, taken_members, functions });
        }
    };
    let direct = rows(db, USES, [json(&objects)], |row| {
        Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
    })?;
    for (object_id, reference_id, written, taken_members) in direct {
        add(object_id, reference_id, written, taken_members);
    }
    for found in through_modules.uses {
        if let Some(reference_id) = found.reference_id {
            add(found.symbol_id, reference_id, found.written, None);
        }
    }

    let (mut calls, replaceable) = follow_members(db, uses)?;
    calls.retain(|call| !replaceable.contains(&call.function_id));
    let unread = find_unread_imports(db, &functions, &calls)?;
    calls.retain(|call| !unread.contains(&call.function_id));
    Ok(calls)
}

fn read_functions(db: &Connection, ids: &[i64]) -> rusqlite::Result<Vec<ObjectFunction>> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    rows(db, FUNCTIONS, [json(ids)], |row| {
        let path = row.get_ref(1)?.as_str()?;
        Ok(ObjectFunction {
            id: row.get(0)?,
            object_id: row.get(2)?,
            is_exported: row.get(3)?,
            path: path.split('.').skip(1).map(str::to_owned).collect(),
        })
    })
}

/// Functions whose object is imported where codemap reads no calls.
fn find_unread_imports(
    db: &Connection,
    functions: &[ObjectFunction],
    calls: &[ObjectFunctionCall],
) -> rusqlite::Result<FxHashSet<i64>> {
    let called: FxHashSet<_> = calls.iter().map(|call| call.function_id).collect();
    let asked: Vec<_> =
        functions.iter().filter(|one| one.is_exported && called.contains(&one.id)).collect();
    if asked.is_empty() {
        return Ok(FxHashSet::default());
    }
    let importables: Vec<_> = asked
        .iter()
        .enumerate()
        .map(|(step, one)| Importable { step, symbol_id: one.object_id, is_target: true })
        .collect();
    let in_components = find_imports_in_components(db, &importables)?;
    let to_no_file = find_imports_to_no_file(db, &importables, false)?;
    Ok(in_components.iter().chain(&to_no_file).map(|found| asked[found.step].id).collect())
}

const MEMBER_USES: &str = r#"
  SELECT m.id, c.id AS call_id, EXISTS (
    SELECT 1 FROM "references" w
    WHERE w.file_path = m.file_path AND w.line_start = m.line_start
      AND w.column_start = m.column_start AND w.is_write = 1) AS is_written
  FROM json_each(?) wanted
  CROSS JOIN "references" m ON m.id = wanted.value
  LEFT JOIN calls c ON c.file_path = m.file_path AND c.line_start = m.line_start
    AND c.column_start = m.column_start"#;

/// The calls, and the functions that may be replaced by others.
fn follow_members(
    db: &Connection,
    uses: Vec<ObjectUse>,
) -> rusqlite::Result<(Vec<ObjectFunctionCall>, FxHashSet<i64>)> {
    let mut calls = Vec::new();
    let mut replaceable = FxHashSet::default();
    let mut objects = uses;
    for depth in 0.. {
        if objects.is_empty() {
            break;
        }
        let written = objects.iter().map(|object| (object.reference_id, &*object.written));
        let members = read_members(db, written)?;
        let ids: Vec<_> = objects
            .iter()
            .filter_map(|object| Some(members.get(&object.reference_id)?.id))
            .collect();
        let uses: FxHashMap<i64, (Option<i64>, bool)> =
            rows(db, MEMBER_USES, [json(&ids)], |row| {
                Ok((row.get(0)?, (row.get(1)?, row.get(2)?)))
            })?
            .into_iter()
            .collect();
        let mut inner = Vec::new();
        for object in objects {
            let member = members.get(&object.reference_id);
            let found = member.and_then(|member| Some((member, *uses.get(&member.id)?)));
            let is_read = match found {
                Some((_, (_, is_written))) => !is_written,
                None => object.taken_members.as_deref() == Some("[]"),
            };
            if !is_read {
                replaceable.extend(object.functions.iter().map(|one| one.id));
            }
            let Some((member, (call_id, _))) = found.filter(|_| is_read) else { continue };
            let named = object.functions.into_iter().filter(|one| one.path[depth] == member.name);
            let (here, deeper): (Vec<_>, Vec<_>) =
                named.partition(|one| one.path.len() == depth + 1);
            if let Some(call_id) = call_id {
                let of_call = iter::repeat(call_id).zip(&here);
                calls.extend(
                    of_call
                        .map(|(call_id, one)| ObjectFunctionCall { call_id, function_id: one.id }),
                );
            }
            if !deeper.is_empty() {
                inner.push(ObjectUse {
                    reference_id: member.id,
                    written: format!("{}.{}", object.written, member.name),
                    taken_members: None,
                    functions: deeper,
                });
            }
        }
        objects = inner;
    }
    Ok((calls, replaceable))
}
