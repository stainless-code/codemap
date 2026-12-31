//! Uses of an export through the object of its file: `import * as api from
//! "./api"` and `api.save()`, `await import("./api")`, `require("./api").save`.

mod all;
pub(crate) mod patterns;
mod queries;
mod wanted;

use std::cell::RefCell;

use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};

use crate::place::Place;
use crate::sql::{json, rows};
pub use all::{ModuleObjectUse, add_module_object_uses, all_module_object_uses};
use queries::{LOCAL_REFERENCES, LOCALS, MEMBERS, PATHS};
use wanted::Wanted;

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

/// The exports that a search is for, below the modules that offer them.
trait Exports {
    type Export: Clone;
    /// One object: a module, or what one of its names leads to.
    type Names: Clone;

    fn modules(&self) -> impl Iterator<Item = &str>;
    fn module(&self, path: &str) -> Option<Self::Names>;
    fn member(&self, names: &Self::Names, name: &str) -> Option<Self::Names>;
    /// The exports that this very object is.
    fn ends(&self, names: &Self::Names) -> Vec<Self::Export>;
    /// The exports that whoever holds this object can reach.
    fn below(&self, names: &Self::Names) -> Vec<Self::Export>;
    fn has_below(&self, names: &Self::Names) -> bool;
    fn is_in(&self, export: &Self::Export, space: Space) -> bool;

    /// What a load takes: `*`, `save`, or `api.save`.
    fn taken(&self, module: &Self::Names, taken: &str) -> Option<Self::Names> {
        if taken == ANY_EXPORT {
            return Some(module.clone());
        }
        taken.split('.').try_fold(module.clone(), |names, name| self.member(&names, name))
    }

    fn ends_along(&self, module: &Self::Names, taken: &str) -> Vec<Self::Export> {
        let mut found = Vec::new();
        let mut names = module.clone();
        for name in taken.split('.').take_while(|name| *name != ANY_EXPORT) {
            let Some(next) = self.member(&names, name) else { break };
            found.extend(self.ends(&next));
            names = next;
        }
        found
    }
}

/// Stands for all names of a module.
const ANY_EXPORT: &str = "*";

/// Where a file gets hold of the object of a module, or of a part of it.
struct Local {
    module: String,
    /// `*` for the whole object, else the names that lead to the part.
    taken: String,
    place: Place,
    name: Option<String>,
    symbol_id: Option<i64>,
    /// What `lazy(() => import("./page"))` loads.
    default_source: Option<String>,
    column_start: Option<u32>,
}

/// A name in the code that stands for an object whose parts are wanted.
#[derive(Clone)]
struct ModuleObject<Names> {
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

    /// Each symbol with a module that has it, and the name there: its own, or that
    /// of the object that holds it.
    pub(crate) fn names_in_modules(
        &self,
        symbol_ids: &[i64],
    ) -> rusqlite::Result<IndexSet<(i64, String, String)>> {
        let first = |path: String| path.split('.').next().unwrap_or_default().to_owned();
        self.db
            .prepare_cached(&PATHS)?
            .query_map([json(symbol_ids)], |row| {
                Ok((row.get(0)?, row.get(1)?, first(row.get(2)?)))
            })?
            .collect()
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
    let modules: Vec<_> = wanted.modules().collect();
    let by_pattern = patterns::find_loads(db, &modules)?;
    let found = find_uses(db, &LOCALS, &wanted, &by_pattern)?;
    let uses = found.uses.into_iter().map(|(export, found)| NamedUse {
        symbol_id: export.symbol_id,
        place: found.place,
        column_start: found.column_start,
        name: found.name,
        written: found.written,
        reference_id: found.reference_id,
        is_closing_tag: found.is_closing_tag,
    });
    let unclear = found.unclear.into_iter();
    Ok(ModuleObjectUses {
        uses: uses.collect(),
        unclear: unclear
            .map(|(export, place)| Use { symbol_id: export.symbol_id, place })
            .collect(),
    })
}

struct Found<Export> {
    /// Loads whose value gets a name of its own.
    loaded: Vec<(Export, Place)>,
    uses: Vec<(Export, FoundUse)>,
    unclear: Vec<(Export, Place)>,
}

#[derive(Clone)]
struct FoundUse {
    place: Place,
    column_start: u32,
    name: String,
    written: String,
    reference_id: Option<i64>,
    is_closing_tag: bool,
}

fn find_uses<T: Exports>(
    db: &Connection,
    locals: &str,
    exports: &T,
    by_pattern: &[(String, Place)],
) -> rusqlite::Result<Found<T::Export>> {
    let mut found = Found { loaded: Vec::new(), uses: Vec::new(), unclear: Vec::new() };
    let locals = read_locals(db, locals, exports)?;
    for local in &locals {
        found.add_load(exports, local);
    }
    for (module, place) in by_pattern {
        let names = exports.module(module).expect("one of the wanted modules");
        found.add_unclear(exports, &names, Space::Value, place);
    }
    let mut objects = read_local_references(db, exports, &locals)?;
    while !objects.is_empty() {
        let open = objects.iter().filter(|object| exports.has_below(&object.names));
        let members = read_members(db, open.map(|object| (object.reference_id, &*object.written)))?;
        let mut inner = Vec::new();
        for object in objects {
            let member = members.get(&object.reference_id);
            inner.extend(found.follow(exports, object, member));
        }
        objects = inner;
    }
    Ok(found)
}

impl<Export: Clone> Found<Export> {
    /// `import("./api")`. A value with a name is followed by that name.
    fn add_load<T: Exports<Export = Export>>(&mut self, exports: &T, local: &Local) {
        let module = exports.module(&local.module).expect("one of the wanted modules");
        let names = exports.taken(&module, &local.taken);
        if local.symbol_id.is_some() {
            let ends = names.iter().flat_map(|names| exports.ends(names));
            self.loaded.extend(ends.map(|export| (export, local.place.clone())));
        }
        if local.name.is_some() {
            return;
        }
        if let Some(name) = &local.default_source {
            let found = FoundUse {
                place: local.place.clone(),
                column_start: local.column_start.unwrap_or(0),
                name: name.clone(),
                written: name.clone(),
                reference_id: None,
                is_closing_tag: false,
            };
            let ends = exports.ends_along(&module, &local.taken).into_iter();
            self.uses.extend(ends.map(|export| (export, found.clone())));
        }
        if let Some(names) = names {
            // A load gives no type.
            self.add_unclear(exports, &names, Space::Value, &local.place);
        }
    }

    fn add_uses<T: Exports<Export = Export>>(
        &mut self,
        exports: &T,
        names: &T::Names,
        space: Space,
        found: &FoundUse,
    ) {
        let ends = exports.ends(names).into_iter();
        let of_space = ends.filter(|export| exports.is_in(export, space));
        self.uses.extend(of_space.map(|export| (export, found.clone())));
    }

    fn add_unclear<T: Exports<Export = Export>>(
        &mut self,
        exports: &T,
        names: &T::Names,
        space: Space,
        place: &Place,
    ) {
        let below = exports.below(names).into_iter();
        let of_space = below.filter(|export| exports.is_in(export, space));
        self.unclear.extend(of_space.map(|export| (export, place.clone())));
    }

    /// Notes the uses in `object`, and gives the part of it behind the next `.`.
    fn follow<T: Exports<Export = Export>>(
        &mut self,
        exports: &T,
        object: ModuleObject<T::Names>,
        member: Option<&Member>,
    ) -> Option<ModuleObject<T::Names>> {
        let use_as = |written: &str, reference_id: Option<i64>| FoundUse {
            place: object.place.clone(),
            column_start: object.column_start,
            name: object.name.clone(),
            written: written.to_owned(),
            reference_id,
            is_closing_tag: reference_id.is_some() && object.is_closing_tag,
        };
        let itself = use_as(&object.written, Some(object.reference_id));
        self.add_uses(exports, &object.names, object.space, &itself);
        let Some(member) = member else {
            let Some(taken) = &object.taken_members else {
                self.add_unclear(exports, &object.names, object.space, &object.place);
                return None;
            };
            let taken: Vec<String> = serde_json::from_str(taken).expect("a list of names");
            for name in taken {
                if let Some(names) = exports.member(&object.names, &name) {
                    self.add_uses(exports, &names, object.space, &use_as(&name, None));
                    self.add_unclear(exports, &names, object.space, &object.place);
                }
            }
            return None;
        };
        Some(ModuleObject {
            names: exports.member(&object.names, &member.name)?,
            reference_id: member.id,
            place: Place { line_start: member.line_start, ..object.place },
            column_start: member.column_start,
            name: member.name.clone(),
            written: format!("{}.{}", object.written, member.name),
            taken_members: None,
            space: object.space,
            is_closing_tag: object.is_closing_tag,
        })
    }
}

fn read_locals(db: &Connection, sql: &str, exports: &impl Exports) -> rusqlite::Result<Vec<Local>> {
    let modules: Vec<_> = exports.modules().collect();
    rows(db, sql, [json(&modules)], |row| {
        Ok(Local {
            module: row.get(0)?,
            taken: row.get(1)?,
            place: Place::read(row, 2)?,
            name: row.get(4)?,
            symbol_id: row.get(5)?,
            default_source: row.get(6)?,
            column_start: row.get(7)?,
        })
    })
}

fn read_local_references<T: Exports>(
    db: &Connection,
    exports: &T,
    locals: &[Local],
) -> rusqlite::Result<Vec<ModuleObject<T::Names>>> {
    type Key = (String, String, Option<i64>);
    let mut names_of: IndexMap<Key, Vec<T::Names>, FxBuildHasher> = IndexMap::default();
    for local in locals {
        let Some(name) = &local.name else { continue };
        let module = exports.module(&local.module).expect("one of the wanted modules");
        if let Some(names) = exports.taken(&module, &local.taken) {
            let key = (local.place.file_path.clone(), name.clone(), local.symbol_id);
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
        let all_names = &names_of[&key];
        let (file_path, name, _) = key;
        for names in all_names {
            found.push(ModuleObject {
                reference_id: row.get(0)?,
                place: Place { file_path: file_path.clone(), line_start: place.line_start },
                column_start: row.get(3)?,
                written: name.clone(),
                name: name.clone(),
                space: if row.get(5)? { Space::Type } else { Space::Value },
                is_closing_tag: row.get(6)?,
                taken_members: row.get(8)?,
                names: names.clone(),
            });
        }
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
