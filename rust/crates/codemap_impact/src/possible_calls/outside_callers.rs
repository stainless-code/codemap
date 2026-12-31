//! Functions that run although no code of the project calls them: the language
//! does it, a decorator gets them, or a class whose code isn't there.

use indexmap::IndexMap;
use indexmap::map::Entry;
use rusqlite::Connection;
use rustc_hash::FxHashSet;
use schemars::JsonSchema;
use serde::Serialize;

use super::{OpenCalls, WalkStep};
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
    Extends,
    Implements,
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
