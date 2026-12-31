//! `function open(shop: Shop)`: what names a class only as a type.

use std::sync::LazyLock;

use rusqlite::Connection;
use rustc_hash::FxHashSet;

use crate::place::Place;
use crate::sql::{NOT_IMPORT_OR_EXPORT, json, rows};
use crate::walk::{Direction, Edge, Kind, UseAt, WalkedNode};

static USES: LazyLock<String> = LazyLock::new(|| {
    format!(
        r#"SELECT r.file_path, r.line_start, MIN(r.column_start), r.name
  FROM json_each(?) target
  CROSS JOIN bindings b ON b.resolved_symbol_id = target.value
  CROSS JOIN "references" r ON r.id = b.reference_id
  WHERE r.kind = 'type'
    AND NOT EXISTS (
      SELECT 1 FROM type_heritage h
      WHERE h.base_symbol_id = target.value AND h.child_file_path = r.file_path
        AND h.child_line_start = r.line_start)
    AND {NOT_IMPORT_OR_EXPORT}
  GROUP BY r.file_path, r.line_start
  ORDER BY r.file_path, r.line_start"#
    )
});

/// The first in each line that isn't one of the `known` lines.
pub(crate) fn find_uses_as_type(
    db: &Connection,
    target_ids: &[i64],
    known: &FxHashSet<Place>,
) -> rusqlite::Result<Vec<WalkedNode>> {
    let mut found = rows(db, &USES, [json(target_ids)], |row| {
        let at = UseAt { column_start: row.get(2)?, name: row.get(3)?, as_type: true };
        Ok((Place::read(row, 0)?, at))
    })?;
    found.retain(|(place, _)| !known.contains(place));
    let row = |(place, at): (Place, UseAt)| WalkedNode {
        line_start: Some(place.line_start),
        used_at: Some(at),
        ..WalkedNode::new(1, Direction::Up, Edge::UsedBy, Kind::Symbol, place.file_path)
    };
    Ok(found.into_iter().map(row).collect())
}

/// Whether a member stands behind a type, as `Shop` in `shop: all.Shop` does.
const IS_MEMBER_OF_TYPE: &str = r#"
  SELECT 1 FROM "references" m
  CROSS JOIN "references" o ON o.file_path = m.file_path AND o.line_start = m.line_start
    AND o.column_end + 1 = m.column_start AND o.kind = 'type'
  WHERE m.file_path = ? AND m.line_start = ? AND m.column_start = ? AND m.kind = 'member'"#;

pub(crate) fn is_member_of_type(
    db: &Connection,
    place: &Place,
    column_start: u32,
) -> rusqlite::Result<bool> {
    let place = (&*place.file_path, place.line_start, column_start);
    db.prepare_cached(IS_MEMBER_OF_TYPE)?.exists(place)
}
