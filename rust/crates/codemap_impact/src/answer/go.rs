//! Methods of Go that code of others calls, because their type fits an interface there.

use codemap_mentions::find_methods_by_name;
use codemap_project::Config;
use rusqlite::Connection;

use crate::Problem;
use crate::place::Place;
use crate::sql::{json, rows};
use crate::walk::CallerWalk;

const TARGETS: &str = concat!(
    include_str!("go_interface_methods.sql"),
    "SELECT s.name, known.interface FROM json_each(?) id
    CROSS JOIN symbols s ON s.id = id.value AND s.kind = 'method'
    CROSS JOIN files f ON f.path = s.file_path AND f.language = 'go'
    CROSS JOIN go_interface_methods known ON known.method = s.name
    LIMIT 1"
);

/// Why the callers that codemap knows may not be all.
pub(super) fn called_from_outside(
    db: &Connection,
    target_ids: &[i64],
) -> rusqlite::Result<Option<String>> {
    let found: Vec<(String, String)> =
        rows(db, TARGETS, [json(target_ids)], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(found.into_iter().next().map(|(name, interface)| {
        format!(
            "`{name}` is also a method of `{interface}`: code of Go or of a package that gets such an object may call it, and codemap doesn't see that."
        )
    }))
}

const METHODS: &str = "
    SELECT DISTINCT s.name FROM json_each(?) id
    CROSS JOIN symbols s ON s.id = id.value AND s.kind = 'method' AND s.is_exported = 1
    CROSS JOIN files f ON f.path = s.file_path AND f.language = 'go'";

/// A template and `reflect` find a method by its name, which only a text has.
pub(super) fn add_texts(
    db: &Connection,
    project: Option<&Config>,
    target_ids: &[i64],
    callers: &mut CallerWalk,
) -> Result<(), Problem> {
    let Some(config) = project else { return Ok(()) };
    let names: Vec<String> = rows(db, METHODS, [json(target_ids)], |row| row.get(0))?;
    for name in names {
        let found = find_methods_by_name(config, &name)?;
        let places =
            found.into_iter().map(|(file_path, line_start)| Place { file_path, line_start });
        callers.open.in_texts.extend(places);
    }
    Ok(())
}
