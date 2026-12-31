//! The rows that take the word away.

use std::cmp::Reverse;
use std::ops::Range;

use codemap_js::Source;
use codemap_text::{count, js};
use rustc_hash::FxHashSet;
use serde_json::{Value, json};

use super::file::{Exports, How, List};
use crate::rows::Row;

const WORD: &str = "export";

pub(super) fn edits_of(
    path: &str,
    source: &Source,
    exports: &Exports,
    removed: &FxHashSet<usize>,
) -> Vec<Row> {
    let text = source.text;
    // The place of the text that goes, and the name that it is about.
    let mut places: Vec<(Range<usize>, &str)> = Vec::new();
    for (at, export) in exports.own.iter().enumerate() {
        if !removed.contains(&at) {
            continue;
        }
        match &export.how {
            How::Keyword { statement, names } => {
                if names.first() == Some(&export.name) {
                    places.extend(
                        word_at(text, statement.start as usize).map(|it| (it, &*export.name)),
                    );
                }
            }
            How::List { list, at } => {
                let is_removed = |other: usize| {
                    exports.own.iter().enumerate().any(|(index, export)| {
                        removed.contains(&index)
                            && matches!(export.how, How::List { list: own, at } if own == *list && at == other)
                    })
                };
                places.push((
                    name_in_list(text, &exports.lists[*list], *at, is_removed),
                    &export.name,
                ));
            }
        }
    }
    places.sort_by_key(|(place, _)| (place.start, Reverse(place.end)));
    // The last name of a list can take the place of those before it.
    places.dedup_by(|(place, _), (before, _)| place.end <= before.end);
    let row = |place: Range<usize>, name: &str, after: String| {
        let position = source.lines.position(count(place.start));
        let row = json!({
            "file_path": path,
            "line_start": position.line,
            "column_start": position.column,
            "name": name,
            "before_pattern": &text[place],
            "after_pattern": after,
        });
        match row {
            Value::Object(row) => row,
            _ => Row::new(),
        }
    };
    let mut rows: Vec<Row> = places
        .iter()
        .filter(|(place, _)| !place.is_empty())
        .map(|(place, name)| row(place.clone(), name, String::new()))
        .collect();
    let has_other = exports.other_statements > 0
        || !exports.lists.is_empty()
        || (0..exports.own.len()).any(|at| !removed.contains(&at));
    // Without an import and an export, its names would be there for all files.
    if !rows.is_empty() && !has_other {
        let last = js::trim_end(text);
        if let Some(c) = last.chars().next_back() {
            let place = last.len() - c.len_utf8()..last.len();
            let line_end = if text.contains("\r\n") { "\r\n" } else { "\n" };
            let name = places.last().map_or("", |(_, name)| name);
            rows.push(row(place, name, format!("{c}{line_end}{line_end}export {{}};")));
        }
    }
    rows
}

/// `export ` in front of a declaration, without what stands on the next line.
fn word_at(text: &str, start: usize) -> Option<Range<usize>> {
    let rest = text[start..].strip_prefix(WORD)?;
    let spaces = rest.len() - rest.trim_start_matches([' ', '\t']).len();
    Some(start..start + WORD.len() + spaces)
}

/// A name with its comma. The last one takes the comma in front of it, and the
/// only ones all that is between the brackets, if that stands on one line.
fn name_in_list(
    text: &str,
    list: &List,
    at: usize,
    is_removed: impl Fn(usize) -> bool,
) -> Range<usize> {
    let place_of = |at: usize| list.names[at].start as usize..list.names[at].end as usize;
    let is_one_line = |place: Range<usize>| !text[place].contains(['\n', '\r', '/']);
    let spaces = |text: &str| text.len() - text.trim_start_matches([' ', '\t']).len();
    let mut place = place_of(at);
    let last = list.names.len() - 1;
    let kept = (0..=last).rev().find(|other| !is_removed(*other));
    if at == last && kept.is_none() {
        let start = text[..place_of(0).start].trim_end_matches([' ', '\t']).len();
        let end = place.end + spaces(&text[place.end..]);
        if is_one_line(start..end) {
            return start..end;
        }
    }
    let behind = place.end + spaces(&text[place.end..]);
    if text[behind..].starts_with(',') {
        place.end = behind + 1;
        place.end += spaces(&text[place.end..]);
    } else if let Some(end) = kept.filter(|kept| *kept < at).map(|kept| place_of(kept).end)
        && is_one_line(end..place.start)
    {
        place.start = end;
    }
    let line = text[..place.start].rfind('\n').map_or(0, |end| end + 1);
    let is_alone = js::trim(&text[line..place.start]).is_empty()
        && text[place.end..].starts_with(['\n', '\r']);
    if is_alone { line..place.end } else { place }
}
