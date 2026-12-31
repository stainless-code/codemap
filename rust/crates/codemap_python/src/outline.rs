//! What a file declares, for a text that the index doesn't hold.

use codemap_facts::Declared;
use codemap_text::Lines;
use ruff_python_ast::PySourceType;

use crate::depth;
use crate::imports::NoModules;
use crate::walk::Walk;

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
    Some(walk.finish().0.declared())
}
