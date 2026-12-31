use std::sync::LazyLock;

use indexmap::IndexMap;
use rusqlite::Connection;
use rustc_hash::{FxBuildHasher, FxHashMap};

use super::queries::PATHS;
use super::{Exports, Space};
use crate::sql::json;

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

/// Below which names a module offers an export.
#[derive(Clone, Copy)]
struct Path<'a> {
    names: &'a str,
    /// A package of Python has its modules as names, because it loads them.
    /// Whoever gets the package means what it offers, not all of these.
    is_internal: bool,
}

#[derive(Clone, Copy)]
pub(super) struct Export {
    pub(super) symbol_id: i64,
    /// Nothing for a class, which is both a type and a value.
    space: Option<Space>,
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
            let path = Path { names: row.get_ref(2)?.as_str()?, is_internal: row.get(4)? };
            wanted.add(row.get(1)?, path, export);
        }
        Ok(wanted)
    }

    fn add(&mut self, module: String, path: Path, export: Export) {
        let mut names = self.module(&module).unwrap_or_else(|| {
            let names = self.new_names();
            self.modules.insert(module, names);
            names
        });
        for (at, name) in path.names.split('.').enumerate() {
            if at > 0 || !path.is_internal {
                self.nodes[names.0].below.push(export);
            }
            names = self.member(&names, name).unwrap_or_else(|| {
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
}

impl Exports for Wanted {
    type Export = Export;
    type Names = Names;

    fn modules(&self) -> impl Iterator<Item = &str> {
        self.modules.keys().map(String::as_str)
    }

    fn module(&self, path: &str) -> Option<Names> {
        self.modules.get(path).copied()
    }

    fn member(&self, names: &Names, name: &str) -> Option<Names> {
        self.nodes[names.0].members.get(name).copied()
    }

    fn ends(&self, names: &Names) -> Vec<Export> {
        self.nodes[names.0].ends.clone()
    }

    fn below(&self, names: &Names) -> Vec<Export> {
        self.nodes[names.0].below.clone()
    }

    fn has_below(&self, names: &Names) -> bool {
        !self.nodes[names.0].members.is_empty()
    }

    fn is_in(&self, export: &Export, space: Space) -> bool {
        export.space.is_none_or(|own| own == space)
    }
}
