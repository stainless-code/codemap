//! `await`, `try`, and decorators.

use oxc::ast::ast::{
    ArrowFunctionExpression, AwaitExpression, BlockStatement, CatchClause, Class, Decorator,
    Expression, Function, MethodDefinition, MethodDefinitionKind, PropertyDefinition, PropertyKey,
    Statement, ThrowStatement, TryStatement,
};
use oxc::ast_visit::{Visit, walk};
use oxc::span::{GetSpan, Span};
use oxc::syntax::scope::ScopeFlags;

use crate::ast::{Param, Params, binding_name, dotted_name, identifier, pattern_span};
use crate::context::Context;
use crate::rows::{AsyncCallRow, DecoratorRow, DecoratorTarget, TryCatchRow};

#[derive(Default)]
pub(crate) struct Behavior {
    /// The loops around the walk, with the part that runs only once in each.
    loops: Vec<Option<Span>>,
    outer_loops: Vec<Vec<Option<Span>>>,
    try_depth: u32,
}

impl Behavior {
    pub(crate) fn enter_loop(&mut self, runs_once: Option<Span>) {
        self.loops.push(runs_once);
    }

    pub(crate) fn exit_loop(&mut self) {
        self.loops.pop();
    }

    pub(crate) fn enter_function(&mut self) {
        self.outer_loops.push(std::mem::take(&mut self.loops));
    }

    pub(crate) fn exit_function(&mut self) {
        self.loops = self.outer_loops.pop().unwrap_or_default();
    }

    pub(crate) fn enter_try<'a>(&mut self, cx: &mut Context<'a>, node: &'a TryStatement<'a>) {
        self.try_depth += 1;
        let handler = node.handler.as_deref();
        let catch_param = handler.and_then(caught_name);
        let (try_line_start, try_line_end) = cx.line_range(node.block.span);
        cx.rows.try_catch_rows.push(TryCatchRow {
            containing_scope_local_id: cx.scopes.declaration_id(),
            try_line_start,
            try_line_end,
            has_catch: handler.is_some(),
            catch_param,
            catch_rethrows: handler.is_some_and(|handler| rethrows(&handler.body, catch_param)),
            catch_logs_only: handler.is_some_and(|handler| logs_only(&handler.body)),
            catch_is_empty: handler.is_some_and(|handler| handler.body.body.is_empty()),
            has_finally: node.finalizer.is_some(),
        });
    }

    pub(crate) fn exit_try(&mut self) {
        self.try_depth -= 1;
    }

    pub(crate) fn awaits<'a>(&self, cx: &mut Context<'a>, node: &'a AwaitExpression<'a>) {
        let start = cx.lines.position(node.span.start);
        let is_repeated = |runs_once: &Option<Span>| {
            runs_once.is_none_or(|once| node.span.start < once.start || node.span.end > once.end)
        };
        cx.rows.async_calls.push(AsyncCallRow {
            caller_scope: cx.scopes.path(cx.arena),
            awaited_expression: cx.text(node.span),
            awaited_callee_name: called_name(&node.argument),
            line_start: start.line,
            column_start: start.column,
            in_loop: self.loops.iter().any(is_repeated),
            in_try: self.try_depth > 0,
            scope_local_id: cx.scopes.declaration_id(),
        });
    }
}

fn called_name<'a>(node: &'a Expression<'a>) -> Option<&'a str> {
    let Expression::CallExpression(call) = node else { return None };
    match &call.callee {
        Expression::Identifier(callee) => Some(callee.name.as_str()),
        Expression::StaticMemberExpression(callee) => Some(callee.property.name.as_str()),
        _ => None,
    }
}

fn caught_name<'a>(handler: &'a CatchClause<'a>) -> Option<&'a str> {
    binding_name(&handler.param.as_ref()?.pattern)
}

/// Throws what it caught, or some name if it doesn't say what it caught.
fn rethrows<'a>(body: &BlockStatement<'a>, caught: Option<&'a str>) -> bool {
    let mut search = RethrowSearch { caught, is_found: false };
    search.visit_statements(&body.body);
    search.is_found
}

struct RethrowSearch<'a> {
    caught: Option<&'a str>,
    is_found: bool,
}

impl<'a> Visit<'a> for RethrowSearch<'a> {
    fn visit_function(&mut self, _: &Function<'a>, _: ScopeFlags) {}

    fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}

    fn visit_class(&mut self, _: &Class<'a>) {}

    fn visit_throw_statement(&mut self, it: &ThrowStatement<'a>) {
        if let Some(thrown) = identifier(&it.argument) {
            self.is_found |= self.caught.is_none_or(|caught| caught == thrown);
        }
        walk::walk_throw_statement(self, it);
    }
}

fn logs_only(body: &BlockStatement<'_>) -> bool {
    !body.body.is_empty()
        && body.body.iter().all(|statement| {
            let Statement::ExpressionStatement(statement) = statement else { return false };
            let Expression::CallExpression(call) = &statement.expression else { return false };
            call.callee
                .as_member_expression()
                .is_some_and(|callee| identifier(callee.object()) == Some("console"))
        })
}

impl<'a> Context<'a> {
    pub(crate) fn class_decorators(&mut self, class: &'a Class<'a>) {
        let name = class.id.as_ref().map(|id| id.name.as_str());
        let line = self.lines.line(class.span.start);
        self.push_decorators(&class.decorators, DecoratorTarget::Class, line, name);
    }

    pub(crate) fn method_decorators(&mut self, method: &'a MethodDefinition<'a>) {
        let kind = match method.kind {
            MethodDefinitionKind::Get | MethodDefinitionKind::Set => DecoratorTarget::Accessor,
            MethodDefinitionKind::Method | MethodDefinitionKind::Constructor => {
                DecoratorTarget::Method
            }
        };
        let line = self.lines.line(method.span.start);
        self.push_decorators(&method.decorators, kind, line, written_name(&method.key));
        for param in Params::of(None, &method.value.params).iter() {
            // Around the pattern may be a modifier, a default value or the `...`.
            let (decorators, pattern, whole, is_inside) = match param {
                Param::This(_) => continue,
                Param::Named(param) if param.has_modifier() || param.initializer.is_some() => {
                    (&param.decorators, &param.pattern, param.span, true)
                }
                Param::Named(param) => {
                    (&param.decorators, &param.pattern, pattern_span(param), false)
                }
                Param::Rest(param) => (&param.decorators, &param.rest.argument, param.span, true),
            };
            let name = binding_name(pattern);
            let named = if name.is_some() && is_inside { pattern.span() } else { whole };
            let line = self.lines.line(named.start);
            self.push_decorators(decorators, DecoratorTarget::Parameter, line, name);
        }
    }

    pub(crate) fn field_decorators(&mut self, field: &'a PropertyDefinition<'a>) {
        let line = self.lines.line(field.span.start);
        let name = written_name(&field.key);
        self.push_decorators(&field.decorators, DecoratorTarget::Property, line, name);
    }

    fn push_decorators(
        &mut self,
        decorators: &'a [Decorator<'a>],
        target_kind: DecoratorTarget,
        target_line_start: u32,
        target_name: Option<&'a str>,
    ) {
        for decorator in decorators {
            let start = self.lines.position(decorator.span.start);
            let args_text = match &decorator.expression {
                Expression::CallExpression(call) => call
                    .arguments
                    .first()
                    .map(|first| self.text(Span::new(first.span().start, call.span.end - 1))),
                _ => None,
            };
            self.rows.decorators.push(DecoratorRow {
                target_kind,
                target_line_start,
                target_name,
                name: self.decorator_name(decorator),
                line: start.line,
                column_start: start.column,
                args_text,
            });
        }
    }

    fn decorator_name(&self, decorator: &'a Decorator<'a>) -> &'a str {
        let (node, written) = match &decorator.expression {
            Expression::CallExpression(call) => (&call.callee, call.callee.span()),
            node => (node, decorator.span),
        };
        last_name(node).unwrap_or_else(|| self.text(written))
    }
}

/// `Input` in `Input` and `core.Input`.
fn last_name<'a>(node: &'a Expression<'a>) -> Option<&'a str> {
    if let Some(name) = identifier(node) {
        return Some(name);
    }
    if let Expression::ComputedMemberExpression(member) = node {
        return identifier(&member.expression);
    }
    let (name, _, is_private) = dotted_name(node.as_member_expression()?)?;
    (!is_private).then_some(name)
}

fn written_name<'a>(key: &PropertyKey<'a>) -> Option<&'a str> {
    match key {
        PropertyKey::StaticIdentifier(name) => Some(name.name.as_str()),
        PropertyKey::Identifier(name) => Some(name.name.as_str()),
        PropertyKey::PrivateIdentifier(name) => Some(name.name.as_str()),
        _ => None,
    }
}
