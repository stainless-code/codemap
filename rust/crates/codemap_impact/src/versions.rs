//! The same function once more for another system. A call leads to the first of them and
//! means all.

use rusqlite::Connection;

use crate::sql::{json, rows};

/// A package can have one in `open_unix.go` and one in `open_windows.go`.
const OF_GO: &str = "
    SELECT other.id
    FROM json_each(?) id
    CROSS JOIN symbols own ON own.id = id.value AND own.scope_local_id = 0
    CROSS JOIN scopes module ON module.file_path = own.file_path AND module.local_id = 0
    CROSS JOIN symbols other ON other.name = own.name AND other.kind = own.kind
      AND other.parent_name IS own.parent_name AND other.scope_local_id = 0
      AND other.file_path != own.file_path
      AND rtrim(other.file_path, replace(other.file_path, '/', ''))
        = rtrim(own.file_path, replace(own.file_path, '/', ''))
    CROSS JOIN scopes other_module ON other_module.file_path = other.file_path
      AND other_module.local_id = 0
      AND other_module.owner_symbol_name IS module.owner_symbol_name
    WHERE own.name NOT IN ('init', '_')";

/// `#[cfg(unix)] fn open() {}` and `#[cfg(windows)] fn open() {}` stand in one file. The
/// `from` of `impl From<A>` and of `impl From<B>` are two functions.
const OF_RUST: &str = "
    WITH own AS MATERIALIZED (
      SELECT s.*, (
        SELECT h.base_simple_name || ' ' || coalesce(h.type_args, '') FROM type_heritage h
        WHERE h.child_file_path = s.file_path AND h.child_class_scope_id = s.class_scope_id
          AND h.relation = 'implements'
      ) AS of_trait
      FROM json_each(?) id CROSS JOIN symbols s ON s.id = id.value
      WHERE s.kind IN ('function', 'method')
    )
    SELECT other.id FROM own
    CROSS JOIN symbols other ON other.file_path = own.file_path AND other.name = own.name
      AND other.kind = own.kind AND other.parent_name IS own.parent_name AND other.id != own.id
    WHERE (own.kind = 'method' OR other.scope_local_id = own.scope_local_id)
      AND own.of_trait IS (
        SELECT h.base_simple_name || ' ' || coalesce(h.type_args, '') FROM type_heritage h
        WHERE h.child_file_path = other.file_path
          AND h.child_class_scope_id = other.class_scope_id AND h.relation = 'implements'
      )";

pub(crate) fn versions<'a>(
    db: &Connection,
    symbols: impl Iterator<Item = (i64, &'a str)>,
) -> rusqlite::Result<Vec<i64>> {
    let (mut of_go, mut of_rust) = (Vec::new(), Vec::new());
    for (id, file) in symbols {
        if codemap_text::has_go_ending(file) {
            of_go.push(id);
        } else if file.rsplit_once('.').is_some_and(|(_, ending)| ending == "rs") {
            of_rust.push(id);
        }
    }
    let mut found = Vec::new();
    for (sql, ids) in [(OF_GO, of_go), (OF_RUST, of_rust)] {
        if !ids.is_empty() {
            found.extend(rows::<i64>(db, sql, [json(&ids)], |row| row.get(0))?);
        }
    }
    Ok(found)
}
