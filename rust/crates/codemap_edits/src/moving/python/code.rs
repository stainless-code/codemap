//! One file in Python: its statements, and what its names mean.

use std::ops::Range;
use std::path::Path;

use codemap_python::{Imported, Layout, NameUse, Places, Statement, StatementKind, layout, places};
use codemap_text::{Lines, count};

use super::super::plan::refuse;
use crate::Problem;

pub(in crate::moving) struct Code {
    pub(in crate::moving) path: String,
    pub(in crate::moving) text: String,
    pub(in crate::moving) lines: Lines,
    pub(in crate::moving) places: Places,
    pub(in crate::moving) layout: Layout,
}

impl Code {
    pub(in crate::moving) fn read(root: &Path, path: &str) -> Result<Self, Problem> {
        let bytes = match std::fs::read(root.join(path)) {
            Ok(bytes) => bytes,
            Err(error) => return refuse(format!("{path} can't be read: {error}.")),
        };
        let Ok(text) = String::from_utf8(bytes) else {
            return refuse(format!("{path} isn't UTF-8."));
        };
        match Self::of(path, text) {
            Some(code) => Ok(code),
            None => refuse(format!("{path} has a syntax error.")),
        }
    }

    pub(in crate::moving) fn of(path: &str, text: String) -> Option<Self> {
        let (places, layout) = (places(&text, path)?, layout(&text)?);
        Some(Self { path: path.to_owned(), lines: Lines::of(&text), text, places, layout })
    }

    pub(in crate::moving) fn at(&self, place: &Range<usize>) -> &str {
        &self.text[place.clone()]
    }

    pub(in crate::moving) fn line(&self, at: usize) -> u32 {
        self.lines.line(count(at))
    }

    /// `a.py:3`
    pub(in crate::moving) fn place(&self, at: usize) -> String {
        format!("{}:{}", self.path, self.line(at))
    }

    pub(in crate::moving) fn statement(&self, at: usize) -> &Statement {
        &self.layout.statements[at]
    }

    /// The statement at the top level that has this place in it.
    pub(in crate::moving) fn statement_at(&self, at: usize) -> Option<usize> {
        let statements = &self.layout.statements;
        let found = statements.partition_point(|statement| statement.place.end <= at);
        statements.get(found).filter(|statement| statement.place.start <= at).map(|_| found)
    }

    /// Uses of a name of the module, also where it gets a value.
    pub(in crate::moving) fn uses_of<'n>(
        &'n self,
        name: &'n str,
    ) -> impl Iterator<Item = &'n NameUse> {
        self.places.names.iter().filter(move |it| it.scope == Some(0) && self.at(&it.place) == name)
    }

    pub(in crate::moving) fn binders<'n>(
        &'n self,
        name: &'n str,
    ) -> impl Iterator<Item = &'n NameUse> {
        self.uses_of(name).filter(|it| it.is_bound)
    }

    /// Whether the name stands in `__all__`, where it is a text.
    pub(in crate::moving) fn is_listed(&self, place: &Range<usize>) -> bool {
        self.places.listed.iter().flatten().any(|it| it == place)
    }

    /// The name that an import binds: `a` for `import a.b`.
    pub(in crate::moving) fn local_of(&self, import: &Imported) -> &str {
        let local = self.at(import.local.as_ref().unwrap_or(&import.name));
        if import.local.is_some() { local } else { local.split('.').next().unwrap_or(local) }
    }

    /// Imports of the module that bind this name.
    pub(in crate::moving) fn imports_of<'n>(
        &'n self,
        name: &'n str,
    ) -> impl Iterator<Item = &'n Imported> {
        let imports = self.places.imports.iter().filter(|import| import.scope == 0);
        imports.filter(move |import| self.local_of(import) == name)
    }

    pub(in crate::moving) fn has_future(&self) -> bool {
        self.places.imports.iter().any(|import| {
            import.module.as_deref() == Some("__future__") && self.at(&import.name) == "annotations"
        })
    }

    pub(in crate::moving) fn is_package(&self) -> bool {
        self.path.rsplit('/').next().is_some_and(|name| name.starts_with("__init__."))
    }

    /// Statements that import something at the top of the file. Later ones have a reason
    /// to stand where they are.
    pub(in crate::moving) fn last_import(&self) -> Option<usize> {
        let head = self.layout.statements.iter().take_while(|it| {
            matches!(
                it.kind,
                StatementKind::Docstring
                    | StatementKind::Future
                    | StatementKind::Import
                    | StatementKind::TypeImports
            )
        });
        let head = head.enumerate().filter(|(_, it)| it.kind == StatementKind::Import);
        head.last().map(|(at, _)| at)
    }
}
