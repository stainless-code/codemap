//! The names that a parameter or a variable declares, also inside of `{ }` and
//! `[ ]`, and the rows they give.

use std::borrow::Cow;

use codemap_text::js;
use oxc::ast::ast::{
    BindingPattern, CatchParameter, Decorator, Expression, TSType, TSTypeParameterDeclaration,
    VariableDeclarator,
};
use oxc::span::{GetSpan, SPAN, Span};

use crate::ast::{Param, Params, annotation, binding_name, pattern_span};
use crate::context::{Context, columns};
use crate::rows::{FunctionParamRow, OwnerKind, SymbolKind, SymbolRow};
use crate::value_type::{Step, ValueType};
use crate::value_types::{Names, annotated_type, value_type_of};

/// What declares names: a parameter, a variable, or the error of a `catch`.
#[derive(Clone, Copy)]
pub(crate) enum Pattern<'a> {
    Param(Param<'a>),
    Variable(&'a VariableDeclarator<'a>),
    Catch(&'a CatchParameter<'a>),
}

/// One name of a pattern.
#[derive(Clone, Copy)]
pub(crate) struct Binding<'a> {
    pub name: &'a str,
    pub span: Span,
    pub type_annotation: Option<&'a TSType<'a>>,
    pub is_rest: bool,
    pub is_optional: bool,
    /// How to get to its value. `None` if nobody knows.
    path: Option<&'a BindingPath<'a>>,
}

enum BindingPath<'a> {
    Whole,
    Property(&'a Self, &'a str),
    Element(&'a Self, u32),
    /// A default value, a rest, or a name that isn't known.
    Unclear(&'a Self),
}

impl<'a> Pattern<'a> {
    pub(crate) fn bindings(self, cx: &Context<'a>) -> Vec<Binding<'a>> {
        let mut found = Vec::new();
        let whole = Binding {
            name: "",
            span: SPAN,
            type_annotation: None,
            is_rest: false,
            is_optional: false,
            path: Some(&BindingPath::Whole),
        };
        match self {
            Self::Param(Param::This(this)) => found.push(Binding {
                name: "this",
                span: this.this_span,
                type_annotation: annotation(this.type_annotation.as_deref()),
                ..whole
            }),
            Self::Param(Param::Named(parameter)) => {
                let is_optional = parameter.optional && parameter.initializer.is_none();
                let type_annotation = annotation(parameter.type_annotation.as_deref());
                let whole = Binding { type_annotation, is_optional, ..whole };
                collect(cx, &parameter.pattern, whole, &mut found);
                if let ([only], Some(_)) = (&mut found[..], binding_name(&parameter.pattern)) {
                    only.span = pattern_span(parameter);
                }
            }
            Self::Param(Param::Rest(parameter)) => {
                let type_annotation = annotation(parameter.type_annotation.as_deref());
                let rest = Binding { is_rest: true, type_annotation, path: None, ..whole };
                collect(cx, &parameter.rest.argument, rest, &mut found);
            }
            Self::Variable(variable) => {
                let type_annotation = annotation(variable.type_annotation.as_deref());
                collect(cx, &variable.id, Binding { type_annotation, ..whole }, &mut found);
            }
            Self::Catch(parameter) => {
                let type_annotation = annotation(parameter.type_annotation.as_deref());
                collect(cx, &parameter.pattern, Binding { type_annotation, ..whole }, &mut found);
            }
        }
        found
    }

    /// The type of the whole pattern: the written one, or that of its value.
    pub(crate) fn value_type(
        self,
        cx: &Context<'a>,
        names: Names<'a, '_>,
        value: Option<ValueType<'a>>,
    ) -> Option<ValueType<'a>> {
        let (written, value) = match self {
            Self::Param(Param::This(this)) => (this.type_annotation.as_deref(), value),
            Self::Param(Param::Named(parameter)) => {
                let value = match &parameter.initializer {
                    Some(default) => value_type_of(cx, default, names),
                    None => value,
                };
                (parameter.type_annotation.as_deref(), value)
            }
            Self::Param(Param::Rest(parameter)) => (parameter.type_annotation.as_deref(), value),
            Self::Variable(variable) => (variable.type_annotation.as_deref(), value),
            Self::Catch(parameter) => (parameter.type_annotation.as_deref(), value),
        };
        match written {
            Some(_) => annotated_type(cx, annotation(written), names),
            None => value,
        }
    }

    pub(crate) fn init(self, cx: &Context<'a>, names: Names<'a, '_>) -> Option<ValueType<'a>> {
        match self {
            Self::Variable(variable) => value_type_of(cx, variable.init.as_ref()?, names),
            Self::Param(_) | Self::Catch(_) => None,
        }
    }
}

/// `outer` says how the walk got to this pattern.
fn collect<'a>(
    cx: &Context<'a>,
    pattern: &'a BindingPattern<'a>,
    outer: Binding<'a>,
    found: &mut Vec<Binding<'a>>,
) {
    let inner = Binding { type_annotation: None, is_optional: false, ..outer };
    let unclear = outer.path.map(|before| &*cx.arena.alloc(BindingPath::Unclear(before)));
    let rest = Binding { is_rest: true, path: unclear, ..inner };
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => {
            found.push(Binding { name: identifier.name.as_str(), span: identifier.span, ..outer });
        }
        BindingPattern::AssignmentPattern(with_default) => {
            let whole = outer.path.filter(|path| matches!(path, BindingPath::Whole));
            let path = whole.or(unclear);
            collect(cx, &with_default.left, Binding { path, ..inner }, found);
        }
        BindingPattern::ObjectPattern(object) => {
            for property in &object.properties {
                let name = cx.key_name(&property.key, property.computed);
                let path = match name {
                    Some(name) => outer
                        .path
                        .map(|before| &*cx.arena.alloc(BindingPath::Property(before, name))),
                    None => unclear,
                };
                collect(cx, &property.value, Binding { path, ..inner }, found);
            }
            if let Some(remaining) = &object.rest {
                collect(cx, &remaining.argument, rest, found);
            }
        }
        BindingPattern::ArrayPattern(array) => {
            for (index, element) in (0..).zip(&array.elements) {
                let Some(element) = element else { continue };
                let path =
                    outer.path.map(|before| &*cx.arena.alloc(BindingPath::Element(before, index)));
                collect(cx, element, Binding { path, ..inner }, found);
            }
            if let Some(remaining) = &array.rest {
                collect(cx, &remaining.argument, rest, found);
            }
        }
    }
}

impl<'a> Binding<'a> {
    /// The type of this name, from the type of the whole pattern.
    pub(crate) fn value_type(
        &self,
        cx: &Context<'a>,
        whole: Option<ValueType<'a>>,
    ) -> Option<ValueType<'a>> {
        self.path?.follow(cx, whole?, false)
    }

    /// Also what may be of a loaded module: `save` in `{ save = noop } = require("x")`.
    fn value_or_load(
        &self,
        cx: &Context<'a>,
        whole: Option<ValueType<'a>>,
    ) -> Option<ValueType<'a>> {
        self.path?.follow(cx, whole?, whole?.is_of_load())
    }

    /// The type is written behind the name, or a `?`.
    pub(crate) const fn is_followed(&self) -> bool {
        self.type_annotation.is_some() || self.is_optional
    }

    fn signature(&self, cx: &Context<'a>, shows_optional: bool) -> &'a str {
        let dots = if self.is_rest { "..." } else { "" };
        let mark = if self.is_optional && shows_optional { "?" } else { "" };
        let written = self.type_annotation.map(|written| cx.type_text(written));
        match written {
            Some(text) => cx.arena.alloc_concat_strs_array([dots, self.name, mark, ": ", text]),
            None if dots.is_empty() && mark.is_empty() => self.name,
            None => cx.arena.alloc_concat_strs_array([dots, self.name, mark]),
        }
    }
}

impl<'a> BindingPath<'a> {
    fn follow(
        &self,
        cx: &Context<'a>,
        whole: ValueType<'a>,
        may_be_unclear: bool,
    ) -> Option<ValueType<'a>> {
        let follow = |before: &Self| before.follow(cx, whole, may_be_unclear);
        match self {
            Self::Whole => Some(whole),
            Self::Property(before, name) => follow(before)?.step(Step::Property(name), cx.arena),
            Self::Element(before, index) => follow(before)?.own_property(&index.to_string()),
            Self::Unclear(before) => {
                follow(before).filter(|_| may_be_unclear)?.step(Step::Or, cx.arena)
            }
        }
    }
}

/// A row for a name, without anything that only some kinds have.
pub(crate) fn plain_symbol(name: &str, kind: SymbolKind, line: u32) -> SymbolRow<'_> {
    SymbolRow {
        name,
        kind,
        line_start: line,
        line_end: line,
        signature: name,
        is_exported: false,
        is_default_export: false,
        members: None,
        doc_comment: None,
        value: None,
        parent_name: None,
        visibility: None,
        complexity: None,
        cognitive_complexity: None,
        name_line: None,
        name_column_start: 0,
        name_column_end: 0,
        scope_local_id: None,
        class_scope_id: None,
        value_type: None,
        object_path: None,
        body_line_count: None,
        param_count: None,
        nesting_depth: None,
        return_type: None,
        is_async: false,
        is_generator: false,
        body_hash: None,
    }
}

/// Whose parameters they are.
#[derive(Clone, Copy)]
pub(crate) struct Owner<'a> {
    pub name: Option<&'a str>,
    pub kind: OwnerKind,
}

impl<'a> Context<'a> {
    pub(crate) fn push_type_params(
        &mut self,
        parameters: Option<&'a TSTypeParameterDeclaration<'a>>,
        parent_name: Option<&'a str>,
    ) {
        let scope_id = self.scopes.declaration_id();
        for parameter in parameters.into_iter().flat_map(|parameters| &parameters.params) {
            let mut signature = String::new();
            self.write_type_parameter(parameter, &mut signature);
            let name = parameter.name.name.as_str();
            let (start, column_end) = columns(&self.lines, parameter.name.span);
            self.rows.symbols.push(SymbolRow {
                signature: self.keep(&signature),
                parent_name,
                name_column_start: start.column,
                name_column_end: column_end,
                scope_local_id: Some(scope_id),
                ..plain_symbol(name, SymbolKind::TypeParam, start.line)
            });
        }
    }

    pub(crate) fn push_params(&mut self, params: Params<'a>, owner: Owner<'a>) {
        let then_value = params.address().and_then(|list| self.then_values.get(&list)).copied();
        for (position, param) in (0..).zip(params.iter()) {
            let known = then_value.filter(|_| position == 0);
            let default = match param {
                Param::Named(parameter) if !parameter.has_modifier() => {
                    parameter.initializer.as_deref()
                }
                _ => None,
            };
            let details = ParamDetails {
                position,
                default: default.map(|value| self.text(value.span())),
                decorator: decorator_of(param),
                class_scope_id: match param {
                    Param::Named(parameter) if parameter.has_modifier() => {
                        self.this_class.current().map(|class| class.scope_id)
                    }
                    _ => None,
                },
            };
            self.push_param(Pattern::Param(param), known, owner, &details);
        }
    }

    pub(crate) fn push_catch_param(&mut self, param: &'a CatchParameter<'a>) {
        let details =
            ParamDetails { position: 0, default: None, decorator: None, class_scope_id: None };
        let owner = Owner { name: None, kind: OwnerKind::Function };
        self.push_param(Pattern::Catch(param), None, owner, &details);
    }

    fn push_param(
        &mut self,
        pattern: Pattern<'a>,
        known: Option<ValueType<'a>>,
        owner: Owner<'a>,
        details: &ParamDetails<'a>,
    ) {
        let whole = pattern.value_type(self, self.names_here(), known);
        let scope_id = self.scopes.declaration_id();
        for binding in pattern.bindings(self) {
            let name = binding.name;
            let (start, column_end) = self.name_columns(name, binding.span, binding.is_followed());
            let doc_comment = self.doc_before(binding.span.start).or_else(|| {
                details.decorator.and_then(|decorator| self.doc_before(decorator.span.start))
            });
            let symbol = SymbolRow {
                signature: binding.signature(self, true),
                doc_comment,
                parent_name: owner.name,
                name_column_start: start.column,
                name_column_end: column_end,
                scope_local_id: Some(scope_id),
                class_scope_id: details.class_scope_id,
                value_type: binding.value_or_load(self, whole),
                ..plain_symbol(name, SymbolKind::Param, start.line)
            };
            self.rows.symbols.push(symbol);
            let Some(owner_name) = owner.name.filter(|name| !name.is_empty()) else { continue };
            let row = FunctionParamRow {
                owner_name,
                owner_kind: owner.kind,
                position: details.position,
                name,
                type_text: binding.type_annotation.map(|written| self.written_type(written.span())),
                default_text: details.default,
                is_rest: binding.is_rest,
                is_optional: binding.is_optional,
                line_start: start.line,
                column_start: start.column,
                column_end,
            };
            self.rows.function_params.push(row);
        }
    }

    /// The names of `const { a, b } = …`.
    pub(crate) fn push_destructured(
        &mut self,
        variable: &'a VariableDeclarator<'a>,
        value: Option<&'a Expression<'a>>,
        (kind, scope_id): (SymbolKind, u32),
        parent_name: Option<&'a str>,
        exported: impl Fn(&Self, &str) -> (bool, bool),
    ) {
        let names = self.names_here();
        let pattern = Pattern::Variable(variable);
        let value = value.and_then(|value| value_type_of(self, value, names));
        let whole = pattern.value_type(self, names, value);
        for binding in pattern.bindings(self) {
            let name = binding.name;
            let (start, column_end) = self.name_columns(name, binding.span, binding.is_followed());
            let (is_exported, is_default_export) = exported(self, name);
            let symbol = SymbolRow {
                signature: binding.signature(self, false),
                is_exported,
                is_default_export,
                parent_name,
                name_column_start: start.column,
                name_column_end: column_end,
                scope_local_id: Some(scope_id),
                value_type: binding.value_or_load(self, whole),
                ..plain_symbol(name, kind, start.line)
            };
            self.rows.symbols.push(symbol);
        }
    }

    pub(crate) fn doc_before(&self, start: u32) -> Option<&'a str> {
        self.docs.before(start, self.source, self.arena)
    }

    /// The type as it is written, on one line and without comments.
    pub(crate) fn written_type(&self, span: Span) -> &'a str {
        let mut text = Cow::Borrowed(self.text(span));
        let after = self.comments.partition_point(|comment| comment.span.start < span.start);
        let inside =
            self.comments[after..].iter().take_while(|comment| comment.span.end <= span.end);
        let mut from = span.start;
        let mut without_comments = String::new();
        for comment in inside {
            without_comments.push_str(self.text(Span::new(from, comment.span.start)));
            without_comments.push(' ');
            from = comment.span.end;
        }
        if from > span.start {
            without_comments.push_str(self.text(Span::new(from, span.end)));
            text = Cow::Owned(without_comments);
        }
        if text.contains('\n') {
            text = Cow::Owned(join_lines(&text));
        }
        match text {
            Cow::Borrowed(text) => without_first_operator(text),
            Cow::Owned(text) => self.keep(without_first_operator(&text)),
        }
    }
}

/// A union may start with `|`.
fn without_first_operator(text: &str) -> &str {
    js::trim(text.strip_prefix(['|', '&']).unwrap_or(text))
}

/// Line breaks with the spaces around them become one space.
fn join_lines(text: &str) -> String {
    let mut joined = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(js::is_space) {
        let (before, spaced) = rest.split_at(at);
        let (spaces, after) = spaced.split_at(js::spaces(spaced));
        joined.push_str(before);
        joined.push_str(if spaces.contains('\n') { " " } else { spaces });
        rest = after;
    }
    joined.push_str(rest);
    joined
}

struct ParamDetails<'a> {
    position: u32,
    default: Option<&'a str>,
    decorator: Option<&'a Decorator<'a>>,
    class_scope_id: Option<u32>,
}

/// The first decorator, but not in front of `{ }` and `[ ]`.
fn decorator_of(param: Param<'_>) -> Option<&Decorator<'_>> {
    match param {
        Param::This(_) => None,
        Param::Rest(rest) => rest.decorators.first(),
        Param::Named(parameter) => {
            let is_named = binding_name(&parameter.pattern).is_some();
            // `constructor(private readonly shop: Shop)`
            parameter.decorators.first().filter(|_| is_named || parameter.has_modifier())
        }
    }
}
