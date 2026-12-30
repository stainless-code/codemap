//! Questions to the tree that several extractors ask, with the answers that the
//! ESTree of the npm package gives.

use codemap_text::js;
use oxc::allocator::{Address, UnstableAddress};
use oxc::ast::ast::{
    Argument, ArrowFunctionBody, ArrowFunctionExpression, BinaryOperator, BindingIdentifier,
    BindingPattern, CallExpression, ChainElement, Expression, FormalParameter, FormalParameterRest,
    FormalParameters, Function, FunctionType, MemberExpression, PropertyKey, RegExpLiteral,
    TSThisParameter, TSType, TSTypeAnnotation, TSTypeName, TSTypeParameterDeclaration,
};
use oxc::span::{GetSpan, Span};

use crate::context::Context;

/// A function that is a value: `function () {}` or `() => {}`.
#[derive(Clone, Copy)]
pub(crate) enum FunctionValue<'a> {
    Function(&'a Function<'a>),
    Arrow(&'a ArrowFunctionExpression<'a>),
}

impl<'a> FunctionValue<'a> {
    pub(crate) fn of(value: &'a Expression<'a>) -> Option<Self> {
        match value {
            Expression::FunctionExpression(function)
                if function.r#type == FunctionType::FunctionExpression =>
            {
                Some(Self::Function(function))
            }
            Expression::ArrowFunctionExpression(arrow) => Some(Self::Arrow(arrow)),
            _ => None,
        }
    }

    pub(crate) fn address(self) -> Address {
        match self {
            Self::Function(function) => function.unstable_address(),
            Self::Arrow(arrow) => arrow.unstable_address(),
        }
    }

    pub(crate) fn is_async(self) -> bool {
        match self {
            Self::Function(function) => function.r#async,
            Self::Arrow(arrow) => arrow.r#async,
        }
    }

    pub(crate) fn is_generator(self) -> bool {
        matches!(self, Self::Function(function) if function.generator)
    }

    pub(crate) fn type_parameters(self) -> Option<&'a TSTypeParameterDeclaration<'a>> {
        match self {
            Self::Function(function) => function.type_parameters.as_deref(),
            Self::Arrow(arrow) => arrow.type_parameters.as_deref(),
        }
    }

    pub(crate) fn params(self) -> Params<'a> {
        match self {
            Self::Function(function) => {
                Params::of(function.this_param.as_deref(), &function.params)
            }
            Self::Arrow(arrow) => Params::of(None, &arrow.params),
        }
    }

    pub(crate) fn return_type(self) -> Option<&'a TSType<'a>> {
        match self {
            Self::Function(function) => annotation(function.return_type.as_deref()),
            Self::Arrow(arrow) => annotation(arrow.return_type.as_deref()),
        }
    }

    pub(crate) fn span(self) -> Span {
        match self {
            Self::Function(function) => function.span,
            Self::Arrow(arrow) => arrow.span,
        }
    }
}

#[expect(clippy::single_option_map, reason = "a missing type is the usual case")]
pub(crate) fn annotation<'a>(
    annotation: Option<&'a TSTypeAnnotation<'a>>,
) -> Option<&'a TSType<'a>> {
    annotation.map(|annotation| &annotation.type_annotation)
}

/// Parameters as ESTree lists them: `this` first, the rest last.
#[derive(Clone, Copy)]
pub(crate) struct Params<'a> {
    this: Option<&'a TSThisParameter<'a>>,
    list: Option<&'a FormalParameters<'a>>,
}

impl<'a> Params<'a> {
    pub(crate) fn of(
        this: Option<&'a TSThisParameter<'a>>,
        list: &'a FormalParameters<'a>,
    ) -> Self {
        Self { this, list: Some(list) }
    }

    pub(crate) fn iter(self) -> impl Iterator<Item = Param<'a>> {
        let named = self.list.into_iter().flat_map(|list| &list.items).map(Param::Named);
        let rest = self.list.and_then(|list| list.rest.as_deref()).map(Param::Rest);
        self.this.map(Param::This).into_iter().chain(named).chain(rest)
    }

    pub(crate) fn count(self) -> u32 {
        codemap_text::count(self.iter().count())
    }

    pub(crate) fn first(self) -> Option<Param<'a>> {
        self.iter().next()
    }

    /// What identifies this list of parameters.
    pub(crate) fn address(self) -> Option<Address> {
        self.list.map(UnstableAddress::unstable_address)
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Param<'a> {
    This(&'a TSThisParameter<'a>),
    Named(&'a FormalParameter<'a>),
    Rest(&'a FormalParameterRest<'a>),
}

/// Where ESTree sees the pattern of a parameter. For `@Query() page?: string` it
/// starts at the decorator.
pub(crate) fn pattern_span(parameter: &FormalParameter<'_>) -> Span {
    if parameter.optional && parameter.initializer.is_none() && !parameter.has_modifier() {
        parameter.span
    } else {
        parameter.pattern.span()
    }
}

/// The value without the types and parentheses around it.
pub(crate) fn unwrap_types<'a>(mut node: &'a Expression<'a>) -> &'a Expression<'a> {
    loop {
        node = match node {
            Expression::ParenthesizedExpression(inner) => &inner.expression,
            Expression::TSAsExpression(inner) => &inner.expression,
            Expression::TSSatisfiesExpression(inner) => &inner.expression,
            Expression::TSNonNullExpression(inner) => &inner.expression,
            Expression::TSTypeAssertion(inner) => &inner.expression,
            _ => return node,
        };
    }
}

/// An expression without `!` and without the node around an optional chain.
#[derive(Clone, Copy)]
pub(crate) enum Unwrapped<'a> {
    Call(&'a CallExpression<'a>),
    Member(&'a MemberExpression<'a>),
    Other(&'a Expression<'a>),
}

pub(crate) fn unwrap_chain<'a>(mut node: &'a Expression<'a>) -> Unwrapped<'a> {
    loop {
        node = match node {
            Expression::TSNonNullExpression(inner) => &inner.expression,
            Expression::ParenthesizedExpression(inner) => &inner.expression,
            Expression::ChainExpression(chain) => match &chain.expression {
                ChainElement::CallExpression(call) => return Unwrapped::Call(call),
                ChainElement::TSNonNullExpression(inner) => &inner.expression,
                member => match member.as_member_expression() {
                    Some(member) => return Unwrapped::Member(member),
                    None => return Unwrapped::Other(node),
                },
            },
            Expression::CallExpression(call) => return Unwrapped::Call(call),
            _ => {
                return node
                    .as_member_expression()
                    .map_or(Unwrapped::Other(node), Unwrapped::Member);
            }
        };
    }
}

pub(crate) fn identifier<'a>(node: &Expression<'a>) -> Option<&'a str> {
    match node {
        Expression::Identifier(identifier) => Some(identifier.name.as_str()),
        _ => None,
    }
}

/// The name of a function or a class. Where one is missing, oxc makes up an empty
/// name to go on reading.
pub(crate) fn declared_name<'a>(id: Option<&BindingIdentifier<'a>>) -> Option<&'a str> {
    id.map(|id| id.name.as_str()).filter(|name| !name.is_empty())
}

pub(crate) fn first_argument<'a>(arguments: &'a [Argument<'a>]) -> Option<&'a Expression<'a>> {
    arguments.first()?.as_expression()
}

/// The name behind the dot, with whether it is private.
pub(crate) fn dotted_name<'a>(member: &'a MemberExpression<'a>) -> Option<(&'a str, Span, bool)> {
    match member {
        MemberExpression::ComputedMemberExpression(_) => None,
        MemberExpression::StaticMemberExpression(member) => {
            Some((member.property.name.as_str(), member.property.span, false))
        }
        MemberExpression::PrivateFieldExpression(member) => {
            Some((member.field.name.as_str(), member.field.span, true))
        }
    }
}

/// `console` and `log` for `console.log`.
pub(crate) fn plain_member<'a>(member: &'a MemberExpression<'a>) -> Option<(&'a str, &'a str)> {
    let MemberExpression::StaticMemberExpression(member) = member else { return None };
    Some((identifier(&member.object)?, member.property.name.as_str()))
}

pub(crate) fn type_identifier<'a>(name: &TSTypeName<'a>) -> Option<&'a str> {
    match name {
        TSTypeName::IdentifierReference(identifier) => Some(identifier.name.as_str()),
        _ => None,
    }
}

pub(crate) fn binding_name<'a>(pattern: &BindingPattern<'a>) -> Option<&'a str> {
    match pattern {
        BindingPattern::BindingIdentifier(identifier) => Some(identifier.name.as_str()),
        _ => None,
    }
}

pub(crate) fn arrow_expression<'a>(
    arrow: &'a ArrowFunctionExpression<'a>,
) -> Option<&'a Expression<'a>> {
    match &arrow.body {
        ArrowFunctionBody::FunctionBody(_) => None,
        body => body.as_expression(),
    }
}

impl<'a> Context<'a> {
    /// `String(node.value)` of a literal.
    pub(crate) fn literal_text(&self, node: &'a Expression<'a>) -> Option<&'a str> {
        Some(match node {
            Expression::BooleanLiteral(literal) if literal.value => "true",
            Expression::BooleanLiteral(_) => "false",
            Expression::NullLiteral(_) => "null",
            Expression::NumericLiteral(literal) => self.number(literal.value),
            Expression::BigIntLiteral(literal) => literal.value.as_str(),
            Expression::RegExpLiteral(literal) => self.regex(literal),
            Expression::StringLiteral(literal) => self.string(literal.value),
            _ => return None,
        })
    }

    pub(crate) fn number(&self, value: f64) -> &'a str {
        self.keep(&js::number(value))
    }

    /// JavaScript has no value for a pattern that it can't compile.
    fn regex(&self, literal: &'a RegExpLiteral<'a>) -> &'a str {
        let flags = literal.regex.flags.to_inline_string();
        let pattern = literal.regex.pattern.text.as_str();
        let is_valid = literal.parse_pattern(self.arena).is_ok();
        if is_valid { self.keep(&format!("/{pattern}/{}", flags.as_str())) } else { "null" }
    }

    /// The text of a string, a template without holes, or a sum of both.
    pub(crate) fn string_text(&self, node: &'a Expression<'a>) -> Option<&'a str> {
        match node {
            Expression::StringLiteral(literal) => Some(self.string(literal.value)),
            Expression::TemplateLiteral(template) if template.expressions.is_empty() => {
                template.quasis.first()?.value.cooked.map(|text| self.string(text))
            }
            Expression::BinaryExpression(sum) if sum.operator == BinaryOperator::Addition => {
                let left = self.string_text(&sum.left)?;
                Some(self.arena.alloc_concat_strs_array([left, self.string_text(&sum.right)?]))
            }
            _ => None,
        }
    }

    /// A key that names the property, also as `'a b'` or `7`.
    pub(crate) fn property_key_name(&self, key: &'a PropertyKey<'a>) -> Option<&'a str> {
        match key {
            PropertyKey::StaticIdentifier(name) => Some(name.name.as_str()),
            PropertyKey::PrivateIdentifier(name) => Some(name.name.as_str()),
            PropertyKey::Identifier(name) => Some(name.name.as_str()),
            PropertyKey::StringLiteral(literal) => Some(self.string(literal.value)),
            PropertyKey::NumericLiteral(literal) => Some(self.number(literal.value)),
            _ => None,
        }
        .filter(|name| !name.is_empty())
    }

    pub(crate) fn member_name(
        &self,
        key: &'a PropertyKey<'a>,
        is_computed: bool,
    ) -> Option<&'a str> {
        let is_literal =
            matches!(key, PropertyKey::StringLiteral(_) | PropertyKey::NumericLiteral(_));
        if is_computed && !is_literal { None } else { self.property_key_name(key) }
    }

    /// Like `member_name`, for the right side of a member expression.
    pub(crate) fn accessed_name(&self, member: &'a MemberExpression<'a>) -> Option<&'a str> {
        let name = match member {
            MemberExpression::ComputedMemberExpression(member) => match &member.expression {
                Expression::StringLiteral(literal) => Some(self.string(literal.value)),
                Expression::NumericLiteral(literal) => Some(self.number(literal.value)),
                _ => None,
            },
            _ => dotted_name(member).map(|(name, ..)| name),
        };
        name.filter(|name| !name.is_empty())
    }

    /// The property that a pattern or an object names, whatever literal it is.
    pub(crate) fn key_name(&self, key: &'a PropertyKey<'a>, is_computed: bool) -> Option<&'a str> {
        match key {
            PropertyKey::StaticIdentifier(name) => (!is_computed).then(|| name.name.as_str()),
            PropertyKey::Identifier(name) => (!is_computed).then(|| name.name.as_str()),
            PropertyKey::PrivateIdentifier(_) => None,
            _ => self.literal_text(key.as_expression()?),
        }
    }

    /// The key in `a['b']`, if it stands there as it is.
    pub(crate) fn key_in_brackets(
        &self,
        member: &'a MemberExpression<'a>,
    ) -> Option<(&'a str, Span)> {
        let MemberExpression::ComputedMemberExpression(member) = member else { return None };
        self.quoted_key(&member.expression)
    }

    pub(crate) fn quoted_key(&self, node: &'a Expression<'a>) -> Option<(&'a str, Span)> {
        let name = self.string_text(node)?;
        let span = node.span();
        let inside = Span::new(span.start + 1, span.end - 1);
        let is_same_in_source = js::utf16_len(name) == js::utf16_len(self.text(inside));
        let breaks_a_path = |c| matches!(c, '.' | '[' | ']' | '\r' | '\n');
        (!name.is_empty()
            && is_same_in_source
            && !name.starts_with('#')
            && !name.contains(breaks_a_path))
        .then_some((name, inside))
    }
}
