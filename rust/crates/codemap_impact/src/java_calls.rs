//! Calls of Java, as far as `calls` knows them: one of several overloads has no symbol, but
//! the type that declares them. And who calls a library never means a type of the project
//! that has nothing to do with it.

use indexmap::IndexMap;
use rusqlite::Connection;
use rustc_hash::FxHashSet;

use crate::sql::{json, rows};

const OF_OVERLOADS: &str = "
  SELECT c.id, own.id
  FROM json_each(?) wanted
  CROSS JOIN symbols own ON own.id = wanted.value AND own.kind = 'method'
    AND own.file_path LIKE '%.java'
  CROSS JOIN symbols owner ON owner.file_path = own.file_path
    AND owner.class_scope_id = own.class_scope_id
    AND owner.kind IN ('class', 'interface', 'enum', 'record')
  CROSS JOIN calls c ON c.receiver_symbol_id = owner.id AND c.callee_symbol_id IS NULL
  WHERE c.callee_name = own.name
    OR substr(c.callee_name, -length(own.name) - 1) = '.' || own.name";

/// The calls that run one of several overloads, each with one of these methods. All
/// overloads of a type count as one, so it doesn't matter which.
pub(crate) fn of_overloads(db: &Connection, methods: &str) -> rusqlite::Result<IndexMap<i64, i64>> {
    let found = rows(db, OF_OVERLOADS, [methods], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(found.into_iter().collect())
}

/// The types of these methods and all above them, and whether a library's is among those.
const ABOVE: &str = "
  WITH RECURSIVE above(id) AS (
    SELECT owner.id FROM json_each(?) wanted
    CROSS JOIN symbols own ON own.id = wanted.value
    CROSS JOIN symbols owner ON owner.file_path = own.file_path
      AND owner.class_scope_id = own.class_scope_id
      AND owner.kind IN ('class', 'interface', 'enum', 'record')
    UNION
    SELECT h.base_symbol_id FROM above
    CROSS JOIN symbols s ON s.id = above.id
    CROSS JOIN type_heritage h ON h.child_file_path = s.file_path AND h.child_name = s.name
    WHERE h.base_symbol_id IS NOT NULL
  )
  SELECT above.id, s.kind IN ('enum', 'record') OR EXISTS (
    SELECT 1 FROM type_heritage h
    WHERE h.child_file_path = s.file_path AND h.child_name = s.name AND h.base_symbol_id IS NULL
  )
  FROM above CROSS JOIN symbols s ON s.id = above.id";

/// What every object has, so a library calls it, too.
const OF_OBJECT: [&str; 5] = ["equals", "finalize", "hashCode", "toString", "clone"];

/// Goes behind other conditions of a query for calls `c` in files `f`: without those that
/// can't mean one of these methods, each with its name and its file.
pub(crate) fn condition<'a>(
    db: &Connection,
    methods: impl Iterator<Item = (&'a [i64], &'a str, &'a str)>,
) -> rusqlite::Result<String> {
    let mut ids: FxHashSet<i64> = FxHashSet::default();
    let mut is_of_library = false;
    for (own, name, file) in methods {
        if !codemap_text::has_java_ending(file) {
            return Ok(String::new());
        }
        ids.extend(own);
        is_of_library |= OF_OBJECT.contains(&name);
    }
    if ids.is_empty() {
        return Ok(String::new());
    }
    let above: Vec<(i64, bool)> =
        rows(db, ABOVE, [json(&ids)], |row| Ok((row.get(0)?, row.get(1)?)))?;
    is_of_library |= above.iter().any(|(_, has_library)| *has_library);
    let types: Vec<String> = above.iter().map(|(id, _)| id.to_string()).collect();
    let library = if is_of_library { "0" } else { "c.callee_resolution_kind = 'library'" };
    Ok(format!(
        "AND NOT COALESCE({library}, 0)
         AND (c.receiver_symbol_id IS NULL OR c.receiver_symbol_id IN ({}))",
        types.join(", ")
    ))
}
