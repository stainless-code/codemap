//! Methods of Go that code of others calls, because their type fits an interface there.

use codemap_mentions::{find_methods_by_name, note_about_builds};
use codemap_project::Config;
use rusqlite::Connection;

use super::groups::{Group, group_of};
use crate::Problem;
use crate::place::Place;
use crate::sql::{json, rows};
use crate::versions::versions;
use crate::walk::{CallerWalk, WalkedImpact, WalkedNode};

const TARGETS: &str = concat!(
    include_str!("go_interface_methods.sql"),
    "SELECT s.name, known.interface FROM json_each(?) id
    CROSS JOIN symbols s ON s.id = id.value AND s.kind = 'method'
    CROSS JOIN files f ON f.path = s.file_path AND f.language = 'go'
    CROSS JOIN go_interface_methods known ON known.method = s.name
    LIMIT 1"
);

/// A method, and the interface of Go or of a well-known package that has it.
pub(crate) fn interface_of(
    db: &Connection,
    ids: &[i64],
) -> rusqlite::Result<Option<(String, String)>> {
    let found = rows(db, TARGETS, [json(ids)], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(found.into_iter().next())
}

/// Why the callers that codemap knows may not be all.
pub(super) fn called_from_outside(
    db: &Connection,
    target_ids: &[i64],
) -> rusqlite::Result<Option<String>> {
    Ok(interface_of(db, target_ids)?.map(|(name, interface)| {
        format!(
            "`{name}` is also a method of `{interface}`: code of Go or of a package that gets such an object may call it, and codemap doesn't see that."
        )
    }))
}

const PLACES: &str = "
    SELECT s.id, s.file_path, s.name FROM json_each(?) id CROSS JOIN symbols s ON s.id = id.value
    ORDER BY s.file_path";

/// The callers of a function belong to the version for their own system, but codemap reads
/// no build tags.
pub(super) fn with_other_versions(
    db: &Connection,
    target_ids: &[i64],
) -> rusqlite::Result<Option<String>> {
    let read = |ids: &[i64]| -> rusqlite::Result<Vec<(i64, String, String)>> {
        rows(db, PLACES, [json(ids)], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
    };
    let targets = read(target_ids)?;
    let own = targets.iter().filter(|(_, file, _)| codemap_text::has_go_ending(file));
    let mut others = versions(db, own.map(|(id, file, _)| (*id, &**file)))?;
    others.retain(|id| !target_ids.contains(id));
    let others = read(&others)?;
    let Some((_, file, name)) = others.first() else { return Ok(None) };
    let more = match others.len() {
        1 => String::new(),
        count => format!(" and {} more", count - 1),
    };
    Ok(Some(format!(
        "`{name}` also stands in {file}{more}, for another system or build tag. codemap doesn't know which file a build takes, so callers of one count for all."
    )))
}

/// A type and an interface can fit although no build has both.
pub(super) fn subtypes_of_builds(
    project: &Config,
    walk: &WalkedImpact,
    rows: &[WalkedNode],
) -> Option<String> {
    let mut subtypes = rows.iter().filter(|row| group_of(row.edge) == Group::Subtypes).peekable();
    subtypes.peek()?;
    let own = walk.target.matched_in.iter().map(String::as_str);
    note_about_builds(project, own.chain(subtypes.map(|row| &*row.file_path)))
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
    let names: Vec<&str> = names.iter().map(String::as_str).collect();
    let found = find_methods_named_in_texts(config, &names)?;
    callers.open.in_texts.extend(found.into_iter().flatten());
    Ok(())
}

/// The lines for each of the names, in their order.
pub fn find_methods_named_in_texts(
    config: &Config,
    names: &[&str],
) -> Result<Vec<Vec<Place>>, Problem> {
    let place = |(file_path, line_start)| Place { file_path, line_start };
    let found = find_methods_by_name(config, names)?.into_iter();
    Ok(found.map(|places| places.into_iter().map(place).collect()).collect())
}
