//! What a name means where it stands: a variable of the function, which is its own
//! business, or something of the module or of another one.

use codemap_facts::{Import, ImportKind, Reference};
use ra_ap_syntax::TextRange;
use ra_ap_syntax::ast::{self, AstNode};

use crate::walk::{Local, Walk};

/// Types of Rust itself that are no names of a module.
const BUILT_IN: [&str; 17] = [
    "bool", "char", "f32", "f64", "i128", "i16", "i32", "i64", "i8", "isize", "str", "u128", "u16",
    "u32", "u64", "u8", "usize",
];

/// A name of a path, with its place.
pub(crate) type Name<'a> = (&'a str, TextRange);

pub(crate) fn joined(names: &[Name]) -> String {
    names.iter().map(|(name, _)| *name).collect::<Vec<_>>().join("::")
}

impl<'a> Walk<'a> {
    /// `lines::locate`, without the types in it.
    pub(crate) fn written(&self, path: &ast::Path) -> Option<String> {
        let names = self.segments(path)?;
        Some(joined(&names))
    }

    /// The names of a path. Nothing for `<T as Trait>::save`.
    pub(crate) fn segments(&self, path: &ast::Path) -> Option<Vec<Name<'a>>> {
        let mut found = Vec::new();
        let mut next = Some(path.clone());
        while let Some(path) = next {
            let segment = path.segment()?;
            let name = segment.name_ref()?;
            found.push(self.name_at(name.syntax().text_range()));
            next = path.qualifier();
        }
        found.reverse();
        Some(found)
    }

    pub(crate) fn path(&mut self, path: &ast::Path, kind: &'static str) {
        let mut next = Some(path.clone());
        while let Some(path) = next {
            if let Some(segment) = path.segment() {
                // The types of `Vec::<Store>::new` and `<Store as Default>::default`.
                for child in segment.syntax().children() {
                    if !ast::NameRef::can_cast(child.kind()) {
                        self.node(&child);
                    }
                }
            }
            next = path.qualifier();
        }
        if let Some(names) = self.segments(path) {
            self.names(&names, kind);
        }
    }

    /// The names of one path in the order that they are written in.
    pub(crate) fn names(&mut self, names: &[Name<'a>], kind: &'static str) {
        let (Some((first, _)), Some((last, at))) = (names.first(), names.last()) else { return };
        if let [_] = names {
            let is_local = self.local(first).is_some();
            let is_word = matches!(*last, "self" | "Self" | "super" | "crate" | "_");
            if !is_local && !is_word && !BUILT_IN.contains(last) {
                self.refer(*at, kind, false);
            }
            return;
        }
        // `T::new()` is one of a type that only the caller knows, `u8::MAX` one of Rust.
        if self.is_type_parameter(first) || BUILT_IN.contains(first) {
            return;
        }
        for (_, at) in &names[..names.len() - 1] {
            self.refer(*at, kind, true);
        }
        self.refer(*at, kind, false);
        self.name_module(names);
    }

    /// `args::read(args)`: a variable is no part of a path.
    pub(crate) fn is_type_parameter(&self, name: &str) -> bool {
        let mut all = self.locals.iter().rev();
        all.any(|(local, what)| *local == name && matches!(what, Local::TypeParameter(_)))
    }

    pub(crate) fn refer(&mut self, range: TextRange, kind: &'static str, is_qualifier: bool) {
        let (name, range) = self.name_at(range);
        let (at, end) = self.columns(range);
        self.facts.references.push(Reference {
            name,
            at,
            end,
            kind,
            scope: self.innermost().scope,
            is_write: self.is_write && !is_qualifier,
            is_qualifier,
            taken: None,
            receiver: None,
        });
    }

    /// `lines::locate()` uses another file, whether there is a `use` for it or not.
    fn name_module(&mut self, names: &[Name<'a>]) {
        let first = names[0].0;
        // `Store::new()` begins with a name that the file has already.
        if first.starts_with(char::is_uppercase) {
            return;
        }
        let source = self.source_of(&names.iter().map(|(name, _)| *name).collect::<Vec<_>>());
        if self.named_paths.insert(source.clone()) {
            let line = self.columns(names[0].1).0.line;
            self.facts.imports.push(Import {
                source: source.into(),
                names: "[]".to_owned(),
                kind: ImportKind::Import,
                is_type_only: false,
                line_start: line,
                line_end: line,
                target: None,
            });
        }
    }

    /// A path as the file would write it at its top: `super::x` in `mod tests` is
    /// `self::x` there.
    pub(crate) fn source_of(&self, names: &[&str]) -> String {
        let ups = names.iter().take_while(|&&name| name == "super").count();
        let depth = self.modules.len();
        if depth == 0 || ups == 0 && names[0] != "self" {
            return names.join("::");
        }
        let start = if ups > depth {
            vec!["super"; ups - depth]
        } else {
            [&["self"], &self.modules[..depth - ups]].concat()
        };
        [&start, &names[ups.max(1)..]].concat().join("::")
    }
}
