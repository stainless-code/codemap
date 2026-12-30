//! Reads TypeScript and JavaScript files: what they declare, use, call, import
//! and export.

mod ast;
mod behavior;
mod body_hash;
mod calls;
mod complexity;
mod components;
mod context;
mod dynamic_imports;
mod function_results;
mod heritage;
mod jsdoc;
mod jsx;
mod lines;
mod members;
mod metrics;
mod module_record;
mod modules;
mod object_paths;
mod parse;
mod patterns;
mod references;
mod requires;
mod rows;
mod runtime_markers;
mod scopes;
mod symbols;
mod test_loaders;
mod tests;
mod this_class;
mod type_text;
mod unindexed;
mod value_type;
mod value_types;
mod walk;

use oxc::ast_visit::Visit;
use rustc_hash::{FxHashMap, FxHashSet};

use context::Context;
use jsdoc::JsDocs;
use lines::Lines;
use parse::{Lang, Parsed};
use scopes::Scopes;
use this_class::ThisClasses;
use walk::Walk;

pub use oxc::allocator::Allocator;
pub use rows::*;
pub use value_type::ValueType;

/// Reads one file. `path` is the one in the index, from the root of the project.
/// The rows live as long as the source and the arena.
pub fn extract<'a>(arena: &'a Allocator, source: &'a str, path: &'a str) -> FileRows<'a> {
    let parsed = parse::parse(arena, source, Lang::of(path));
    let cx = context_of(arena, source, path, &parsed);
    let mut walk = Walk::new(cx, parsed.lang.is_ts());
    walk.visit_program(parsed.program);
    finish(walk.cx)
}

fn context_of<'a>(
    arena: &'a Allocator,
    source: &'a str,
    path: &'a str,
    parsed: &Parsed<'a>,
) -> Context<'a> {
    let mut cx = Context {
        arena,
        source,
        path,
        lines: Lines::of(source),
        comments: &parsed.program.comments,
        docs: JsDocs::of(&parsed.program.comments, source),
        has_jsx: parsed.lang.has_jsx(),
        exported: FxHashSet::default(),
        default_exported: FxHashSet::default(),
        rows: FileRows::default(),
        scopes: Scopes::new(),
        this_class: ThisClasses::default(),
        functions: FxHashMap::default(),
        fields_with_value: FxHashMap::default(),
        then_values: FxHashMap::default(),
        mocks: Vec::new(),
    };
    cx.push_module(&parsed.module_record, parsed.program);
    cx.rows.parse_errors = parsed
        .errors
        .iter()
        .map(|error| {
            let start = error.start.map(|start| cx.lines.position(start));
            ParseErrorRow {
                line: start.map_or(0, |start| start.line),
                column: start.map_or(0, |start| start.column + 1),
                message: error.message.clone(),
            }
        })
        .collect();
    cx
}

fn finish(cx: Context<'_>) -> FileRows<'_> {
    let Context { source, lines, scopes, mut rows, .. } = cx;
    for symbol in &mut rows.symbols {
        symbol.visibility = symbol.doc_comment.and_then(jsdoc::visibility);
    }
    let last = codemap_text::count(source.len()).saturating_sub(1);
    rows.scopes = scopes.into_rows(lines.line(last));
    rows.file_metrics = metrics::of(source, &lines, &rows);
    rows
}
