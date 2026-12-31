//! Where code names a module, also in a text that the index doesn't take for an
//! import, such as `vi.mock("./lib")`.

use std::path::Path;
use std::sync::LazyLock;

use codemap_js::oxc::ast::ast::{
    Argument, CallExpression, ExportAllDeclaration, ExportFromDeclaration, Expression,
    ImportDeclaration, ImportDeclarationSpecifier, ImportExpression, NewExpression, Statement,
    StringLiteral, TSExternalModuleDeclaration, TSImportEqualsDeclaration, TSImportType,
    TSModuleReference,
};
use codemap_js::oxc::ast_visit::{Visit, walk};
use codemap_js::oxc::span::{GetSpan, Span};
use codemap_js::{Allocator, Source, string, string_text};
use codemap_modules::{ImportKind, Modules};
use rayon::prelude::*;
use regex::Regex;
use rustc_hash::FxHashSet;

use crate::ask::Ask;
use crate::sources::read_text;

/// One place that names a module.
#[derive(Clone, Copy, Debug)]
pub(crate) struct ModuleName<'a> {
    pub(crate) name: &'a str,
    /// Where the statement or the call starts.
    pub(crate) start: u32,
    /// The text without its quotes.
    pub(crate) text: Span,
    /// It is put together from several texts.
    pub(crate) is_sum: bool,
    pub(crate) by: By,
}

/// What reads the name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum By {
    /// It looks for the module.
    Import(ImportKind),
    /// `new URL("./a.js", import.meta.url)` and `<reference path="a.ts" />` take
    /// a way through the folders, also without a `./`.
    Path,
    /// `new URL("./a.js", base)`
    UnknownBase,
}

/// The lines with this very name, by file.
pub(crate) fn find_module_names(ask: &Ask, root: &Path, module: &str) -> Vec<(String, u32)> {
    let files = ask.texts(
        "SELECT path FROM files
         WHERE language IN ('ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs')",
        [],
    );
    let lines_in = |file: String| {
        let text = read_text(root, &file).filter(|text| text.contains(module))?;
        let arena = Allocator::default();
        let source = Source::read(&arena, &file, &text)?;
        let names = names_in_code(&arena, &source);
        let named = names.iter().filter(|it| it.name == module);
        let lines = named.map(|it| (file.clone(), source.lines.line(it.start)));
        Some(lines.collect::<Vec<_>>())
    };
    files.into_par_iter().filter_map(lines_in).flatten().collect()
}

/// The files that another one adds to, with `declare module "./a"`.
pub(crate) fn augmented_modules(ask: &Ask, root: &Path, modules: &Modules) -> FxHashSet<String> {
    let files =
        ask.texts("SELECT path FROM files WHERE language IN ('ts', 'tsx', 'mts', 'cts')", []);
    let names_in = |file: String| {
        let text = read_text(root, &file).filter(|text| text.contains("declare module"))?;
        let arena = Allocator::default();
        let source = Source::read(&arena, &file, &text)?;
        let declared = source.program.body.iter().filter_map(|statement| match statement {
            Statement::TSExternalModuleDeclaration(it) => {
                Some(string(&arena, it.id.value).to_owned())
            }
            _ => None,
        });
        Some((file, declared.collect::<Vec<_>>()))
    };
    let found: Vec<_> = files.into_par_iter().filter_map(names_in).collect();
    let resolve = |(file, names): &(String, Vec<String>)| {
        let paths = names.iter().map(|name| modules.resolve(file, name, ImportKind::Import));
        paths.flatten().collect::<Vec<_>>()
    };
    found.iter().flat_map(resolve).collect()
}

/// All in the code of a file, but not those in comments.
pub(crate) fn names_in_code<'a>(arena: &'a Allocator, source: &Source<'a>) -> Vec<ModuleName<'a>> {
    let mut finder = Finder { arena, found: Vec::new() };
    source.walk(|program| finder.visit_program(program));
    finder.found
}

/// `import("./a").T` and `@import { T } from "./a"` in JSDoc, and
/// `/// <reference path="./a.ts" />`.
pub(crate) fn names_in_comments<'a>(source: &Source<'a>) -> Vec<ModuleName<'a>> {
    static IN_DOCS: LazyLock<Regex> = LazyLock::new(|| {
        pattern(
            r#"\bimport[\s*]*\([\s*]*(?:"([^"\n]+)"|'([^'\n]+)')|@import\b[^"'@]*\bfrom[\s*]*(?:"([^"\n]+)"|'([^'\n]+)')"#,
        )
    });
    static REFERENCE: LazyLock<Regex> =
        LazyLock::new(|| pattern(r#"^/\s*<reference\s+path\s*=\s*(?:"([^"\n]+)"|'([^'\n]+)')"#));
    let mut found = Vec::new();
    for comment in &source.program.comments {
        let span = comment.content_span();
        let text = span.source_text(source.text);
        let (names, by) = if comment.is_jsdoc() && text.contains("import") {
            (&IN_DOCS, By::Import(ImportKind::Type))
        } else if comment.is_line() && text.starts_with('/') {
            (&REFERENCE, By::Path)
        } else {
            continue;
        };
        for captures in names.captures_iter(text) {
            let Some(name) = captures.iter().skip(1).flatten().next() else { continue };
            let start = span.start + codemap_text::count(name.start());
            let end = span.start + codemap_text::count(name.end());
            let text = Span::new(start, end);
            found.push(ModuleName { name: name.as_str(), start, text, is_sum: false, by });
        }
    }
    found
}

fn pattern(text: &str) -> Regex {
    Regex::new(text).expect("a valid pattern")
}

struct Finder<'a> {
    arena: &'a Allocator,
    found: Vec<ModuleName<'a>>,
}

impl<'a> Finder<'a> {
    fn see(&mut self, name: &StringLiteral<'a>, kind: ImportKind) {
        let (text, start) = (without_quotes(name.span), name.span.start);
        let name = string(self.arena, name.value);
        self.found.push(ModuleName { name, start, text, is_sum: false, by: By::Import(kind) });
    }

    fn see_text(&mut self, node: &Expression<'a>, start: u32, by: By) {
        if let Some(name) = string_text(self.arena, node) {
            let text = without_quotes(node.span());
            let is_sum = matches!(node, Expression::BinaryExpression(_));
            self.found.push(ModuleName { name, start, text, is_sum, by });
        }
    }

    fn see_first(&mut self, arguments: &[Argument<'a>], start: u32, by: By) {
        if let Some(first) = arguments.first().and_then(Argument::as_expression) {
            self.see_text(first, start, by);
        }
    }
}

const fn without_quotes(span: Span) -> Span {
    Span::new(span.start + 1, span.end - 1)
}

/// `mock` for `vi.mock` and `mock`.
fn last_name<'n>(callee: &'n Expression) -> Option<&'n str> {
    match callee {
        Expression::Identifier(name) => Some(name.name.as_str()),
        Expression::StaticMemberExpression(member) => Some(member.property.name.as_str()),
        _ => None,
    }
}

/// `require`, `require.resolve`, `import.meta.resolve`, and what tests have.
fn module_taken_by(callee: &Expression) -> Option<ImportKind> {
    let object = match callee {
        Expression::StaticMemberExpression(member) => Some(&member.object),
        _ => None,
    };
    let is_mock = |name: &str| name.to_ascii_lowercase().contains("mock");
    match last_name(callee)? {
        "require" | "requireActual" => Some(ImportKind::Require),
        "importActual" => Some(ImportKind::Import),
        "resolve" if last_name(object?) == Some("require") => Some(ImportKind::Require),
        "resolve" => matches!(object?, Expression::ImportMeta(_)).then_some(ImportKind::Import),
        // `mock.module("./a")` of Bun and Node
        "module" => last_name(object?).filter(|name| is_mock(name)).map(|_| ImportKind::Import),
        name => is_mock(name).then_some(ImportKind::Import),
    }
}

/// `import.meta.url`
fn is_own_url(node: &Expression) -> bool {
    matches!(node, Expression::StaticMemberExpression(member)
        if member.property.name == "url" && matches!(member.object, Expression::ImportMeta(_)))
}

fn is_type_only(it: &ImportDeclaration) -> bool {
    let is_type = |specifier: &ImportDeclarationSpecifier| matches!(specifier, ImportDeclarationSpecifier::ImportSpecifier(it) if it.import_kind.is_type());
    it.import_kind.is_type()
        || it.specifiers.as_ref().is_some_and(|all| !all.is_empty() && all.iter().all(is_type))
}

impl<'a> Visit<'a> for Finder<'a> {
    fn visit_import_declaration(&mut self, it: &ImportDeclaration<'a>) {
        self.see(&it.source, if is_type_only(it) { ImportKind::Type } else { ImportKind::Import });
    }

    fn visit_export_from_declaration(&mut self, it: &ExportFromDeclaration<'a>) {
        self.see(&it.source, ImportKind::Import);
    }

    fn visit_export_all_declaration(&mut self, it: &ExportAllDeclaration<'a>) {
        self.see(&it.source, ImportKind::Import);
    }

    fn visit_ts_import_equals_declaration(&mut self, it: &TSImportEqualsDeclaration<'a>) {
        if let TSModuleReference::ExternalModuleReference(module) = &it.module_reference {
            let is_type = it.import_kind.is_type();
            self.see(
                &module.expression,
                if is_type { ImportKind::Type } else { ImportKind::Require },
            );
        }
    }

    fn visit_ts_external_module_declaration(&mut self, it: &TSExternalModuleDeclaration<'a>) {
        self.see(&it.id, ImportKind::Import);
        walk::walk_ts_external_module_declaration(self, it);
    }

    fn visit_ts_import_type(&mut self, it: &TSImportType<'a>) {
        self.see(&it.source, ImportKind::Type);
        walk::walk_ts_import_type(self, it);
    }

    fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
        self.see_text(&it.source, it.span.start, By::Import(ImportKind::Import));
        walk::walk_import_expression(self, it);
    }

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        if let Some(kind) = module_taken_by(&it.callee) {
            self.see_first(&it.arguments, it.span.start, By::Import(kind));
        }
        walk::walk_call_expression(self, it);
    }

    /// `new URL("./lib", import.meta.url)`
    fn visit_new_expression(&mut self, it: &NewExpression<'a>) {
        if last_name(&it.callee) == Some("URL")
            && let [_, base] = it.arguments.as_slice()
        {
            let is_known = base.as_expression().is_some_and(is_own_url);
            let by = if is_known { By::Path } else { By::UnknownBase };
            self.see_first(&it.arguments, it.span.start, by);
        }
        walk::walk_new_expression(self, it);
    }
}
