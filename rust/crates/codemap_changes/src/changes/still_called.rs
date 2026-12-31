//! What is gone although its own file still calls it. For TypeScript, the compiler says
//! so. In Python, nobody does before the line runs.

use codemap_db::rusqlite;
use codemap_impact::Place;
use codemap_text::has_python_ending;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

use super::compare::{Change, Kind, Side};
use crate::sql::rows;

/// A name that leads to nothing now.
const NAMES: &str = r#"
    SELECT DISTINCT r.file_path, r.line_start
    FROM "references" r JOIN bindings b ON b.reference_id = r.id
    WHERE r.file_path = ?1 AND r.name = ?2 AND r.kind = 'value'
      AND b.resolution_kind = 'unresolved'
    ORDER BY r.line_start"#;

/// `self.save()` in the class, which has no such method now, as far as anybody knows.
const METHODS: &str = "
    SELECT DISTINCT c.file_path, c.line_start
    FROM symbols owner
    JOIN calls c ON c.file_path = owner.file_path
      AND c.line_start BETWEEN owner.line_start AND owner.line_end
    WHERE owner.file_path = ?1 AND owner.name = ?3 AND owner.kind = 'class'
      AND c.callee_name IN ('self.' || ?2, 'cls.' || ?2) AND c.callee_symbol_id IS NULL
    ORDER BY c.line_start";

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct StillCalled {
    pub name: String,
    pub file_path: String,
    pub places: Vec<Place>,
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
        if !places.is_empty() {
            let (name, file_path) = (gone.name.clone(), gone.file_path.clone());
            found.push(StillCalled { name, file_path, places });
        }
    }
    Ok(found)
}
