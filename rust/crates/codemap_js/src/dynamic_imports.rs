//! `import()`, `require()` of something computed, `import('…')` in types, and
//! what tests load.

use oxc::ast::ast::{
    Argument, ArrowFunctionBody, BinaryOperator, CallExpression, Expression, ImportExpression,
    ObjectPropertyKind, Program, PropertyKey, SpreadElement, Statement, TSImportType,
    TSIndexedAccessType, TSLiteral, TSType, TSTypeQueryExprName,
};
use oxc::span::{GetSpan, Span};
use rustc_hash::{FxHashMap, FxHashSet};

use codemap_text::js;

use crate::ast::{FunctionValue, first_argument};
use crate::context::Context;
use crate::load_patterns::{Calls, may_load_by_pattern};
use crate::rows::{DynamicImportRow, SourceKind, SymbolKind};
use crate::test_loaders::RETURNED_TO_MOCK;
use crate::value_type::{Path, Root, ValueType};

#[derive(Default)]
pub(crate) struct DynamicImports<'a> {
    async_depth: u32,
    /// Which call gets the module that a callback imports, by the start of the import.
    returned_to: FxHashMap<u32, &'a str>,
    /// Loads that only copy what the mock around them replaces.
    spread_in_own_mock: FxHashSet<u32>,
    /// What a type takes of a module, by the start of the import. `None` for a
    /// type that the call around it already tells.
    types_taken: FxHashMap<u32, Option<&'a str>>,
    /// Calls such as `import.meta.glob`. A constant in one may come later.
    pattern_loads: Vec<PatternLoad>,
}

struct PatternLoad {
    call: u32,
    in_async_fn: bool,
    scope_local_id: u32,
}

impl<'a> DynamicImports<'a> {
    pub(crate) fn enter_function(&mut self, is_async: bool) {
        self.async_depth += u32::from(is_async);
    }

    pub(crate) fn exit_function(&mut self, is_async: bool) {
        self.async_depth -= u32::from(is_async);
    }

    pub(crate) fn call(&mut self, cx: &mut Context<'a>, call: &'a CallExpression<'a>) {
        if may_load_by_pattern(call) {
            self.pattern_loads.push(PatternLoad {
                call: call.span.start,
                in_async_fn: self.async_depth > 0,
                scope_local_id: cx.scopes.declaration_id(),
            });
            return;
        }
        let callback = first_argument(&call.arguments);
        if let [only] = &call.arguments[..]
            && call.callee.is_specific_id("require")
            && !has_own_require(cx)
        {
            let (kind, text) = classify(cx, only);
            if kind != SourceKind::Literal {
                self.add(cx, only.span().start, kind, text, None, None);
            }
            return;
        }
        let returned = callback.and_then(returned_import);
        if let Some(import) = returned
            && !call.arguments.get(1).is_some_and(may_pick_an_export)
        {
            self.returned_to.insert(import, cx.text(call.callee.span()));
        }
        let load = cx.test_load_of(call, true);
        let given = call.type_arguments.as_ref().and_then(|given| given.params.first());
        if let (Some(_), Some(module)) = (load, whole_import(given)) {
            self.types_taken.insert(module.span.start, None);
        }
        let mock = cx.mock_of(call);
        cx.mocks.extend(mock);
        let Some(load) = load else { return };
        if let Some(own_mock) = load.own_mock {
            cx.mocks[own_mock].unread_loader = None;
        }
        if !self.spread_in_own_mock.contains(&load.start) {
            let returned_to = load.own_mock.map(|_| RETURNED_TO_MOCK);
            self.add(cx, load.start, SourceKind::Literal, load.path, returned_to, None);
        }
    }

    pub(crate) fn spread(&mut self, cx: &Context<'a>, spread: &'a SpreadElement<'a>) {
        if let Some(load) = cx.test_load_in(&spread.argument)
            && load.own_mock.is_some()
        {
            self.spread_in_own_mock.insert(load.start);
        }
    }

    pub(crate) fn import(&self, cx: &mut Context<'a>, import: &'a ImportExpression<'a>) {
        let (kind, text) = classify_expression(cx, &import.source);
        let returned_to = self.returned_to.get(&import.span.start).copied();
        self.add(cx, import.source.span().start, kind, text, returned_to, None);
    }

    pub(crate) fn indexed_type(&mut self, cx: &Context<'a>, node: &'a TSIndexedAccessType<'a>) {
        let (Some(module), TSType::TSLiteralType(index)) =
            (whole_import(Some(&node.object_type)), &node.index_type)
        else {
            return;
        };
        let taken = match &index.literal {
            TSLiteral::BooleanLiteral(literal) if literal.value => "true",
            TSLiteral::BooleanLiteral(_) => "false",
            TSLiteral::NumericLiteral(literal) => cx.number(literal.value),
            TSLiteral::BigIntLiteral(literal) => literal.value.as_str(),
            TSLiteral::StringLiteral(literal) => cx.string(literal.value),
            TSLiteral::TemplateLiteral(_) | TSLiteral::UnaryExpression(_) => return,
        };
        self.types_taken.insert(module.span.start, Some(taken));
    }

    pub(crate) fn import_type(&self, cx: &mut Context<'a>, node: &'a TSImportType<'a>) {
        let start = node.span.start;
        let path = cx.string(node.source.value);
        let taken = match self.types_taken.get(&start) {
            Some(None) => return,
            Some(Some(taken)) => taken,
            None => match &node.qualifier {
                Some(qualifier) => cx.without_spaces(qualifier.span()),
                None => "*",
            },
        };
        if taken == "*" && cx.own_mock(path, start).is_some() {
            return;
        }
        self.add(cx, start, SourceKind::Type, path, None, Some(taken));
    }

    /// A factory that never calls its loader still loads the module.
    pub(crate) fn exit_program(&self, cx: &mut Context<'a>, program: &Program<'a>) {
        let unread: Vec<_> =
            cx.mocks.iter().filter_map(|mock| Some((mock.unread_loader?, mock.path))).collect();
        for (start, path) in unread {
            self.add(cx, start, SourceKind::Literal, path, Some(RETURNED_TO_MOCK), None);
        }
        self.add_pattern_loads(cx, program);
    }

    fn add_pattern_loads(&self, cx: &mut Context<'a>, program: &Program<'a>) {
        if self.pattern_loads.is_empty() {
            return;
        }
        let calls = Calls::in_program(program);
        for load in &self.pattern_loads {
            let Some(call) = calls.calls.iter().find(|call| call.at == load.call) else { continue };
            let Some(pattern) = calls.load_pattern(call) else { continue };
            let start = cx.lines.position(call.args[0].span().start);
            let source_text = cx.keep(&serde_json::to_string(&pattern).expect("plain values"));
            cx.rows.dynamic_imports.push(DynamicImportRow {
                line_start: start.line,
                column_start: start.column,
                source_kind: SourceKind::Pattern,
                source_text,
                in_async_fn: load.in_async_fn,
                scope_local_id: load.scope_local_id,
                returned_to: None,
                type_taken: None,
            });
        }
    }

    fn add(
        &self,
        cx: &mut Context<'a>,
        start: u32,
        source_kind: SourceKind,
        source_text: &'a str,
        returned_to: Option<&'a str>,
        type_taken: Option<&'a str>,
    ) {
        let start = cx.lines.position(start);
        cx.rows.dynamic_imports.push(DynamicImportRow {
            line_start: start.line,
            column_start: start.column,
            source_kind,
            source_text,
            in_async_fn: self.async_depth > 0,
            scope_local_id: cx.scopes.declaration_id(),
            returned_to,
            type_taken,
        });
    }
}

impl<'a> Context<'a> {
    fn without_spaces(&self, span: Span) -> &'a str {
        let text = self.text(span);
        if text.contains(js::is_space) { self.keep(&text.replace(js::is_space, "")) } else { text }
    }
}

/// A name of the file itself, unless it comes from `createRequire()`.
fn has_own_require(cx: &Context<'_>) -> bool {
    let is_created = |value: Option<ValueType<'_>>| match value {
        Some(ValueType::Path(path)) => first_root(path).is_some_and(|name| name == "createRequire"),
        _ => false,
    };
    cx.rows.import_specifiers.iter().any(|specifier| specifier.local_name == "require")
        || cx.rows.symbols.iter().any(|symbol| {
            symbol.name == "require"
                && matches!(
                    symbol.kind,
                    SymbolKind::Const
                        | SymbolKind::Function
                        | SymbolKind::Let
                        | SymbolKind::Param
                        | SymbolKind::Var
                )
                && !is_created(symbol.value_type)
        })
}

fn first_root<'a>(mut path: &Path<'a>) -> Option<&'a str> {
    loop {
        path = match path {
            Path::Root(Root::Variable(name)) => return Some(name),
            Path::Root(_) => return None,
            Path::Step(before, _) => before,
        };
    }
}

fn classify<'a>(cx: &Context<'a>, source: &'a Argument<'a>) -> (SourceKind, &'a str) {
    match source.as_expression() {
        Some(source) => classify_expression(cx, source),
        None => (SourceKind::Expression, cx.text(source.span())),
    }
}

fn classify_expression<'a>(cx: &Context<'a>, source: &'a Expression<'a>) -> (SourceKind, &'a str) {
    if let Expression::StringLiteral(literal) = source {
        return (SourceKind::Literal, cx.string(literal.value));
    }
    match template_of(cx, source) {
        Some(template) => {
            (SourceKind::Template, cx.arena.alloc_concat_strs_array(["`", template, "`"]))
        }
        None => (SourceKind::Expression, cx.text(source.span())),
    }
}

/// `'./pages/' + name` as `./pages/${name}`
fn template_of<'a>(cx: &Context<'a>, node: &'a Expression<'a>) -> Option<&'a str> {
    match node {
        Expression::StringLiteral(literal) => Some(cx.string(literal.value)),
        Expression::TemplateLiteral(template) => {
            Some(cx.text(Span::new(template.span.start + 1, template.span.end - 1)))
        }
        Expression::BinaryExpression(sum) if sum.operator == BinaryOperator::Addition => {
            let sides = [&sum.left, &sum.right];
            let texts = sides.map(|side| template_of(cx, side));
            if texts.iter().all(Option::is_none) {
                return None;
            }
            let [left, right] = [0, 1].map(|at| {
                texts[at].unwrap_or_else(|| {
                    let hole = cx.text(sides[at].span());
                    cx.arena.alloc_concat_strs_array(["${", hole, "}"])
                })
            });
            Some(cx.arena.alloc_concat_strs_array([left, right]))
        }
        _ => None,
    }
}

/// Where `() => import('…')` has its import.
fn returned_import<'a>(callback: &'a Expression<'a>) -> Option<u32> {
    let body = match FunctionValue::of(callback)? {
        FunctionValue::Function(function) => function.body.as_ref()?,
        FunctionValue::Arrow(arrow) => match &arrow.body {
            ArrowFunctionBody::FunctionBody(body) => body,
            body => return import_start(body.as_expression()?),
        },
    };
    match &body.statements[..] {
        [Statement::ReturnStatement(only)] if body.directives.is_empty() => {
            import_start(only.argument.as_ref()?)
        }
        _ => None,
    }
}

fn import_start(node: &Expression<'_>) -> Option<u32> {
    let node = match node {
        Expression::AwaitExpression(awaited) => &awaited.argument,
        _ => node,
    };
    match node {
        Expression::ImportExpression(import) => Some(import.span.start),
        _ => None,
    }
}

/// The options of `lazy()` may name an export other than the default one.
fn may_pick_an_export(options: &Argument<'_>) -> bool {
    let Argument::ObjectExpression(options) = options else { return true };
    options.properties.iter().any(|option| match option {
        ObjectPropertyKind::SpreadProperty(_) => true,
        ObjectPropertyKind::ObjectProperty(option) => {
            option.computed
                || matches!(&option.key, PropertyKey::StaticIdentifier(name)
                    if name.name == "resolveComponent")
        }
    })
}

/// `import('…')` or `typeof import('…')`, without a name behind it.
fn whole_import<'a>(node: Option<&'a TSType<'a>>) -> Option<&'a TSImportType<'a>> {
    let module = match node? {
        TSType::TSImportType(module) => module,
        TSType::TSTypeQuery(query) => match &query.expr_name {
            TSTypeQueryExprName::TSImportType(module) => module,
            _ => return None,
        },
        _ => return None,
    };
    module.qualifier.is_none().then_some(module)
}
