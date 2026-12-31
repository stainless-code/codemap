//! What a file declares, for a text that the index doesn't hold.

use ruff_python_ast::PySourceType;

use crate::depth;
use crate::imports::NoModules;
use crate::walk::Walk;
use codemap_text::Lines;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Declared {
    pub name: String,
    pub kind: &'static str,
    pub line_start: u32,
    pub line_end: u32,
    pub name_line: u32,
    pub name_column: u32,
    /// In a function or a class.
    pub is_in_scope: bool,
    /// A function or a method.
    pub has_body: bool,
}

/// Nothing for a file with a syntax error. The order is the one of the index.
pub fn outline(source: &str, path: &str) -> Option<Vec<Declared>> {
    depth::with_stack(source, || read(source, path)).flatten()
}

fn read(source: &str, path: &str) -> Option<Vec<Declared>> {
    let parsed = ruff_python_parser::parse_unchecked_source(source, PySourceType::Python);
    if !parsed.errors().is_empty() {
        return None;
    }
    let lines = Lines::of(source);
    let mut walk = Walk::new(source, path, &lines, &NoModules);
    walk.module(parsed.suite());
    let symbols = walk.finish().symbols.into_iter().map(|symbol| Declared {
        name: symbol.name.to_owned(),
        kind: symbol.kind,
        line_start: symbol.line_start,
        line_end: symbol.line_end,
        name_line: symbol.name_at.line,
        name_column: symbol.name_at.column,
        is_in_scope: symbol.scope != 0,
        has_body: symbol.function.is_some(),
    });
    Some(symbols.collect())
}
