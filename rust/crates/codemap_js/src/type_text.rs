//! Types and signatures as short text. A type without a short form is written as
//! it stands in the source.

use oxc::ast::ast::{
    Expression, TSSignature, TSType, TSTypeName, TSTypeParameter, TSTypeParameterDeclaration,
    TSTypeParameterInstantiation, UnaryOperator,
};
use oxc::span::GetSpan;

use crate::ast::{FunctionValue, Param, Params, binding_name};
use crate::context::Context;

impl<'a> Context<'a> {
    pub(crate) fn type_text(&self, node: &'a TSType<'a>) -> &'a str {
        if let Some(keyword) = keyword(node) {
            return keyword;
        }
        if let TSType::TSTypeReference(reference) = node
            && let TSTypeName::IdentifierReference(identifier) = &reference.type_name
            && reference.type_arguments.is_none()
        {
            return identifier.name.as_str();
        }
        let mut text = String::new();
        self.write_type(node, &mut text);
        self.keep(&text)
    }

    /// `, `-separated types, for behind a name.
    pub(crate) fn type_arguments_text(
        &self,
        given: Option<&'a TSTypeParameterInstantiation<'a>>,
    ) -> Option<&'a str> {
        let given = given.filter(|given| !given.params.is_empty())?;
        let mut text = String::new();
        self.write_list(&given.params, ", ", Rank::Any, &mut text);
        Some(self.keep(&text))
    }

    /// The text of a literal that a constant holds.
    pub(crate) fn literal_value(&self, init: Option<&'a Expression<'a>>) -> Option<&'a str> {
        let mut node = init?;
        node = match node {
            Expression::TSAsExpression(inner) => &inner.expression,
            Expression::TSSatisfiesExpression(inner) => &inner.expression,
            Expression::TSTypeAssertion(inner) => &inner.expression,
            _ => node,
        };
        if let Expression::UnaryExpression(unary) = node
            && unary.operator == UnaryOperator::UnaryNegation
            && let Expression::NumericLiteral(literal) = &unary.argument
        {
            return Some(self.number(-literal.value));
        }
        self.literal_text(node).or_else(|| self.string_text(node))
    }

    /// `(a, b) => string`, or the type of a property.
    pub(crate) fn member_type_text(&self, member: &'a TSSignature<'a>) -> Option<&'a str> {
        let method = match member {
            TSSignature::TSPropertySignature(property) => {
                let written = property.type_annotation.as_ref()?;
                return Some(self.type_text(&written.type_annotation));
            }
            TSSignature::TSMethodSignature(method) => method,
            _ => return None,
        };
        let mut text = String::from("(");
        for (at, param) in
            Params::of(method.this_param.as_deref(), &method.params).iter().enumerate()
        {
            if at > 0 {
                text.push_str(", ");
            }
            text.push_str(if matches!(param, Param::Rest(_)) { "..." } else { param_name(param) });
        }
        text.push(')');
        if let Some(returned) = &method.return_type {
            text.push_str(" => ");
            self.write_type(&returned.type_annotation, &mut text);
        }
        Some(self.keep(&text))
    }

    /// `T extends string = 'a'`
    pub(crate) fn write_type_parameter(&self, parameter: &TSTypeParameter<'a>, out: &mut String) {
        out.push_str(parameter.name.name.as_str());
        for (word, node) in [(" extends ", &parameter.constraint), (" = ", &parameter.default)] {
            if let Some(node) = node {
                out.push_str(word);
                self.write_type(node, out);
            }
        }
    }

    /// `<T extends string, U>`
    pub(crate) fn write_type_parameters(
        &self,
        parameters: Option<&TSTypeParameterDeclaration<'a>>,
        out: &mut String,
    ) {
        let Some(parameters) = parameters.filter(|parameters| !parameters.params.is_empty()) else {
            return;
        };
        out.push('<');
        for (at, parameter) in parameters.params.iter().enumerate() {
            if at > 0 {
                out.push_str(", ");
            }
            self.write_type_parameter(parameter, out);
        }
        out.push('>');
    }

    /// `name<T>(a, b): string`
    pub(crate) fn write_function(&self, name: &str, function: FunctionValue<'a>, out: &mut String) {
        out.push_str(name);
        self.write_type_parameters(function.type_parameters(), out);
        write_parameters(function.params(), out);
        if let Some(returned) = function.return_type() {
            out.push_str(": ");
            self.write_type(returned, out);
        }
    }

    pub(crate) fn write_type(&self, node: &TSType<'a>, out: &mut String) {
        if let Some(keyword) = keyword(node) {
            out.push_str(keyword);
            return;
        }
        let start = out.len();
        match node {
            TSType::TSTypeReference(reference) if write_type_name(&reference.type_name, out) => {
                if let Some(given) = &reference.type_arguments {
                    out.push('<');
                    self.write_list(&given.params, ", ", Rank::Any, out);
                    out.push('>');
                }
            }
            TSType::TSArrayType(array) => {
                self.write_part(&array.element_type, Rank::Single, out);
                out.push_str("[]");
            }
            TSType::TSUnionType(union) => self.write_list(&union.types, " | ", Rank::Union, out),
            TSType::TSIntersectionType(intersection) => {
                self.write_list(&intersection.types, " & ", Rank::Intersection, out);
            }
            TSType::TSTupleType(tuple) => {
                out.push('[');
                for (at, element) in tuple.element_types.iter().enumerate() {
                    if at > 0 {
                        out.push_str(", ");
                    }
                    match element.as_ts_type() {
                        Some(element) => self.write_type(element, out),
                        None => out.push_str(self.written_type(element.span())),
                    }
                }
                out.push(']');
            }
            TSType::TSTypeQuery(query)
                if query.type_arguments.is_none()
                    && let Some(name) = query.expr_name.as_ts_type_name() =>
            {
                out.push_str("typeof ");
                write_type_name(name, out);
            }
            TSType::TSTypeOperatorType(operator) => {
                out.push_str(operator.operator.to_str());
                out.push(' ');
                self.write_part(&operator.type_annotation, Rank::Operator, out);
            }
            _ => {
                out.truncate(start);
                out.push_str(self.written_type(node.span()));
            }
        }
    }

    fn write_list<'t>(
        &self,
        nodes: impl IntoIterator<Item = &'t TSType<'a>>,
        separator: &str,
        least: Rank,
        out: &mut String,
    ) where
        'a: 't,
    {
        for (at, node) in nodes.into_iter().enumerate() {
            if at > 0 {
                out.push_str(separator);
            }
            self.write_part(node, least, out);
        }
    }

    /// In parentheses if it would mean something else without them.
    fn write_part(&self, node: &TSType<'a>, least: Rank, out: &mut String) {
        let is_open = rank(node) < least;
        if is_open {
            out.push('(');
        }
        self.write_type(node, out);
        if is_open {
            out.push(')');
        }
    }
}

/// How much a type holds together, from `A extends B ? C : D` to `A[]`.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Rank {
    Any,
    Union,
    Intersection,
    Operator,
    Single,
}

const fn rank(node: &TSType<'_>) -> Rank {
    match node {
        TSType::TSConditionalType(_) | TSType::TSConstructorType(_) | TSType::TSFunctionType(_) => {
            Rank::Any
        }
        TSType::TSUnionType(_) => Rank::Union,
        TSType::TSIntersectionType(_) => Rank::Intersection,
        TSType::TSInferType(_) | TSType::TSTypeOperatorType(_) => Rank::Operator,
        _ => Rank::Single,
    }
}

pub(crate) fn write_parameters(params: Params<'_>, out: &mut String) {
    out.push('(');
    for (at, param) in params.iter().enumerate() {
        if at > 0 {
            out.push_str(", ");
        }
        out.push_str(param_name(param));
    }
    out.push(')');
}

fn param_name(param: Param<'_>) -> &str {
    let name = match param {
        Param::This(_) => Some("this"),
        Param::Named(parameter) if parameter.has_modifier() => None,
        Param::Named(parameter) => binding_name(&parameter.pattern),
        Param::Rest(parameter) => binding_name(&parameter.rest.argument),
    };
    name.unwrap_or("...")
}

const fn keyword(node: &TSType<'_>) -> Option<&'static str> {
    Some(match node {
        TSType::TSStringKeyword(_) => "string",
        TSType::TSNumberKeyword(_) => "number",
        TSType::TSBooleanKeyword(_) => "boolean",
        TSType::TSVoidKeyword(_) => "void",
        TSType::TSNullKeyword(_) => "null",
        TSType::TSUndefinedKeyword(_) => "undefined",
        TSType::TSAnyKeyword(_) => "any",
        TSType::TSNeverKeyword(_) => "never",
        TSType::TSUnknownKeyword(_) => "unknown",
        TSType::TSObjectKeyword(_) => "object",
        TSType::TSBigIntKeyword(_) => "bigint",
        TSType::TSSymbolKeyword(_) => "symbol",
        TSType::TSThisType(_) => "this",
        _ => return None,
    })
}

pub(crate) fn write_type_name(name: &TSTypeName<'_>, out: &mut String) -> bool {
    match name {
        TSTypeName::IdentifierReference(identifier) => {
            out.push_str(identifier.name.as_str());
            !identifier.name.is_empty()
        }
        TSTypeName::QualifiedName(qualified) => {
            write_type_name(&qualified.left, out) && {
                out.push('.');
                out.push_str(qualified.right.name.as_str());
                !qualified.right.name.is_empty()
            }
        }
        TSTypeName::ThisExpression(_) => false,
    }
}
