use std::sync::LazyLock;

use indexmap::IndexMap;
use rusqlite::Connection;
use rustc_hash::{FxBuildHasher, FxHashMap};

use super::Space;
use super::queries::PATHS;
use crate::sql::json;

/// Stands for all names of a module.
const ANY_EXPORT: &str = "*";

/// The wanted exports below the modules that offer them: in `index.ts` with
/// `export * as api from "./api"`, `save` stands below `api`.
pub(super) struct Wanted {
    modules: IndexMap<String, Names, FxBuildHasher>,
    nodes: Vec<Node>,
}

/// One object in [`Wanted`]: a module, or what one of its names leads to.
#[derive(Clone, Copy, Debug)]
pub(super) struct Names(usize);

#[derive(Default)]
struct Node {
    ends: Vec<Export>,
    below: Vec<Export>,
    members: FxHashMap<String, Names>,
}

#[derive(Clone, Copy)]
pub(super) struct Export {
    pub(super) symbol_id: i64,
    /// Nothing for a class, which is both a type and a value.
    space: Option<Space>,
}

impl Export {
    pub(super) fn is_in(self, space: Space) -> bool {
        self.space.is_none_or(|own| own == space)
    }
}

impl Wanted {
    pub(super) fn read(db: &Connection, symbol_ids: &[i64]) -> rusqlite::Result<Self> {
        let mut wanted = Self { modules: IndexMap::default(), nodes: Vec::new() };
        let mut statement = db.prepare_cached(LazyLock::force(&PATHS))?;
        let mut rows = statement.query([json(symbol_ids)])?;
        while let Some(row) = rows.next()? {
            let space = match row.get_ref(3)?.as_str_or_null()? {
                Some("type") => Some(Space::Type),
                Some(_) => Some(Space::Value),
                None => None,
            };
            let export = Export { symbol_id: row.get(0)?, space };
            wanted.add(row.get(1)?, row.get_ref(2)?.as_str()?, export);
        }
        Ok(wanted)
    }

    fn add(&mut self, module: String, path: &str, export: Export) {
        let mut names = self.module(&module).unwrap_or_else(|| {
            let names = self.new_names();
            self.modules.insert(module, names);
            names
        });
        for name in path.split('.') {
            self.nodes[names.0].below.push(export);
            names = self.member(names, name).unwrap_or_else(|| {
                let next = self.new_names();
                self.nodes[names.0].members.insert(name.to_owned(), next);
                next
            });
        }
        self.nodes[names.0].ends.push(export);
    }

    fn new_names(&mut self) -> Names {
        self.nodes.push(Node::default());
        Names(self.nodes.len() - 1)
    }

    pub(super) fn modules(&self) -> impl Iterator<Item = &str> {
        self.modules.keys().map(String::as_str)
    }

    pub(super) fn module(&self, path: &str) -> Option<Names> {
        self.modules.get(path).copied()
    }

    /// The exports that this very object is.
    pub(super) fn ends(&self, names: Names) -> &[Export] {
        &self.nodes[names.0].ends
    }

    /// The exports that whoever holds this object can reach.
    pub(super) fn below(&self, names: Names) -> &[Export] {
        &self.nodes[names.0].below
    }

    pub(super) fn member(&self, names: Names, name: &str) -> Option<Names> {
        self.nodes[names.0].members.get(name).copied()
    }

    /// What a load takes: `*`, `save`, or `api.save`.
    pub(super) fn taken(&self, module: Names, taken: &str) -> Option<Names> {
        if taken == ANY_EXPORT {
            return Some(module);
        }
        taken.split('.').try_fold(module, |names, name| self.member(names, name))
    }

    pub(super) fn ends_along(&self, module: Names, taken: &str) -> Vec<Export> {
        let mut found = Vec::new();
        let mut names = module;
        for name in taken.split('.') {
            let Some(next) = self.member(names, name) else { break };
            found.extend_from_slice(self.ends(next));
            names = next;
        }
        found
    }
}
