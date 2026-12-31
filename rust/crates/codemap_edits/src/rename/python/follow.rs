//! From the module that declares a name to all places that use it.

use std::collections::{BTreeMap, BTreeSet};

use codemap_python::{Imported, MemberUse, NameUse, Places};
use rustc_hash::FxHashSet;

use super::fixtures::Asks;
use super::{File, PythonRename, Symbol, module_of};

/// By where they start: where they end, and the new text.
pub(super) type Edits = BTreeMap<usize, (usize, String)>;

/// Where a file takes something from a module of the project.
#[derive(Default)]
struct Links {
    /// `from a import save` and `from a import *`, with the module.
    imports: Vec<(usize, String)>,
    /// `a.save`
    members: Vec<(usize, String)>,
}

pub(super) struct Follow<'a> {
    question: &'a PythonRename<'a>,
    files: &'a [File],
    links: Vec<Links>,
    /// The scopes of each file in which the old name is the symbol. Nothing stands for
    /// a name that comes with a `*`.
    scopes: Vec<FxHashSet<Option<u32>>>,
    edits: Vec<Edits>,
    /// Modules that offer the symbol under the old name.
    holders: BTreeSet<String>,
    open: Vec<String>,
}

pub(super) struct Edited {
    pub(super) edits: Vec<Edits>,
    pub(super) holders: BTreeSet<String>,
}

impl<'a> Follow<'a> {
    pub(super) fn new(
        question: &'a PythonRename,
        files: &'a [File],
        symbol: &Symbol,
        asks: &Asks,
    ) -> Result<Self, String> {
        let old_name = &*question.rename.old_name;
        let mut links = Vec::new();
        for file in files {
            links.push(
                file.places.as_ref().map_or_else(Links::default, |places| {
                    Links::of(question, file, places, old_name)
                }),
            );
        }
        let mut follow = Self {
            question,
            files,
            links,
            scopes: vec![FxHashSet::default(); files.len()],
            edits: vec![Edits::new(); files.len()],
            holders: BTreeSet::new(),
            open: Vec::new(),
        };
        let own = files.iter().position(|file| file.path == symbol.file);
        let Some(own) = own.filter(|own| files[*own].places.is_some()) else {
            return Err(format!(
                "{} has a syntax error or can't be read. Fix it first, codemap can't see everything in that file.",
                symbol.file
            ));
        };
        if symbol.scope == 0 {
            follow.open.push(module_of(&symbol.file).to_owned());
        } else {
            follow.scopes[own].insert(Some(symbol.scope));
        }
        follow.take_asks(asks);
        Ok(follow)
    }

    /// The parameter of a test, with its uses in the test, or a text.
    fn take_asks(&mut self, asks: &Asks) {
        let (old_name, new_name) = self.names();
        for (at, file) in self.files.iter().enumerate() {
            let Some(places) = &file.places else { continue };
            for start in asks.get(&file.path).into_iter().flatten() {
                let parameter = places.names.iter().find(|name| name.place.start == *start);
                if let Some(parameter) = parameter {
                    self.scopes[at].insert(parameter.scope);
                } else {
                    let edit = (start + old_name.len(), new_name.to_owned());
                    self.edits[at].insert(*start, edit);
                }
            }
        }
    }

    pub(super) fn run(mut self) -> Result<Edited, String> {
        while let Some(holder) = self.open.pop() {
            if self.holders.insert(holder.clone()) {
                self.follow(&holder);
            }
        }
        for at in 0..self.files.len() {
            self.edit(at)?;
        }
        self.check_modules()?;
        Ok(Edited { edits: self.edits, holders: self.holders })
    }

    /// Everybody who takes the name from this module.
    fn follow(&mut self, holder: &str) {
        let (old_name, new_name) = self.names();
        let is_passed_on = self.passes_on(holder);
        for (at, file) in self.files.iter().enumerate() {
            let Some(places) = &file.places else { continue };
            if module_of(&file.path) == holder {
                self.scopes[at].insert(Some(0));
            }
            let taken = self.links[at].imports.iter().filter(|(_, module)| module == holder);
            for import in taken.map(|(import, _)| &places.imports[*import]) {
                if &file.text[import.name.clone()] == "*" {
                    if is_passed_on {
                        self.scopes[at].insert(None);
                        self.open.push(module_of(&file.path).to_owned());
                    }
                    continue;
                }
                let edit = (import.name.end, new_name.to_owned());
                self.edits[at].insert(import.name.start, edit);
                let local = import.local.as_ref().unwrap_or(&import.name);
                if file.text[local.clone()] == *old_name {
                    self.scopes[at].insert(Some(import.scope));
                    if import.scope == 0 {
                        self.open.push(module_of(&file.path).to_owned());
                    }
                }
            }
            let members = self.links[at].members.iter().filter(|(_, module)| module == holder);
            for member in members.map(|(member, _)| &places.members[*member]) {
                let edit = (member.place.end, new_name.to_owned());
                self.edits[at].insert(member.place.start, edit);
            }
        }
    }

    /// Whether `from holder import *` brings the name.
    fn passes_on(&self, holder: &str) -> bool {
        let (old_name, _) = self.names();
        let files = self.files.iter().filter(|file| module_of(&file.path) == holder);
        let mut lists =
            files.filter_map(|file| Some((file, file.places.as_ref()?.listed.as_ref()?)));
        match lists.next() {
            Some((file, listed)) => {
                listed.iter().any(|place| file.text[place.clone()] == *old_name)
            }
            None => !old_name.starts_with('_'),
        }
    }

    fn edit(&mut self, at: usize) -> Result<(), String> {
        let (old_name, new_name) = self.names();
        let (file, scopes) = (&self.files[at], &self.scopes[at]);
        let Some(places) = file.places.as_ref().filter(|_| !scopes.is_empty()) else {
            return Ok(());
        };
        let is_free = |name: &&NameUse| {
            let is_new = file.text[name.place.clone()] == *new_name;
            // A `*` brings the new name into the whole module.
            is_new && (scopes.contains(&name.scope) || scopes.contains(&None))
        };
        if let Some(taken) = places.names.iter().find(is_free) {
            return Err(format!(
                "\"{new_name}\" is already used at {}, so the rename would change what the code means. Choose another name.",
                file.place(taken.place.start)
            ));
        }
        for name in &places.names {
            if file.text[name.place.clone()] != *old_name || !scopes.contains(&name.scope) {
                continue;
            }
            let import = places
                .imports
                .iter()
                .find(|import| import.local.is_none() && import.name.start == name.place.start);
            let new = match import {
                Some(import) if !self.edits[at].contains_key(&name.place.start) => {
                    if import.name != name.place {
                        return Err(format!(
                            "{} imports {} under the same name.",
                            file.place(name.place.start),
                            &file.text[import.name.clone()]
                        ));
                    }
                    // Something else that is there instead, as in `except ImportError`.
                    format!("{old_name} as {new_name}")
                }
                _ => new_name.to_owned(),
            };
            self.edits[at].insert(name.place.start, (name.place.end, new));
        }
        Ok(())
    }

    /// A package with a module of the new name.
    fn check_modules(&self) -> Result<(), String> {
        let (_, new_name) = self.names();
        for holder in &self.holders {
            if !holder.ends_with("__init__.py") {
                continue;
            }
            if let Some(module) = self.question.find_module(holder, &format!(".{new_name}")) {
                return Err(format!(
                    "{holder} would have the name \"{new_name}\", which is the module {module} too. Choose another name."
                ));
            }
        }
        Ok(())
    }

    fn names(&self) -> (&'a str, &'a str) {
        (&self.question.rename.old_name, &self.question.rename.new_name)
    }
}

impl Links {
    fn of(question: &PythonRename, file: &File, places: &Places, old_name: &str) -> Self {
        let mut links = Self::default();
        for (at, import) in places.imports.iter().enumerate() {
            let name = &file.text[import.name.clone()];
            if let Some(module) = &import.module
                && (name == old_name || name == "*")
                && let Some(module) = question.find_module(&file.path, module)
            {
                links.imports.push((at, module));
            }
        }
        for (at, member) in places.members.iter().enumerate() {
            if file.text[member.place.clone()] == *old_name
                && let Some(module) = module_of_object(&file.text, places, member, &|module| {
                    question.find_module(&file.path, module)
                })
            {
                links.members.push((at, module));
            }
        }
        links
    }
}

/// `a.b` in `a.b.save`, if it is a module of the project.
pub(crate) fn module_of_object(
    text: &str,
    places: &Places,
    member: &MemberUse,
    find: &dyn Fn(&str) -> Option<String>,
) -> Option<String> {
    let object = &text[member.object.clone()];
    let (first, rest) = object.split_once('.').map_or((object, None), |(a, b)| (a, Some(b)));
    let scope = member.scope?;
    let binds_it = |import: &&Imported| {
        let local = import.local.as_ref().unwrap_or(&import.name);
        let local = &text[local.clone()];
        import.scope == scope && local.split('.').next() == Some(first)
    };
    places.imports.iter().filter(binds_it).find_map(|import| {
        let name = &text[import.name.clone()];
        let module = match (&import.module, &import.local) {
            (Some(package), _) => join(package, name),
            (None, Some(_)) => name.to_owned(),
            // `import a.b` and then `a.b.save`
            (None, None) => first.to_owned(),
        };
        let module = rest.map_or_else(|| module.clone(), |rest| join(&module, rest));
        find(&module)
    })
}

/// `..a` and `b` are `..a.b`, and `..` and `b` are `..b`.
fn join(package: &str, name: &str) -> String {
    if package.ends_with('.') { format!("{package}{name}") } else { format!("{package}.{name}") }
}
