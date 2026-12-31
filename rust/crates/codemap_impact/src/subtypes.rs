use indexmap::IndexSet;
use rusqlite::{Connection, params};

use crate::place::Place;
use crate::sql::{json, rows};
use crate::walk::{Direction, Edge, Kind, WalkedNode};

const SUBTYPES: &str = "
  SELECT s.id, h.child_name, h.child_file_path, h.child_line_start, h.relation = 'extends'
  FROM json_each(?) base
  CROSS JOIN type_heritage h ON h.base_symbol_id = base.value
  LEFT JOIN symbols s ON s.name = h.child_name AND s.file_path = h.child_file_path
    AND s.class_scope_id IS nullif(h.child_class_scope_id, 0)
    AND s.kind IN ('class', 'interface', 'struct', 'type')
  ORDER BY h.child_file_path, h.child_line_start";

/// What extends or implements the targets, step by step.
pub(crate) fn find_subtypes(
    db: &Connection,
    target_ids: &[i64],
    depth_limit: u32,
) -> rusqlite::Result<Vec<WalkedNode>> {
    let mut seen: IndexSet<i64> = target_ids.iter().copied().collect();
    let mut found = Vec::new();
    let mut bases = target_ids.to_vec();
    let mut depth = 1;
    while depth <= depth_limit && !bases.is_empty() {
        let below: Vec<(Option<i64>, String, Place, bool)> =
            rows(db, SUBTYPES, [json(&bases)], |row| {
                Ok((row.get(0)?, row.get(1)?, Place::read(row, 2)?, row.get(4)?))
            })?;
        bases.clear();
        for (id, name, place, extends) in below {
            if let Some(id) = id {
                if !seen.insert(id) {
                    continue;
                }
                bases.push(id);
            }
            found.push(WalkedNode {
                name: Some(name),
                line_start: Some(place.line_start),
                ..WalkedNode::new(
                    depth,
                    Direction::Up,
                    if extends { Edge::ExtendedBy } else { Edge::ImplementedBy },
                    Kind::Symbol,
                    place.file_path,
                )
            });
        }
        depth += 1;
    }
    Ok(found)
}

const UNRESOLVED_SUBTYPES: &str = "
  SELECT child_name, child_file_path, child_line_start
  FROM type_heritage
  WHERE base_simple_name = ? AND resolution_kind IN ('unresolved', 'qualified-unresolved')
    AND child_file_path NOT IN (SELECT path FROM structure_only_files)
    AND EXISTS (
      SELECT 1 FROM json_each(?) target CROSS JOIN symbols s ON s.id = target.value
      WHERE s.kind IN ('class', 'interface', 'type'))
  ORDER BY child_file_path, child_line_start";

/// Classes with a base of this name that nobody could find.
pub(crate) fn find_unresolved_subtypes(
    db: &Connection,
    name: &str,
    target_ids: &[i64],
) -> rusqlite::Result<Vec<(String, Place)>> {
    rows(db, UNRESOLVED_SUBTYPES, params![name, json(target_ids)], |row| {
        Ok((row.get(0)?, Place::read(row, 1)?))
    })
}
