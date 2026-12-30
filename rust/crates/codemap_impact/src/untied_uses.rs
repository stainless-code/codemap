//! What a list of the uses of one definition can miss.

use indexmap::IndexSet;
use rusqlite::Connection;

use crate::Problem;
use crate::answer::notes::{direct_callers_warning, unchecked_of_target};
use crate::answer::{Impact, ImpactMatch, ImpactQuestion, find_impact};
use crate::place::Place;
use crate::possible_calls::NotChecked;
use crate::sql::rows;
use crate::walk::{Directions, Termination, is_property};
use crate::words::{by_count, count, name_paths};

/// The name of a property is often everywhere, and counting takes time.
const USES_OF_PROPERTY: usize = 500;

/// A list of the uses that the index ties to one definition.
#[derive(Clone, Copy, Debug)]
pub struct ListOfUses<'a> {
    pub name: &'a str,
    pub file: &'a str,
    /// The start of the paths that the list is about.
    pub prefix: &'a str,
}

const DEFINITIONS: &str = "
    SELECT file_path,
      parent_name IS NOT NULL OR kind IN ('method', 'getter', 'setter', 'property')
    FROM symbols WHERE name = ? ORDER BY file_path";

/// Nothing if the list is complete as far as codemap knows. `uses_below` gives
/// all of it for a start of the paths.
pub fn untied_uses(
    db: &Connection,
    list: ListOfUses,
    uses_below: impl Fn(&str) -> Result<Vec<Place>, Problem>,
) -> Result<Option<String>, Problem> {
    let ListOfUses { name, file, prefix } = list;
    let definitions: Vec<(String, bool)> =
        rows(db, DEFINITIONS, [name], |row| Ok((row.get(0)?, row.get(1)?)))?;
    let mut in_file = definitions.iter().filter(|(path, _)| path == file).peekable();
    if in_file.peek().is_none() {
        let files: IndexSet<&String> = definitions.iter().map(|(path, _)| path).collect();
        let files: Vec<_> = files.into_iter().collect();
        let elsewhere = if files.is_empty() {
            String::new()
        } else {
            format!(" Defined in: {}.", name_paths(&files))
        };
        return Ok(Some(format!("{file} defines no `{name}`, so this list is empty.{elsewhere}")));
    }
    let is_member = in_file.any(|(_, is_member)| *is_member);

    let listed: IndexSet<Place> = uses_below(prefix)?.into_iter().collect();
    if listed.is_empty() && !prefix.is_empty() {
        let everywhere = uses_below("")?.len();
        if everywhere > 0 {
            return Ok(Some(format!(
                "No file under {prefix} uses `{name}` of {file}. Without `path_prefix` this list has {}.",
                count(everywhere, "use")
            )));
        }
    }
    if !listed.is_empty() && !is_member {
        return Ok(None);
    }

    let limit = if is_property(db, name, file)? { USES_OF_PROPERTY } else { usize::MAX };
    let impact = find_impact(
        db,
        None,
        &ImpactQuestion {
            target: name,
            in_path: Some(file),
            direction: Directions::Up,
            depth: Some(1),
            limit: Some(limit),
            ..ImpactQuestion::default()
        },
    )?;
    if impact.target.is_private {
        let note = impact.note.unwrap_or_default();
        return Ok(Some(format!(
            "Codemap can't tie any use to `{name}` of {file}. {} {note}",
            impact.answer
        )));
    }
    let nothing_open = NotChecked::default();
    let not_checked = impact.not_checked.as_ref().unwrap_or(&nothing_open);
    let unknown = unchecked_of_target(name, not_checked, &[]);
    let mut doubts = doubts(&impact, list, &listed);
    if !unknown.is_empty() {
        doubts.push(format!("{}.", unknown.join(", and ")));
    }
    if doubts.is_empty() {
        if !listed.is_empty() {
            return Ok(None);
        }
        doubts.push("It knows of no place that may use it.".to_owned());
    }
    let start = if listed.is_empty() {
        format!("Codemap can't tie any use to `{name}` of {file}.")
    } else {
        format!("This list can miss uses of `{name}`.")
    };
    doubts.insert(0, start);
    if !unknown.is_empty() && is_member {
        doubts.push(format!("To see them, search the files for `.{name}`."));
    }
    Ok(Some(doubts.join(" ")))
}

/// The places that `impact` knows, and the list doesn't have.
fn doubts(impact: &Impact, list: ListOfUses, listed: &IndexSet<Place>) -> Vec<String> {
    let ListOfUses { name, prefix, .. } = list;
    let is_cut = impact.summary.terminated_by == Termination::Limit;
    let mut doubts = Vec::new();
    let (by_name, certain): (Vec<_>, Vec<_>) = impact.matches.iter().partition(|one| one.by_name);
    if let Some(first) = certain.first()
        && listed.is_empty()
    {
        let at_least = if is_cut { "at least " } else { "" };
        doubts.push(format!(
            "`impact` for `{name}` finds {at_least}{}, first in {}.",
            count(certain.len(), "place"),
            first.file_path
        ));
    }
    let places = by_name.into_iter().flat_map(places_of);
    let unlisted: Vec<String> = places
        .filter(|place| place.file_path.starts_with(prefix) && !listed.contains(place))
        .map(|place| place.to_string())
        .collect();
    if !unlisted.is_empty() {
        let many = unlisted.len();
        doubts.push(format!(
            "{}{} {} something with that name that codemap can't resolve, so it may be something else: {}. Look at {}.",
            if is_cut { "At least " } else { "" },
            count(many, "place"),
            by_count(many, "uses", "use"),
            name_paths(&unlisted),
            by_count(many, "it", "them")
        ));
    }
    doubts.extend(impact.possible_calls.as_ref().and_then(direct_callers_warning));
    doubts
}

fn places_of(one: &ImpactMatch) -> Vec<Place> {
    let first = [one.line_start.unwrap_or(1)];
    let lines = if one.call_lines.is_empty() { &first[..] } else { &one.call_lines };
    let place = |line: &u32| Place { file_path: one.file_path.clone(), line_start: *line };
    lines.iter().map(place).collect()
}
