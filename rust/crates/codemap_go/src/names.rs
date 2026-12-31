//! What a name means where it stands: a variable of the function, which is its own
//! business, or something of the package or of another one.

use codemap_facts::{Export, ImportedName, Reference};
use gosyn::ast::{Expression, Ident, Selector};

use crate::walk::Walk;

/// Names of Go itself that hardly any package declares again. Of the others, such as
/// `max`, only the whole package knows whose they are.
const BUILT_IN: [&str; 30] = [
    "any",
    "append",
    "bool",
    "byte",
    "comparable",
    "complex128",
    "complex64",
    "error",
    "false",
    "float32",
    "float64",
    "int",
    "int16",
    "int32",
    "int64",
    "int8",
    "iota",
    "len",
    "make",
    "nil",
    "panic",
    "rune",
    "string",
    "true",
    "uint",
    "uint16",
    "uint32",
    "uint64",
    "uint8",
    "uintptr",
];

/// A package by the name that it has in a file.
#[derive(Clone, Copy)]
pub(crate) struct Package<'a> {
    pub(crate) path: &'a str,
    /// Its place among the imports.
    pub(crate) import: usize,
}

impl<'a> Walk<'a> {
    pub(crate) fn name(&mut self, name: &Ident) {
        let is_known = matches!(&*name.name, "_") || BUILT_IN.contains(&&*name.name);
        if !is_known && self.local(&name.name).is_none() {
            let kind = if self.is_type { "type" } else { "value" };
            self.own_names.insert(self.token(name.pos));
            self.refer(name.pos, kind, false);
        }
    }

    /// `http.Get`: a name of a package, or a member of an object.
    /// `goes_on` if it is called, or something of it is taken.
    pub(crate) fn selector(&mut self, selector: &Selector, goes_on: bool) {
        if let Some((package, root)) = self.package_of(&selector.x) {
            let name = self.token(selector.sel.pos);
            let written = self.text(root, self.places.end_of_token(selector.sel.pos));
            if self.used.insert((package.import, name)) {
                self.taken.push((package.import, name, written));
            }
            self.refer(root, "value", true);
            let kind = if self.is_type { "type" } else { "value" };
            self.refer(selector.sel.pos, kind, false);
        } else {
            self.goes_on = true;
            self.expression(&selector.x);
            self.refer(selector.sel.pos, "member", false);
            if !goes_on {
                let receiver = self.way_to_object(&selector.x);
                self.facts.references.last_mut().expect("the one above").receiver = receiver;
            }
        }
    }

    /// The package that an expression names, and where.
    pub(crate) fn package_of(&self, expression: &Expression) -> Option<(Package<'a>, usize)> {
        let Expression::Ident(name) = expression else { return None };
        let package = self.packages.get(&*name.name)?;
        self.local(&name.name).is_none().then_some((*package, name.pos))
    }

    pub(crate) fn refer(&mut self, name: usize, kind: &'static str, is_qualifier: bool) {
        let (at, end) = self.columns(name, self.places.end_of_token(name));
        self.facts.references.push(Reference {
            name: self.token(name),
            at,
            end,
            kind,
            scope: self.innermost().scope,
            is_write: self.is_write,
            is_qualifier,
            taken: None,
            receiver: None,
        });
    }

    /// One for each name that the file uses of a package. One of which it uses none
    /// stands for all.
    pub(crate) fn add_imported_names(&mut self) {
        let alone = std::mem::take(&mut self.facts.names);
        for (import, name) in alone.into_iter().enumerate() {
            let taken: Vec<_> = self.taken.iter().filter(|(of, ..)| *of == import).collect();
            for (_, taken, local) in &taken {
                self.facts.names.push(ImportedName {
                    name: taken,
                    local,
                    kind: "named",
                    ..name.clone()
                });
            }
            if taken.is_empty() {
                self.facts.names.push(name);
            }
        }
    }

    /// What other packages can use.
    pub(crate) fn add_exports(&mut self) {
        let symbols = self.facts.symbols.iter();
        let public = symbols.filter(|one| one.is_public && one.parent.is_none());
        self.facts.exports = public
            .map(|symbol| Export {
                name: symbol.name,
                kind: match symbol.kind {
                    "struct" | "interface" | "type" => "type",
                    _ => "value",
                },
                at: symbol.name_at,
                end: symbol.name_end,
                source: None,
                imported: None,
                is_type_only: false,
            })
            .collect();
    }
}
