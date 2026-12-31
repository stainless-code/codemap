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
pub use rows::Kind;
use rows::{Item, Name, Sources};
use tree::Tree;

/// The crates of a project, as its manifests and its index say. No Cargo is asked.
#[derive(Debug, Default)]
pub struct Crates {
    packages: Packages,
    sources: Sources,
    tree: Tree,
    members: Members,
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
    pub rest: usize,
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
    rest: usize,
    /// It leads to a package from elsewhere.
    is_outside: bool,
}

impl Step {
    fn is_empty(&self) -> bool {
        self.items.is_empty() && self.modules.is_empty() && !self.is_outside
    }

    fn add(&mut self, other: Self) {
        self.items.extend(other.items);
        self.modules.extend(other.modules);
        self.rest = self.rest.max(other.rest);
        self.is_outside |= other.is_outside;
    }
}

/// The names that somebody is looking for, so that a circle of `use` ends.
type Open = FxHashSet<(usize, Name)>;

const STANDARD: [&str; 5] = ["std", "core", "alloc", "proc_macro", "test"];

pub fn is_rust(path: &str) -> bool {
    path.ends_with(".rs")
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
            package.names.keys().for_each(|name| drop(sources.names.add(name)));
        }
        let tree = Tree::build(&sources, &packages);
        let mut found = Self { packages, sources, tree, members: Members::default() };
        found.members = Members::of(&found);
        Ok(found)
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
                return self.in_file(file, space, path);
            }
            // A function can declare others, and take names only for itself.
            let items = self.sources.items_in.get(&(file, scope)).into_iter().flatten();
            let items = items.filter(|(name, _)| *name == path[0]);
            let items: Vec<Declared> = items.map(|(_, item)| self.declared(file, *item)).collect();
            if !items.is_empty() {
                return Ok(Found { items, module: None, rest: path.len() - 1 });
            }
            let uses = self.sources.uses_in.get(&(file, scope)).into_iter().flatten();
            let uses = uses.filter(|(local, _)| *local == path[0]).map(|(_, one)| one);
            let found = uses.map(|one| self.in_file(file, file, &[&one.path, &path[1..]].concat()));
            if let Some(found) = found.reduce(Result::or) {
                return found;
            }
            next = here.parent;
        }
        self.in_file(file, file, path)
    }

    /// The file that declares the last name of an import, wherever in the file the
    /// import stands.
    pub fn file_of(&self, file: &str, path: &str) -> Result<&str, Outside<'_>> {
        let own = self.sources.file(file).ok_or(Outside::Unknown)?;
        let line = path.split_once("mod ").map(|(_, names)| format!("self::{names}"));
        let path = line.as_deref().unwrap_or(path);
        let path = path.strip_suffix("::*").unwrap_or(path);
        let found = self.find(file, 0, path).or_else(|other| {
            // A plain name in `mod tests { … }` can be one that only this module has.
            let inner = self.sources.scopes[own].iter().enumerate().skip(1);
            let inner = inner.filter(|(_, scope)| scope.space.is_some());
            let names: Vec<Name> =
                path.split("::").map(|name| self.sources.names.find(name)).collect();
            let mut inner = inner.map(|(at, _)| self.find_names(own, at as u32, &names));
            inner.find_map(Result::ok).ok_or(other)
        });
        match found {
            Ok(Found { items, module, .. }) => {
                let file = module.or_else(|| items.first().map(|item| item.file));
                file.ok_or(Outside::Unknown)
            }
            // A macro wrote the name, `table! { users { … } }`: it can only be there.
            Err(Outside::MissingIn(file)) => Ok(file),
            Err(other) => Err(other),
        }
    }

    fn declared(&self, file: usize, item: Item) -> Declared<'_> {
        Declared { file: &self.sources.files[file], id: item.id, kind: item.kind }
    }

    /// `self` and `super` begin at the file, whatever module of it `space` is.
    fn in_file<'a>(
        &'a self,
        file: usize,
        space: usize,
        path: &[Name],
    ) -> Result<Found<'a>, Outside<'a>> {
        let first = self.sources.names.text(path[0]);
        let from_file = matches!(first, "self" | "super" | "crate" | "$crate");
        let start = if from_file { file } else { space };
        let mut missing = None;
        // One file can be a module of several crates. They agree nearly always.
        for &module in &self.tree.of_space[start] {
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
        let (step, last) = self.steps(module, path, open);
        if step.items.is_empty() && step.modules.is_empty() {
            return Err(if step.is_outside {
                self.package(Some(module), self.sources.names.text(path[0]))
            } else {
                last.map_or(Outside::Unknown, |module| Outside::MissingIn(self.path_of(module)))
            });
        }
        let mut items: Vec<Declared> = Vec::new();
        for (file, item) in step.items {
            if items.iter().all(|known| known.id != item.id) {
                items.push(self.declared(file, item));
            }
        }
        let module = step.modules.first().map(|&module| self.path_of(module));
        Ok(Found { items, module, rest: step.rest })
    }

    /// Goes along a path as far as modules go. If nothing is there, it also gives the
    /// module that should have it.
    fn steps(&self, module: usize, path: &[Name], open: &mut Open) -> (Step, Option<usize>) {
        let of_module = |module| Step { modules: vec![module], ..Step::default() };
        let mut here = of_module(module);
        let mut at = 0;
        while let Some(&name) = path.get(at) {
            match self.sources.names.text(name) {
                "crate" | "$crate" => here = of_module(self.tree.modules[module].root),
                "self" => {}
                "super" => {
                    let up = here.modules.first().and_then(|&at| self.tree.modules[at].parent);
                    let Some(up) = up else { return (Step::default(), None) };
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
            }
            if is_plain && nth == 0 && next.is_empty() {
                next = self.beside(module, name);
            }
            if next.is_empty() {
                // `Store::new`: only linking knows what a type has.
                if !here.items.is_empty() {
                    let rest = path.len() - nth;
                    return (Step { modules: Vec::new(), rest, ..here }, None);
                }
                let last = here.modules.first().copied();
                return (Step { is_outside: here.is_outside, ..Step::default() }, last);
            }
            if next.modules.is_empty() {
                next.rest += path.len() - nth - 1;
                return (next, None);
            }
            here = next;
        }
        (here, None)
    }

    /// What a module has under a name, or takes from others.
    fn named_in(&self, module: usize, name: Name, open: &mut Open) -> Step {
        let mut found = Step::default();
        if !open.insert((module, name)) {
            return found;
        }
        let own = &self.tree.modules[module];
        let space = &self.sources.spaces[own.space];
        found.modules.extend(own.children.get(&name).into_iter().flatten());
        let items = space.items.get(&name).into_iter().flatten();
        found.items.extend(items.map(|item| (space.file, *item)));
        for one in space.uses.get(&name).into_iter().flatten() {
            found.add(self.taken(module, &one.path, open));
        }
        // `crate::warn`: the macros that a crate offers stand at its top.
        if own.parent.is_none() {
            let exported = self.sources.exported_macros.iter().filter(|(own, ..)| *own == name);
            let of_crate = exported.filter(|(_, file, _)| self.is_in_crate(*file, own.root));
            found.items.extend(of_crate.map(|(_, file, item)| (*file, *item)));
        }
        if found.is_empty() {
            for star in &space.stars {
                for from in self.taken(module, &star.path, open).modules {
                    found.add(self.named_in(from, name, open));
                }
            }
        }
        open.remove(&(module, name));
        found
    }

    /// What a `use` in this module brings.
    fn taken(&self, module: usize, path: &[Name], open: &mut Open) -> Step {
        let first = self.sources.names.text(path[0]);
        let from_file = matches!(first, "self" | "super" | "crate" | "$crate");
        let start = if from_file { self.file_module(module) } else { module };
        self.steps(start, path, open).0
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
        let none = Step { is_outside: true, ..Step::default() };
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
