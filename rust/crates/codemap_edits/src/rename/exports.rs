//! Which modules offer the symbol that gets a new name.

use std::cell::RefCell;
use std::rc::Rc;

use indexmap::IndexSet;
use rustc_hash::{FxHashMap, FxHashSet};

use super::modules::{Lookup, Module};

struct Export {
    name: String,
    source_name: Option<String>,
    /// `export … from`
    passes_on: bool,
    module: Option<Module>,
    line: u32,
    column: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct ExportPlace {
    pub(crate) file: String,
    pub(crate) line: u32,
    pub(crate) column: u32,
}

pub(crate) struct Exports<'a> {
    symbol: &'a str,
    /// The files that define it for the whole file.
    pub(crate) definitions: IndexSet<String>,
    lookup: &'a Lookup<'a>,
    by_file: RefCell<FxHashMap<Rc<str>, Rc<[Export]>>>,
    publishers: RefCell<FxHashMap<Rc<str>, bool>>,
    packages: RefCell<FxHashMap<Rc<str>, bool>>,
}

impl<'a> Exports<'a> {
    pub(crate) fn new(
        symbol: &'a str,
        definitions: IndexSet<String>,
        lookup: &'a Lookup<'a>,
    ) -> Self {
        Self {
            symbol,
            definitions,
            lookup,
            by_file: RefCell::default(),
            publishers: RefCell::default(),
            packages: RefCell::default(),
        }
    }

    fn of(&self, file: &str) -> Rc<[Export]> {
        if let Some(known) = self.by_file.borrow().get(file) {
            return Rc::clone(known);
        }
        let read = |row: &rusqlite::Row| {
            let source: Option<String> = row.get(2)?;
            let path: Option<String> = row.get(3)?;
            Ok(Export {
                name: row.get(0)?,
                source_name: row.get(1)?,
                passes_on: row.get(4)?,
                module: source
                    .and_then(|source| self.lookup.follow(file, &source, path.as_deref())),
                line: row.get(5)?,
                column: row.get(6)?,
            })
        };
        let exports: Rc<[Export]> = self
            .lookup
            .ask
            .list(
                "SELECT name, re_export_imported_name, re_export_source, re_export_resolved_path,
                        is_re_export, line_start, column_start
                 FROM exports WHERE file_path = ?",
                [file],
                read,
            )
            .into();
        self.by_file.borrow_mut().insert(file.into(), Rc::clone(&exports));
        exports
    }

    fn stars(&self, file: &str) -> Vec<Rc<str>> {
        let exports = self.of(file);
        let stars = exports.iter().filter(|export| export.name == "*");
        stars.filter_map(|export| export.module.as_ref()?.file.clone()).collect()
    }

    /// Whether the file exports the symbol under its name. The same rule as
    /// `published` in `rename-preview.sql`, and also over imports of own
    /// packages that don't lead to their source.
    pub(crate) fn publishes(&self, file: &str) -> bool {
        if let Some(known) = self.publishers.borrow().get(file) {
            return *known;
        }
        // Modules may re-export each other.
        self.publishers.borrow_mut().insert(file.into(), false);
        let exports = self.of(file);
        let mut named = exports.iter().filter(|export| export.name == self.symbol).peekable();
        let result = if named.peek().is_none() {
            exports.iter().any(|export| export.name == "*" && self.is_passed_on(export))
        } else {
            named.any(|export| {
                let source_name = export.source_name.as_deref();
                if export.passes_on {
                    source_name == Some(self.symbol) && self.is_passed_on(export)
                } else {
                    self.definitions.contains(file)
                        && source_name.is_none_or(|name| name == self.symbol)
                }
            })
        };
        self.publishers.borrow_mut().insert(file.into(), result);
        result
    }

    fn is_passed_on(&self, export: &Export) -> bool {
        export.module.as_ref().is_some_and(|module| !module.is_unknown() && self.offers(module))
    }

    fn package_offers(&self, folder: &Rc<str>) -> bool {
        if let Some(known) = self.packages.borrow().get(folder) {
            return *known;
        }
        self.packages.borrow_mut().insert(Rc::clone(folder), false);
        let barrels = self.lookup.ask.texts(
            "SELECT DISTINCT file_path FROM exports
             WHERE is_re_export = 1 AND re_export_imported_name = ?
             UNION SELECT file_path FROM exports WHERE is_re_export = 1 AND name = '*'",
            [self.symbol],
        );
        let result = self.definitions.iter().chain(&barrels).any(|file| {
            self.lookup.package_of(file).as_ref() == Some(folder) && self.publishes(file)
        });
        self.packages.borrow_mut().insert(Rc::clone(folder), result);
        result
    }

    /// Whether the symbol may be a member of this module.
    pub(crate) fn offers(&self, module: &Module) -> bool {
        module.is_unknown()
            || module.file.as_ref().is_some_and(|file| self.publishes(file))
            || module.package.as_ref().is_some_and(|package| self.package_offers(package))
    }

    /// The file behind `name` if that is a whole module: `export * as name from`.
    pub(crate) fn namespace(&self, file: &str, name: &str) -> Option<Rc<str>> {
        self.namespace_from(file, name, &mut FxHashSet::default())
    }

    fn namespace_from(
        &self,
        file: &str,
        name: &str,
        seen: &mut FxHashSet<(Rc<str>, String)>,
    ) -> Option<Rc<str>> {
        if !seen.insert((file.into(), name.to_owned())) {
            return None;
        }
        let exports = self.of(file);
        if let Some(export) = exports.iter().find(|export| export.name == name) {
            if !export.passes_on {
                let local = export.source_name.as_deref().unwrap_or(name);
                return self.imported_namespace(file, local);
            }
            let target = export.module.as_ref()?.file.clone()?;
            return match &export.source_name {
                None => Some(target),
                Some(name) => self.namespace_from(&target, name, seen),
            };
        }
        self.stars(file).iter().find_map(|target| self.namespace_from(target, name, seen))
    }

    /// `import * as name from`
    fn imported_namespace(&self, file: &str, name: &str) -> Option<Rc<str>> {
        let found = self.lookup.ask.list(
            "SELECT i.source, i.resolved_path
             FROM import_specifiers s JOIN imports i ON i.id = s.import_id
             WHERE s.file_path = ? AND s.local_name = ? AND s.kind = 'namespace'",
            [file, name],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
        );
        let (source, path) = found.first()?;
        self.lookup.follow(file, source, path.as_deref())?.file
    }

    pub(crate) fn place(&self, file: &str, name: &str) -> Option<ExportPlace> {
        self.place_from(file, name, &mut FxHashSet::default())
    }

    fn place_from(
        &self,
        file: &str,
        name: &str,
        seen: &mut FxHashSet<Rc<str>>,
    ) -> Option<ExportPlace> {
        if !seen.insert(file.into()) {
            return None;
        }
        let exports = self.of(file);
        if let Some(own) = exports.iter().find(|export| export.name == name) {
            return Some(ExportPlace { file: file.to_owned(), line: own.line, column: own.column });
        }
        self.stars(file).iter().find_map(|target| self.place_from(target, name, seen))
    }

    /// Whether the symbol is somewhere in this module, also in one of its
    /// namespaces.
    pub(crate) fn leads(&self, module: &Module) -> bool {
        let holds = |file: &Rc<str>| self.holds(file, &mut FxHashSet::default());
        module.file.as_ref().is_some_and(holds)
            || module.package.as_ref().is_some_and(|package| self.package_offers(package))
    }

    fn holds(&self, file: &str, seen: &mut FxHashSet<Rc<str>>) -> bool {
        if !seen.insert(file.into()) {
            return false;
        }
        self.publishes(file)
            || self.stars(file).iter().any(|target| self.holds(target, seen))
            || self.of(file).iter().any(|export| {
                let target =
                    if export.name == "*" { None } else { self.namespace(file, &export.name) };
                target.is_some_and(|target| self.holds(&target, seen))
            })
    }
}
