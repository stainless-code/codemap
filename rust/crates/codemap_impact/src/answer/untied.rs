//! What a list of the uses of one definition can't know.

use rusqlite::Connection;
use rustc_hash::FxHashSet;

use super::notes::{missing_callers_warnings, unchecked_of_target};
use super::{ImpactQuestion, find_impact};
use crate::Problem;
use crate::possible_calls::PossibleCalls;
use crate::walk::{Directions, Termination, is_property};
use crate::words::{by_count, count, name_paths};

const USES_OF_PROPERTY: usize = 500;

/// A list of the places that use `name` of `file`.
#[derive(Clone, Copy, Debug)]
pub struct ListedUses<'a> {
    pub name: &'a str,
    pub file: &'a str,
    /// Whether it belongs to a class or an object.
    pub is_member: bool,
    /// The list has only files that start like this.
    pub path_prefix: &'a str,
    /// Each written `src/save.ts:3`.
    pub places: &'a FxHashSet<String>,
}

/// Says which uses the list can miss, if there may be any.
pub fn untied_uses_note(db: &Connection, uses: ListedUses) -> Result<Option<String>, Problem> {
    let ListedUses { name, file, is_member, path_prefix, places } = uses;
    let is_empty = places.is_empty();
    if !is_empty && !is_member {
        return Ok(None);
    }
    let limit = if is_property(db, name, file)? { USES_OF_PROPERTY } else { usize::MAX };
    let question = ImpactQuestion {
        target: name,
        in_path: Some(file),
        direction: Directions::Up,
        depth: Some(1),
        limit: Some(limit),
        ..ImpactQuestion::default()
    };
    let impact = find_impact(db, None, &question)?;
    if impact.target.is_private {
        return Ok(Some(format!(
            "Codemap can't tie any use to `{name}` of {file}. {} {}",
            impact.answer,
            impact.note.unwrap_or_default()
        )));
    }
    let is_cut = impact.summary.terminated_by == Termination::Limit;
    let (by_name, certain): (Vec<_>, Vec<_>) =
        impact.matches.iter().partition(|found| found.by_name);
    let mut doubts = Vec::new();
    if let Some(first) = certain.first().filter(|_| is_empty) {
        doubts.push(format!(
            "`impact` for `{name}` finds {}{}, first in {}.",
            if is_cut { "at least " } else { "" },
            count(certain.len(), "place"),
            first.file_path
        ));
    }
    let unlisted: Vec<String> = by_name
        .iter()
        .flat_map(|found| {
            let defined = [found.line_start.unwrap_or(1)];
            let lines = if found.call_lines.is_empty() { &defined[..] } else { &found.call_lines };
            lines.iter().map(|line| format!("{}:{line}", found.file_path)).collect::<Vec<_>>()
        })
        .filter(|place| place.starts_with(path_prefix) && !places.contains(place))
        .collect();
    if !unlisted.is_empty() {
        doubts.push(format!(
            "{}{} {} something with that name that codemap can't resolve, so it may be something else: {}. Look at {}.",
            if is_cut { "At least " } else { "" },
            count(unlisted.len(), "place"),
            by_count(unlisted.len(), "uses", "use"),
            name_paths(&unlisted),
            by_count(unlisted.len(), "it", "them")
        ));
    }
    if let Some(calls) = impact.possible_calls.filter(|calls| calls.direct > 0) {
        doubts.extend(missing_callers_warnings(&PossibleCalls { total: calls.direct, ..calls }));
    }
    let unknown = unchecked_of_target(name, &impact.not_checked.unwrap_or_default(), &[]);
    if !unknown.is_empty() {
        doubts.push(format!("{}.", unknown.join(", and ")));
    }
    if doubts.is_empty() {
        if !is_empty {
            return Ok(None);
        }
        doubts.push("It knows of no place that may use it.".to_owned());
    }
    if !unknown.is_empty() && is_member {
        doubts.push(format!("To see them, search the files for `.{name}`."));
    }
    let start = if is_empty {
        format!("Codemap can't tie any use to `{name}` of {file}.")
    } else {
        format!("This list can miss uses of `{name}`.")
    };
    Ok(Some(format!("{start} {}", doubts.join(" "))))
}
