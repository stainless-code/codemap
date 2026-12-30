use std::rc::Rc;

use indexmap::IndexMap;
use rusqlite::{Connection, params};

use super::super::definitions::{CallSite, Definition};
use crate::sql::rows;

/// A definition, or a field of a class: `onSave = () => save()`.
#[derive(Clone)]
pub(super) struct Part {
    pub(super) id: i64,
    pub(super) name: String,
    pub(super) line_start: u32,
}

impl Part {
    pub(super) fn of(definition: &Definition) -> Self {
        let Definition { id, name, line_start, .. } = definition;
        Self { id: *id, name: name.clone(), line_start: *line_start }
    }
}

const FIELDS: &str = "
  SELECT id, name, line_start, line_end FROM symbols
  WHERE file_path = ? AND parent_name = ? AND kind = 'property'
  ORDER BY line_start";

/// A call in a field counts as one of the class, so this finds the field.
pub(super) fn split_by_field(
    db: &Connection,
    class: &Definition,
    calls: Vec<Rc<CallSite>>,
) -> rusqlite::Result<Vec<(Part, Vec<Rc<CallSite>>)>> {
    let fields = rows(db, FIELDS, params![class.file_path, class.name], |row| {
        let field = Part { id: row.get(0)?, name: row.get(1)?, line_start: row.get(2)? };
        Ok((field, row.get::<_, u32>(3)?))
    })?;
    let mut parts: IndexMap<i64, (Part, Vec<Rc<CallSite>>)> = IndexMap::new();
    for call in calls {
        let line = call.line_start;
        let field = fields.iter().rfind(|(field, end)| field.line_start <= line && line <= *end);
        let part = field.map_or_else(|| Part::of(class), |(field, _)| field.clone());
        parts.entry(part.id).or_insert_with(|| (part, Vec::new())).1.push(call);
    }
    Ok(parts.into_values().collect())
}
