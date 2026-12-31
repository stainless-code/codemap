//! Functions of Python that run although no code names them: the language calls them,
//! or a decorator has them.

use codemap_project::Config;
use codemap_text::{Dunder, PLAIN_DECORATORS};
use rusqlite::Connection;

use crate::Problem;
use crate::asked_names::{Asked, find_asked_names};
use crate::place::Place;
use crate::possible_calls::ModulePassedOn;
use crate::removed_member::RunBy;
use crate::sql::{json, rows};
use crate::templates::find_uses_in_templates;
use crate::test_files::find_test_files;

const TARGETS: &str = "
    SELECT s.name, s.parent_name FROM json_each(?) id
    CROSS JOIN symbols s ON s.id = id.value
    CROSS JOIN files f ON f.path = s.file_path AND f.language = 'python'";

const DECORATORS: &str = "
    SELECT d.name, d.file_path || ':' || d.line FROM json_each(?) id
    CROSS JOIN decorators d ON d.target_symbol_id = id.value
    CROSS JOIN files f ON f.path = d.file_path AND f.language = 'python'
    ORDER BY d.id";

/// Code that makes Python call a method, for the ones that people ask for most.
const WRITTEN_AS: [(&str, &str); 16] = [
    ("__call__", "thing()"),
    ("__enter__", "with thing:"),
    ("__exit__", "with thing:"),
    ("__aenter__", "async with thing:"),
    ("__aexit__", "async with thing:"),
    ("__iter__", "for one in thing:"),
    ("__next__", "for one in thing:"),
    ("__getitem__", "thing[key]"),
    ("__setitem__", "thing[key] = value"),
    ("__contains__", "key in thing"),
    ("__len__", "len(thing)"),
    ("__str__", "str(thing)"),
    ("__repr__", "repr(thing)"),
    ("__eq__", "thing == other"),
    ("__get__", "owner.thing"),
    ("__getattr__", "thing.name"),
];

const MEMBERS: &str = "
    SELECT DISTINCT s.name, s.parent_name FROM json_each(?) id
    CROSS JOIN symbols s ON s.id = id.value AND s.parent_name IS NOT NULL
    CROSS JOIN files f ON f.path = s.file_path AND f.language = 'python'";

/// `getattr(part, "save")` finds a method, and `f"on_{event}"` is the name of many.
pub(super) fn asked_by_name(
    db: &Connection,
    target_ids: &[i64],
) -> rusqlite::Result<Option<ModulePassedOn>> {
    let members: Vec<(String, String)> =
        rows(db, MEMBERS, [json(target_ids)], |row| Ok((row.get(0)?, row.get(1)?)))?;
    let asked: Vec<_> =
        members.iter().map(|(name, class)| Asked { name, class: Some(class) }).collect();
    let Some(name) = asked.first().map(|one| one.name.to_owned()) else { return Ok(None) };
    let places = find_asked_names(db, &asked)?.into_iter().flatten().collect();
    asked_in(db, name, places)
}

/// The same for templates.
pub(super) fn asked_by_template(
    db: &Connection,
    project: Option<&Config>,
    target_ids: &[i64],
) -> Result<Option<ModulePassedOn>, Problem> {
    let members: Vec<String> = rows(db, MEMBERS, [json(target_ids)], |row| row.get(0))?;
    let (Some(config), Some(name)) = (project, members.into_iter().next()) else {
        return Ok(None);
    };
    let places = find_uses_in_templates(db, config, &[&name])?.into_iter().flatten().collect();
    Ok(asked_in(db, name, places)?)
}

fn asked_in(
    db: &Connection,
    name: String,
    mut places: Vec<Place>,
) -> rusqlite::Result<Option<ModulePassedOn>> {
    places.sort_by(Place::compare);
    places.dedup();
    if places.is_empty() {
        return Ok(None);
    }
    let tests = find_test_files(db, places.iter().map(|place| &*place.file_path))?;
    let only_tests = places.iter().all(|place| tests.contains(&place.file_path));
    Ok(Some(ModulePassedOn::of(name, only_tests, &places)))
}

/// The calls of a class are those of its `__init__`.
fn dunder_of(name: &str) -> Option<Dunder> {
    Dunder::of(name).filter(|_| !matches!(name, "__init__" | "__new__"))
}

/// Whether a decorator may keep the function that it gets.
fn keeps(decorator: &str) -> bool {
    let last = decorator.rsplit('.').next().unwrap_or(decorator);
    !PLAIN_DECORATORS.contains(&last) && !matches!(last, "setter" | "getter" | "deleter")
}

/// The same as `calls_by_itself`, for the symbols of one function.
pub(crate) fn run_by(db: &Connection, ids: &[i64]) -> rusqlite::Result<Option<RunBy>> {
    let ids = json(ids);
    let names: Vec<String> = rows(db, TARGETS, [&ids], |row| row.get(0))?;
    if let Some(dunder) = names.iter().find_map(|name| dunder_of(name)) {
        return Ok(Some(match dunder {
            Dunder::OfPython => RunBy::Language,
            Dunder::OfOthers => RunBy::Convention,
        }));
    }
    let decorators: Vec<String> = rows(db, DECORATORS, [&ids], |row| row.get(0))?;
    Ok(decorators.into_iter().find(|name| keeps(name)).map(RunBy::Decorator))
}

/// Why the callers that codemap knows may not be all.
pub(super) fn calls_by_itself(
    db: &Connection,
    target_ids: &[i64],
) -> rusqlite::Result<Option<String>> {
    let ids = json(target_ids);
    let targets: Vec<(String, Option<String>)> =
        rows(db, TARGETS, [&ids], |row| Ok((row.get(0)?, row.get(1)?)))?;
    let special = targets.iter().find_map(|(name, class)| Some((name, class, dunder_of(name)?)));
    if let Some((name, class, dunder)) = special {
        if dunder == Dunder::OfOthers {
            return Ok(Some(format!(
                "`{name}` is a name that others ask an object for, such as a package, and codemap doesn't see that."
            )));
        }
        let code = WRITTEN_AS.iter().find(|(method, _)| method == name);
        let example = code.map_or_else(String::new, |(_, code)| format!(", as for `{code}`"));
        let users = class.as_ref().map_or_else(String::new, |class| {
            format!(" `impact {class}` lists the places that use the class.")
        });
        return Ok(Some(format!(
            "Python calls `{name}` by itself{example}, and codemap doesn't list those places.{users}"
        )));
    }
    if targets.is_empty() {
        return Ok(None);
    }
    let decorators: Vec<(String, String)> =
        rows(db, DECORATORS, [&ids], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(decorators.iter().find(|(name, _)| keeps(name)).map(|(name, place)| {
        format!(
            "The decorator `@{name}` ({place}) gets the function and may keep it, so something may call it that codemap doesn't know (`has_decorator`)."
        )
    }))
}
