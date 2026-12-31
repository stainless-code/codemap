//! What a target is, if it is no function.

use std::sync::LazyLock;

use indexmap::IndexSet;
use rusqlite::Connection;
use schemars::JsonSchema;
use serde::Serialize;

use crate::module_objects::find_module_object_uses;
use crate::place::Place;
use crate::sql::{NOT_IMPORT_OR_EXPORT, json, rows};

#[derive(Clone, Copy, Debug, PartialEq, Eq, JsonSchema, Serialize)]
pub enum PropertyKind {
    #[serde(rename = "property")]
    Property,
    #[serde(rename = "getter")]
    Getter,
    #[serde(rename = "setter")]
    Setter,
    #[serde(rename = "getter and setter")]
    GetterAndSetter,
    #[serde(rename = "enum_member")]
    EnumMember,
    #[serde(rename = "type_member")]
    TypeMember,
    #[serde(rename = "prop")]
    Prop,
}

impl PropertyKind {
    /// Nothing if one of the kinds is something else, such as a method.
    pub(crate) fn of<'a>(kinds: impl Iterator<Item = &'a str>) -> Option<Self> {
        let (mut is_property, mut is_getter, mut is_setter) = (false, false, false);
        for kind in kinds {
            match kind {
                "property" => is_property = true,
                "getter" => is_getter = true,
                "setter" => is_setter = true,
                _ => return None,
            }
        }
        match (is_property, is_getter, is_setter) {
            (true, ..) => Some(Self::Property),
            (_, true, true) => Some(Self::GetterAndSetter),
            (_, true, false) => Some(Self::Getter),
            (_, false, true) => Some(Self::Setter),
            (_, false, false) => None,
        }
    }
}

/// A constant, a type or another symbol that isn't called by itself.
pub(crate) struct NoFunction {
    pub(crate) what: &'static str,
    pub(crate) may_hold_function: bool,
    pub(crate) uses: Vec<Place>,
    /// Where something gets all that is beside it.
    pub(crate) unclear: Vec<Place>,
}

const KINDS: &str = "
  SELECT DISTINCT s.kind, s.kind = 'const' AND s.value IS NULL OR s.kind IN ('let', 'var')
  FROM json_each(?) target CROSS JOIN symbols s ON s.id = target.value";

static USES: LazyLock<String> = LazyLock::new(|| {
    format!(
        r#"SELECT DISTINCT r.file_path, r.line_start
  FROM json_each(?) target
  CROSS JOIN bindings b ON b.resolved_symbol_id = target.value
  CROSS JOIN "references" r ON r.id = b.reference_id
  WHERE r.is_write = 0 AND {NOT_IMPORT_OR_EXPORT}"#
    )
});

pub(crate) fn read_no_function(
    db: &Connection,
    target_ids: &[i64],
) -> rusqlite::Result<Option<NoFunction>> {
    let targets = json(target_ids);
    let kinds: Vec<(String, bool)> =
        rows(db, KINDS, [&targets], |row| Ok((row.get(0)?, row.get(1)?)))?;
    let Some((first, _)) =
        kinds.first().filter(|(first, _)| kinds.iter().all(|(kind, _)| kind == first))
    else {
        return Ok(None);
    };
    let what = match &**first {
        "const" => "a constant",
        "enum" => "an enum",
        "interface" => "an interface",
        "let" | "var" => "a variable",
        "type" => "a type",
        _ => return Ok(None),
    };
    let may_hold_function = kinds.iter().any(|(_, may_be_called)| *may_be_called);
    let uses: Vec<Place> = rows(db, &USES, [&targets], |row| Place::read(row, 0))?;
    let mut uses: IndexSet<_> = uses.into_iter().collect();
    let mut unclear = Vec::new();
    if !may_hold_function {
        let through_modules = find_module_object_uses(db, target_ids)?;
        uses.extend(through_modules.uses.into_iter().map(|found| found.place));
        if !matches!(&**first, "interface" | "type") {
            unclear.extend(through_modules.unclear.into_iter().map(|found| found.place));
            unclear.sort_by(Place::compare);
        }
    }
    uses.sort_by(Place::compare);
    Ok(Some(NoFunction { what, may_hold_function, uses: uses.into_iter().collect(), unclear }))
}
