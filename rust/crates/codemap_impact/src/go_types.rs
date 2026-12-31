//! Which methods of interfaces a method of Go stands in for. A type names no interface,
//! `type_heritage` knows which ones it fits.

use indexmap::{IndexMap, IndexSet};
use rusqlite::{Connection, params};

use crate::class_members::{Member, Replaced};
use crate::sql::{json, rows};

/// A method can stand in any file of the package, which is a folder.
macro_rules! folder {
    ($path:literal) => {
        concat!("rtrim(", $path, ", replace(", $path, ", '/', ''))")
    };
}

const VERSIONS: &str = concat!(
    "SELECT other.id
     FROM json_each(?) id
     CROSS JOIN symbols own ON own.id = id.value AND own.scope_local_id = 0
     CROSS JOIN scopes module ON module.file_path = own.file_path AND module.local_id = 0
     CROSS JOIN symbols other ON other.name = own.name AND other.kind = own.kind
       AND other.parent_name IS own.parent_name AND other.scope_local_id = 0
       AND other.file_path != own.file_path AND ",
    folder!("other.file_path"),
    " = ",
    folder!("own.file_path"),
    "
     CROSS JOIN scopes other_module ON other_module.file_path = other.file_path
       AND other_module.local_id = 0
       AND other_module.owner_symbol_name IS module.owner_symbol_name
     WHERE own.name NOT IN ('init', '_')"
);

/// The same function for another system: a package can have one in `open_unix.go` and one
/// in `open_windows.go`. A call leads to the first of them and means all.
pub(crate) fn versions<'a>(
    db: &Connection,
    symbols: impl Iterator<Item = (i64, &'a str)>,
) -> rusqlite::Result<Vec<i64>> {
    let ids: Vec<i64> =
        symbols.filter(|(_, file)| codemap_text::has_go_ending(file)).map(|(id, _)| id).collect();
    if ids.is_empty() { Ok(ids) } else { rows(db, VERSIONS, [json(&ids)], |row| row.get(0)) }
}

const REPLACED: &str = concat!(
    "WITH RECURSIVE asked AS MATERIALIZED (
       SELECT name, parent_name, ",
    folder!("file_path"),
    " AS folder FROM symbols WHERE id = ?
     ),
     types(id, name, file_path) AS (
       SELECT t.id, t.name, t.file_path FROM asked
       CROSS JOIN symbols t ON t.name = asked.parent_name AND t.scope_local_id = 0
         AND t.kind IN ('struct', 'type', 'interface') AND ",
    folder!("t.file_path"),
    " = asked.folder
       UNION
       -- What embeds a type has its methods, too, unless it has one of its own.
       SELECT outer_one.id, outer_one.name, outer_one.file_path FROM types
       CROSS JOIN type_heritage h ON h.base_symbol_id = types.id AND h.relation = 'extends'
       CROSS JOIN symbols outer_one ON outer_one.name = h.child_name
         AND outer_one.file_path = h.child_file_path AND outer_one.scope_local_id = 0
         AND outer_one.kind IN ('struct', 'interface')
       CROSS JOIN asked
       WHERE NOT EXISTS (
         SELECT 1 FROM symbols own
         WHERE own.name = asked.name AND own.parent_name = outer_one.name
           AND own.kind = 'method' AND ",
    folder!("own.file_path"),
    " = ",
    folder!("outer_one.file_path"),
    ")
     )
     SELECT types.id, h.base_symbol_id, m.id, m.file_path, m.parent_name, m.line_start, m.name
     FROM types CROSS JOIN asked
     LEFT JOIN type_heritage h ON h.child_file_path = types.file_path
       AND h.child_name = types.name AND h.relation = 'implements'
     LEFT JOIN symbols i ON i.id = h.base_symbol_id
     LEFT JOIN symbols m ON m.name = asked.name AND m.file_path = i.file_path
       AND m.parent_name = i.name AND m.kind = 'method'
     ORDER BY m.file_path, m.line_start"
);

/// The methods of interfaces that a call of this method may name.
pub(crate) fn replaced_by(db: &Connection, method: i64) -> rusqlite::Result<Replaced> {
    let mut members: IndexMap<i64, Member> = IndexMap::new();
    let mut types_of_object = IndexSet::new();
    let mut statement = db.prepare_cached(REPLACED)?;
    let mut found = statement.query([method])?;
    while let Some(row) = found.next()? {
        types_of_object.insert(row.get(0)?);
        types_of_object.extend(row.get::<_, Option<i64>>(1)?);
        if let Some(id) = row.get(2)? {
            let path: String = row.get(3)?;
            let member = Member {
                id,
                file_path: path.into(),
                name: row.get(6)?,
                parent_name: row.get(4)?,
                line_start: row.get(5)?,
            };
            members.insert(id, member);
        }
    }
    Ok(Replaced {
        members: members.into_values().collect(),
        types_of_object: types_of_object.into_iter().collect(),
        may_replace_others: false,
    })
}

const FITTING_TYPES: &str = "
  SELECT count(*) FROM (
    SELECT DISTINCT h.child_file_path, h.child_name
    FROM symbols m
    CROSS JOIN symbols i ON i.name = m.parent_name AND i.file_path = m.file_path
      AND i.kind = 'interface' AND i.scope_local_id = 0
    CROSS JOIN type_heritage h ON h.base_symbol_id = i.id AND h.relation = 'implements'
    WHERE m.id = ? AND NOT EXISTS (SELECT 1 FROM test_files t WHERE t.path = h.child_file_path)
    LIMIT ?
  )";

/// How many types fit the interface of a method, counted up to `most`.
pub(crate) fn fitting_types(db: &Connection, method: i64, most: u32) -> rusqlite::Result<u32> {
    let found: Vec<u32> = rows(db, FITTING_TYPES, params![method, most], |row| row.get(0))?;
    Ok(found[0])
}
