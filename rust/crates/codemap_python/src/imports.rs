//! Imports as they are written. Where they lead needs the rules of level 2.

use ruff_python_ast::{Alias, StmtImport, StmtImportFrom};
use ruff_text_size::{Ranged, TextRange};

use crate::facts::{Import, ImportedName};
use crate::walk::Walk;

impl<'a> Walk<'a> {
    /// `import a.b as c, d`: two modules, so two rows.
    pub(crate) fn import(&mut self, import: &StmtImport) {
        for alias in &import.names {
            let source = self.text(alias.name.range());
            // `import a.b` makes the name `a` known.
            let local = alias
                .asname
                .as_ref()
                .map_or_else(|| first_part(source), |name| self.text(name.range()));
            self.push_import(source, &[format!("* as {local}")], import.range());
            self.push_name(alias, "*", local, "namespace");
        }
    }

    /// `from ..models import User as U`
    pub(crate) fn import_from(&mut self, import: &StmtImportFrom) {
        let source = self.source_of(import);
        let names: Vec<_> = import.names.iter().map(|alias| self.names_of(alias)).collect();
        let shown: Vec<String> = names
            .iter()
            .map(|&(name, local)| match name {
                "*" => "*".to_owned(),
                name if name == local => name.to_owned(),
                name => format!("{name} as {local}"),
            })
            .collect();
        self.push_import(source, &shown, import.range());
        for (alias, (name, local)) in import.names.iter().zip(names) {
            let kind = if name == "*" { "namespace" } else { "named" };
            self.push_name(alias, name, local, kind);
        }
    }

    fn names_of(&self, alias: &Alias) -> (&'a str, &'a str) {
        let name = self.text(alias.name.range());
        (name, alias.asname.as_ref().map_or(name, |local| self.text(local.range())))
    }

    /// `..models`, with the dots. Spaces may be between them, but nobody writes
    /// that, so such a source is the text as it is.
    fn source_of(&self, import: &StmtImportFrom) -> &'a str {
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
        text.get(start_at..end).unwrap_or_default()
    }

    fn push_import(&mut self, source: &'a str, names: &[String], range: TextRange) {
        let import = Import {
            source,
            names: serde_json::Value::from(names).to_string(),
            is_type_only: self.is_type_checking,
            line_start: self.line(range.start()),
            line_end: self.line(range.end()),
        };
        self.facts.imports.push(import);
    }

    fn push_name(&mut self, alias: &Alias, name: &'a str, local: &'a str, kind: &'static str) {
        let (name_at, name_end) = self.columns(alias.name.range());
        let (at, end) =
            alias.asname.as_ref().map_or((name_at, name_end), |local| self.columns(local.range()));
        let import = self.facts.imports.len() - 1;
        self.facts.names.push(ImportedName {
            import,
            name,
            name_at,
            name_end,
            local,
            at,
            end,
            kind,
        });
    }
}

fn first_part(module: &str) -> &str {
    module.split('.').next().unwrap_or(module)
}
