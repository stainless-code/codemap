//! From some files or names to those around them, by the rows of an index.

use codemap_db::rusqlite::{self, Connection, Params};
use rustc_hash::FxHashSet;

const NEIGHBOURS: &str = "
    WITH start(path) AS (SELECT value FROM json_each(?))
    SELECT to_path FROM start CROSS JOIN dependencies ON from_path = path
    UNION SELECT from_path FROM start CROSS JOIN dependencies ON to_path = path";

/// `dependencies` has no import that is only a type, `import("./a").A`, and none
/// of a file that Git ignores. A recipe may list both.
const IMPORTERS: &str = "
    WITH start(path) AS (SELECT value FROM json_each(?))
    SELECT file_path FROM start CROSS JOIN imports ON resolved_path = path
    UNION SELECT file_path FROM exports WHERE re_export_resolved_path IN (SELECT path FROM start)
    UNION SELECT file_path FROM start CROSS JOIN dynamic_imports ON resolved_path = path";

const DECLARED_IN: &str = "
    SELECT DISTINCT file_path FROM json_each(?) wanted
    CROSS JOIN symbols ON symbols.name = wanted.value";

/// Those that the functions with these names call, and those that call them.
const CALLS: &str = "
    WITH wanted(name) AS (SELECT value FROM json_each(?))
    SELECT callee_name, file_path FROM wanted CROSS JOIN calls ON caller_name = name
    UNION
    SELECT caller_name, file_path FROM wanted CROSS JOIN calls ON callee_name = name
    UNION
    SELECT member.name, call.file_path FROM wanted
    CROSS JOIN calls call ON call.caller_name = wanted.name
    CROSS JOIN symbols member ON member.id = call.callee_symbol_id
    WHERE member.class_scope_id IS NOT NULL
    UNION
    SELECT call.caller_name, call.file_path FROM wanted
    CROSS JOIN symbols member ON member.name = wanted.name
    CROSS JOIN calls call ON call.callee_symbol_id = member.id
    WHERE member.class_scope_id IS NOT NULL";

const PARENTS: &str = "
    SELECT DISTINCT base_simple_name FROM json_each(?) wanted
    CROSS JOIN type_heritage ON child_name = wanted.value
    WHERE resolution_kind IN ('same-file', 'imported')";

const CHILDREN: &str = "
    SELECT DISTINCT child_name FROM json_each(?) wanted
    CROSS JOIN type_heritage ON base_simple_name = wanted.value
    WHERE resolution_kind IN ('same-file', 'imported')";

/// Files that decide where calls of members with these names lead: the types and
/// base classes on the way.
const SOURCES_OF_MEMBER_CALLS: &str = "
    WITH callers(file_path) AS (
      SELECT DISTINCT call.file_path FROM json_each(?) wanted
      CROSS JOIN symbols member ON member.name = wanted.value
      CROSS JOIN calls call ON call.callee_symbol_id = member.id
      WHERE member.class_scope_id IS NOT NULL
    )
    SELECT source_path FROM callers JOIN call_sources USING (file_path)
    UNION
    SELECT resolved_path FROM callers JOIN imports USING (file_path)
    WHERE resolved_path IS NOT NULL";

/// Tables with a column for a name, and whether it can be `object.name`.
pub(crate) const NAMED: [(&str, &str, bool); 5] = [
    ("references", "name", false),
    ("calls", "callee_name", true),
    ("exports", "name", false),
    ("import_specifiers", "imported_name", false),
    ("jsx_elements", "component_name", true),
];

pub(crate) fn column(
    db: &Connection,
    sql: &str,
    params: impl Params,
) -> rusqlite::Result<Vec<String>> {
    db.prepare(sql)?.query_map(params, |row| row.get(0))?.collect()
}

pub(crate) fn json(texts: &[String]) -> String {
    serde_json::Value::from(texts).to_string()
}

/// What they import, and who imports them.
pub(crate) fn neighbours(db: &Connection, files: &[String]) -> rusqlite::Result<Vec<String>> {
    let mut found = column(db, NEIGHBOURS, [json(files)])?;
    found.extend(direct_importers(db, files)?);
    Ok(found)
}

/// Files with any kind of import of them.
pub(crate) fn direct_importers(db: &Connection, files: &[String]) -> rusqlite::Result<Vec<String>> {
    column(db, IMPORTERS, [json(files)])
}

pub(crate) fn declared_in(db: &Connection, names: &[String]) -> rusqlite::Result<Vec<String>> {
    column(db, DECLARED_IN, [json(names)])
}

pub(crate) fn sources_of_member_calls(
    db: &Connection,
    names: &[String],
) -> rusqlite::Result<Vec<String>> {
    column(db, SOURCES_OF_MEMBER_CALLS, [json(names)])
}

/// Files with a row about one of the names in a table of [`NAMED`].
pub(crate) fn files_naming(
    db: &Connection,
    names: &[String],
    (table, column_name, can_have_object): (&str, &str, bool),
) -> rusqlite::Result<Vec<String>> {
    let is_member = if can_have_object {
        format!("OR substr({column_name}, -length(wanted.value) - 1) = '.' || wanted.value")
    } else {
        String::new()
    };
    let sql = format!(
        "SELECT DISTINCT file_path FROM \"{table}\"
         WHERE EXISTS (SELECT 1 FROM json_each(?) wanted
                       WHERE {column_name} = wanted.value {is_member})"
    );
    column(db, &sql, [json(names)])
}

/// Files with the calls around some functions. A name stands for all functions
/// that are called so: rather too many files than too few.
pub(crate) fn around_calls(
    db: &Connection,
    names: &[String],
    depth: u32,
) -> rusqlite::Result<Vec<String>> {
    let mut files = Vec::new();
    let all = walk(db, names, depth, &mut files, |names, files| {
        let mut found = Vec::new();
        let mut calls = db.prepare_cached(CALLS)?;
        let calls = calls.query_map([json(names)], |row| Ok((row.get(0)?, row.get(1)?)))?;
        for call in calls {
            let (name, file) = call?;
            found.push(name);
            files.push(file);
        }
        Ok(found)
    })?;
    files.extend(sources_of_member_calls(db, &all)?);
    Ok(files)
}

/// Files that declare the types above, or below.
pub(crate) fn around_types(
    db: &Connection,
    names: &[String],
    depth: u32,
    is_upwards: bool,
) -> rusqlite::Result<Vec<String>> {
    let mut files = Vec::new();
    let sql = if is_upwards { PARENTS } else { CHILDREN };
    walk(db, names, depth, &mut files, |names, _| column(db, sql, [json(names)]))?;
    Ok(files)
}

/// Follows `step` from name to name, adds the files that declare them, and gives
/// all names.
fn walk(
    db: &Connection,
    names: &[String],
    depth: u32,
    files: &mut Vec<String>,
    mut step: impl FnMut(&[String], &mut Vec<String>) -> rusqlite::Result<Vec<String>>,
) -> rusqlite::Result<Vec<String>> {
    let mut seen = FxHashSet::default();
    let mut all = Vec::new();
    let mut found = names.to_vec();
    let mut steps = 0;
    loop {
        found.retain(|name| seen.insert(name.clone()));
        files.extend(declared_in(db, &found)?);
        all.extend_from_slice(&found);
        if steps == depth || found.is_empty() {
            return Ok(all);
        }
        steps += 1;
        found = step(&found, files)?;
    }
}
