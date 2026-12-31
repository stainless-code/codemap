//! Methods of Go that code of others calls, because their type fits an interface there.

use rusqlite::Connection;

use crate::sql::{json, rows};

const TARGETS: &str = "
    SELECT s.name, known.interface FROM json_each(?) id
    CROSS JOIN symbols s ON s.id = id.value AND s.kind = 'method'
    CROSS JOIN files f ON f.path = s.file_path AND f.language = 'go'
    CROSS JOIN go_interface_methods known ON known.method = s.name
    LIMIT 1";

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
