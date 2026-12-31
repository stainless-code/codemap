//! Imports, one row for each module that a statement names. `from .a import b`
//! has two if `b` is a module of its own: `.a` and `.a.b`.

use std::borrow::Cow;

use codemap_text::Position;
use ruff_python_ast::{Alias, StmtImport, StmtImportFrom};
use ruff_text_size::{Ranged, TextRange};

use crate::walk::{AroundKind, Walk};
use codemap_facts::{Import, ImportKind, ImportedName};

/// What the project knows about the modules that a file names.
pub trait Modules {
    /// Whether `from package import name` brings a module, not something that is
    /// in one.
    fn brings_module(&self, package: &str, name: &str) -> bool;

    /// Whether the settings of the project name this file as one with tests.
    fn is_test_file(&self) -> bool {
        false
    }
}

impl<M: Modules> Modules for Option<M> {
    fn brings_module(&self, package: &str, name: &str) -> bool {
        self.as_ref().is_some_and(|modules| modules.brings_module(package, name))
    }

    fn is_test_file(&self) -> bool {
        self.as_ref().is_some_and(Modules::is_test_file)
    }
}

/// For a file without a project: nothing is known.
pub struct NoModules;

impl Modules for NoModules {
    fn brings_module(&self, _: &str, _: &str) -> bool {
        false
    }
}

/// Where a name stands in an import.
#[derive(Clone, Copy)]
struct Place {
    start: u32,
    at: Position,
    end: u32,
}

impl<'a> Walk<'a> {
    /// `import a.b as c, d`: two modules, so two rows.
    pub(crate) fn import(&mut self, import: &StmtImport) {
        for alias in &import.names {
            self.note_import(None, alias);
            let source = self.text(alias.name.range());
            // `import a.b` makes the name `a` known. What it says about the module
            // `a.b` is only found by the whole name.
            let local = alias.asname.as_ref().map_or(source, |name| self.text(name.range()));
            self.push_import(source.into(), &[format!("* as {local}")], import.range());
            self.push_name(
                "*",
                local,
                self.place(alias.name.range()),
                self.place_of(alias),
                "namespace",
            );
        }
    }

    /// `from ..models import User as U`
    pub(crate) fn import_from(&mut self, import: &'a StmtImportFrom) {
        let source = self.source_of(import);
        for alias in &import.names {
            self.note_import(Some(&source), alias);
        }
        let is_module = |alias: &&'a Alias| self.modules.brings_module(&source, &alias.name.id);
        let (modules, names): (Vec<_>, Vec<_>) = import.names.iter().partition(is_module);
        if !names.is_empty() {
            let shown: Vec<String> = names
                .iter()
                .map(|alias| match self.names_of(alias) {
                    ("*", _) => "*".to_owned(),
                    (name, local) if name == local => name.to_owned(),
                    (name, local) => format!("{name} as {local}"),
                })
                .collect();
            self.push_import(source.clone(), &shown, import.range());
            for alias in names {
                let (name, local) = self.names_of(alias);
                let kind = if name == "*" { "namespace" } else { "named" };
                self.push_name(
                    name,
                    local,
                    self.place(alias.name.range()),
                    self.place_of(alias),
                    kind,
                );
            }
        }
        for alias in modules {
            let (name, local) = self.names_of(alias);
            let module = join(&source, name);
            self.push_import(module.into(), &[format!("* as {local}")], import.range());
            self.push_name(
                "*",
                local,
                self.place(alias.name.range()),
                self.place_of(alias),
                "namespace",
            );
        }
    }

    /// `import a.b` also makes `a` known, and the code uses something of it.
    pub(crate) fn import_parent(&mut self, module: &'a str, parent: &'a str) {
        // An annotation loads nothing.
        let is_type_only = self.is_annotation;
        if let Some(&known) = self.parents.get(parent) {
            self.facts.imports[known].is_type_only &= is_type_only;
            return;
        }
        let is_child = |name: &&ImportedName| name.local == module && name.name == "*";
        let Some(child) = self.facts.names.iter().find(is_child) else { return };
        let (at, start) = (child.name_at, child.start);
        let Import { line_start, line_end, kind, is_type_only: is_child_type_only, .. } =
            self.facts.imports[child.import];
        let is_type_only = is_type_only || is_child_type_only;
        let place = Place { start, at, end: at.column + codemap_text::js::utf16_len(parent) };
        self.facts.imports.push(Import {
            source: parent.into(),
            names: serde_json::json!([format!("* as {parent}")]).to_string(),
            is_type_only,
            kind,
            line_start,
            line_end,
            target: None,
        });
        self.parents.insert(parent, self.facts.imports.len() - 1);
        self.push_name("*", parent, place, place, "namespace");
    }

    fn names_of(&self, alias: &Alias) -> (&'a str, &'a str) {
        let name = self.text(alias.name.range());
        (name, alias.asname.as_ref().map_or(name, |local| self.text(local.range())))
    }

    /// `..models`, with the dots, also for `from .. models`.
    fn source_of(&self, import: &StmtImportFrom) -> Cow<'a, str> {
        let text = self.text(import.range());
        let after = &text["from".len()..];
        let start = after.trim_start_matches([' ', '\t', '\\', '\r', '\n']);
        let start_at = text.len() - start.len();
        let end = match &import.module {
            Some(module) => module.end().to_usize() - import.start().to_usize(),
            None => {
                start_at + start.find("import").map_or(0, |end| start[..end].trim_ascii_end().len())
            }
        };
        let written = text.get(start_at..end).unwrap_or_default();
        if written.contains(|c: char| c.is_whitespace() || c == '\\') {
            return written.replace(|c: char| c.is_whitespace() || c == '\\', "").into();
        }
        written.into()
    }

    fn push_import(&mut self, source: Cow<'a, str>, names: &[String], range: TextRange) {
        let is_in_function = self.around.iter().any(|around| around.kind == AroundKind::Function);
        let import = Import {
            source,
            names: serde_json::Value::from(names).to_string(),
            is_type_only: self.is_type_checking,
            kind: if is_in_function { ImportKind::Lazy } else { ImportKind::Import },
            line_start: self.line(range.start()),
            line_end: self.line(range.end()),
            target: None,
        };
        self.facts.imports.push(import);
    }

    fn place(&self, range: TextRange) -> Place {
        let (at, end) = self.columns(range);
        Place { start: range.start().into(), at, end }
    }

    /// Of the name that the file uses.
    fn place_of(&self, alias: &Alias) -> Place {
        self.place(alias.asname.as_ref().unwrap_or(&alias.name).range())
    }

    fn push_name(
        &mut self,
        name: &'a str,
        local: &'a str,
        written: Place,
        used: Place,
        kind: &'static str,
    ) {
        let import = self.facts.imports.len() - 1;
        self.facts.names.push(ImportedName {
            import,
            name,
            name_at: written.at,
            name_end: written.end,
            local,
            at: used.at,
            end: used.end,
            start: used.start,
            kind,
        });
    }
}

/// `..a` and `b` are `..a.b`, and `..` and `b` are `..b`.
fn join(package: &str, name: &str) -> String {
    if package.ends_with('.') { format!("{package}{name}") } else { format!("{package}.{name}") }
}
