//! React components: functions with JSX or hooks in them.

use oxc::ast::ast::{Expression, TSType, VariableDeclarator};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::ast::{FunctionValue, Param, annotation, binding_name, type_identifier};
use crate::context::Context;
use crate::rows::ComponentRow;
use crate::symbols::is_component_candidate;

#[derive(Default)]
pub(crate) struct Components<'a> {
    open: Vec<&'a str>,
    hooks: FxHashMap<&'a str, Vec<&'a str>>,
    with_jsx: FxHashSet<&'a str>,
}

impl<'a> Components<'a> {
    pub(crate) fn enter(&mut self, name: &'a str) {
        self.open.push(name);
        self.hooks.entry(name).or_default();
    }

    /// `memo(() => …)` is one as soon as the walk is in its function.
    pub(crate) fn enter_wrapped(&mut self, cx: &Context<'a>, function: FunctionValue<'a>) {
        if let Some(name) = wrapped_name(cx, function)
            && is_component_candidate(name, cx.has_jsx)
        {
            self.enter(name);
        }
    }

    pub(crate) fn exit_wrapped(&mut self, cx: &mut Context<'a>, function: FunctionValue<'a>) {
        if let Some(name) = wrapped_name(cx, function) {
            self.exit(cx, name, Some(function));
        }
    }

    pub(crate) fn exit(
        &mut self,
        cx: &mut Context<'a>,
        name: &'a str,
        function: Option<FunctionValue<'a>>,
    ) {
        if self.open.last() == Some(&name) {
            self.add(cx, name, function);
            self.open.pop();
        }
    }

    pub(crate) fn enter_variable(&mut self, cx: &Context<'a>, node: &'a VariableDeclarator<'a>) {
        if let Some(name) = binding_name(&node.id)
            && node.init.as_ref().and_then(FunctionValue::of).is_some()
            && is_component_candidate(name, cx.has_jsx)
        {
            self.enter(name);
        }
    }

    pub(crate) fn exit_variable(&mut self, cx: &mut Context<'a>, node: &'a VariableDeclarator<'a>) {
        if let Some(name) = binding_name(&node.id) {
            self.exit(cx, name, node.init.as_ref().and_then(FunctionValue::of));
        }
    }

    pub(crate) fn note_jsx(&mut self) {
        self.with_jsx.extend(self.open.last());
    }

    pub(crate) fn note_call(&mut self, callee: &Expression<'a>) {
        let (Some(component), Expression::Identifier(callee)) = (self.open.last(), callee) else {
            return;
        };
        let name = callee.name.as_str();
        let is_hook = name
            .strip_prefix("use")
            .is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_uppercase()));
        let hooks = self.hooks.entry(component).or_default();
        if is_hook && !hooks.contains(&name) {
            hooks.push(name);
        }
    }

    fn add(&self, cx: &mut Context<'a>, name: &'a str, function: Option<FunctionValue<'a>>) {
        let hooks = self.hooks.get(name).map_or(&[][..], Vec::as_slice);
        if hooks.is_empty() && !self.with_jsx.contains(name) {
            return;
        }
        let hooks_used = serde_json::to_string(hooks).expect("only strings");
        let row = ComponentRow {
            name,
            props_type: function.and_then(props_type),
            hooks_used: cx.keep(&hooks_used),
            is_default_export: cx.default_exported.contains(name),
        };
        cx.rows.components.push(row);
    }
}

fn wrapped_name<'a>(cx: &Context<'a>, function: FunctionValue<'a>) -> Option<&'a str> {
    let named = cx.notes(function.address()).named?;
    named.is_inside_wrapper.then_some(named.name)
}

/// The name of the type of the first parameter.
fn props_type(function: FunctionValue<'_>) -> Option<&str> {
    let written = match function.params().first()? {
        Param::This(this) => this.type_annotation.as_deref(),
        Param::Named(parameter) if parameter.has_modifier() || parameter.initializer.is_some() => {
            None
        }
        Param::Named(parameter) => parameter.type_annotation.as_deref(),
        Param::Rest(parameter) => parameter.type_annotation.as_deref(),
    };
    let TSType::TSTypeReference(reference) = annotation(written)? else { return None };
    type_identifier(&reference.type_name)
}
