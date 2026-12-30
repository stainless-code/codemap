//! Which type a value or an annotation stands for, as far as one file shows it.

use std::cell::Cell;

use oxc::ast::ast::{
    ArrayExpressionElement, CallExpression, ChainElement, ChainExpression, Expression,
    FormalParameter, MemberExpression, ObjectPropertyKind, PropertyKind, TSInterfaceDeclaration,
    TSIntersectionType, TSSignature, TSType, TSTypeAliasDeclaration, TSTypeParameterDeclaration,
};
use rustc_hash::FxHashMap;

use crate::ast::{
    FunctionValue, Param, Params, annotation, binding_name, dotted_name, first_argument,
    plain_member, type_identifier,
};
use crate::context::Context;
use crate::patterns::{Binding, Pattern};
use crate::value_type::{Root, Step, ValueType, index_text};

/// What names mean in the place where a type is written down.
#[derive(Clone, Copy, Default)]
pub(crate) struct Names<'a, 'n> {
    pub this: Option<Root<'a>>,
    pub inside: Option<&'n InsideFunction<'a>>,
    /// Whether loaders of `vi.mock()` count here.
    pub knows_mocks: bool,
}

/// In a member, `this` stands for itself until the class is known.
pub(crate) const MEMBER_NAMES: Names<'static, 'static> =
    Names { this: Some(Root::Variable("this")), inside: None, knows_mocks: false };

/// The names that mean something else outside of a function. A result that
/// leaves the function can't use them, so what they hold is written out.
#[derive(Default)]
pub(crate) struct InsideFunction<'a> {
    names: FxHashMap<&'a str, InsideName<'a>>,
    left_to_write_out: Cell<u32>,
}

struct InsideName<'a> {
    value: Option<(Binding<'a>, Pattern<'a>)>,
    is_open: Cell<bool>,
}

enum InsideValue<'a> {
    NotInside,
    Unknown,
    Known(ValueType<'a>),
}

const MOST_NAMES_WRITTEN_OUT: u32 = 100;

impl<'a> InsideFunction<'a> {
    pub(crate) fn with_types(parameters: Option<&'a TSTypeParameterDeclaration<'a>>) -> Self {
        let mut inside =
            Self { left_to_write_out: Cell::new(MOST_NAMES_WRITTEN_OUT), ..Self::default() };
        for parameter in parameters.into_iter().flat_map(|parameters| &parameters.params) {
            inside.add(parameter.name.name.as_str(), None);
        }
        inside
    }

    /// A name that is declared twice has no known value.
    pub(crate) fn add(&mut self, name: &'a str, value: Option<(Binding<'a>, Pattern<'a>)>) {
        let is_open = Cell::new(!self.names.contains_key(name));
        self.names.insert(name, InsideName { value, is_open });
    }

    fn has(&self, name: &str) -> bool {
        self.names.contains_key(name)
    }

    fn value(&self, cx: &Context<'a>, name: &str, names: Names<'a, '_>) -> InsideValue<'a> {
        let Some(known) = self.names.get(name) else { return InsideValue::NotInside };
        let left = self.left_to_write_out.get();
        let Some((binding, pattern)) = known.value.filter(|_| known.is_open.get() && left > 0)
        else {
            return InsideValue::Unknown;
        };
        self.left_to_write_out.set(left - 1);
        known.is_open.set(false);
        let value = binding.value_type(cx, pattern.value_type(cx, names, pattern.init(cx, names)));
        known.is_open.set(true);
        value.map_or(InsideValue::Unknown, InsideValue::Known)
    }
}

const LONGEST_CHAIN: u32 = 20;

const SAME_MEMBERS: [&str; 6] = ["NonNullable", "Omit", "Partial", "Pick", "Readonly", "Required"];

pub(crate) fn annotated_type<'a>(
    cx: &Context<'a>,
    node: Option<&'a TSType<'a>>,
    names: Names<'a, '_>,
) -> Option<ValueType<'a>> {
    match node? {
        TSType::TSTypeReference(reference) => {
            let name = type_identifier(&reference.type_name)?;
            if names.inside.is_some_and(|inside| inside.has(name)) {
                return None;
            }
            let argument = reference.type_arguments.as_ref().and_then(|given| given.params.first());
            if name == "Promise" {
                return annotated_type(cx, argument, names)?.step(Step::Promise, cx.arena);
            }
            if argument.is_some() && SAME_MEMBERS.contains(&name) {
                return annotated_type(cx, argument, names);
            }
            Some(ValueType::Name(name))
        }
        TSType::TSThisType(_) => Some(ValueType::root(names.this?, cx.arena)),
        TSType::TSTypeLiteral(literal) => {
            let properties = literal.members.iter().map(|member| match member {
                TSSignature::TSPropertySignature(property) => (
                    cx.key_name(&property.key, property.computed),
                    annotated_type(cx, annotation(property.type_annotation.as_deref()), names),
                ),
                _ => (None, None),
            });
            ValueType::properties(properties, cx.arena)
        }
        TSType::TSParenthesizedType(inner) => {
            annotated_type(cx, Some(&inner.type_annotation), names)
        }
        TSType::TSIntersectionType(intersection) => type_with_more(cx, intersection, names),
        TSType::TSUnionType(union) => {
            let is_nothing = |part: &&TSType| {
                matches!(part, TSType::TSNullKeyword(_) | TSType::TSUndefinedKeyword(_))
            };
            let mut parts = union.types.iter().filter(|part| !is_nothing(part));
            let only = parts.next();
            if parts.next().is_some() { None } else { annotated_type(cx, only, names) }
        }
        _ => None,
    }
}

/// `Props & { more: string }`
fn type_with_more<'a>(
    cx: &Context<'a>,
    intersection: &'a TSIntersectionType<'a>,
    names: Names<'a, '_>,
) -> Option<ValueType<'a>> {
    let mut named =
        intersection.types.iter().filter(|part| !matches!(part, TSType::TSTypeLiteral(_)));
    let only = named.next();
    if named.next().is_some() {
        return None;
    }
    let value = annotated_type(cx, only, names)?;
    let mut without = Vec::new();
    for part in &intersection.types {
        let TSType::TSTypeLiteral(literal) = part else { continue };
        for member in &literal.members {
            without.push(match member {
                TSSignature::TSPropertySignature(member) => {
                    cx.key_name(&member.key, member.computed)
                }
                TSSignature::TSMethodSignature(member) => cx.key_name(&member.key, member.computed),
                _ => None,
            }?);
        }
    }
    let without = cx.arena.alloc_slice_copy(&without);
    Some(ValueType::root(Root::Type(value, Some(without)), cx.arena))
}

pub(crate) fn value_type_of<'a>(
    cx: &Context<'a>,
    node: &'a Expression<'a>,
    names: Names<'a, '_>,
) -> Option<ValueType<'a>> {
    value_type(cx, node, names, 0)
}

fn value_type<'a>(
    cx: &Context<'a>,
    node: &'a Expression<'a>,
    names: Names<'a, '_>,
    depth: u32,
) -> Option<ValueType<'a>> {
    if depth > LONGEST_CHAIN {
        return None;
    }
    let inner = |part: &'a Expression<'a>| value_type(cx, part, names, depth + 1);
    let is_const = |name: &TSType<'a>| is_named(Some(name), "const");
    match node {
        Expression::ParenthesizedExpression(node) => inner(&node.expression),
        Expression::TSNonNullExpression(node) => inner(&node.expression),
        Expression::TSSatisfiesExpression(node) => inner(&node.expression),
        Expression::TSAsExpression(node) if is_const(&node.type_annotation) => {
            inner(&node.expression)
        }
        Expression::TSTypeAssertion(node) if is_const(&node.type_annotation) => {
            inner(&node.expression)
        }
        Expression::TSAsExpression(node) => annotated_type(cx, Some(&node.type_annotation), names),
        Expression::TSTypeAssertion(node) => annotated_type(cx, Some(&node.type_annotation), names),
        Expression::ChainExpression(chain) => chain_value_type(cx, chain, names, depth + 1),
        Expression::Identifier(identifier) => named_value(cx, identifier.name.as_str(), names),
        Expression::ThisExpression(_) => Some(ValueType::root(names.this?, cx.arena)),
        Expression::NewExpression(node) => inner(&node.callee)?.step(Step::New, cx.arena),
        Expression::AwaitExpression(node) => inner(&node.argument)?.step(Step::Await, cx.arena),
        Expression::ImportExpression(node) => {
            let Expression::StringLiteral(path) = &node.source else { return None };
            ValueType::root(Root::Import(cx.string(path.value)), cx.arena)
                .step(Step::Promise, cx.arena)
        }
        Expression::CallExpression(call) => call_value_type(cx, call, names, depth),
        Expression::ObjectExpression(object) => {
            let after_spread = object
                .properties
                .iter()
                .rposition(|property| matches!(property, ObjectPropertyKind::SpreadProperty(_)))
                .map_or(0, |spread| spread + 1);
            let properties =
                object.properties[after_spread..].iter().map(|property| match property {
                    ObjectPropertyKind::ObjectProperty(property)
                        if property.kind == PropertyKind::Init =>
                    {
                        (cx.key_name(&property.key, property.computed), inner(&property.value))
                    }
                    _ => (None, None),
                });
            ValueType::properties(properties, cx.arena)
        }
        _ => member_value_type(cx, node.as_member_expression()?, names, depth),
    }
}

/// The node around `a?.b` counts as one step deeper, as in ESTree.
fn chain_value_type<'a>(
    cx: &Context<'a>,
    chain: &'a ChainExpression<'a>,
    names: Names<'a, '_>,
    depth: u32,
) -> Option<ValueType<'a>> {
    if depth > LONGEST_CHAIN {
        return None;
    }
    match &chain.expression {
        ChainElement::CallExpression(call) => call_value_type(cx, call, names, depth),
        ChainElement::TSNonNullExpression(node) => {
            value_type(cx, &node.expression, names, depth + 1)
        }
        member => member_value_type(cx, member.as_member_expression()?, names, depth),
    }
}

fn member_value_type<'a>(
    cx: &Context<'a>,
    member: &'a MemberExpression<'a>,
    names: Names<'a, '_>,
    depth: u32,
) -> Option<ValueType<'a>> {
    let property = match dotted_name(member) {
        Some((name, _, true)) => cx.arena.alloc_concat_strs_array(["#", name]),
        Some((name, _, false)) => name,
        None => cx.key_in_brackets(member)?.0,
    };
    value_type(cx, member.object(), names, depth + 1)?.step(Step::Property(property), cx.arena)
}

fn call_value_type<'a>(
    cx: &Context<'a>,
    call: &'a CallExpression<'a>,
    names: Names<'a, '_>,
    depth: u32,
) -> Option<ValueType<'a>> {
    let inner = |part: &'a Expression<'a>| value_type(cx, part, names, depth + 1);
    if let Some(load) = cx.test_load_of(call, names.knows_mocks) {
        let module = ValueType::root(Root::Import(load.path), cx.arena);
        return if load.is_promise { module.step(Step::Promise, cx.arena) } else { Some(module) };
    }
    let argument = first_argument(&call.arguments);
    if let Some(Expression::ArrayExpression(list)) = argument
        && call.callee.as_member_expression().and_then(plain_member) == Some(("Promise", "all"))
    {
        let settled = list
            .elements
            .iter()
            .take_while(|element| !matches!(element, ArrayExpressionElement::SpreadElement(_)))
            .enumerate()
            .map(|(index, element)| {
                let value = element
                    .as_expression()
                    .and_then(|element| inner(element)?.step(Step::Await, cx.arena));
                (Some(index_text(index, cx.arena)), value)
            });
        return ValueType::properties(settled, cx.arena)?.step(Step::Promise, cx.arena);
    }
    let is_name = |argument: &&Expression| {
        matches!(argument, Expression::Identifier(_)) || argument.is_member_expression()
    };
    let passed = argument.filter(is_name).and_then(inner);
    inner(&call.callee)?.step(Step::Call(passed), cx.arena)
}

fn named_value<'a>(cx: &Context<'a>, name: &'a str, names: Names<'a, '_>) -> Option<ValueType<'a>> {
    let inside = names.inside.map(|inside| inside.value(cx, name, names));
    match inside.unwrap_or(InsideValue::NotInside) {
        InsideValue::NotInside => Some(ValueType::root(Root::Variable(name), cx.arena)),
        InsideValue::Unknown => None,
        InsideValue::Known(value) => Some(value),
    }
}

fn is_named(node: Option<&TSType<'_>>, name: &str) -> bool {
    matches!(node, Some(TSType::TSTypeReference(reference))
        if type_identifier(&reference.type_name) == Some(name))
}

/// `new () => Shop` or `Type<Shop>`: the types whose values create `created`.
fn types_that_construct<'a>(node: Option<&TSType<'a>>, created: &str) -> Option<Vec<&'a str>> {
    match node? {
        TSType::TSConstructorType(constructor) => {
            is_named(Some(&constructor.return_type.type_annotation), created).then(Vec::new)
        }
        TSType::TSTypeReference(reference) => {
            let name = type_identifier(&reference.type_name)?;
            let argument = reference.type_arguments.as_ref().and_then(|given| given.params.first());
            is_named(argument, created).then(|| vec![name])
        }
        TSType::TSParenthesizedType(inner) => {
            types_that_construct(Some(&inner.type_annotation), created)
        }
        TSType::TSUnionType(union) => {
            let mut types = Vec::new();
            for part in &union.types {
                types.extend(types_that_construct(Some(part), created)?);
            }
            Some(types)
        }
        _ => None,
    }
}

fn first_type_parameter<'a>(
    parameters: Option<&TSTypeParameterDeclaration<'a>>,
) -> Option<&'a str> {
    Some(parameters?.params.first()?.name.name.as_str())
}

pub(crate) fn aliased_type<'a>(
    cx: &Context<'a>,
    alias: &'a TSTypeAliasDeclaration<'a>,
) -> Option<ValueType<'a>> {
    let parameters = alias.type_parameters.as_deref();
    let node = Some(&alias.type_annotation);
    let constructs =
        first_type_parameter(parameters).and_then(|created| types_that_construct(node, created));
    if let Some(constructs) = constructs {
        let constructs = cx.arena.alloc_slice_copy(&constructs);
        return Some(ValueType::root(Root::Constructs(constructs), cx.arena));
    }
    let inside = InsideFunction::with_types(parameters);
    annotated_type(cx, node, Names { inside: Some(&inside), ..Names::default() })
}

pub(crate) fn constructed_by_interface<'a>(
    cx: &Context<'a>,
    interface: &'a TSInterfaceDeclaration<'a>,
) -> Option<ValueType<'a>> {
    let created = first_type_parameter(interface.type_parameters.as_deref())?;
    let constructs = interface.body.body.iter().any(|member| {
        matches!(member, TSSignature::TSConstructSignatureDeclaration(signature)
            if is_named(annotation(signature.return_type.as_deref()), created))
    });
    constructs.then(|| ValueType::root(Root::Constructs(&[]), cx.arena))
}

/// What a call gives back, by the written return type.
pub(crate) fn annotated_result<'a>(
    cx: &Context<'a>,
    type_parameters: Option<&'a TSTypeParameterDeclaration<'a>>,
    params: Params<'a>,
    result: Option<&'a TSType<'a>>,
) -> Option<ValueType<'a>> {
    let result = result?;
    let own = InsideFunction::with_types(type_parameters);
    let settled = match result {
        TSType::TSTypeReference(reference) if is_named(Some(result), "Promise") => {
            reference.type_arguments.as_ref().and_then(|given| given.params.first())
        }
        _ => Some(result),
    };
    let Some(instance) = instance_of_argument(cx, settled, params.first(), &own) else {
        let names = Names { inside: Some(&own), ..MEMBER_NAMES };
        return annotated_type(cx, Some(result), names);
    };
    if is_named(Some(result), "Promise") {
        instance.step(Step::Promise, cx.arena)
    } else {
        Some(instance)
    }
}

pub(crate) fn function_result<'a>(
    cx: &Context<'a>,
    function: FunctionValue<'a>,
) -> Option<ValueType<'a>> {
    annotated_result(cx, function.type_parameters(), function.params(), function.return_type())
}

/// `get<T>(type: Type<T>): T`
fn instance_of_argument<'a>(
    cx: &Context<'a>,
    result: Option<&TSType<'a>>,
    parameter: Option<Param<'a>>,
    own: &InsideFunction<'a>,
) -> Option<ValueType<'a>> {
    let TSType::TSTypeReference(reference) = result? else { return None };
    let name = type_identifier(&reference.type_name)?;
    let taken = match parameter? {
        Param::This(this) => this.type_annotation.as_deref(),
        Param::Named(parameter) if is_plain(parameter) => parameter.type_annotation.as_deref(),
        _ => return None,
    };
    if !own.has(name) {
        return None;
    }
    let argument = types_that_construct(annotation(taken), name)?;
    ValueType::root(Root::Argument(cx.arena.alloc_slice_copy(&argument)), cx.arena)
        .step(Step::New, cx.arena)
}

/// Only a name, without a default or a modifier.
pub(crate) fn is_plain(parameter: &FormalParameter<'_>) -> bool {
    parameter.initializer.is_none()
        && !parameter.has_modifier()
        && binding_name(&parameter.pattern).is_some()
}
