//! Where the names of modules stand: `import … from "here"`.

use codemap_css::import_places;
use codemap_js::oxc::ast::ast::{
    CallExpression, ExportAllDeclaration, ExportFromDeclaration, Expression, ImportDeclaration,
    StringLiteral, TSImportEqualsDeclaration, TSModuleReference,
};
use codemap_js::oxc::ast_visit::{Visit, walk};
use codemap_js::oxc::span::Span;
use codemap_js::{Allocator, Lines, Source, has_script_parts, string};
use codemap_text::js;
use rustc_hash::FxHashMap;
use serde_json::Value;

use super::set;
use crate::rows::{Row, text};

/// By the line of the statement and the name in it.
pub(super) struct ImportSources(FxHashMap<(u32, String), Vec<Place>>);

struct Place {
    line: u32,
    column: u32,
    /// In a stylesheet, as it stands there.
    written: Option<String>,
    is_bare_url: bool,
}

impl ImportSources {
    pub(super) fn of(path: &str, text: &str) -> Self {
        let ending = path.rsplit_once('.').map_or("", |(_, ending)| ending);
        if ending.eq_ignore_ascii_case("css") {
            return Self::in_stylesheet(text);
        }
        let arena = Allocator::default();
        let source = if has_script_parts(path) {
            Source::read_script_parts(&arena, path, text)
        } else {
            Source::read(&arena, path, text)
        };
        let mut finder = Finder { arena: &arena, lines: None, found: FxHashMap::default() };
        if let Some(source) = &source {
            finder.lines = Some(&source.lines);
            source.walk(|program| finder.visit_program(program));
        }
        Self(finder.found)
    }

    fn in_stylesheet(text: &str) -> Self {
        let lines = Lines::of(text);
        let mut found: FxHashMap<_, Vec<_>> = FxHashMap::default();
        for import in import_places(text) {
            let place = lines.position(codemap_text::count(import.start));
            found.entry((import.line, import.name)).or_default().push(Place {
                line: place.line,
                column: place.column,
                written: Some(import.written.to_owned()),
                is_bare_url: !import.is_quoted,
            });
        }
        Self(found)
    }

    /// One row stands for one import, or for all exports of a line.
    pub(super) fn rows(&mut self, row: &Row, line: u64) -> Vec<Row> {
        let name = text(row, "before_pattern").unwrap_or_default();
        let new_name = text(row, "after_pattern").unwrap_or_default();
        let key = (u32::try_from(line).unwrap_or(u32::MAX), name.to_owned());
        let left = self.0.entry(key).or_default();
        let is_export = text(row, "location_kind") == Some("export_source");
        let count = if is_export { left.len() } else { left.len().min(1) };
        let mut places: Vec<_> = left.drain(..count).collect();
        if places.is_empty() {
            // A name never stands in the first column, so `apply` refuses it.
            let line = u32::try_from(line).unwrap_or(u32::MAX);
            places.push(Place { line, column: 0, written: None, is_bare_url: false });
        }
        let to_row = |place: Place| {
            let after = if place.is_bare_url { escape(new_name) } else { new_name.to_owned() };
            let mut row = row.clone();
            set(
                &mut row,
                &[
                    ("before_pattern", place.written.map_or_else(|| name.into(), Value::String)),
                    ("after_pattern", after.into()),
                    ("line_start", place.line.into()),
                    ("line_end", place.line.into()),
                    ("column_start", place.column.into()),
                ],
            );
            row
        };
        places.into_iter().map(to_row).collect()
    }
}

/// These characters end an unquoted `url()`.
/// <https://www.w3.org/TR/css-syntax-3/#consume-url-token>
pub(crate) fn escape(name: &str) -> String {
    let mut escaped = String::with_capacity(name.len());
    for c in name.chars() {
        if js::is_space(c) || matches!(c, '"' | '\'' | '(' | ')' | '\\') {
            escaped.push('\\');
        }
        escaped.push(c);
    }
    escaped
}

struct Finder<'s, 'a> {
    arena: &'a Allocator,
    lines: Option<&'s Lines>,
    found: FxHashMap<(u32, String), Vec<Place>>,
}

impl<'a> Finder<'_, 'a> {
    fn add(&mut self, statement: Span, name: &StringLiteral<'a>) {
        let Some(lines) = self.lines else { return };
        let key = (lines.line(statement.start), string(self.arena, name.value).to_owned());
        let place = lines.position(name.span.start + 1);
        self.found.entry(key).or_default().push(Place {
            line: place.line,
            column: place.column,
            written: None,
            is_bare_url: false,
        });
    }
}

impl<'a> Visit<'a> for Finder<'_, 'a> {
    fn visit_import_declaration(&mut self, it: &ImportDeclaration<'a>) {
        self.add(it.span, &it.source);
    }

    fn visit_export_from_declaration(&mut self, it: &ExportFromDeclaration<'a>) {
        self.add(it.span, &it.source);
    }

    fn visit_export_all_declaration(&mut self, it: &ExportAllDeclaration<'a>) {
        self.add(it.span, &it.source);
    }

    fn visit_ts_import_equals_declaration(&mut self, it: &TSImportEqualsDeclaration<'a>) {
        if let TSModuleReference::ExternalModuleReference(module) = &it.module_reference {
            self.add(it.span, &module.expression);
        }
    }

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        if it.callee.is_specific_id("require")
            && let [argument] = it.arguments.as_slice()
            && let Some(Expression::StringLiteral(name)) = argument.as_expression()
        {
            self.add(it.span, name);
        }
        walk::walk_call_expression(self, it);
    }
}
