//! Where code names a module, also in a text that the index doesn't take for an
//! import, such as `vi.mock("./lib")`.

use std::path::Path;

use codemap_js::oxc::ast::ast::{
    Argument, CallExpression, ExportAllDeclaration, ExportFromDeclaration, Expression,
    ImportDeclaration, ImportExpression, NewExpression, StringLiteral, TSExternalModuleDeclaration,
    TSExternalModuleReference, TSImportType,
};
use codemap_js::oxc::ast_visit::{Visit, walk};
use codemap_js::{Allocator, Source, string, string_text};
use rayon::prelude::*;

use crate::ask::Ask;
use crate::sources::read_text;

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
        let mut finder = Finder { arena: &arena, module, found: Vec::new() };
        source.walk(|program| finder.visit_program(program));
        let lines = finder.found.iter().map(|start| source.lines.line(*start));
        Some(lines.map(|line| (file.clone(), line)).collect::<Vec<_>>())
    };
    files.into_par_iter().filter_map(lines_in).flatten().collect()
}

struct Finder<'q, 'a> {
    arena: &'a Allocator,
    module: &'q str,
    found: Vec<u32>,
}

impl<'a> Finder<'_, 'a> {
    fn see(&mut self, name: &StringLiteral<'a>) {
        if string(self.arena, name.value) == self.module {
            self.found.push(name.span.start);
        }
    }

    fn see_first(&mut self, arguments: &[Argument<'a>], start: u32) {
        let first = arguments.first().and_then(Argument::as_expression);
        if first.and_then(|it| string_text(self.arena, it)) == Some(self.module) {
            self.found.push(start);
        }
    }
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
fn takes_module(callee: &Expression) -> bool {
    match last_name(callee) {
        Some("require" | "requireActual" | "importActual") => true,
        Some("resolve") => match callee {
            Expression::StaticMemberExpression(member) => {
                matches!(member.object, Expression::ImportMeta(_))
                    || last_name(&member.object) == Some("require")
            }
            _ => false,
        },
        Some(name) => name.to_ascii_lowercase().contains("mock"),
        None => false,
    }
}

impl<'a> Visit<'a> for Finder<'_, 'a> {
    fn visit_import_declaration(&mut self, it: &ImportDeclaration<'a>) {
        self.see(&it.source);
    }

    fn visit_export_from_declaration(&mut self, it: &ExportFromDeclaration<'a>) {
        self.see(&it.source);
    }

    fn visit_export_all_declaration(&mut self, it: &ExportAllDeclaration<'a>) {
        self.see(&it.source);
    }

    fn visit_ts_external_module_reference(&mut self, it: &TSExternalModuleReference<'a>) {
        self.see(&it.expression);
    }

    fn visit_ts_external_module_declaration(&mut self, it: &TSExternalModuleDeclaration<'a>) {
        self.see(&it.id);
        walk::walk_ts_external_module_declaration(self, it);
    }

    fn visit_ts_import_type(&mut self, it: &TSImportType<'a>) {
        self.see(&it.source);
        walk::walk_ts_import_type(self, it);
    }

    fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
        if string_text(self.arena, &it.source) == Some(self.module) {
            self.found.push(it.span.start);
        }
        walk::walk_import_expression(self, it);
    }

    fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
        if takes_module(&it.callee) {
            self.see_first(&it.arguments, it.span.start);
        }
        walk::walk_call_expression(self, it);
    }

    /// `new URL("./lib", import.meta.url)`
    fn visit_new_expression(&mut self, it: &NewExpression<'a>) {
        if last_name(&it.callee) == Some("URL") && it.arguments.len() == 2 {
            self.see_first(&it.arguments, it.span.start);
        }
        walk::walk_new_expression(self, it);
    }
}
