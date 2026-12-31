//! Reads TypeScript and JavaScript files: what they declare, use, call, import
//! and export.

mod ast;
mod augmentations;
mod behavior;
mod body_hash;
mod calls;
mod clone_tokens;
mod complexity;
mod component_file;
mod components;
mod context;
mod depth;
mod dynamic_imports;
mod function_results;
mod heritage;
mod imports_walk;
mod jsdoc;
mod jsdoc_types;
mod jsx;
pub mod load_patterns;
mod members;
mod metrics;
mod module_record;
mod modules;
mod object_paths;
mod outline;
mod parse;
mod patterns;
mod references;
mod requires;
mod rows;
mod runtime_markers;
mod scopes;
mod script_parts;
mod source;
mod symbols;
mod test_loaders;
mod tests;
mod this_class;
mod type_text;
mod unindexed;
mod value_type;
mod value_types;
mod vite_config;
mod walk;

use oxc::ast_visit::Visit;
use rustc_hash::{FxHashMap, FxHashSet};

use context::Context;
use depth::with_stack;
use imports_walk::ImportsWalk;
use jsdoc::JsDocs;
use parse::{Lang, Parsed};
use scopes::Scopes;
use script_parts::PartKind;
use this_class::ThisClasses;
use walk::Walk;

pub use codemap_text::{CloneTokens, Lines, Position};
pub use component_file::is_html as is_html_name;
pub use outline::{Outline, outline};
pub use oxc;
pub use oxc::allocator::Allocator;
pub use rows::*;
pub use source::{Source, string, string_text};
pub use value_type::ValueType;
pub use vite_config::{ViteAlias, vite_aliases};

/// Reads one file. `path` is the one in the index, from the root of the project.
/// The rows live as long as the source and the arena.
pub fn extract<'a>(arena: &'a Allocator, source: &'a str, path: &'a str) -> FileRows<'a> {
    extract_and(arena, source, path, |_, _| ()).0
}

/// Like [`extract`], and with what is needed to find copied code.
pub fn extract_with_clone_tokens<'a>(
    arena: &'a Allocator,
    source: &'a str,
    path: &'a str,
) -> (FileRows<'a>, CloneTokens) {
    extract_and(arena, source, path, clone_tokens::clone_tokens)
}

fn extract_and<'a, T>(
    arena: &'a Allocator,
    source: &'a str,
    path: &'a str,
    read_more: impl Fn(&Parsed<'a>, &Lines) -> T,
) -> (FileRows<'a>, T) {
    let lang = Lang::of(path);
    let read = |parsed: &Parsed<'a>| {
        let cx = context_of(arena, source, path, parsed);
        let mut walk = Walk::new(cx, parsed.lang.is_ts());
        walk.visit_program(parsed.program);
        let more = read_more(parsed, &walk.cx.lines);
        (finish(walk.cx), more)
    };
    with_stack(source, lang, || read(&parse::parse(arena, source, lang)))
        .unwrap_or_else(|| read(&Parsed::too_deep(arena, lang)))
}

/// Whether `path` is a file that only has scripts in it: Vue, Svelte, Astro, MDX.
pub fn has_script_parts(path: &str) -> bool {
    PartKind::of(path).is_some()
}

/// Reads a Vue file with its template. Nothing for any other file, and for one of
/// which a part can't be read: [`extract_script_parts`] has its imports.
pub fn extract_component_file<'a>(
    arena: &'a Allocator,
    source: &'a str,
    path: &'a str,
) -> Option<FileRows<'a>> {
    if PartKind::of(path)? != PartKind::Vue {
        return None;
    }
    with_stack(source, Lang::Ts, || {
        let file = component_file::read_vue(arena, source, path)?;
        let cx = context_of(arena, source, path, &file.script);
        let mut walk = Walk::new(cx, file.script.lang.is_ts());
        walk.component_file(&file);
        Some(finish(walk.cx))
    })?
}

/// Reads what the scripts in such a file import, and which environment variables
/// they read. Nothing for any other file.
pub fn extract_script_parts<'a>(
    arena: &'a Allocator,
    source: &str,
    path: &'a str,
) -> Option<ScriptRows<'a>> {
    let kind = PartKind::of(path)?;
    let script = kind.code(source);
    let code = arena.alloc_str(&script.code);
    let read = |parsed: &Parsed<'a>| {
        let mut walk = ImportsWalk::new(context_of(arena, code, path, parsed));
        walk.visit_program(parsed.program);
        walk.cx.rows
    };
    let mut rows = with_stack(code, script.lang, || read(&parse::parse(arena, code, script.lang)))
        .unwrap_or_else(|| read(&Parsed::too_deep(arena, script.lang)));
    rows.exports.retain(|row| row.is_re_export);
    rows.dynamic_imports
        .retain(|row| matches!(row.source_kind, SourceKind::Literal | SourceKind::Pattern));
    if kind == PartKind::Astro {
        // A page may end with `return Astro.redirect("/")`.
        // https://docs.astro.build/en/guides/routing/#dynamic-redirects
        let is_return = "A 'return' statement can only be used";
        rows.parse_errors.retain(|error| !error.message.starts_with(is_return));
    }
    Some(ScriptRows {
        parse_errors: rows.parse_errors,
        imports: rows.imports,
        import_specifiers: rows.import_specifiers,
        exports: rows.exports,
        dynamic_imports: rows.dynamic_imports,
        runtime_markers: rows.runtime_markers,
    })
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
        is_module: parsed.module_record.has_module_syntax,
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
