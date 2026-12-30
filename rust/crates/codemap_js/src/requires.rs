//! `require('…')` and `import shop = require('…')`.

use oxc::allocator::{Address, UnstableAddress};
use oxc::ast::ast::{
    BindingPattern, CallExpression, Expression, TSImportEqualsDeclaration, TSModuleReference,
    VariableDeclarator,
};
use rustc_hash::FxHashMap;

use crate::ast::first_argument;
use crate::context::Context;
use crate::patterns::Pattern;
use crate::rows::{ImportKind, ImportRow};
use crate::symbols::json_string;

/// The names that a variable takes out of a call, by the call.
#[derive(Default)]
pub(crate) struct Requires<'a> {
    variables: FxHashMap<Address, &'a VariableDeclarator<'a>>,
}

impl<'a> Requires<'a> {
    pub(crate) fn variable(&mut self, variable: &'a VariableDeclarator<'a>) {
        let Some(mut from) = variable.init.as_ref() else { return };
        if !matches!(variable.id, BindingPattern::BindingIdentifier(_)) {
            while let Some(member) = from.as_member_expression() {
                from = member.object();
            }
        }
        if let Expression::CallExpression(call) = from
            && call.callee.is_specific_id("require")
        {
            self.variables.insert(call.unstable_address(), variable);
        }
    }

    pub(crate) fn call(&self, cx: &mut Context<'a>, call: &'a CallExpression<'a>) {
        let Some(Expression::StringLiteral(path)) = first_argument(&call.arguments) else { return };
        if call.arguments.len() != 1 || !call.callee.is_specific_id("require") {
            return;
        }
        let names: Vec<_> = match self.variables.get(&call.unstable_address()) {
            None => Vec::new(),
            Some(variable) => match &variable.id {
                BindingPattern::BindingIdentifier(id) => vec![whole_module(id.name.as_str())],
                _ => Pattern::Variable(variable)
                    .bindings(cx)
                    .iter()
                    .map(|binding| json_string(binding.name))
                    .collect(),
            },
        };
        push(cx, cx.string(path.value), &names, call.span.start, false);
    }

    pub(crate) fn import_equals(cx: &mut Context<'a>, node: &'a TSImportEqualsDeclaration<'a>) {
        let TSModuleReference::ExternalModuleReference(module) = &node.module_reference else {
            return;
        };
        let names = [whole_module(node.id.name.as_str())];
        let path = cx.string(module.expression.value);
        push(cx, path, &names, node.span.start, node.import_kind.is_type());
    }
}

fn whole_module(name: &str) -> String {
    json_string(&format!("* as {name}"))
}

fn push<'a>(
    cx: &mut Context<'a>,
    source: &'a str,
    names: &[String],
    start: u32,
    is_type_only: bool,
) {
    let row = ImportRow {
        source,
        kind: ImportKind::Require,
        specifiers: cx.keep(&format!("[{}]", names.join(","))),
        is_type_only,
        line_number: cx.lines.line(start),
        line_end: None,
    };
    cx.rows.imports.push(row);
}
