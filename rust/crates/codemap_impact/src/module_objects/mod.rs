//! Uses of an export through the object of its file: `import * as api from
//! "./api"` and `api.save()`, `await import("./api")`, `require("./api").save`.

mod patterns;
mod queries;
mod wanted;

use std::cell::RefCell;

use indexmap::IndexMap;
use rusqlite::Connection;
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};

use crate::place::Place;
use crate::sql::{json, rows};
use queries::{LOCAL_REFERENCES, LOCALS, MEMBERS};
use wanted::{Export, Names, Wanted};

/// A use that can't be told: the whole object is handed on.
#[derive(Clone, Debug)]
pub struct Use {
    pub symbol_id: i64,
    pub place: Place,
}

#[derive(Clone, Debug)]
pub struct NamedUse {
    pub symbol_id: i64,
    pub place: Place,
    pub column_start: u32,
    pub name: String,
    /// `api.save` for the `save` in it.
    pub written: String,
    /// The row in `references`, if there is one of its own.
    pub reference_id: Option<i64>,
    pub is_closing_tag: bool,
}

#[derive(Clone, Debug, Default)]
pub struct ModuleObjectUses {
    pub uses: Vec<NamedUse>,
    pub unclear: Vec<Use>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Space {
    Type,
    Value,
}

/// Where a file gets hold of the object of a module, or of a part of it.
struct Local {
    module: String,
    /// `*` for the whole object, else the names that lead to the part.
    taken: String,
    place: Place,
    local_name: Option<String>,
    local_symbol_id: Option<i64>,
    /// What `lazy(() => import("./page"))` loads.
    default_source: Option<String>,
    column_start: Option<u32>,
}

/// A name in the code that stands for an object whose parts are wanted.
#[derive(Clone)]
struct ModuleObject {
    reference_id: i64,
    place: Place,
    column_start: u32,
    name: String,
    written: String,
    space: Space,
    is_closing_tag: bool,
    /// What `const { save } = api` takes, as JSON.
    taken_members: Option<String>,
    names: Names,
}

/// The `save` in `api.save`.
#[derive(Clone, Debug)]
pub(crate) struct Member {
    pub(crate) id: i64,
    pub(crate) name: String,
    line_start: u32,
    column_start: u32,
}

/// Remembers what it found, because an answer asks for the same symbols again.
pub(crate) struct ModuleObjectSearch<'db> {
    db: &'db Connection,
    known: RefCell<Known>,
}

#[derive(Default)]
struct Known {
    searched: FxHashSet<i64>,
    found: ModuleObjectUses,
}

impl<'db> ModuleObjectSearch<'db> {
    pub(crate) fn new(db: &'db Connection) -> Self {
        Self { db, known: RefCell::default() }
    }

    pub(crate) fn find(&self, symbol_ids: &[i64]) -> rusqlite::Result<ModuleObjectUses> {
        let mut known = self.known.borrow_mut();
        let mut missing = Vec::new();
        for id in symbol_ids {
            if known.searched.insert(*id) {
                missing.push(*id);
            }
        }
        if !missing.is_empty() {
            let found = find_module_object_uses(self.db, &missing)?;
            known.found.uses.extend(found.uses);
            known.found.unclear.extend(found.unclear);
        }
        let wanted: FxHashSet<_> = symbol_ids.iter().collect();
        let (uses, unclear) = (known.found.uses.iter(), known.found.unclear.iter());
        Ok(ModuleObjectUses {
            uses: uses.filter(|found| wanted.contains(&found.symbol_id)).cloned().collect(),
            unclear: unclear.filter(|found| wanted.contains(&found.symbol_id)).cloned().collect(),
        })
    }
}

pub fn find_module_object_uses(
    db: &Connection,
    symbol_ids: &[i64],
) -> rusqlite::Result<ModuleObjectUses> {
    let wanted = Wanted::read(db, symbol_ids)?;
    let by_pattern = patterns::find_loads(db, &wanted)?;
    let locals = read_locals(db, &wanted)?;
    let mut found = ModuleObjectUses::default();
    for local in &locals {
        add_unnamed_load(&wanted, local, &mut found);
    }
    for (module, place) in &by_pattern {
        let names = wanted.module(module).expect("one of the wanted modules");
        found.add_unclear(wanted.below(names), None, place);
    }
    let mut objects = read_local_references(db, &wanted, &locals)?;
    while !objects.is_empty() {
        let open = objects.iter().filter(|object| !wanted.below(object.names).is_empty());
        let members = read_members(db, open.map(|object| (object.reference_id, &*object.written)))?;
        let mut inner = Vec::new();
        for object in objects {
            let member = members.get(&object.reference_id);
            inner.extend(follow(&wanted, object, member, &mut found));
        }
        objects = inner;
    }
    Ok(found)
}

/// `import("./api")` whose value gets no name that could be followed.
fn add_unnamed_load(wanted: &Wanted, local: &Local, found: &mut ModuleObjectUses) {
    if local.local_name.is_some() {
        return;
    }
    let module = wanted.module(&local.module).expect("one of the wanted modules");
    if let Some(name) = &local.default_source {
        for export in wanted.ends_along(module, &local.taken) {
            found.uses.push(NamedUse {
                symbol_id: export.symbol_id,
                place: local.place.clone(),
                column_start: local.column_start.unwrap_or(0),
                name: name.clone(),
                written: name.clone(),
                reference_id: None,
                is_closing_tag: false,
            });
        }
    }
    if let Some(names) = wanted.taken(module, &local.taken) {
        found.add_unclear(wanted.below(names), None, &local.place);
    }
}

/// Notes the uses in `object`, and gives the part of it that stands behind it.
fn follow(
    wanted: &Wanted,
    object: ModuleObject,
    member: Option<&Member>,
    found: &mut ModuleObjectUses,
) -> Option<ModuleObject> {
    let ModuleObject { names, space, .. } = object;
    found.add_uses(wanted.ends(names), &object, &object.written, Some(object.reference_id));
    let Some(member) = member else {
        let Some(taken) = &object.taken_members else {
            found.add_unclear(wanted.below(names), Some(space), &object.place);
            return None;
        };
        let taken: Vec<String> = serde_json::from_str(taken).expect("a list of names");
        for name in taken {
            if let Some(names) = wanted.member(names, &name) {
                found.add_uses(wanted.ends(names), &object, &name, None);
                found.add_unclear(wanted.below(names), Some(space), &object.place);
            }
        }
        return None;
    };
    Some(ModuleObject {
        names: wanted.member(names, &member.name)?,
        reference_id: member.id,
        place: Place { line_start: member.line_start, ..object.place },
        column_start: member.column_start,
        name: member.name.clone(),
        written: format!("{}.{}", object.written, member.name),
        taken_members: None,
        ..object
    })
}

impl ModuleObjectUses {
    fn add_uses(
        &mut self,
        exports: &[Export],
        object: &ModuleObject,
        written: &str,
        reference_id: Option<i64>,
    ) {
        let of_space = exports.iter().filter(|export| export.is_in(object.space));
        self.uses.extend(of_space.map(|export| NamedUse {
            symbol_id: export.symbol_id,
            place: object.place.clone(),
            column_start: object.column_start,
            name: object.name.clone(),
            written: written.to_owned(),
            reference_id,
            is_closing_tag: reference_id.is_some() && object.is_closing_tag,
        }));
    }

    /// Without a `space`, only values count: a load gives no type.
    fn add_unclear(&mut self, exports: &[Export], space: Option<Space>, place: &Place) {
        let of_space = exports.iter().filter(|export| export.is_in(space.unwrap_or(Space::Value)));
        self.unclear.extend(
            of_space.map(|export| Use { symbol_id: export.symbol_id, place: place.clone() }),
        );
    }
}

fn read_locals(db: &Connection, wanted: &Wanted) -> rusqlite::Result<Vec<Local>> {
    let modules: Vec<_> = wanted.modules().collect();
    rows(db, &LOCALS, [json(&modules)], |row| {
        Ok(Local {
            module: row.get(0)?,
            taken: row.get(1)?,
            place: Place::read(row, 2)?,
            local_name: row.get(4)?,
            local_symbol_id: row.get(5)?,
            default_source: row.get(6)?,
            column_start: row.get(7)?,
        })
    })
}

fn read_local_references(
    db: &Connection,
    wanted: &Wanted,
    locals: &[Local],
) -> rusqlite::Result<Vec<ModuleObject>> {
    type Key = (String, String, Option<i64>);
    let mut names_of: IndexMap<Key, Vec<Names>, FxBuildHasher> = IndexMap::default();
    for local in locals {
        let Some(name) = &local.local_name else { continue };
        let module = wanted.module(&local.module).expect("one of the wanted modules");
        if let Some(names) = wanted.taken(module, &local.taken) {
            let key = (local.place.file_path.clone(), name.clone(), local.local_symbol_id);
            names_of.entry(key).or_default().push(names);
        }
    }
    let keys: Vec<_> = names_of.keys().collect();
    let mut found = Vec::new();
    let mut statement = db.prepare_cached(&LOCAL_REFERENCES)?;
    let mut rows = statement.query([json(&keys)])?;
    while let Some(row) = rows.next()? {
        let (place, name): (_, String) = (Place::read(row, 1)?, row.get(4)?);
        let key = (place.file_path, name, row.get(7)?);
        let names = &names_of[&key];
        let (file_path, name, _) = key;
        let object = ModuleObject {
            reference_id: row.get(0)?,
            place: Place { file_path, line_start: place.line_start },
            column_start: row.get(3)?,
            written: name.clone(),
            name,
            space: if row.get(5)? { Space::Type } else { Space::Value },
            is_closing_tag: row.get(6)?,
            taken_members: row.get(8)?,
            names: names[0],
        };
        found.extend(names.iter().map(|names| ModuleObject { names: *names, ..object.clone() }));
    }
    Ok(found)
}

/// The member behind each object: its row in `references`, and how it is written.
pub(crate) fn read_members<'a>(
    db: &Connection,
    objects: impl Iterator<Item = (i64, &'a str)>,
) -> rusqlite::Result<FxHashMap<i64, Member>> {
    let objects: Vec<_> = objects.collect();
    if objects.is_empty() {
        return Ok(FxHashMap::default());
    }
    let members = rows(db, MEMBERS, [json(&objects)], |row| {
        let member = Member {
            id: row.get(1)?,
            name: row.get(2)?,
            line_start: row.get(3)?,
            column_start: row.get(4)?,
        };
        Ok((row.get(0)?, member))
    })?;
    Ok(members.into_iter().collect())
}
