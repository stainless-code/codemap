//! What is gone although its own file still calls it. For TypeScript, the compiler says
//! so. In Python, nobody does before the line runs.

use codemap_db::rusqlite;
use codemap_db::rusqlite::OptionalExtension as _;
use codemap_impact::Place;
use codemap_text::has_python_ending;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::compare::{Change, Kind, Side};
use super::declarations::Declaration;
use crate::sql::rows;

/// A name that leads to nothing now.
const NAMES: &str = r#"
    SELECT DISTINCT r.file_path, r.line_start
    FROM "references" r JOIN bindings b ON b.reference_id = r.id
    WHERE r.file_path = ?1 AND r.name = ?2 AND r.kind = 'value'
      AND b.resolution_kind = 'unresolved'
    ORDER BY r.line_start"#;

/// `self.save()` in the class, which has no such method now. `__getattr__` can still
/// give it one.
const METHODS: &str = "
    SELECT DISTINCT c.file_path, c.line_start
    FROM symbols owner
    JOIN calls c ON c.file_path = owner.file_path
      AND c.line_start BETWEEN owner.line_start AND owner.line_end
    WHERE owner.file_path = ?1 AND owner.name = ?3 AND owner.kind = 'class'
      AND c.callee_name IN ('self.' || ?2, 'cls.' || ?2) AND c.callee_symbol_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM symbols own WHERE own.file_path = owner.file_path
          AND own.parent_name = owner.name AND own.name IN (?2, '__getattr__'))
    ORDER BY c.line_start";

const CLASSES: &str = "
    SELECT line_start, line_end FROM symbols
    WHERE file_path = ?1 AND name = ?2 AND kind = 'class'";

/// The nearest class above it that isn't in the project. Those left out here have no
/// methods that anybody would write anew.
const OUTSIDE: &str = "
    WITH RECURSIVE above(file_path, name, depth) AS (
      SELECT ?1, ?2, 0
      UNION
      SELECT s.file_path, s.name, above.depth + 1
      FROM above
      JOIN type_heritage h ON h.child_file_path = above.file_path AND h.child_name = above.name
      JOIN symbols s ON s.id = h.base_symbol_id
      WHERE above.depth < 16)
    SELECT h.base_simple_name
    FROM above
    JOIN type_heritage h ON h.child_file_path = above.file_path AND h.child_name = above.name
    WHERE h.base_symbol_id IS NULL
      AND h.base_simple_name NOT IN ('object', 'ABC', 'Protocol', 'Generic')
    ORDER BY above.depth, h.id LIMIT 1";

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct StillCalled {
    pub name: String,
    pub file_path: String,
    pub places: Vec<Place>,
    /// A class outside of the project that its own class inherits from. The calls lead
    /// there if it has a method of that name.
    pub unless_inherited_from: Option<String>,
}

pub(crate) fn find_still_called(
    now: &Side,
    changes: &[Change],
) -> rusqlite::Result<Vec<StillCalled>> {
    let mut found = Vec::new();
    for change in changes.iter().filter(|change| change.kind == Kind::Removed) {
        let gone = change.declaration();
        if !has_python_ending(&gone.file_path) {
            continue;
        }
        let owner = gone.name.rsplit_once('.').map(|(owner, _)| owner);
        let read =
            |row: &rusqlite::Row| Ok(Place { file_path: row.get(0)?, line_start: row.get(1)? });
        let places = match owner {
            Some(owner) => {
                rows(now.db, METHODS, (&gone.file_path, &gone.name_in_owner, owner), read)?
            }
            None => rows(now.db, NAMES, (&gone.file_path, &gone.name), read)?,
        };
        if places.is_empty() {
            continue;
        }
        if let Some(owner) = owner
            && is_given(now, gone, owner)?
        {
            continue;
        }
        let unless_inherited_from = match owner {
            Some(owner) => {
                now.db.query_row(OUTSIDE, (&gone.file_path, owner), |row| row.get(0)).optional()?
            }
            None => None,
        };
        let (name, file_path) = (gone.name.clone(), gone.file_path.clone());
        found.push(StillCalled { name, file_path, places, unless_inherited_from });
    }
    Ok(found)
}

/// `self.save = …` gives the object one too. The index has no row for that.
fn is_given(now: &Side, gone: &Declaration, owner: &str) -> rusqlite::Result<bool> {
    let bytes = std::fs::read(now.root.join(&gone.file_path)).unwrap_or_default();
    let text = String::from_utf8_lossy(&bytes);
    let lines: Vec<&str> = text.split('\n').collect();
    let read = |row: &rusqlite::Row| Ok((row.get(0)?, row.get(1)?));
    let classes: Vec<(usize, usize)> = rows(now.db, CLASSES, (&gone.file_path, owner), read)?;
    let gives = |line: &&str| {
        let after =
            ["self.", "cls."].iter().find_map(|own| line.trim_ascii_start().strip_prefix(own));
        let after = after.and_then(|after| after.strip_prefix(&*gone.name_in_owner));
        after.is_some_and(|after| after.trim_ascii_start().starts_with(['=', ':']))
    };
    let mut inside = classes.iter().filter_map(|&(start, end)| lines.get(start - 1..end));
    Ok(inside.any(|lines| lines.iter().any(gives)))
}
