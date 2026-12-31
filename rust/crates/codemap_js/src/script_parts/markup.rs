//! Imports in the markup of a Svelte file: `{#await import("./Map.svelte")}`.

use oxc::allocator::Allocator;
use oxc::ast::ast::{Expression, ImportExpression};
use oxc::ast_visit::Visit;
use oxc::parser;
use oxc::span::SourceType;
use oxc_htmlish_parser::ast::{AttributeKind, NodeKind, SvelteBranchKind, SvelteTagKind};
use oxc_htmlish_parser::{Dialect, Parser, Span};

use super::Part;
use crate::depth::with_stack;
use crate::parse::Lang;

/// Each as the code of the import alone. Nothing for markup that is broken.
pub(super) fn imports(source: &str) -> Vec<Part> {
    if !source.contains("import(") {
        return Vec::new();
    }
    with_stack(source, Lang::Ts, || find(source)).unwrap_or_default()
}

fn find(source: &str) -> Vec<Part> {
    let arena = Allocator::default();
    let Ok(root) = Parser::new(&arena, source, Dialect::Svelte).parse() else {
        return Vec::new();
    };
    let mut code: Vec<Span> = Vec::new();
    for node in &root.nodes {
        match &node.kind {
            NodeKind::SvelteTag(tag) => code.push(match tag.kind {
                SvelteTagKind::Const { value, .. } => value,
                _ => tag.code,
            }),
            NodeKind::SvelteBranch(branch) => match &branch.kind {
                SvelteBranchKind::If { test } | SvelteBranchKind::ElseIf { test } => {
                    code.push(*test);
                }
                SvelteBranchKind::Each(each) => code.push(each.expression),
                SvelteBranchKind::Await { expression, .. }
                | SvelteBranchKind::Key { expression } => code.push(*expression),
                _ => {}
            },
            NodeKind::Element(element) => {
                for attribute in &element.attributes {
                    match &attribute.kind {
                        AttributeKind::Svelte(it) => {
                            code.extend(it.expressions.iter().map(|one| one.code));
                        }
                        AttributeKind::SvelteBraced(it) => code.push(it.code),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    let mut found = Vec::new();
    for span in code {
        let text = span.slice(source);
        if !text.contains("import(") {
            continue;
        }
        let parser = parser::Parser::new(&arena, text, SourceType::ts());
        if let Ok(expression) = parser.parse_expression() {
            let mut imports = Imports { start: span.start, text, found: &mut found };
            imports.visit_expression(&expression);
        }
    }
    found.sort_unstable_by_key(|part| part.start);
    found
}

struct Imports<'t, 'f> {
    start: u32,
    text: &'t str,
    found: &'f mut Vec<Part>,
}

impl Visit<'_> for Imports<'_, '_> {
    fn visit_import_expression(&mut self, it: &ImportExpression<'_>) {
        if matches!(it.source, Expression::StringLiteral(_)) {
            let text = it.span.source_text(self.text).to_owned();
            self.found.push(Part { start: (self.start + it.span.start) as usize, text });
        }
    }
}
