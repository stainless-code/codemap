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

/// Symbols, by their ids.
const TARGETS: &str =
    "SELECT s.id, s.name, s.parent_name, s.file_path, s.name_line, s.name_column_start
  FROM json_each(?) target CROSS JOIN symbols s ON s.id = target.value";

/// `[id of the type, name of the member]`. No symbol has this id.
const TARGETS_OF_TYPES: &str =
    "SELECT -1 AS id, target.value ->> 1 AS name, s.name AS parent_name, s.file_path,
    s.name_line, s.name_column_start
  FROM json_each(?) target CROSS JOIN symbols s ON s.id = target.value ->> 0";

static USES_OF_NAME: LazyLock<String> = LazyLock::new(|| uses_of_name(TARGETS));
static USES_OF_TYPE_MEMBER: LazyLock<String> = LazyLock::new(|| uses_of_name(TARGETS_OF_TYPES));

fn uses_of_name(targets: &str) -> String {
    format!(include_str!("uses_of_name.sql"), targets = targets, limit = READ_AT_ONCE)
}

/// Whose uses are looked for.
#[derive(Clone, Copy)]
pub(crate) enum Wanted<'a> {
    /// Members of classes and interfaces.
    Ids(&'a [i64]),
    /// The member with that name of each `type`.
    OfTypes { types: &'a [i64], name: &'a str },
}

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

/// The tags of these components that have the attribute: `total` for the prop, and
/// `…spread` for `v-bind="rest"`.
const TAGS_WITH: &str = r#"
  SELECT DISTINCT a.file_path, a.line, a.column_start FROM (
    SELECT e.file_path, a.line, a.column_start
    FROM json_each(?1) component
    CROSS JOIN bindings b ON b.resolved_symbol_id = component.value
    CROSS JOIN "references" r ON r.id = b.reference_id AND r.kind = 'jsx'
    CROSS JOIN jsx_elements e ON e.file_path = r.file_path
      AND e.line_start = r.line_start AND e.column_start = r.column_start
    CROSS JOIN jsx_attributes a ON a.element_id = e.id AND a.name = ?2
  ) a
  ORDER BY 1, 2, 3
  LIMIT ?3"#;

pub(crate) fn find_tags_with(
    db: &Connection,
    components: &[i64],
    attribute: &str,
    limit: usize,
) -> rusqlite::Result<PropertyUses> {
    let mut uses = rows(db, TAGS_WITH, params![json(components), attribute, limit + 1], |row| {
        Ok(PropertyUse { place: Place::read(row, 0)?, column_start: row.get(2)?, by_name: false })
    })?;
    let is_cut = uses.len() > limit;
    uses.truncate(limit);
    Ok(PropertyUses { uses, is_cut, ..PropertyUses::default() })
}

pub(crate) fn find_property_uses(
    db: &Connection,
    wanted: Wanted,
    limit: usize,
    lines_of_callers: &FxHashSet<Place>,
) -> rusqlite::Result<PropertyUses> {
    let (query, targets, types) = match wanted {
        Wanted::Ids(ids) => (&*USES_OF_NAME, json(ids), Types::read(db, ids)?),
        Wanted::OfTypes { types, name } => {
            let targets: Vec<_> = types.iter().map(|id| (id, name)).collect();
            (&*USES_OF_TYPE_MEMBER, json(&targets), Types::themselves(types))
        }
    };
    let mut lines: IndexMap<Place, (u32, Certainty)> = IndexMap::new();
    for page in 0.. {
        let params = params![targets, types.are_of_interface, page * READ_AT_ONCE];
        let found = rows(db, query, params, |row| {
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
    /// Each `type` that has it, if its members are no symbols.
    without_symbols: FxHashSet<i64>,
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
            without_symbols: FxHashSet::default(),
            related: types.iter().map(|(id, ..)| *id).collect(),
            are_of_interface,
            are_of_class: has_owner && !are_of_interface,
        })
    }

    /// The attributes of JSX count, as for an interface: a `type` can hold properties too.
    fn themselves(types: &[i64]) -> Self {
        Self {
            targets: FxHashSet::default(),
            without_symbols: types.iter().copied().collect(),
            related: FxHashSet::default(),
            are_of_interface: true,
            are_of_class: false,
        }
    }

    fn certainty_of(&self, objects: &[KnownObject]) -> Certainty {
        let is_target = |object: &KnownObject| {
            object.member_id.is_some_and(|member| self.targets.contains(&member))
                || object.type_id.is_some_and(|id| self.without_symbols.contains(&id))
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
