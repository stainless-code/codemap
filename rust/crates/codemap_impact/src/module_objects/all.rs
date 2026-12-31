use std::collections::BTreeMap;
use std::rc::Rc;

use codemap_db::{MODULE_OBJECT_USES, has_query_table, while_writable};
use indexmap::{IndexMap, IndexSet};
use rusqlite::Connection;
use rustc_hash::{FxBuildHasher, FxHashMap};

use super::queries::{LOCALS_OUTSIDE_MOCKS, MODULES};
use super::{ANY_EXPORT, Exports, Space, find_uses, patterns};
use crate::place::Place;
use crate::sql::rows;

/// That a file uses an export of `module` through its object.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModuleObjectUse {
    pub module: String,
    /// `*` if it can use all of them.
    pub name: String,
    /// The first such place in its file.
    pub place: Place,
}

/// Makes the table `module_object_uses`, unless this connection has it already.
pub fn add_module_object_uses(db: &Connection) -> rusqlite::Result<()> {
    if has_query_table(db, "module_object_uses")? {
        return Ok(());
    }
    while_writable(db, || {
        let uses = all_module_object_uses(db)?;
        db.execute_batch(MODULE_OBJECT_USES)?;
        let mut insert = db.prepare("INSERT INTO temp.module_object_uses VALUES (?, ?, ?, ?)")?;
        for found in uses {
            insert.execute((
                found.module,
                found.name,
                found.place.file_path,
                found.place.line_start,
            ))?;
        }
        Ok(())
    })
}

/// The uses in the whole project, by module, name and file: the rows of the
/// table `module_object_uses`.
pub fn all_module_object_uses(db: &Connection) -> rusqlite::Result<Vec<ModuleObjectUse>> {
    let files: Vec<String> = rows(db, "SELECT path FROM files", [], |row| row.get(0))?;
    let files: Vec<_> = files.iter().map(String::as_str).collect();
    let by_pattern = patterns::find_loads(db, &files)?;
    let all = All::read(db, by_pattern.iter().map(|(module, _)| &**module))?;
    let found = find_uses(db, &LOCALS_OUTSIDE_MOCKS, &all, &by_pattern)?;
    let uses = found.uses.into_iter().map(|(export, found)| (export, found.place));
    let mut first: BTreeMap<(Rc<str>, Rc<str>, String), u32> = BTreeMap::new();
    for ((module, name), place) in found.loaded.into_iter().chain(uses).chain(found.unclear) {
        let line = first.entry((module, name, place.file_path)).or_insert(place.line_start);
        *line = place.line_start.min(*line);
    }
    let uses = first.into_iter().map(|((module, name, file_path), line_start)| ModuleObjectUse {
        module: module.to_string(),
        name: name.to_string(),
        place: Place { file_path, line_start },
    });
    Ok(uses.collect())
}

/// The modules behind the names of a file.
type Inside = IndexMap<Rc<str>, Vec<Inner>>;

struct Inner {
    module: Rc<str>,
    /// See `Path` in `wanted`.
    is_internal: bool,
}

/// Every export of every module that something gets as an object.
struct All {
    modules: IndexSet<Rc<str>, FxBuildHasher>,
    /// For `export * as api from "./api"`, by file.
    inside: FxHashMap<Rc<str>, Inside>,
    any: Rc<str>,
}

/// The modules whose object this is. Mostly one, but `api` may come from two.
#[derive(Clone)]
struct Names {
    modules: Rc<[Rc<str>]>,
    /// The export that this is itself.
    ends: Rc<[(Rc<str>, Rc<str>)]>,
}

impl All {
    fn read<'a>(
        db: &Connection,
        loaded_by_pattern: impl Iterator<Item = &'a str>,
    ) -> rusqlite::Result<Self> {
        let mut all = Self {
            modules: loaded_by_pattern.map(Rc::from).collect(),
            inside: FxHashMap::default(),
            any: ANY_EXPORT.into(),
        };
        let found: Vec<(String, Option<String>, Option<String>, bool)> =
            rows(db, &MODULES, [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)))?;
        for (module, file, name, is_internal) in found {
            let module: Rc<str> = module.into();
            all.modules.insert(Rc::clone(&module));
            if let (Some(file), Some(name)) = (file, name) {
                let names = all.inside.entry(file.into()).or_default();
                names.entry(name.into()).or_default().push(Inner { module, is_internal });
            }
        }
        Ok(all)
    }
}

impl Exports for All {
    type Export = (Rc<str>, Rc<str>);
    type Names = Names;

    fn modules(&self) -> impl Iterator<Item = &str> {
        self.modules.iter().map(|module| &**module)
    }

    fn module(&self, path: &str) -> Option<Names> {
        let module = self.modules.get(path)?;
        Some(Names { modules: [Rc::clone(module)].into(), ends: [].into() })
    }

    fn member(&self, names: &Names, name: &str) -> Option<Names> {
        let name: Rc<str> = name.into();
        let inner = |module: &Rc<str>| self.inside.get(module).and_then(|names| names.get(&name));
        Some(Names {
            modules: names
                .modules
                .iter()
                .filter_map(inner)
                .flatten()
                .map(|inner| Rc::clone(&inner.module))
                .collect(),
            ends: names
                .modules
                .iter()
                .map(|module| (Rc::clone(module), Rc::clone(&name)))
                .collect(),
        })
    }

    fn ends(&self, names: &Names) -> Vec<Self::Export> {
        names.ends.to_vec()
    }

    /// Also everything in the modules that these ones export as objects.
    fn below(&self, names: &Names) -> Vec<Self::Export> {
        let mut reached: IndexSet<Rc<str>> = names.modules.iter().cloned().collect();
        let mut next = 0;
        while let Some(module) = reached.get_index(next) {
            let inner = self.inside.get(module).into_iter().flat_map(IndexMap::values);
            let inner = inner.flatten().filter(|inner| !inner.is_internal);
            let inner: Vec<_> = inner.map(|inner| Rc::clone(&inner.module)).collect();
            reached.extend(inner);
            next += 1;
        }
        reached.into_iter().map(|module| (module, Rc::clone(&self.any))).collect()
    }

    fn has_below(&self, names: &Names) -> bool {
        !names.modules.is_empty()
    }

    fn is_in(&self, _: &Self::Export, _: Space) -> bool {
        true
    }
}
