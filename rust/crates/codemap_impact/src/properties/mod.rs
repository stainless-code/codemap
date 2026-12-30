//! Uses of a property, which has no calls that could be followed.

use std::sync::LazyLock;

use indexmap::IndexMap;
use rusqlite::{Connection, params};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::place::Place;
use crate::sql::{json, rows};

/// A common name has thousands of uses, of which an answer shows few.
const READ_AT_ONCE: usize = 1000;

const RELATED_TYPES: &str = include_str!("related_types.sql");

static USES_OF_NAME: LazyLock<String> =
    LazyLock::new(|| format!(include_str!("uses_of_name.sql"), limit = READ_AT_ONCE));

const IS_STATIC: &str = "(member.signature GLOB 'static *' \
     OR member.signature GLOB 'private static *' OR member.signature GLOB 'protected static *')";

const IS_PRIVATE: &str =
    "member.name_column_end - member.name_column_start = length(member.name) + 1";

/// The type of a variable, unless something else is assigned to it later.
const TYPE_NAME: &str = r#"CASE
    WHEN object.kind NOT IN ('const', 'let', 'var', 'param') THEN NULL
    WHEN json_type(object.value_type) = 'text' THEN object.value_type ->> '$'
    WHEN json_array_length(object.value_type) = 2 AND object.value_type ->> 1 = 'new'
      AND NOT EXISTS (
        SELECT 1 FROM bindings b
        CROSS JOIN "references" w ON w.id = b.reference_id AND w.is_write = 1
        WHERE b.resolved_symbol_id = object.id
          AND (w.line_start, w.column_start) != (object.name_line, object.name_column_start))
    THEN object.value_type ->> 0
  END"#;

static KNOWN_OBJECTS: LazyLock<String> = LazyLock::new(|| {
    format!(
        include_str!("known_objects.sql"),
        type_name = TYPE_NAME,
        is_static = IS_STATIC,
        is_private = IS_PRIVATE,
    )
});

struct FoundUse {
    reference_id: Option<i64>,
    place: Place,
    column_start: u32,
    is_bound: bool,
}

/// What is known about the object before `.name`.
struct KnownObject {
    type_id: Option<i64>,
    is_class: bool,
    member_id: Option<i64>,
    is_class_itself: bool,
}

/// From the strongest to the weakest.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Certainty {
    Sure,
    ByName,
    OfAnotherClass,
}

#[derive(Clone, Debug)]
pub(crate) struct PropertyUse {
    pub(crate) place: Place,
    pub(crate) column_start: u32,
    /// Only the name fits.
    pub(crate) by_name: bool,
}

#[derive(Debug, Default)]
pub(crate) struct PropertyUses {
    pub(crate) uses: Vec<PropertyUse>,
    pub(crate) lines_of_other_classes: usize,
    pub(crate) is_cut: bool,
}

pub(crate) fn find_property_uses(
    db: &Connection,
    target_ids: &[i64],
    limit: usize,
    lines_of_callers: &FxHashSet<Place>,
) -> rusqlite::Result<PropertyUses> {
    let targets = json(target_ids);
    let types = Types::read(db, target_ids)?;
    let mut lines: IndexMap<Place, (u32, Certainty)> = IndexMap::new();
    for page in 0.. {
        let params = params![targets, types.are_of_interface, page * READ_AT_ONCE];
        let found = rows(db, &USES_OF_NAME, params, |row| {
            Ok(FoundUse {
                reference_id: row.get(0)?,
                place: Place::read(row, 1)?,
                column_start: row.get(3)?,
                is_bound: row.get(4)?,
            })
        })?;
        let is_last = found.len() < READ_AT_ONCE;
        let objects = read_known_objects(db, &found)?;
        for found in found {
            if lines_of_callers.contains(&found.place) {
                continue;
            }
            let certainty = if found.is_bound {
                Certainty::Sure
            } else {
                let objects = found.reference_id.and_then(|id| objects.get(&id));
                types.certainty_of(objects.map_or(&[], Vec::as_slice))
            };
            let line = (found.column_start, certainty);
            let known = lines.entry(found.place).or_insert(line);
            if certainty < known.1 {
                *known = line;
            }
        }
        let is_listed = |certainty: Certainty| certainty != Certainty::OfAnotherClass;
        let listed = lines.values().filter(|(_, certainty)| is_listed(*certainty)).count();
        let is_cut = listed > limit;
        if is_cut || is_last {
            let lines_of_other_classes = lines.len() - listed;
            let listed = lines.into_iter().filter(|(_, (_, certainty))| is_listed(*certainty));
            let uses = listed.take(limit).map(|(place, (column_start, certainty))| PropertyUse {
                place,
                column_start,
                by_name: certainty == Certainty::ByName,
            });
            return Ok(PropertyUses { uses: uses.collect(), lines_of_other_classes, is_cut });
        }
    }
    unreachable!("the pages end")
}

/// The classes and interfaces that have the property, above and below.
struct Types {
    targets: FxHashSet<i64>,
    related: FxHashSet<i64>,
    are_of_interface: bool,
    are_of_class: bool,
}

impl Types {
    fn read(db: &Connection, target_ids: &[i64]) -> rusqlite::Result<Self> {
        let types: Vec<(i64, bool, bool)> = rows(db, RELATED_TYPES, [json(target_ids)], |row| {
            Ok((row.get(0)?, row.get_ref(1)?.as_str()? == "interface", row.get(2)?))
        })?;
        let mut owners = types.iter().filter(|(_, _, is_owner)| *is_owner).peekable();
        let has_owner = owners.peek().is_some();
        let are_of_interface = owners.any(|(_, is_interface, _)| *is_interface);
        Ok(Self {
            targets: target_ids.iter().copied().collect(),
            related: types.iter().map(|(id, ..)| *id).collect(),
            are_of_interface,
            are_of_class: has_owner && !are_of_interface,
        })
    }

    fn certainty_of(&self, objects: &[KnownObject]) -> Certainty {
        let is_target = |object: &KnownObject| {
            object.member_id.is_some_and(|member| self.targets.contains(&member))
        };
        if objects.iter().any(is_target) {
            return Certainty::Sure;
        }
        let is_of_another = |object: &KnownObject| {
            object.type_id.is_some_and(|id| !self.related.contains(&id))
                && object.is_class
                && (object.member_id.is_some() || object.is_class_itself)
        };
        if self.are_of_class && !objects.is_empty() && objects.iter().all(is_of_another) {
            Certainty::OfAnotherClass
        } else {
            Certainty::ByName
        }
    }
}

fn read_known_objects(
    db: &Connection,
    uses: &[FoundUse],
) -> rusqlite::Result<FxHashMap<i64, Vec<KnownObject>>> {
    let ids: Vec<_> = uses.iter().filter_map(|found| found.reference_id).collect();
    let mut objects: FxHashMap<i64, Vec<KnownObject>> = FxHashMap::default();
    let read = rows(db, &KNOWN_OBJECTS, [json(&ids)], |row| {
        let object = KnownObject {
            type_id: row.get(1)?,
            is_class: row.get_ref(2)?.as_str_or_null()? == Some("class"),
            member_id: row.get(3)?,
            is_class_itself: row.get(4)?,
        };
        Ok((row.get(0)?, object))
    })?;
    for (id, object) in read {
        objects.entry(id).or_default().push(object);
    }
    Ok(objects)
}
