//! Which file and which item a path of Rust leads to, `crate::lines::locate`. See
//! `README.md`.

mod members;
mod packages;
mod rows;
mod tree;

use std::path::Path;

pub use members::Member;

use rusqlite::Connection;
use rustc_hash::FxHashSet;

use members::Members;
use packages::Packages;
pub use packages::what_counts;
pub use rows::Kind;
use rows::{Item, Name, Sources, count};
use tree::Tree;

/// The crates of a project, as its manifests and its index say. No Cargo is asked.
#[derive(Debug, Default)]
pub struct Crates {
    packages: Packages,
    sources: Sources,
    tree: Tree,
    members: Members,
    said: String,
}

/// What a path leads to.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Found<'a> {
    /// Of one name, there can be several: a module, a type, a function and a macro, and
    /// each once more for another system.
    pub items: Vec<Declared<'a>>,
    /// A module of the project: its file, and the scope of a module that is written in
    /// a file.
    pub module: Option<&'a str>,
    /// The names behind the item: `new` of `Store::new`.
    pub rest: Vec<&'a str>,
}

impl<'a> Found<'a> {
    /// Under `#[cfg(…)]`, there can be one for each system. In one file, the first one
    /// stands for all. In several, nobody knows which one it is.
    fn of_kind(&self, is_wanted: impl Fn(Kind) -> bool) -> Option<Declared<'a>> {
        let mut found = self.items.iter().filter(|item| is_wanted(item.kind));
        let first = found.next()?;
        found.all(|other| other.file == first.file).then_some(*first)
    }

    /// The type or the trait, also if names are left behind it.
    pub fn owner(&self) -> Option<Declared<'a>> {
        self.of_kind(|kind| matches!(kind, Kind::Type | Kind::Alias | Kind::Trait))
    }

    pub fn type_itself(&self) -> Option<Declared<'a>> {
        self.owner().filter(|_| self.rest.is_empty())
    }

    pub fn trait_itself(&self) -> Option<Declared<'a>> {
        self.of_kind(|kind| kind == Kind::Trait).filter(|_| self.rest.is_empty())
    }

    /// A function or a constant. `Pair` of `struct Pair(u8);` is one, too.
    pub fn value(&self) -> Option<Declared<'a>> {
        let value = self.of_kind(|kind| kind == Kind::Value);
        value.or_else(|| self.of_kind(|kind| kind == Kind::Type)).filter(|_| self.rest.is_empty())
    }

    pub fn macro_itself(&self) -> Option<Declared<'a>> {
        self.of_kind(|kind| kind == Kind::Macro).filter(|_| self.rest.is_empty())
    }
}

/// `symbols.id` with its file.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Declared<'a> {
    pub file: &'a str,
    pub id: i64,
    pub kind: Kind,
}

/// Where a path ends that leads to no item.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outside<'a> {
    /// `std`, `core` and the like.
    StandardLibrary,
    /// A package from elsewhere, by its name in the code.
    Package,
    /// The module should have it. A macro may write it.
    MissingIn(&'a str),
    Unknown,
}

/// A name, an item or a module at a step of the way.
#[derive(Clone, Debug, Default)]
struct Step {
    items: Vec<(usize, Item)>,
    modules: Vec<usize>,
    /// Names behind the items: `Small` for `use Kind::Small`.
    rest: Vec<Name>,
    /// The first name of a way that leads to a package from elsewhere: `std` for `io`
    /// after `use std::io`.
    outside: Option<Name>,
    /// The module that should have the name, and hasn't. A macro may write it there.
    missing_in: Option<usize>,
}

impl Step {
    fn is_empty(&self) -> bool {
        self.items.is_empty() && self.modules.is_empty() && self.outside.is_none()
    }

    /// What stands first has the name. `use thiserror::Error` beside `enum Error` is a
    /// macro.
    fn add(&mut self, other: Self) {
        if self.items.is_empty() {
            (self.items, self.rest) = (other.items, other.rest);
        } else if other.rest.is_empty() && self.rest.is_empty() {
            self.items.extend(other.items);
        }
        self.modules.extend(other.modules);
        self.outside = self.outside.or(other.outside);
        self.missing_in = self.missing_in.or(other.missing_in);
    }
}

/// The names that somebody is looking for, so that a circle of `use` ends.
type Open = FxHashSet<(usize, Name)>;

const STANDARD: [&str; 5] = ["std", "core", "alloc", "proc_macro", "test"];

pub fn is_rust(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ending)| ending == "rs")
}

pub fn is_manifest(path: &str) -> bool {
    path.rsplit('/').next() == Some("Cargo.toml")
}

impl Crates {
    /// `manifests` are all files with the name `Cargo.toml`, relative to `root`. The
    /// rows of all files have to be in the index.
    pub fn load(db: &Connection, root: &Path, manifests: &[String]) -> rusqlite::Result<Self> {
        let mut sources = Sources::load(db)?;
        if sources.files.is_empty() {
            return Ok(Self::default());
        }
        let packages = Packages::read(root, manifests);
        for package in &packages.0 {
            sources.names.add(&package.library);
            package.names.keys().for_each(|name| {
                sources.names.add(name);
            });
        }
        let tree = Tree::build(&sources, &packages);
        let said = sources.as_text();
        let mut found = Self { packages, sources, tree, members: Members::default(), said };
        found.members = Members::of(&found);
        Ok(found)
    }

    /// All that decides where a path leads, as a short text to compare.
    pub fn said(&self) -> &str {
        &self.said
    }

    /// What `path` means in a file, `a::b::C`. `scope` is the innermost one around it.
    pub fn find(&self, file: &str, scope: u32, path: &str) -> Result<Found<'_>, Outside<'_>> {
        let file = self.sources.file(file).ok_or(Outside::Unknown)?;
        let names: Vec<Name> = path.split("::").map(|name| self.sources.names.find(name)).collect();
        self.find_names(file, scope, &names).map_err(|other| match other {
            Outside::Unknown => {
                let first = path.split("::").next().unwrap_or(path);
                self.package(self.tree.of_space[file].first().copied(), first)
            }
            other => other,
        })
    }

    fn find_names(&self, file: usize, scope: u32, path: &[Name]) -> Result<Found<'_>, Outside<'_>> {
        let mut next = Some(scope);
        while let Some(scope) = next {
            let Some(here) = self.sources.scopes[file].get(scope as usize) else { break };
            if let Some(space) = here.space {
                return self.in_space(space, path);
            }
            if path[0] == self.sources.own_type {
                // `Self::new()` in an `impl`, whatever is around it.
                if let Some(own) = self.type_of(file, scope) {
                    return Ok(Found {
                        items: vec![own],
                        module: None,
                        rest: self.texts(&path[1..]),
                    });
                }
            }
            // A function can declare others, and take names only for itself.
            let items = self.sources.items_in.get(&(file, scope)).into_iter().flatten();
            let items = items.filter(|(name, _)| *name == path[0]);
            let items: Vec<Declared> = items.map(|(_, item)| self.declared(file, *item)).collect();
            if !items.is_empty() {
                return Ok(Found { items, module: None, rest: self.texts(&path[1..]) });
            }
            let all = self.sources.uses_in.get(&(file, scope)).into_iter().flatten();
            let uses = all.clone().filter(|(local, _)| *local == path[0]).map(|(_, one)| one);
            let found = uses.map(|one| self.in_space(file, &[&one.path, &path[1..]].concat()));
            if let Some(found) = found.reduce(Result::or) {
                return found;
            }
            let stars = all.filter(|(local, _)| self.sources.names.text(*local) == "*");
            let found = stars.map(|(_, one)| self.in_space(file, &[&one.path, path].concat()));
            if let Some(found) =
                found.filter_map(Result::ok).find(|found| self.is_there(found, path))
            {
                return Ok(found);
            }
            next = here.parent;
        }
        self.in_space(file, path)
    }

    /// The file that declares the last name of an import, wherever in the file the
    /// import stands.
    pub fn file_of(&self, file: &str, path: &str) -> Result<&str, Outside<'_>> {
        let line = path.split_once("mod ").map(|(_, names)| format!("self::{names}"));
        let path = line.as_deref().unwrap_or(path);
        match self.imported(file, path.strip_suffix("::*").unwrap_or(path)) {
            Ok(Found { items, module, .. }) => {
                let file = module.or_else(|| items.first().map(|item| item.file));
                file.ok_or(Outside::Unknown)
            }
            // A macro wrote the name, `table! { users { … } }`: it can only be there.
            Err(Outside::MissingIn(file)) => Ok(file),
            Err(other) => Err(other),
        }
    }

    /// Whether an import only names a module, `use crate::lines;`. What a file takes from
    /// it can be declared elsewhere.
    pub fn is_module(&self, file: &str, path: &str) -> bool {
        self.imported(file, path)
            .is_ok_and(|found| found.module.is_some() && found.items.is_empty())
    }

    fn imported(&self, file: &str, path: &str) -> Result<Found<'_>, Outside<'_>> {
        let own = self.sources.file(file).ok_or(Outside::Unknown)?;
        self.find(file, 0, path).or_else(|other| {
            // A plain name in `mod tests { … }` can be one that only this module has.
            let inner = self.sources.scopes[own].iter().enumerate().skip(1);
            let inner = inner.filter(|(_, scope)| scope.space.is_some());
            let names: Vec<Name> =
                path.split("::").map(|name| self.sources.names.find(name)).collect();
            let mut inner = inner.map(|(at, _)| self.find_names(own, count(at), &names));
            inner.find_map(Result::ok).ok_or(other)
        })
    }

    /// The macro that counts in a file without a path: `macro_rules!` does so from its
    /// line on in its module and all below, and with `#[macro_use]` in what follows.
    pub fn macro_named(&self, file: &str, name: &str) -> Option<Declared<'_>> {
        let own = self.sources.file(file)?;
        let macros = self.sources.macros.get(&self.sources.names.find(name))?;
        let counts = |(from, _): &&(usize, Item)| {
            let mut modules = self.tree.of_space[*from].iter();
            *from == own || modules.any(|&module| self.has_macros_of(own, module))
        };
        macros.iter().find(counts).map(|&(file, item)| self.declared(file, item))
    }

    fn has_macros_of(&self, file: usize, module: usize) -> bool {
        let mut top = module;
        while let Some(parent) =
            self.tree.modules[top].parent.filter(|_| self.tree.modules[top].has_macro_use)
        {
            top = parent;
        }
        let above =
            |module: usize| std::iter::successors(Some(module), |&at| self.tree.modules[at].parent);
        self.tree.of_space[file].iter().any(|&own| above(own).any(|at| at == top))
    }

    fn declared(&self, file: usize, item: Item) -> Declared<'_> {
        Declared { file: &self.sources.files[file], id: item.id, kind: item.kind }
    }

    /// Whether a type has what the path asks for: `use Kind::*` brings only its variants.
    fn is_there(&self, found: &Found, path: &[Name]) -> bool {
        let Some(first) = found.rest.first().filter(|_| found.rest.len() == path.len()) else {
            return true;
        };
        let name = self.sources.names.find(first);
        found.owner().is_some_and(|owner| self.has_own_member(owner.id, name))
    }

    /// `self` and `super` are those of the module that `space` is.
    fn in_space(&self, space: usize, path: &[Name]) -> Result<Found<'_>, Outside<'_>> {
        let mut missing = None;
        // One file can be a module of several crates. They agree nearly always.
        for &module in &self.tree.of_space[space] {
            match self.walk(module, path, &mut Open::default()) {
                Ok(found) => return Ok(found),
                Err(other) => missing = missing.or(Some(other)),
            }
        }
        Err(missing.unwrap_or(Outside::Unknown))
    }

    fn walk<'a>(
        &'a self,
        module: usize,
        path: &[Name],
        open: &mut Open,
    ) -> Result<Found<'a>, Outside<'a>> {
        let step = self.steps(module, path, open);
        if step.items.is_empty() && step.modules.is_empty() {
            return Err(if let Some(name) = step.outside {
                self.package(Some(module), self.sources.names.text(name))
            } else {
                let module = step.missing_in;
                module.map_or(Outside::Unknown, |module| Outside::MissingIn(self.path_of(module)))
            });
        }
        let mut items: Vec<Declared> = Vec::new();
        for (file, item) in step.items {
            if items.iter().all(|known| known.id != item.id) {
                items.push(self.declared(file, item));
            }
        }
        let module = step.modules.first().map(|&module| self.path_of(module));
        Ok(Found { items, module, rest: self.texts(&step.rest) })
    }

    /// Goes along a path as far as modules go.
    fn steps(&self, module: usize, path: &[Name], open: &mut Open) -> Step {
        let of_module = |module| Step { modules: vec![module], ..Step::default() };
        let mut here = of_module(module);
        let mut at = 0;
        while let Some(&name) = path.get(at) {
            match self.sources.names.text(name) {
                "crate" | "$crate" => here = of_module(self.tree.modules[module].root),
                "self" => {}
                "super" => {
                    let up = here.modules.first().and_then(|&at| self.tree.modules[at].parent);
                    let Some(up) = up else { return Step::default() };
                    here = of_module(up);
                }
                _ => break,
            }
            at += 1;
        }
        let is_plain = at == 0;
        for (nth, &name) in path.iter().enumerate().skip(at) {
            let mut next = Step::default();
            for &module in &here.modules {
                next.add(self.named_in(module, name, open));
                // A plain name goes by the place: see `macro_named`.
                if !(is_plain && nth == 0) {
                    next.items.extend(self.macros_at_top(module, name));
                }
            }
            if is_plain && nth == 0 && next.is_empty() && next.missing_in.is_none() {
                next = self.beside(module, name);
            }
            if next.is_empty() {
                // `Store::new`: only linking knows what a type has.
                if !here.items.is_empty() {
                    let rest = path[nth..].to_vec();
                    return Step { modules: Vec::new(), rest, ..here };
                }
                let missing_in = next.missing_in.or_else(|| here.modules.first().copied());
                return Step { outside: here.outside, missing_in, ..Step::default() };
            }
            if next.modules.is_empty() {
                next.rest.extend(&path[nth + 1..]);
                return next;
            }
            here = next;
        }
        here
    }

    /// What a module has under a name, or takes from others.
    fn named_in(&self, module: usize, name: Name, open: &mut Open) -> Step {
        let mut found = Step::default();
        let own = &self.tree.modules[module];
        let space = &self.sources.spaces[own.space];
        found.modules.extend(own.children.get(&name).into_iter().flatten());
        let items = space.items.get(&name).into_iter().flatten();
        found.items.extend(items.map(|item| (space.file, *item)));
        // `use update::update` begins with the module of its own name.
        if !open.insert((module, name)) {
            return found;
        }
        for one in space.uses.get(&name).into_iter().flatten() {
            found.add(self.taken(module, &one.path, open));
        }
        if found.is_empty() {
            for star in &space.stars {
                let all = self.taken(module, &star.path, open);
                for from in all.modules {
                    found.add(self.named_in(from, name, open));
                    found.items.extend(self.macros_at_top(from, name));
                }
                // `use Kind::*` brings the variants.
                let has_it = |item: &Item| self.has_own_member(item.id, name);
                if let Some(of) = all.items.into_iter().find(|(_, item)| has_it(item)) {
                    found.add(Step { items: vec![of], rest: vec![name], ..Step::default() });
                }
            }
        }
        open.remove(&(module, name));
        found
    }

    /// `crate::warn`: the macros that a crate offers stand at its top. Another macro may
    /// add the `#[macro_export]`: without it, nobody could name one like this.
    fn macros_at_top(&self, module: usize, name: Name) -> impl Iterator<Item = &(usize, Item)> {
        let own = &self.tree.modules[module];
        let macros = self.sources.macros.get(&name).filter(|_| own.parent.is_none());
        let macros = macros.into_iter().flatten();
        macros.filter(|(file, _)| self.is_in_crate(*file, own.root))
    }

    /// What a `use` in this module brings. In the index, its path begins at the file.
    fn taken(&self, module: usize, path: &[Name], open: &mut Open) -> Step {
        let first = self.sources.names.text(path[0]);
        let from_file = matches!(first, "self" | "super");
        let start = if from_file { self.file_module(module) } else { module };
        self.steps(start, path, open)
    }

    fn texts(&self, names: &[Name]) -> Vec<&str> {
        names.iter().map(|name| self.sources.names.text(*name)).collect()
    }

    /// The module of the whole file around one that is written in it.
    fn file_module(&self, module: usize) -> usize {
        let is_written = |&at: &usize| {
            let space = &self.sources.spaces[self.tree.modules[at].space];
            space.within.is_empty()
        };
        let mut around = std::iter::successors(Some(module), |&at| self.tree.modules[at].parent);
        around.find(is_written).unwrap_or(module)
    }

    fn path_of(&self, module: usize) -> &str {
        &self.sources.files[self.sources.spaces[self.tree.modules[module].space].file]
    }

    fn is_in_crate(&self, file: usize, root: usize) -> bool {
        self.tree.of_space[file].iter().any(|&module| self.tree.modules[module].root == root)
    }

    fn package_of(&self, module: usize) -> Option<usize> {
        self.tree.packages.get(&self.tree.modules[module].root).copied()
    }

    /// Another crate: a dependency, or the library beside a program and a test.
    fn beside(&self, module: usize, name: Name) -> Step {
        let text = self.sources.names.text(name);
        let none = Step { outside: Some(name), ..Step::default() };
        let Some(package) = self.package_of(module) else { return none };
        let own = &self.packages.0[package];
        let target = match own.names.get(text) {
            Some(target) => *target,
            None if own.library == text => Some(package),
            None => None,
        };
        match target.and_then(|target| self.tree.libraries[target]) {
            Some(library) => Step { modules: vec![library], ..Step::default() },
            None => none,
        }
    }

    /// Whether a package from elsewhere has the name, or nobody.
    fn package(&self, module: Option<usize>, name: &str) -> Outside<'_> {
        if STANDARD.contains(&name) {
            return Outside::StandardLibrary;
        }
        let package = module.and_then(|module| self.package_of(module));
        let is_known = package.is_some_and(|at| self.packages.0[at].names.contains_key(name));
        if is_known { Outside::Package } else { Outside::Unknown }
    }
}
