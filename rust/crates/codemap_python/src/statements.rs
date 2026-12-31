//! Where the imports of a file stand, for whoever writes other ones there.

use std::ops::Range;

use ruff_python_ast::statement_visitor::{StatementVisitor, walk_stmt};
use ruff_python_ast::{Alias, PySourceType, Stmt, StmtImportFrom};
use ruff_text_size::Ranged;

use crate::depth;

/// `import a, b` or `from a import b, c`. All places are in bytes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ImportStatement {
    pub place: Range<usize>,
    /// Behind `from`, with the dots.
    pub module: Option<Range<usize>>,
    pub names: Vec<NamePlace>,
}

/// `b as c`
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NamePlace {
    pub name: Range<usize>,
    pub local: Option<Range<usize>>,
}

impl NamePlace {
    pub fn whole(&self) -> Range<usize> {
        self.name.start..self.local.as_ref().unwrap_or(&self.name).end
    }
}

/// Nothing for a file with a syntax error.
pub fn import_statements(source: &str) -> Option<Vec<ImportStatement>> {
    depth::with_stack(source, || read(source)).flatten()
}

fn read(source: &str) -> Option<Vec<ImportStatement>> {
    let parsed = ruff_python_parser::parse_unchecked_source(source, PySourceType::Python);
    if !parsed.errors().is_empty() {
        return None;
    }
    Some(all_imports(source, parsed.suite()))
}

pub(crate) fn all_imports(source: &str, body: &[Stmt]) -> Vec<ImportStatement> {
    let mut found = Found { source, statements: Vec::new() };
    found.visit_body(body);
    found.statements
}

struct Found<'s> {
    source: &'s str,
    statements: Vec<ImportStatement>,
}

impl StatementVisitor<'_> for Found<'_> {
    fn visit_stmt(&mut self, statement: &Stmt) {
        let (names, module) = match statement {
            Stmt::Import(import) => (&import.names, None),
            Stmt::ImportFrom(import) => (&import.names, Some(module_of(self.source, import))),
            _ => return walk_stmt(self, statement),
        };
        let to_place = |alias: &Alias| NamePlace {
            name: place_of(&alias.name),
            local: alias.asname.as_ref().map(place_of),
        };
        self.statements.push(ImportStatement {
            place: place_of(statement),
            module,
            names: names.iter().map(to_place).collect(),
        });
    }
}

fn place_of(node: &impl Ranged) -> Range<usize> {
    node.range().start().to_usize()..node.range().end().to_usize()
}

fn module_of(source: &str, import: &StmtImportFrom) -> Range<usize> {
    let behind = place_of(import).start + "from".len();
    let rest = &source[behind..];
    let start =
        behind + rest.find(|c: char| c == '.' || c == '_' || c.is_alphanumeric()).unwrap_or(0);
    let end = import.module.as_ref().map_or_else(
        || start + source[start..].bytes().take_while(|byte| *byte == b'.').count(),
        |module| place_of(module).end,
    );
    start..end
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_part_of_an_import_has_its_place() {
        let source = "import a.b as c, d\nif x:\n    from ..e import (f,\n        g as h)\nfrom . import i\ntry: pass\nexcept E: from \\\n  j import *\n";
        let text = |place: &Range<usize>| source[place.clone()].to_owned();
        let found = import_statements(source).unwrap();
        let shown: Vec<String> = found
            .iter()
            .map(|import| {
                let names = import.names.iter().map(|it| {
                    let local = it.local.as_ref().map_or_else(String::new, text);
                    format!("{}/{local}", text(&it.name))
                });
                let names: Vec<String> = names.collect();
                format!(
                    "{} {}",
                    import.module.as_ref().map_or_else(String::new, text),
                    names.join(" ")
                )
            })
            .collect();
        assert_eq!(shown, [" a.b/c d/", "..e f/ g/h", ". i/", "j */"]);
        assert_eq!(text(&found[2].place), "from . import i");
        assert_eq!(import_statements("from import\n"), None);
    }
}
