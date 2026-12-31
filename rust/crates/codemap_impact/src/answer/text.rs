//! The answer of `impact` for a person or an agent to read.

use std::fmt;

use indexmap::{IndexMap, IndexSet};

use super::groups::{Group, group_of, heading_of};
use super::{Callers, Folder, Impact, ImpactMatch, MoreFolders};
use crate::possible_calls::{ModulePassedOn, NotChecked, PossibleCalls};
use crate::walk::{Edge, Kind};
use crate::words::{by_count, count};

impl fmt::Display for Impact {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        let is_of_property = self.target.property_kind.is_some();
        let intro = [Some(&self.answer), self.warning.as_ref(), self.note.as_ref()];
        let intro: Vec<_> = intro.into_iter().flatten().map(String::as_str).collect();
        let mut parts = vec![intro.join("\n")];
        if !self.folders.is_empty() {
            parts.push(folders(&self.folders, self.more_folders));
        }
        let mut groups: IndexMap<String, Vec<&ImpactMatch>> = IndexMap::new();
        for row in &self.matches {
            let heading = if self.target.kind == Kind::Package && row.edge == Edge::UsedBy {
                "Uses it".to_owned()
            } else {
                heading_of(row.edge, row.depth, row.by_name, is_of_property)
            };
            groups.entry(heading).or_default().push(row);
        }
        parts.extend(groups.iter().map(|(heading, rows)| list(heading, rows, is_of_property)));
        parts.extend(self.possible_calls.as_ref().map(possible_calls));
        parts.extend(self.not_checked.as_ref().map(not_checked));
        formatter.write_str(&parts.join("\n\n"))
    }
}

fn folders(folders: &[Folder], others: Option<MoreFolders>) -> String {
    let amount = |callers: Callers| match callers.uncertain {
        0 => callers.direct.to_string(),
        uncertain => format!("{} (+{uncertain} uncertain)", callers.direct),
    };
    let mut named: Vec<_> =
        folders.iter().map(|one| format!("{} {}", one.folder, amount(one.callers))).collect();
    if let Some(others) = others {
        let more = count(others.folders, "more folder");
        named.push(format!("and {more} with {}", amount(others.callers)));
    }
    format!("By folder: {}", named.join(", "))
}

fn list(heading: &str, rows: &[&ImpactMatch], is_of_property: bool) -> String {
    let first = rows[0];
    let line = |row: &ImpactMatch| row.line_start.unwrap_or(0);
    if !first.call_lines.is_empty() {
        return list_by_file(heading, rows, caller);
    }
    match (group_of(first.edge), first.kind) {
        (Group::Uses, _) => list_by_file(heading, rows, |row| {
            let code = row.code.as_ref().map_or_else(String::new, |code| format!(": {code}"));
            let mark = if row.by_name && !is_of_property { " (by name)" } else { "" };
            format!("{}{code}{mark}", line(row))
        }),
        (Group::Subtypes, _) => list_by_file(heading, rows, |row| {
            format!("{} {}", line(row), row.name.as_deref().unwrap_or_default())
        }),
        (_, Kind::File) => list_names(heading, rows, |row| {
            let slash = row.file_path.rfind('/').map_or(0, |slash| slash + 1);
            let (folder, name) = row.file_path.split_at(slash);
            (if folder.is_empty() { "./" } else { folder }, name.to_owned())
        }),
        (_, Kind::Symbol | Kind::Package) => list_names(heading, rows, |row| {
            let name = row.name.as_deref().unwrap_or_default();
            (&row.file_path, format!("{name}{}", marks(row)))
        }),
    }
}

/// `12 save: store.save(item) (also line 14; 3 calls in all)`
fn caller(row: &ImpactMatch) -> String {
    let (first, others) = row.call_lines.split_first().expect("a direct caller");
    let mut notes = Vec::new();
    if !others.is_empty() {
        let lines: Vec<_> = others.iter().map(u32::to_string).collect();
        notes.push(format!("also line{} {}", by_count(others.len(), "", "s"), lines.join(", ")));
    }
    if let Some(calls) = row.calls.filter(|calls| *calls > row.call_lines.len()) {
        notes.push(format!("{calls} calls in all"));
    }
    let name = row.name.as_deref().unwrap_or_default();
    let mark = if row.not_followed { " (not followed)" } else { "" };
    let call = row.call.as_ref().map_or_else(String::new, |call| format!(": {call}"));
    let notes = if notes.is_empty() { String::new() } else { format!(" ({})", notes.join("; ")) };
    format!("{first} {name}{mark}{call}{notes}")
}

fn marks(row: &ImpactMatch) -> String {
    let marks = [
        (matches!(row.edge, Edge::CreatedBy | Edge::Creates), " (creates it)"),
        (row.via_base, " (via base)"),
        (row.by_name, " (by name)"),
        (row.not_followed, " (not followed)"),
    ];
    marks.into_iter().filter(|(holds, _)| *holds).map(|(_, mark)| mark).collect()
}

fn list_by_file(
    heading: &str,
    rows: &[&ImpactMatch],
    describe: impl Fn(&ImpactMatch) -> String,
) -> String {
    let mut files: IndexMap<&str, Vec<&ImpactMatch>> = IndexMap::new();
    for row in rows {
        files.entry(&row.file_path).or_default().push(row);
    }
    let mut lines = vec![format!("{heading}:")];
    for (file, rows) in files {
        lines.push(file.to_owned());
        lines.extend(rows.into_iter().map(|row| format!("  {}", describe(row))));
    }
    lines.join("\n")
}

fn list_names<'a>(
    heading: &str,
    rows: &[&'a ImpactMatch],
    split: impl Fn(&'a ImpactMatch) -> (&'a str, String),
) -> String {
    let mut places: IndexMap<&str, IndexSet<String>> = IndexMap::new();
    for row in rows {
        let (place, name) = split(row);
        places.entry(place).or_default().insert(name);
    }
    let mut lines = vec![format!("{heading}:")];
    for (place, names) in places {
        let names: Vec<_> = names.into_iter().collect();
        lines.push(format!("{place} {}", names.join(", ")));
    }
    lines.join("\n")
}

fn possible_calls(PossibleCalls { total, places, more_places, .. }: &PossibleCalls) -> String {
    let mut lines = vec!["Places that may call one of these, codemap can't tell:".to_owned()];
    lines.extend(places.iter().map(|one| {
        let may_call = one.may_call.join(", ");
        let also = one.also();
        format!(
            "{} {}: {}() may call {may_call}{also}",
            one.place, one.caller_name, one.callee_name
        )
    }));
    if *total > places.len() {
        let first =
            more_places.first().map_or_else(String::new, |first| format!(", first {first}"));
        lines.push(format!("and {} more{first}", total - places.len()));
    }
    lines.join("\n")
}

fn not_checked(open: &NotChecked) -> String {
    let mut lines = vec!["Not checked:".to_owned()];
    let places = |one: &ModulePassedOn| match one.more_uses {
        0 => one.places.join(", "),
        more => format!("{} and {more} more", one.places.join(", ")),
    };
    lines.extend(open.same_name.iter().map(|one| {
        let uses = format!("{}{}", one.uses, if one.more_uses { "+" } else { "" });
        let word = by_count(one.uses, "use", "uses");
        let places = match &one.places[..] {
            [] => String::new(),
            places => format!(": {}", places.join(", ")),
        };
        format!("{}: {uses} {word} of this name on objects codemap doesn't know{places}", one.name)
    }));
    lines.extend(open.passed_on.iter().map(|one| {
        format!("{}: used without a call {}x, first in {}", one.name, one.uses, one.first_use)
    }));
    lines.extend(open.module_passed_on.iter().map(|one| {
        format!("{}: its whole module or object passed on {}x: {}", one.name, one.uses, places(one))
    }));
    lines.extend(open.in_unnamed_objects.iter().map(|one| {
        format!("{}: in an object that codemap can't follow: {}", one.name, places(one))
    }));
    lines.extend(open.taken_from_unknown_files.iter().map(|one| {
        format!(
            "{}: may be taken out of a file whose path is only known when the code runs: {}",
            one.name,
            places(one)
        )
    }));
    lines.extend(open.asked_by_name.iter().map(|one| {
        format!("{}: may be asked for by its name {}x: {}", one.name, one.uses, places(one))
    }));
    lines
        .extend(open.outside_callers.iter().map(|one| format!("{}: {}", one.name, one.sentence())));
    lines.extend(open.creators.iter().map(|one| {
        format!(
            "{} ({}) creates an object with a function of the list: run impact for it",
            one.name, one.place
        )
    }));
    lines.extend(open.own_versions.iter().map(|one| {
        format!(
            "{} ({}) is a version of its own, called {}x, first in {}: run impact for it",
            one.name, one.place, one.calls, one.first_call
        )
    }));
    lines.extend(unread_imports(open));
    let more = open.more_same_name
        + open.more_passed_on
        + open.more_module_passed_on
        + open.more_in_unnamed_objects
        + open.more_taken_from_unknown_files
        + open.more_outside_callers
        + open.more_creators
        + open.more_own_versions
        + open.more_in_components
        + open.more_imports_to_no_file
        + open.more_conditional_imports;
    if more > 0 {
        lines.push(format!("and {more} more"));
    }
    lines.join("\n")
}

/// Imports behind which codemap sees no use.
fn unread_imports(open: &NotChecked) -> impl Iterator<Item = String> {
    let in_components = open.in_components.iter().map(|one| {
        format!(
            "{}: imported by {} whose calls codemap doesn't read, first in {}",
            one.name,
            count(one.files, "file"),
            one.first_import
        )
    });
    let to_no_file = open.imports_to_no_file.iter().map(|one| {
        format!(
            "{}: imported by {} from a path that leads to no file, first in {}",
            one.name,
            count(one.files, "file"),
            one.first_import
        )
    });
    let under_condition = open.conditional_imports.iter().map(|one| {
        format!(
            "{}: imported by {} only under the condition `{}`, first in {}",
            one.name,
            count(one.files, "file"),
            one.condition,
            one.first_import
        )
    });
    in_components.chain(to_no_file).chain(under_condition)
}
