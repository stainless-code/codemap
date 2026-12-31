//! Functions that run although no code of the project calls them: the language
//! does it, a decorator gets them, or a class whose code isn't there.

use indexmap::IndexMap;
use indexmap::map::Entry;
use rusqlite::Connection;
use rustc_hash::FxHashSet;
use schemars::JsonSchema;
use serde::Serialize;

use super::{Importable, OpenCalls, WalkStep};
use crate::place::Place;
use crate::sql::{is_zero, json, rows};

/// Who may call a function from outside of the project.
#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct OutsideCaller {
    pub name: String,
    pub by: Outsider,
    /// The code that makes the language call it, the decorator, or the class above.
    pub who: String,
    /// The class that has the decorator or the class above.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub class: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub place: Option<String>,
    /// Other functions of the name that something calls as well.
    #[serde(skip_serializing_if = "is_zero")]
    pub more: usize,
    #[serde(skip)]
    pub(super) is_property: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outsider {
    Language,
    Decorator,
    ClassDecorator,
    /// It gets the class as the type of a parameter or a property.
    DecoratedType,
    Extends,
    Implements,
    /// A published package offers it.
    Package,
    /// A framework or a tool finds its file by the name, or a person starts it.
    EntryFile,
    /// Nothing in the index imports its file, so something else may load it.
    FileNotImported,
}

impl OutsideCaller {
    /// How it goes on after "No missing caller was found, but".
    pub(crate) fn sentence(&self) -> String {
        match self.more {
            0 => self.first(),
            more => format!("{}, and {more} more like it", self.first()),
        }
    }

    fn first(&self) -> String {
        let Self { name, who, .. } = self;
        let class = self.class.as_deref().unwrap_or_default();
        let place = self.place.as_deref().unwrap_or_default();
        let call = if self.is_property { "use" } else { "call" };
        match self.by {
            Outsider::Language => format!("JavaScript calls `{name}` by itself, as for `{who}`"),
            Outsider::Decorator => {
                format!("the decorator `@{who}` in {place} gets `{name}` and may {call} it")
            }
            Outsider::ClassDecorator => {
                format!("the decorator `@{who}` in {place} gets `{class}` and may {call} `{name}`")
            }
            Outsider::DecoratedType => format!(
                "the decorator `@{who}` in {place} is on something of this type, and may {call} `{name}`"
            ),
            Outsider::Package => format!(
                "the package `{who}` offers `{name}` in {place}, and code outside of the project may {call} it"
            ),
            Outsider::EntryFile => format!(
                "`{who}` is a file that a framework, a tool or a person starts, which may {call} `{name}`"
            ),
            Outsider::FileNotImported => format!(
                "nothing that codemap reads imports `{who}`, and what else loads it may {call} `{name}`"
            ),
            Outsider::Extends if who == "(expression)" => format!(
                "`{class}` in {place} extends a class that codemap can't follow, which may {call} `{name}`"
            ),
            Outsider::Extends => format!(
                "`{class}` in {place} extends `{who}`, whose code isn't in the index and may {call} `{name}`"
            ),
            Outsider::Implements => format!(
                "`{class}` in {place} implements `{who}`, which isn't in the index, and whoever knows it may {call} `{name}`"
            ),
        }
    }
}

/// Members that JavaScript calls, and code that makes it do so.
const CALLED_BY_LANGUAGE: [(&str, &str); 5] = [
    ("toString", "String(thing)"),
    ("valueOf", "thing + 1"),
    ("toJSON", "JSON.stringify(thing)"),
    ("then", "await thing"),
    ("next", "for (const one of thing)"),
];

const FROM_OUTSIDE: &str = include_str!("outside_callers.sql");

/// For the name of each target, whether the language calls it, and the first of the
/// others. A decorator of the class or a class above may call any of its members, so
/// that is only worth a word if nobody else is known.
pub(super) fn find(db: &Connection, open: &OpenCalls) -> rusqlite::Result<Vec<OutsideCaller>> {
    let is_property = !open.property.is_empty();
    let steps = if is_property { &open.property } else { &open.steps };
    let mut found = Vec::new();
    let mut ids: Vec<i64> = Vec::new();
    let mut names: Vec<&str> = Vec::new();
    // The class of a constructor is a target as well.
    let is_asked = |step: &&WalkStep| step.is_target && step.name != "constructor";
    for step in steps.iter().filter(is_asked) {
        let is_member = step.holder.is_some();
        let by_language =
            CALLED_BY_LANGUAGE.iter().find(|(name, _)| is_member && *name == step.name);
        found.extend(by_language.map(|(name, code)| OutsideCaller {
            name: (*name).to_owned(),
            by: Outsider::Language,
            who: (*code).to_owned(),
            class: None,
            place: None,
            more: 0,
            is_property,
        }));
        ids.extend(&step.ids);
        names.extend(step.ids.iter().map(|_| &*step.name));
    }
    let others = rows(db, FROM_OUTSIDE, (json(&ids), open.has_certain_caller), |row| {
        let by = match row.get_ref(1)?.as_str()? {
            "decorator" => Outsider::Decorator,
            "class_decorator" => Outsider::ClassDecorator,
            "decorated_type" => Outsider::DecoratedType,
            "extends" => Outsider::Extends,
            _ => Outsider::Implements,
        };
        let key: usize = row.get(0)?;
        let found = OutsideCaller {
            name: names[key].to_owned(),
            by,
            who: row.get(2)?,
            class: row.get(3)?,
            place: Some(Place::read(row, 4)?.to_string()),
            more: 0,
            is_property,
        };
        Ok((key, found))
    })?;
    let mut by_name: IndexMap<String, OutsideCaller> = IndexMap::new();
    let mut seen = FxHashSet::default();
    for (_, one) in others.into_iter().filter(|(key, _)| seen.insert(*key)) {
        match by_name.entry(one.name.clone()) {
            Entry::Vacant(first) => {
                first.insert(one);
            }
            Entry::Occupied(mut first) => first.get_mut().more += 1,
        }
    }
    found.extend(by_name.into_values());
    Ok(found)
}

const PACKAGES: &str = "
  SELECT p.package_name, p.file_path
  FROM json_each(?) module CROSS JOIN package_entries p ON p.file_path = module.value
  WHERE p.kind = 'export' AND p.is_private = 0 AND p.package_name IS NOT NULL
  ORDER BY module.key LIMIT 1";

const ENTRY_FILES: &str = "
  SELECT path FROM framework_entry_files WHERE path IN (SELECT value FROM json_each(?))
  ORDER BY path LIMIT 1";

const FILES_NOT_IMPORTED: &str = "
  SELECT module.value FROM json_each(?) module
  WHERE NOT EXISTS (SELECT 1 FROM dependencies d WHERE d.to_path = module.value)
    AND NOT EXISTS (SELECT 1 FROM dynamic_imports d WHERE d.resolved_path = module.value)
  ORDER BY module.key LIMIT 1";

/// Whether something that isn't in the index can import the target. Only worth the
/// time if nobody else may call it.
pub(super) fn find_importers(
    db: &Connection,
    open: &OpenCalls,
    importables: &[Importable],
) -> rusqlite::Result<Vec<OutsideCaller>> {
    let targets: Vec<_> = importables.iter().filter(|one| one.is_target).collect();
    let Some(first) = targets.first().filter(|_| !open.has_certain_caller) else {
        return Ok(Vec::new());
    };
    let ids: Vec<_> = targets.iter().map(|one| one.symbol_id).collect();
    let found = open.module_objects.names_in_modules(&ids)?;
    let modules = json(&found.iter().map(|(_, module, _)| module).collect::<Vec<_>>());
    let caller = |by, who, place| OutsideCaller {
        name: open.steps[first.step].name.clone(),
        by,
        who,
        class: None,
        place,
        more: 0,
        is_property: false,
    };
    let packages: Vec<(String, String)> =
        rows(db, PACKAGES, [&modules], |row| Ok((row.get(0)?, row.get(1)?)))?;
    if let Some((package, file)) = packages.into_iter().next() {
        return Ok(vec![caller(Outsider::Package, package, Some(file))]);
    }
    for (by, sql) in
        [(Outsider::EntryFile, ENTRY_FILES), (Outsider::FileNotImported, FILES_NOT_IMPORTED)]
    {
        let files: Vec<String> = rows(db, sql, [&modules], |row| row.get(0))?;
        if let Some(file) = files.into_iter().next() {
            return Ok(vec![caller(by, file, None)]);
        }
    }
    Ok(Vec::new())
}
